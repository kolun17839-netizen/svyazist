(() => {
  if (document.documentElement.dataset.landingInitialized) return;
  document.documentElement.dataset.landingInitialized = 'true';

  const config = {
    version: 'direct-v1',
    visitTimeoutMs: 30 * 60_000,
    visitUpdateMs: 60_000,
    navigationWaitMs: 450,
    reading: {
      sampleMs: 1_000,
      idleMs: 90_000,
      wordsPerBlock: 24,
      blockDwellMs: 2_000,
      milestones: [
        { id: 'start_reading', fraction: 0.01, seconds: 15 },
        { id: 'read_25', fraction: 0.25, seconds: 130 },
        { id: 'read_50', fraction: 0.50, seconds: 240 },
        { id: 'read_75', fraction: 0.75, seconds: 360 },
        { id: 'chapter_1_read', fraction: 0.92, seconds: 480, requiresLastBlock: true },
      ],
    },
    audio: { halfFraction: 0.50, completeFraction: 0.95 },
    qualified: {
      readFraction: 0.35,
      readSeconds: 180,
      audioFraction: 0.35,
      audioSeconds: 300,
    },
  };

  const reader = document.querySelector('[data-reader]');
  const attributionKeys = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'yclid'];
  const query = new URLSearchParams(location.search);
  const entryTags = Object.fromEntries(attributionKeys
    .map(key => [key, query.get(key)])
    .filter(([, value]) => value));
  const outboundLinks = [...document.querySelectorAll('a[data-author-today]')]
    .map(link => ({ link, destination: new URL(link.href), chapterTwo: link.hasAttribute('data-chapter-two') }))
    .filter(({ destination }) => destination.origin === 'https://author.today');

  const visitKey = 'svyazist-visits-v1';
  const tabKey = 'svyazist-tab-visit-v1';
  let visitsInMemory = [];
  let visitStorage = 'localStorage';
  let activeVisit;

  function readStorage(storage, key) {
    try { return window[storage].getItem(key); }
    catch { return null; }
  }

  function writeStorage(storage, key, value) {
    try {
      window[storage].setItem(key, value);
      return true;
    } catch { return false; }
  }

  function parseStorage(value) {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }

  function loadVisits() {
    let value = readStorage(visitStorage, visitKey);
    if (value === null && visitStorage === 'localStorage') value = readStorage('sessionStorage', visitKey);
    const saved = parseStorage(value);
    return Array.isArray(saved) ? saved : visitsInMemory;
  }

  function storeVisits(visits) {
    visitsInMemory = visits;
    const saved = JSON.stringify(visits);
    if (visitStorage === 'localStorage' && !writeStorage(visitStorage, visitKey, saved)) {
      visitStorage = 'sessionStorage';
    }
    if (visitStorage === 'sessionStorage' && !writeStorage(visitStorage, visitKey, saved)) {
      visitStorage = null;
    }
  }

  function applyAttribution(tags) {
    for (const { link, destination } of outboundLinks) {
      const url = new URL(destination);
      for (const [key, value] of Object.entries(tags)) {
        if (!url.searchParams.has(key)) url.searchParams.set(key, value);
      }
      link.href = url.href;
    }
  }

  function initMetrica() {
    const counterId = Number(document.querySelector('meta[name="yandex-metrica-counter"]')?.content);
    if (!Number.isSafeInteger(counterId) || counterId < 1 || !['http:', 'https:'].includes(location.protocol)) {
      return () => Promise.resolve();
    }

    const tagUrl = 'https://mc.yandex.ru/metrika/tag.js';
    if (typeof window.ym !== 'function') {
      function queueMetricaCall() {
        (queueMetricaCall.a ??= []).push(arguments);
      }
      queueMetricaCall.l = Date.now();
      window.ym = queueMetricaCall;
    }
    window.ym(counterId, 'init', {
      accurateTrackBounce: true,
      trackLinks: true,
      params: { landing_version: config.version },
    });
    if (!document.querySelector(`script[src="${tagUrl}"], script[src^="${tagUrl}?"]`)) {
      const script = document.createElement('script');
      script.async = true;
      script.src = `${tagUrl}?id=${counterId}`;
      document.head.append(script);
    }

    return ({ id, params }) => new Promise(resolve => {
      try {
        window.ym(counterId, 'reachGoal', id, { landing_version: config.version, ...params }, resolve);
      } catch { resolve(); }
    });
  }

  const sendGoal = initMetrica();

  function updateVisit(change = () => []) {
    function update() {
      const now = Date.now();
      const visits = loadVisits().filter(visit => visit && now - visit.lastActivity < config.visitTimeoutMs);
      const remembered = parseStorage(readStorage('sessionStorage', tabKey));
      const rememberedId = activeVisit?.id ?? remembered?.id;
      const directEntry = !activeVisit && Boolean(entryTags.yclid);
      // The first Direct arrival starts a visit. Subsequent clicks can occur in that visit.
      let visit = directEntry ? visits.find(item => item.direct) : visits.find(item => item.id === rememberedId);
      if (!directEntry && !rememberedId) visit = visits[visits.length - 1];
      if (!visit) {
        visit = {
          id: window.crypto?.randomUUID?.() ?? `${now}-${Math.random()}`,
          direct: directEntry,
          tags: {},
          goals: [],
          engagement: [],
        };
        visits.push(visit);
      }

      if (visit.id !== activeVisit?.id) {
        if (activeVisit) {
          reading.reset();
          player.reset();
        }
        let tags = (remembered?.id === visit.id ? remembered.tags : visit.tags) ?? {};
        if (!activeVisit && Object.keys(entryTags).length) {
          const previousTags = entryTags.yclid
            ? [tags, visit.tags].find(savedTags => savedTags?.yclid === entryTags.yclid) : {};
          tags = { ...previousTags, ...entryTags };
          visit.tags = tags;
        }
        writeStorage('sessionStorage', tabKey, JSON.stringify({ id: visit.id, tags }));
        applyAttribution(tags);
      }

      visit.lastActivity = now;
      activeVisit = visit;
      const pending = [];
      for (const goal of change(visit)) {
        if (visit.goals.includes(goal.id)) continue;
        visit.goals.push(goal.id);
        pending.push(goal);
      }
      player.showContinuation(visit.engagement.includes('audio'));
      // Claim the goals before dispatch, while cross-tab access is serialized.
      storeVisits(visits);
      return pending.map(sendGoal);
    }

    if (!navigator.locks) return Promise.resolve(update());
    let entered = false;
    return navigator.locks.request(visitKey, () => {
      entered = true;
      return update();
    }).catch(error => {
      if (entered) throw error;
      return update();
    });
  }

  function visitReady() {
    if (activeVisit && Date.now() - activeVisit.lastActivity < config.visitTimeoutMs) return true;
    void updateVisit();
    return false;
  }

  function recordProgress(kind, goals, qualified) {
    if (!activeVisit) return;
    const newGoals = goals.some(id => !activeVisit.goals.includes(id));
    const newEngagement = qualified && !activeVisit.engagement.includes(kind);
    if (!newGoals && !newEngagement && Date.now() - activeVisit.lastActivity < config.visitUpdateMs) return;

    const visitId = activeVisit.id;
    void updateVisit(visit => {
      if (visit.id !== visitId) return [];
      if (qualified && !visit.engagement.includes(kind)) visit.engagement.push(kind);
      return goals.map(id => ({ id }));
    });
  }

  function measureReading() {
    const settings = config.reading;
    const passages = [...reader.querySelectorAll('p')].map(element => {
      const words = element.textContent.match(/[\p{L}\p{N}]+(?:[-‑][\p{L}\p{N}]+)*/gu)?.length ?? 0;
      const blocks = [];
      for (let start = 0; start < words; start += settings.wordsPerBlock) {
        const weight = Math.min(settings.wordsPerBlock, words - start);
        blocks.push({ weight, position: (start + weight / 2) / words, dwellMs: 0 });
      }
      return { element, blocks, words };
    });
    const totalWords = passages.reduce((sum, passage) => sum + passage.words, 0);
    const lastBlock = passages[passages.length - 1]?.blocks.slice(-1)[0];
    let activeMs = 0;
    let coveredWords = 0;
    let lastInteraction = performance.now();
    let lastSample = lastInteraction;
    let previousBlocks = new Set();

    function discardInterval() {
      previousBlocks = new Set();
      lastSample = performance.now();
    }

    function reset() {
      for (const { blocks } of passages) {
        for (const block of blocks) block.dwellMs = 0;
      }
      activeMs = 0;
      coveredWords = 0;
      discardInterval();
    }

    function noteInteraction(event) {
      if (event.isTrusted && document.visibilityState === 'visible') lastInteraction = performance.now();
    }

    function sample() {
      const now = performance.now();
      const elapsed = Math.min(now - lastSample, settings.sampleMs);
      lastSample = now;
      const viewportTop = window.visualViewport?.offsetTop ?? 0;
      const viewportBottom = viewportTop + (window.visualViewport?.height ?? window.innerHeight);
      const bounds = reader.getBoundingClientRect();
      if (document.visibilityState !== 'visible' || !document.hasFocus() ||
          now - lastInteraction > settings.idleMs ||
          Math.min(bounds.bottom, viewportBottom) - Math.max(bounds.top, viewportTop) < 60 || !visitReady()) {
        previousBlocks.clear();
        return;
      }

      const visibleBlocks = new Set();
      let stayedInView = false;
      for (const { element, blocks } of passages) {
        const rect = element.getBoundingClientRect();
        if (rect.bottom <= viewportTop || rect.top >= viewportBottom) continue;
        for (const block of blocks) {
          const middle = rect.top + rect.height * block.position;
          if (middle < viewportTop || middle >= viewportBottom) continue;
          visibleBlocks.add(block);
          if (!previousBlocks.has(block)) continue;
          stayedInView = true;
          if (block.dwellMs >= settings.blockDwellMs) continue;
          block.dwellMs += elapsed;
          if (block.dwellMs >= settings.blockDwellMs) coveredWords += block.weight;
        }
      }
      previousBlocks = visibleBlocks;
      if (!stayedInView) return;

      activeMs += elapsed;
      const fraction = coveredWords / totalWords;
      const seconds = activeMs / 1_000;
      const reached = settings.milestones.filter(goal => fraction >= goal.fraction && seconds >= goal.seconds &&
        (!goal.requiresLastBlock || lastBlock?.dwellMs >= settings.blockDwellMs));
      recordProgress('reading', reached.map(goal => goal.id),
        fraction >= config.qualified.readFraction && seconds >= config.qualified.readSeconds);
    }

    for (const event of ['scroll', 'wheel', 'touchstart', 'pointerdown', 'keydown', 'focus']) {
      window.addEventListener(event, noteInteraction, { passive: true });
    }
    document.addEventListener('visibilitychange', discardInterval);
    for (const event of ['blur', 'focus', 'pagehide', 'pageshow']) window.addEventListener(event, discardInterval);
    window.setInterval(sample, settings.sampleMs);
    return { reset };
  }

  function setupAudio() {
    const section = document.querySelector('[data-chapter-audio]');
    const audio = section.querySelector('audio');
    const button = section.querySelector('[data-load-audio]');
    const status = section.querySelector('[data-audio-status]');
    const nextChapter = section.querySelector('[data-chapter-two]');
    let clock;
    let ranges = [];
    let coveredSeconds = 0;
    let audibleSeconds = 0;

    function reset() {
      clock = null;
      ranges = [];
      coveredSeconds = 0;
      audibleSeconds = 0;
    }

    function addPlaybackRange(start, end) {
      let index = 0;
      while (index < ranges.length && ranges[index].end < start) index += 1;
      const first = index;
      while (index < ranges.length && ranges[index].start <= end) {
        const range = ranges[index];
        start = Math.min(start, range.start);
        end = Math.max(end, range.end);
        coveredSeconds -= range.end - range.start;
        index += 1;
      }
      ranges.splice(first, index - first, { start, end });
      coveredSeconds += end - start;
    }

    function samplePlayback() {
      if (!visitReady()) return;
      const now = performance.now();
      const position = audio.currentTime;
      const last = clock;
      clock = audio.paused || audio.seeking ? null : {
        now, position, rate: audio.playbackRate, audible: !audio.muted && audio.volume > 0,
      };
      if (!last?.audible || audio.seeking || position <= last.position || last.rate <= 0) return;
      const mediaSeconds = position - last.position;
      const wallSeconds = (now - last.now) / 1_000;
      // A seek does not contribute time or coverage, even if a timeupdate is queued.
      if (mediaSeconds > wallSeconds * last.rate + 0.35) return;

      addPlaybackRange(last.position, position);
      audibleSeconds += Math.min(wallSeconds, mediaSeconds / last.rate);
      if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;

      const fraction = coveredSeconds / audio.duration;
      const goals = [];
      if (fraction >= config.audio.halfFraction) goals.push('audio_half');
      if (fraction >= config.audio.completeFraction) goals.push('audio_complete');
      recordProgress('audio', goals, fraction >= config.qualified.audioFraction &&
        audibleSeconds >= config.qualified.audioSeconds);
    }

    function showPlaybackError() {
      if (!audio.hasAttribute('src')) return;
      clock = null;
      audio.removeAttribute('src');
      audio.load();
      audio.hidden = true;
      button.hidden = false;
      button.textContent = 'Попробовать снова';
      status.textContent = 'Не удалось воспроизвести запись. Проверьте подключение и повторите попытку.';
    }

    button.addEventListener('click', () => {
      if (audio.hasAttribute('src')) return;
      status.textContent = 'Загружаем аудио…';
      const moveFocus = document.activeElement === button;
      audio.src = audio.dataset.src;
      audio.hidden = false;
      button.hidden = true;
      if (moveFocus) audio.focus({ preventScroll: true });
      audio.play().catch(showPlaybackError);
    });
    audio.addEventListener('playing', () => {
      status.textContent = '';
      void updateVisit(() => [{ id: 'audio_start' }]);
      samplePlayback();
    });
    for (const event of ['timeupdate', 'pause', 'ended', 'volumechange', 'ratechange']) {
      audio.addEventListener(event, samplePlayback);
    }
    audio.addEventListener('seeking', () => { clock = null; });
    audio.addEventListener('error', showPlaybackError);
    window.addEventListener('pagehide', () => { audio.pause(); });
    section.hidden = false;
    return { reset, showContinuation: show => { nextChapter.hidden = !show; } };
  }

  function setupReadingControls() {
    const progress = document.querySelector('[data-reading-progress]');
    const progressFill = progress.firstElementChild;
    let progressFrame = null;

    function updateProgress() {
      progressFrame = null;
      const bounds = reader.getBoundingClientRect();
      const visible = bounds.height > 0 && bounds.top < window.innerHeight && bounds.bottom > 0;
      progress.hidden = !visible;
      if (visible) {
        progressFill.style.transform = `scaleX(${Math.min(1, (window.innerHeight - bounds.top) / bounds.height)})`;
      }
    }

    function scheduleProgress() {
      if (progressFrame === null) progressFrame = window.requestAnimationFrame(updateProgress);
    }

    window.addEventListener('scroll', scheduleProgress, { passive: true });
    window.addEventListener('resize', scheduleProgress);
    if ('ResizeObserver' in window) new ResizeObserver(scheduleProgress).observe(reader);

    const controls = document.querySelector('[data-reading-controls]');
    const decrease = controls.querySelector('[data-font="down"]');
    const increase = controls.querySelector('[data-font="up"]');
    const sizeLabel = controls.querySelector('[data-font-size]');
    const storageKey = 'svyazist-reading-font-size';
    const defaultSize = 1.25;
    const minimumSize = 1;
    const maximumSize = 1.75;
    const step = 0.125;
    const savedSize = Number(readStorage('localStorage', storageKey));
    let fontSize = savedSize >= minimumSize && savedSize <= maximumSize && Number.isInteger(savedSize / step)
      ? savedSize : defaultSize;

    function applyFontSize() {
      reader.style.setProperty('--reading-font-size', `${fontSize}rem`);
      sizeLabel.textContent = `${Math.round(fontSize / defaultSize * 100)}\u00a0%`;
      decrease.disabled = fontSize === minimumSize;
      increase.disabled = fontSize === maximumSize;
      scheduleProgress();
    }

    function changeFontSize(change) {
      fontSize = Math.max(minimumSize, Math.min(maximumSize, fontSize + change));
      applyFontSize();
      writeStorage('localStorage', storageKey, String(fontSize));
    }

    decrease.addEventListener('click', () => changeFontSize(-step));
    increase.addEventListener('click', () => changeFontSize(step));
    applyFontSize();
    controls.hidden = false;
  }

  function recordChapterTwo({ destination }) {
    return updateVisit(visit => {
      const params = { destination: `${destination.origin}${destination.pathname}` };
      const goals = [{ id: 'chapter_2_click', params }, { id: 'go_to_at', params }];
      if (visit.engagement.length) {
        const qualification = [...visit.engagement].sort().join('+');
        goals.unshift({ id: 'qualified_reader', params: { ...params, qualification } });
      }
      return goals;
    });
  }

  const reading = measureReading();
  const player = setupAudio();
  setupReadingControls();
  applyAttribution(entryTags);
  void updateVisit();

  let leaving = false;
  window.addEventListener('pageshow', () => { leaving = false; });
  for (const outbound of outboundLinks) {
    if (!outbound.chapterTwo) continue;
    const { link } = outbound;
    link.addEventListener('auxclick', event => {
      if (event.isTrusted && !event.defaultPrevented && event.button === 1) void recordChapterTwo(outbound);
    });
    link.addEventListener('click', event => {
      if (!event.isTrusted || event.defaultPrevented || event.button !== 0) return;
      if (link.target === '_blank' || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
        void recordChapterTwo(outbound);
        return;
      }

      event.preventDefault();
      if (leaving) return;
      leaving = true;
      let navigated = false;
      function navigate() {
        if (navigated) return;
        navigated = true;
        window.clearTimeout(timeout);
        location.assign(link.href);
      }
      const timeout = window.setTimeout(navigate, config.navigationWaitMs);
      recordChapterTwo(outbound).then(callbacks => Promise.all(callbacks)).then(navigate, navigate);
    });
  }
})();
