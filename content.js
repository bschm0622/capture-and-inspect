// Injected on demand by background.js for each capture.
// Handles all page-side work: freezing animations, pre-scrolling to trigger
// lazy content, scrolling tile-by-tile, settling, and hiding fixed/sticky
// overlays: floating extras (cookie banners, popups, chat bubbles) in every
// tile, the site's header after the first. Communicates via chrome.runtime
// messages.

(() => {
  // Guard against double-injection (executeScript may run more than once).
  if (window.__cleanShotInjected) return;
  window.__cleanShotInjected = true;

  const MAX_PAGE_HEIGHT = 100000; // CSS px — infinite-scroll safeguard (background.js may cap lower)
  // JS-driven scroll animations (framer-motion springs, GSAP) aren't sped up
  // by the CSS duration clamp, so give each tile enough time to settle.
  const SETTLE_GRACE_MS = 550;
  // Longest a pre-scroll stop waits for the images it brought on screen.
  const PRESCROLL_IMAGES_MS = 300;
  // Where a paused video is put (seconds; the middle of a shorter one).
  const VIDEO_FRAME_S = 2;
  // The times tried for a still frame, in order, and how long trying may take.
  const VIDEO_TIMES = [2, 1, 3, 4, 6, 8];
  const VIDEO_PICK_MS = 4000;

  const scroller = document.scrollingElement || document.documentElement;
  let originalScrollY = 0;
  let styleEl = null;
  let unwrapped = [];           // [{el, style}] for restore
  let hiddenEls = [];           // [{el, prev}] for restore
  let stickyHeaders = new Set(); // sticky elements that behave like a top nav
  let overlays = new Map();      // fixed or sticky element -> 'nav' | 'backdrop' | 'extra' | 'content'
  let frozenVideos = new Map();  // video -> {time, wasPlaying}
  let firstScreen = new Map();   // element -> HOLD values at scroll 0
  let firstLooks = new Map();    // element on the first screen -> [opacity, visibility] when it was first shot
  let pinned = new Set();        // elements with a HOLD property held through the stylesheet
  let scrollLinked = new Map();  // element -> [[scrollTop, HOLD values]] seen while pre-scrolling
  let stops = [];                // scroll positions the pre-scroll sampled placement at
  let clones = [];               // elements of the copies of pinned sections, one copy per stage
  let notes = [];                // what the capture couldn't show as it is, for the worker's warnings
  let liveIds = new WeakMap();   // canvas -> id, so the worker can follow one across tiles
  let liveCount = 0;
  let topOffsets = new Map();    // element on the first screen -> vertical offset before pre-scrolling
  let topLooks = new Map();      // element on the first screen -> [opacity, visibility] before pre-scrolling
  let fades = new Map();         // element -> {min, max, last, near, linked} opacity seen while pre-scrolling
  let held = [];                 // [{el, max}] scroll-linked fades and the most visible opacity they reached
  let backdrops = new Map();     // full-screen fixed layer -> colors seen while pre-scrolling
  let pageColors = new Map();    // html and body -> background colors seen while pre-scrolling
  let pausedAnimations = [];     // looping CSS animations held still during capture
  let anchors = [];              // [{el, y}] page content seen in the last tile, and where it sat
  let anchorsHeight = 0;         // how tall the page was then
  let anchorsTail = null;        // { el, y }: the last thing on the page then, and where it sat
  let covered = [];              // screen rects of overlays hidden during this tile
  let clockHeld = false;         // the worker has stopped the page's clock (background.js pageClock)
  let flowBoxes = new Map();     // element -> {top, left, width} in the page's flow, until first seen fixed (null after)
  let stickySeen = new WeakSet(); // sticky elements already sorted (settleOverlays, sortOverlays)
  let lateSorted = new WeakSet(); // fixed elements first sorted below the top of the page
  let filming = null;            // { how: 'scroll' | 'wheel' } while the page is captured as a film

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const raf = () => new Promise((r) => requestAnimationFrame(() => r()));

  // Where the time goes, for the test record: ms per step of a command,
  // sent back with its answer. `scan` is what the image wait spends looking
  // the page over before it waits.
  let times = {}, lapAt = 0, scanMs = 0;
  const lapStart = () => { times = {}; scanMs = 0; lapAt = performance.now(); };
  const lap = (k) => {
    const n = performance.now();
    times[k] = (times[k] || 0) + n - lapAt;
    lapAt = n;
  };
  // (A part of a step, timed on its own: `since` is when it began.)
  const spentOn = (k, since) => { times[k] = (times[k] || 0) + performance.now() - since; };
  const lapTimes = () => {
    const out = {};
    for (const k in times) out[k] = Math.round(times[k]);
    if (scanMs) out.imageScan = Math.round(scanMs);
    return out;
  };

  // The properties a script (or a CSS scroll-driven animation) uses to place
  // something by the scroll position: computed-style name, CSS name. Each
  // can be held at one value through the stylesheet, where an !important
  // rule beats both the script's inline writes and the animation.
  const HOLD = [
    ['transform', 'transform'],
    ['translate', 'translate'],
    ['clipPath', 'clip-path'],
    ['backgroundPosition', 'background-position'],
    ['objectPosition', 'object-position']
  ];
  const holdValues = (cs) => HOLD.map(([p]) => cs[p]);

  function hold(el, k, value) {
    const css = HOLD[k][1];
    const tokens = new Set((el.getAttribute('data-cleanshot-hold') || '').split(' ').filter(Boolean));
    tokens.add(css);
    el.style.setProperty(`--cleanshot-${css}`, value);
    el.setAttribute('data-cleanshot-hold', [...tokens].join(' '));
    pinned.add(el);
  }
  const holds = (el, k) => (el.getAttribute('data-cleanshot-hold') || '').split(' ').includes(HOLD[k][1]);

  function pageHeight() {
    const b = document.body;
    const e = document.documentElement;
    return Math.max(
      b.scrollHeight, e.scrollHeight,
      b.offsetHeight, e.offsetHeight,
      e.clientHeight
    );
  }

  // Inject CSS that neutralizes smooth scrolling and entrance animations so
  // each tile is captured in a stable end-state, and hides scrollbars.
  function injectStyle() {
    if (styleEl) return;
    styleEl = document.createElement('style');
    styleEl.id = '__cleanShotStyle';
    styleEl.textContent = `
      html { scroll-behavior: auto !important; }
      *, *::before, *::after {
        animation-duration: 1ms !important;
        animation-delay: 0ms !important;
        transition-duration: 1ms !important;
        transition-delay: 0ms !important;
        scroll-behavior: auto !important;
      }
      ${HOLD.map(([, css]) => `[data-cleanshot-hold~="${css}"] { ${css}: var(--cleanshot-${css}) !important; }`).join('\n      ')}
      [data-cleanshot-unstick] { position: relative !important; inset: auto !important; }
      [data-cleanshot-keep] { height: var(--cleanshot-height) !important; min-height: 0 !important; max-height: none !important; }
      [data-cleanshot-fade] { opacity: var(--cleanshot-op) !important; }
      [data-cleanshot-fade-tf] { transform: var(--cleanshot-tf) !important; translate: var(--cleanshot-tr) !important; }
      [data-cleanshot-first] { opacity: var(--cleanshot-first-op) !important; visibility: var(--cleanshot-first-vis) !important; }
      [data-cleanshot-hide] { visibility: hidden !important; opacity: 0 !important; }
      [data-cleanshot-inflow] { position: absolute !important; top: var(--cleanshot-top) !important; left: var(--cleanshot-left) !important; right: auto !important; bottom: auto !important; width: var(--cleanshot-width) !important; margin: 0 !important; }
      [data-cleanshot-probe] { transition: none !important; }
      [data-cleanshot-hit], [data-cleanshot-hit] * { pointer-events: auto !important; }
      [data-cleanshot-parallax] { position: absolute !important; transform: none !important; }
      [data-cleanshot-parallax] > * { transform: none !important; }
      [data-cleanshot-unpin] { position: relative !important; inset: 0 auto auto 0 !important; transform: none !important; }
      [data-cleanshot-spacer] { padding-top: 0 !important; padding-bottom: var(--cleanshot-pad) !important; }
      ::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }
      html { scrollbar-width: none !important; }
    `;
    (document.head || document.documentElement).appendChild(styleEl);
  }

  // The injected style squeezes every CSS animation into 1ms so entrance
  // effects land on their end state. A looping one, like the review marquee
  // on Texas Professional Roofing, would then race through a whole loop
  // every millisecond and sit somewhere random in each tile, often scrolled
  // clean out of view. Pause those where the visitor sees them now, and keep
  // their real timing so the 1ms rule doesn't move them.
  function pauseLoopingAnimations() {
    document.getAnimations().forEach((anim) => {
      const target = anim.effect && anim.effect.target;
      if (!target || !(anim instanceof CSSAnimation) || anim.playState !== 'running') return;
      if (anim.effect.getComputedTiming().iterations !== Infinity) return;
      const cs = getComputedStyle(target);
      unwrapped.push({ el: target, style: target.getAttribute('style') });
      target.style.setProperty('animation-duration', cs.animationDuration, 'important');
      target.style.setProperty('animation-delay', cs.animationDelay, 'important');
      anim.pause();
      pausedAnimations.push(anim);
    });
  }

  // Once the page's clock is held (after prepare, and again before each
  // tile, for ones started since), pause everything the browser animates on
  // its own clock: looping CSS animations started after the one above (a
  // marquee set going when its section scrolled into view) and script
  // animations (element.animate) that loop or have seconds left to run, like
  // a slow zoom. Those started since the injected style squeezed every
  // animation to 1ms would race through a loop each millisecond, so they're
  // put at their start. Entrance animations with little left are left to
  // finish.
  function pauseClockAnimations() {
    document.getAnimations().forEach((anim) => {
      if (anim.playState !== 'running' || pausedAnimations.includes(anim) || anim instanceof CSSTransition) return;
      const t = anim.effect && anim.effect.getComputedTiming();
      if (!t) return;
      const endless = t.iterations === Infinity;
      if (anim instanceof CSSAnimation) {
        if (!endless) return;
        anim.pause();
        if (t.duration <= 1) anim.currentTime = 0;
      } else {
        if (!endless && !(t.endTime - (t.localTime || 0) > 2000)) return;
        anim.pause();
      }
      pausedAnimations.push(anim);
    });
  }

  // The injected style squeezes every CSS animation and transition to 1ms,
  // but a stylesheet rule only wins where the page's own rules don't
  // out-rank it (www.agcsf.com writes its transitions under selectors
  // padded with twenty `:not(#x)`s, and its 0.7s fades ran at full length:
  // captions were shot a third faded in), and it says nothing to an
  // animation a script starts itself (element.animate, which Framer Motion
  // and Motion One use for their reveals). The browser's own account of
  // what is animating has no such gaps: every animation still running that
  // will end by itself within a few seconds is jumped to its end, which is
  // where it was going. Not one that loops, one the browser plays by the
  // scroll position, one the capture paused, nor a long one (a slow zoom,
  // held where it is by pauseClockAnimations). With `near`, only what is
  // on or near the screen. Returns how many were finished.
  function finishAnimations(root, near) {
    const vh = window.innerHeight;
    let list = [];
    try { list = root === document ? document.getAnimations() : root.getAnimations({ subtree: true }); } catch (_) { return 0; }
    let n = 0;
    for (const anim of list) {
      if (anim.playState !== 'running' || pausedAnimations.includes(anim)) continue;
      if (anim.timeline && typeof DocumentTimeline === 'function' && !(anim.timeline instanceof DocumentTimeline)) continue;
      const t = anim.effect && anim.effect.getComputedTiming();
      if (!t || t.iterations === Infinity || !Number.isFinite(t.endTime)) continue;
      const at = typeof anim.currentTime === 'number' ? anim.currentTime : 0;
      if (t.endTime - at > 3000) continue;
      const el = anim.effect.target;
      if (near && el) {
        const r = el.getBoundingClientRect();
        if (r.bottom < -vh / 2 || r.top > vh * 1.5) continue;
      }
      try { anim.finish(); n++; } catch (_) {}
    }
    return n;
  }

  // A video player from another site can't be reached into, but the two
  // that carry most background videos take commands from the page they're
  // embedded in: Vimeo always, YouTube when embedded with its API on.
  // Paused once the clock is held; at the end, the ones embedded to play
  // on their own (autoplay, Vimeo's background mode) are started again. If
  // a player ignores the command, its frame is still shot whole where it
  // fits on a screen (liveRegions).
  let players = [];
  const PLAYERS = [
    [/^https:\/\/player\.vimeo\.com\//, { method: 'pause' }, { method: 'play' }],
    [/^https:\/\/www\.youtube(-nocookie)?\.com\/embed\//, JSON.stringify({ event: 'command', func: 'pauseVideo', args: [] }), JSON.stringify({ event: 'command', func: 'playVideo', args: [] })]
  ];
  function pausePlayers() {
    document.querySelectorAll('iframe').forEach((f) => {
      if (players.some((p) => p.f === f)) return;
      const src = f.src || '';
      const kind = PLAYERS.find(([re]) => re.test(src));
      if (!kind) return;
      try {
        f.contentWindow.postMessage(kind[1], '*');
        players.push({ f, play: kind[2], resume: /[?&](autoplay|background)=1/.test(src) });
      } catch (_) {}
    });
  }

  // Canvases and paused videos on screen are copied into stills that stand
  // in for them for the rest of the capture, so every tile shows the same
  // frame (background.js pageClock, in the page's own world, where a WebGL
  // canvas can be read right after the page draws it). Answered with an
  // event; bounded, in case the page's world never answers.
  function requestStills() {
    return new Promise((resolve) => {
      let t = null;
      const done = (e) => {
        clearTimeout(t);
        document.removeEventListener('cleanshot-stills-done', done);
        let r = null;
        try { r = JSON.parse(e.detail); } catch (_) {}
        resolve(r);
      };
      t = setTimeout(() => { document.removeEventListener('cleanshot-stills-done', done); resolve(null); }, 3000);
      document.addEventListener('cleanshot-stills-done', done);
      document.dispatchEvent(new CustomEvent('cleanshot-stills'));
    });
  }

  // Web fonts still loading once the pre-scroll has asked for everything
  // on the page: shot before one arrives, part of the page is in the
  // fallback font and the rest, moved by the swap, in the real one, cut at
  // a seam (hemmatlaw.com, on a busy connection). Waited for, up to
  // FONTS_MS, so a font that never comes can't hold the capture.
  const FONTS_MS = 4000;
  async function waitForFonts() {
    const fonts = document.fonts;
    if (!fonts || fonts.status === 'loaded') return;
    await Promise.race([fonts.ready, sleep(FONTS_MS)]);
    await raf();
  }

  // Numbers counting up to their value and fades answering the scroll
  // (background.js pageClock): resolves once none on screen is still going.
  // (A page whose clock never answers is asked once, not at every tile.)
  let settleSilent = false;
  function waitForSettle() {
    if (settleSilent) return Promise.resolve();
    return new Promise((resolve) => {
      let t = null;
      const done = () => {
        clearTimeout(t);
        document.removeEventListener('cleanshot-settle-done', done);
        resolve();
      };
      t = setTimeout(() => { settleSilent = true; done(); }, 11000);
      document.addEventListener('cleanshot-settle-done', done);
      document.dispatchEvent(new CustomEvent('cleanshot-settle'));
    });
  }

  // Elements the page changes on its own clock: a slider whose timer was set
  // when the page loaded, before the capture could reach it, or a loop the
  // page drives with its own reference to the browser's frame timer. They
  // can't be held, so the worker shoots each one that fits on a screen
  // whole, like a canvas. Seen as changes to an element's class or inline
  // style while the capture wasn't scrolling (what a scroll sets off, lazy
  // loading and reveals, comes within a frame or two), and more than once,
  // half a second or more apart: a clock comes back, a reveal finishing
  // late doesn't (on clcroofing.com, counting single changes marked dozens
  // of finished reveals as moving and reshaped the tiles for nothing). The
  // capture's own style changes are told apart by what they write:
  // `!important` declarations and --cleanshot variables.
  let restless = new Set();
  let changedOnce = new WeakMap(); // element -> when it first changed on its own
  let lastScrollAt = 0;
  let restlessWatch = null;
  const QUIET_MS = 200;
  const AGAIN_MS = 500;
  const pageStyle = (s) => (s || '').split(';').map((d) => d.trim())
    .filter((d) => d && !/!\s*important$/i.test(d) && !d.startsWith('--cleanshot')).join(';');
  function watchRestless() {
    if (restlessWatch) return;
    if (!lastScrollAt) addEventListener('scroll', () => { lastScrollAt = performance.now(); }, { capture: true, passive: true });
    lastScrollAt = performance.now();
    restlessWatch = new MutationObserver((list) => {
      if (performance.now() - lastScrollAt < QUIET_MS) return;
      // A change the capture put back at once (background.js pageClock) is
      // no change: the first record of each attribute holds its value from
      // before the batch.
      const before = new Map();
      for (const m of list) {
        const k = m.target;
        if (!before.has(k)) before.set(k, new Map());
        if (!before.get(k).has(m.attributeName)) before.get(k).set(m.attributeName, m.oldValue);
      }
      for (const m of list) {
        const el = m.target;
        if (el.nodeType !== 1 || el === document.body || el === document.documentElement || restless.has(el)) continue;
        if (before.get(el).get(m.attributeName) === el.getAttribute(m.attributeName)) continue;
        if (m.attributeName === 'style' && pageStyle(m.oldValue) === pageStyle(el.getAttribute('style'))) continue;
        const first = changedOnce.get(el);
        if (first == null) changedOnce.set(el, performance.now());
        else if (performance.now() - first >= AGAIN_MS) restless.add(el);
      }
    });
    restlessWatch.observe(document.documentElement, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['class', 'style', 'hidden'] });
  }
  const scrollPage = (y) => {
    lastScrollAt = performance.now();
    scroller.scrollTo(0, y);
  };

  // Images whose request failed (www.shiftelectricco.com: a 1500px tall one
  // came back 0x0 in 2 of 6 loads, a blank band in the capture). Each is
  // asked for once more as it is, then once with a cache-busting query
  // (a failed answer can be cached); one that still fails is reported.
  let retried = new WeakSet();
  let failedImages = new Set();
  let brokenIds = new WeakMap();   // failed image -> id, so the worker reports each one once
  let brokenCount = 0;
  const imageUrl = (img) => {
    const u = img.currentSrc || img.src || '';
    return /^(https?|file):/i.test(u) ? u : null;
  };
  const fetchImage = (url) => new Promise((resolve) => {
    const probe = new Image();
    probe.onload = () => resolve(probe.naturalWidth > 0);
    probe.onerror = () => resolve(false);
    setTimeout(() => resolve(false), 4000);
    probe.src = url;
  });
  async function retryImage(img) {
    const url = imageUrl(img);
    const settled = () => new Promise((resolve) => {
      if (img.complete && img.naturalWidth > 0) return resolve();
      img.addEventListener('load', resolve, { once: true });
      img.addEventListener('error', resolve, { once: true });
      setTimeout(resolve, 3000);
    });
    let use = (await fetchImage(url)) ? url : null;
    if (!use) {
      const busted = `${url}${url.includes('?') ? '&' : '?'}cleanshot-retry=${Date.now()}`;
      if (await fetchImage(busted)) use = busted;
    }
    if (use === url) {
      // Setting a source attribute again, even to the same value, makes the
      // image load again; the answer is in the cache now.
      if (img.hasAttribute('srcset')) img.setAttribute('srcset', img.getAttribute('srcset'));
      if (img.hasAttribute('src')) img.setAttribute('src', img.getAttribute('src'));
      const pic = img.parentElement && img.parentElement.tagName === 'PICTURE' ? img.parentElement : null;
      if (pic) pic.querySelectorAll('source[srcset]').forEach((s) => s.setAttribute('srcset', s.getAttribute('srcset')));
    } else if (use) {
      // (Only the address that answered: a srcset would pick the failing one again.)
      const pic = img.parentElement && img.parentElement.tagName === 'PICTURE' ? img.parentElement : null;
      if (pic) pic.querySelectorAll('source').forEach((s) => s.removeAttribute('srcset'));
      img.removeAttribute('srcset');
      img.setAttribute('src', use);
    }
    if (use) await settled();
    if (!(img.complete && img.naturalWidth > 0)) failedImages.add(img);
  }

  // An image on screen still showing what a lazy loader put there to hold
  // its place. Loaders (Perfmatters, lazysizes, WP Rocket, LiteSpeed, a3)
  // keep the real source in a data attribute and swap it in when their
  // observer sees the image come into view; an image the loader never
  // looked at keeps its placeholder for good. A carousel's loop copies
  // are made that way, after the loader looked: paulbunyanplumbing.com's
  // third review, a copy, had no stars. So an image on screen that still
  // shows a placeholder (a data: URI, or nothing) and carries a source in
  // one of those attributes is given it, with its <picture> sources, as
  // its loader would. The browser's own lazy loading is told to load now.
  const LAZY_SRC = ['data-src', 'data-lazy-src', 'data-original', 'data-lazy'];
  const LAZY_SRCSET = ['data-srcset', 'data-lazy-srcset'];
  function wakeLazyImage(img) {
    if (img.loading === 'lazy') img.loading = 'eager';
    const cur = img.currentSrc || img.getAttribute('src') || '';
    if (cur && !cur.startsWith('data:') && img.naturalWidth > 0) return;
    const pick = (el, names) => names.map((n) => el.getAttribute(n)).find((v) => v && !v.startsWith('data:'));
    const src = pick(img, LAZY_SRC);
    const set = pick(img, LAZY_SRCSET);
    if (!src && !set) return;
    const pic = img.parentElement && img.parentElement.tagName === 'PICTURE' ? img.parentElement : null;
    if (pic) {
      pic.querySelectorAll('source').forEach((s) => {
        const ss = pick(s, LAZY_SRCSET);
        if (ss && s.getAttribute('srcset') !== ss) s.setAttribute('srcset', ss);
      });
    }
    if (set && img.getAttribute('srcset') !== set) img.setAttribute('srcset', set);
    if (src && img.getAttribute('src') !== src) img.setAttribute('src', src);
  }

  // Wait for images on screen to finish loading: <img> (whichever source a
  // <picture> or srcset picked) and CSS background images, which lazy
  // loaders such as WP Rocket's set only once a section scrolls into view.
  // An image that already failed is done; waiting on it would only cost
  // the timeout. A background is looked up through an Image with the same
  // URL, which is complete at once when the browser already has it.
  async function waitForVisibleImages(timeoutMs = 1500) {
    const scanAt = performance.now();
    const vh = window.innerHeight;
    const vw = document.documentElement.clientWidth;
    // Across as well as down: a slider's off-screen slides sit beside the
    // screen, and their lazy images don't load until the slide comes in.
    const onScreen = (el) => {
      const r = el.getBoundingClientRect();
      return r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw && r.width > 0 && r.height > 0;
    };
    const loaded = (img) => new Promise((resolve) => {
      img.addEventListener('load', resolve, { once: true });
      img.addEventListener('error', resolve, { once: true });
    });
    Array.from(document.images).forEach((img) => { if (onScreen(img)) wakeLazyImage(img); });
    const pending = Array.from(document.images)
      .filter((img) => !img.complete && onScreen(img))
      .map(loaded);
    // An image whose request failed (a network hiccup) leaves its box
    // empty: asked for once more.
    for (const img of document.images) {
      if (img.complete && img.naturalWidth === 0 && !retried.has(img) && onScreen(img) && imageUrl(img)) {
        retried.add(img);
        pending.push(retryImage(img));
      }
    }
    const urls = new Set();
    allElements().forEach((el) => {
      const bg = getComputedStyle(el).backgroundImage;
      if (bg === 'none' || !bg.includes('url(') || !onScreen(el)) return;
      for (const m of bg.matchAll(/url\(["']?([^"')]+)["']?\)/g)) {
        if (!m[1].startsWith('data:')) urls.add(m[1]);
      }
    });
    for (const url of urls) {
      const probe = new Image();
      probe.src = url;
      if (!probe.complete) pending.push(loaded(probe));
    }
    scanMs += performance.now() - scanAt;
    if (!pending.length) return;
    await Promise.race([Promise.all(pending), sleep(timeoutMs)]);
  }

  // Script types the browser runs or that only hold data. A script of any
  // other type on a page is one a loader is holding back (WP Rocket's
  // text/rocketlazyloadscript, NitroPack, Perfmatters, LiteSpeed); the
  // loader swaps it for a runnable copy when it lets it go.
  const RUNNABLE = /^(|text\/javascript|application\/javascript|text\/ecmascript|application\/ecmascript|module|importmap|speculationrules|application\/(ld\+)?json)$/i;
  const heldScripts = () => Array.from(document.scripts).filter((s) => !RUNNABLE.test((s.type || '').trim())).length;

  // Where to point the wake-up mouse: over plain page content, so nothing
  // a script hovers there afterwards (some loaders tell the element under
  // the mouse that it entered once their scripts are in) opens a menu or
  // lights up a button in the capture.
  function restingPoint() {
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const live = 'a, button, input, select, textarea, label, summary, iframe, video, [role="button"], [role="menuitem"], [role="tab"], [tabindex], [onmouseover], nav, header, [role="navigation"], [role="banner"]';
    const spots = [[0.5, 0.5], [0.5, 0.75], [0.25, 0.6], [0.75, 0.6], [0.5, 0.9], [0.1, 0.5]];
    for (const [fx, fy] of spots) {
      const x = Math.round(vw * fx), y = Math.round(vh * fy);
      const el = document.elementFromPoint(x, y);
      if (el && !el.closest(live) && !pinnedToScreen(el)) return { el, x, y };
    }
    return { el: document.body, x: Math.round(vw / 2), y: Math.round(vh / 2) };
  }

  // Many sites hold back scripts, and with them carousels, review widgets,
  // maps, entrance reveals and lazy backgrounds, until the visitor first
  // moves the mouse or touches the page: WP Rocket's "delay JavaScript",
  // NitroPack, Perfmatters, LiteSpeed, Trustindex. The capture only scrolls
  // by script, which none of them count, so without this the page is shot
  // half-built. None of them check that the input is real, so a mouse that
  // moves and comes to rest over plain content is enough: the events go
  // to the element under it and bubble up to the document and window,
  // where the loaders listen. A mousemove is what most wait for (WP Rocket
  // ignores the first one, so two); mouseover covers those that wait for it
  // instead. No clicks, keys, touches or wheel: those can open, close or
  // move things.
  //
  // Then wait for the page to finish reacting: held scripts running, the
  // scripts and stylesheets they add loading, new elements and page height
  // settling. Runs before the page-world steps in background.js, so the
  // carousels and scroll animations the woken scripts start are stopped
  // with the rest. A page with nothing to wake shows no change within a
  // moment and is left at once; a chatty one is cut off at the ceiling.
  async function wakePage() {
    const QUIET_MS = 400, NOTHING_MS = 300, CEILING_MS = 5000;
    const t0 = performance.now();
    if (document.readyState !== 'complete' && heldScripts() > 0) {
      // Loaders start the scripts they hold only after the page's load
      // (which some pages, still streaming something, never reach).
      await Promise.race([new Promise((r) => window.addEventListener('load', r, { once: true })), sleep(CEILING_MS)]);
    }
    let last = 0;
    const pending = new Set();
    const mark = () => { last = performance.now(); };
    const watch = (el) => {
      pending.add(el);
      const done = () => { if (pending.delete(el)) mark(); };
      el.addEventListener('load', done, { once: true });
      el.addEventListener('error', done, { once: true });
      setTimeout(done, CEILING_MS);
    };
    const mo = new MutationObserver((list) => {
      for (const m of list) {
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          mark();
          if (n.matches('script[src], link[rel="stylesheet"]')) watch(n);
        }
      }
    });
    mo.observe(document, { childList: true, subtree: true });
    const { el, x, y } = restingPoint();
    const at = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, screenX: x, screenY: y };
    const send = (Type, type) => { try { el.dispatchEvent(new Type(type, at)); } catch (_) {} };
    const sent = performance.now();
    let held = heldScripts();
    let h = pageHeight();
    send(PointerEvent, 'pointerover');
    send(MouseEvent, 'mouseover');
    send(PointerEvent, 'pointermove');
    send(MouseEvent, 'mousemove');
    await sleep(50);
    at.clientX = at.screenX = x + 3;
    send(PointerEvent, 'pointermove');
    send(MouseEvent, 'mousemove');
    const heldBefore = held;
    let woke = false;
    for (;;) {
      await sleep(50);
      const now = performance.now();
      const nh = pageHeight(), nheld = heldScripts();
      if (nh !== h || nheld !== held) { h = nh; held = nheld; mark(); }
      if (last) woke = true;
      if (now - sent >= CEILING_MS) break;
      if (!last && now - sent >= NOTHING_MS) break;
      if (last && now - last >= QUIET_MS && !pending.size) break;
    }
    mo.disconnect();
    return { woke, wakeMs: Math.round(performance.now() - t0), heldScripts: [heldBefore, held] };
  }

  // A playing video that spans two tiles shows a different frame in each,
  // which stitches into visible bands. Pause each video the first time it is
  // on screen with a frame ready, and on later tiles put it back on that same
  // frame if the page's own code started it again.
  // Players such as Wistia keep their video inside a shadow root
  // (honeycombair.com's testimonial), so look there too.
  async function freezeVideos(timeoutMs = 1500) {
    const vh = window.innerHeight;
    const visible = allElements().filter((v) => v instanceof HTMLVideoElement).filter((v) => {
      const r = v.getBoundingClientRect();
      return r.bottom > 0 && r.top < vh && r.width > 0;
    });
    // And in frames from the same site, which the page side can reach.
    document.querySelectorAll('iframe').forEach((f) => {
      const r = f.getBoundingClientRect();
      if (r.bottom <= 0 || r.top >= vh || r.width === 0) return;
      try {
        const d = f.contentDocument;
        if (d) visible.push(...d.querySelectorAll('video'));
      } catch (_) {}
    });
    const waits = [];
    // Frozen on the same frame every time, not wherever playback had got
    // to (www.element-outdoorliving.com's section video stopped on a bright
    // frame behind white text now and then): a fixed time early on, past a
    // fade-in, or the middle of a short one. (background.js pageClock shows
    // the poster instead, where the page gave one.)
    const seekTo = (v, t) => new Promise((resolve) => {
      if (Math.abs(v.currentTime - t) <= 0.01) return resolve();
      v.addEventListener('seeked', resolve, { once: true });
      setTimeout(resolve, timeoutMs);
      v.currentTime = t;
    });
    // And never a cross-fade between two clips (www.bayfrontdental.com's
    // hero froze mid-dissolve, a ghost of the next shot over the last): of
    // a few early times, the first where the picture hardly changes over
    // the next 0.3s; failing that, the stillest. A video from another site
    // without CORS can't be read back, and keeps the first time.
    const stillest = async (v, d) => {
      const times = VIDEO_TIMES.filter((t) => t < d - 0.4);
      if (times.length < 2) return null;
      const c = document.createElement('canvas');
      c.width = 64; c.height = 36;
      const x = c.getContext('2d', { willReadFrequently: true });
      const grab = async (t) => {
        await seekTo(v, t);
        x.drawImage(v, 0, 0, 64, 36);
        return x.getImageData(0, 0, 64, 36).data;
      };
      const t0 = performance.now();
      let best = null;
      try {
        for (const t of times) {
          if (performance.now() - t0 > VIDEO_PICK_MS) break;
          const a = await grab(t), b = await grab(t + 0.3);
          // (A frame of one colour, black before a fade-in, holds still
          // too, and shows nothing: www.hitt.com's hero came out black.)
          let m = 0, m2 = 0;
          for (let i = 0; i < a.length; i += 4) { const l = (a[i] * 77 + a[i + 1] * 150 + a[i + 2] * 29) >> 8; m += l; m2 += l * l; }
          const n = a.length / 4;
          if (Math.sqrt(Math.max(0, m2 / n - (m / n) ** 2)) < 12 || m / n < 16 || m / n > 240) continue;
          let s = 0;
          for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
          const change = s / (a.length / 4) / 3;
          if (!best || change < best.change) best = { t, change };
          if (change < 3) break;
        }
      } catch (_) { return null; }
      return best && best.t;
    };
    const freeze = async (v) => {
      const d = v.duration;
      frozenVideos.set(v, { time: v.currentTime, wasPlaying: !v.paused });
      v.pause();
      if (!(Number.isFinite(d) && d > 0)) return;
      const time = (await stillest(v, d)) ?? Math.min(VIDEO_FRAME_S, d / 2);
      frozenVideos.get(v).time = time;
      return seekTo(v, time);
    };
    for (const v of visible) {
      const frozen = frozenVideos.get(v);
      if (!frozen) {
        if (v.readyState < 2) {
          waits.push(new Promise((resolve) => {
            v.addEventListener('loadeddata', resolve, { once: true });
            setTimeout(resolve, timeoutMs);
          }).then(() => {
            if (frozenVideos.has(v)) return;
            return freeze(v);
          }));
          continue;
        }
        waits.push(freeze(v));
      } else {
        v.pause();
        if (Math.abs(v.currentTime - frozen.time) > 0.01) {
          waits.push(new Promise((resolve) => {
            v.addEventListener('seeked', resolve, { once: true });
            setTimeout(resolve, timeoutMs);
            v.currentTime = frozen.time;
          }));
        }
      }
    }
    if (waits.length) await Promise.all(waits);
  }

  // JS parallax (UIkit, Rellax, hand-rolled scroll handlers) moves hero
  // images as the page scrolls, so a hero that spans two tiles shows up at
  // two offsets with a seam between. Remember how everything on the first
  // screen is placed at scroll 0 (transform, clip, background and image
  // position: see HOLD), and hold it there for later tiles.
  function recordFirstScreen() {
    const vh = window.innerHeight;
    allElements().forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.height > 0 && r.top < vh && r.bottom > 0) {
        const cs = getComputedStyle(el);
        firstScreen.set(el, holdValues(cs));
        firstLooks.set(el, [cs.opacity, cs.visibility]);
      }
    });
  }

  // Wait until what the first screen showed before the pre-scroll shows
  // again (see settleAtTop), or has stopped changing.
  async function firstScreenBack() {
    const looks = [...topLooks].filter(([el]) => el.isConnected);
    const lookNow = () => looks.map(([el]) => { const cs = getComputedStyle(el); return [Number(cs.opacity), cs.visibility]; });
    const away = (now) => now.filter(([op, vis], k) => Math.abs(op - looks[k][1][0]) > 0.02 || vis !== looks[k][1][1]).length;
    let was = lookNow();
    for (let t = 0, same = 0; t < 2500 && away(was); t += 100) {
      await sleep(100);
      const now = lookNow();
      same = now.every(([op, vis], k) => Math.abs(op - was[k][0]) <= 0.005 && vis === was[k][1]) ? same + 100 : 0;
      was = now;
      if (same >= 400) break;
    }
  }

  // The pre-scroll ends with a jump back to the top, and a busy page can
  // take a moment to move its parallax back (the Children's Museum hero sat
  // 315px down, where the bottom of the page leaves it, for a few frames).
  // Recorded then, that wrong offset would be held for every later tile.
  // So wait until whatever moved vertically during the pre-scroll is back
  // where it was before it, or has stopped moving.
  async function settleAtTop() {
    const offsetY = (el) => {
      const tf = getComputedStyle(el).transform;
      return tf === 'none' ? 0 : new DOMMatrix(tf).m42;
    };
    // The same goes for what shows at all. A page that eases everything
    // towards where the scroll is (its own smoothed scroll position, a
    // loop that closes a tenth of the gap each frame) is still on its way
    // back for a second or two after the jump to the top: www.agcsf.com
    // draws a white veil over its hero as the page scrolls away and hides
    // the hero behind it, and the first tile caught the veil half lifted,
    // the hero washed out. So whatever on the first screen was fainter or
    // hidden at some stop and isn't back to how it looked before the
    // pre-scroll is waited for, until it is or has stopped changing.
    await firstScreenBack();
    const moved = [...topOffsets].filter(([el]) => {
      const s = scrollLinked.get(el);
      if (!el.isConnected || !s) return false;
      const m = s.map(([, v]) => matrixOf(v[0]));
      return new Set(m.map((t) => Math.round(t.m42))).size > 1 && new Set(m.map((t) => Math.round(t.m41))).size <= 1;
    });
    topOffsets = new Map();
    if (!moved.length) return;
    let last = null;
    for (let t = 0; t < 1500; t += 50) {
      const now = moved.map(([el]) => offsetY(el));
      if (moved.every(([, y], k) => Math.abs(now[k] - y) <= 1)) return;
      // Still: as settled as it gets, even if not where it started.
      if (last && t >= 300 && now.every((y, k) => Math.abs(y - last[k]) <= 0.5)) return;
      last = now;
      await sleep(50);
    }
  }

  function pinFirstScreen() {
    for (const [el, values] of firstScreen) {
      const now = holdValues(getComputedStyle(el));
      values.forEach((v, k) => {
        if (now[k] !== v && !holds(el, k)) hold(el, k, v);
      });
    }
  }

  // The worker shoots the first tile again when the second disagrees with
  // it. By then the page has answered the scroll down, and the capture's
  // hold on the page's clock (background.js pageClock), which lets a fade
  // in through and puts anything else back, won't let it answer the scroll
  // back up: www.agcsf.com fades a white veil in over its hero as the page
  // scrolls away, and the first tile, shot again, showed the hero under
  // the veil. So for that shot whatever on the first screen is fainter,
  // more solid or hidden compared with how the first shot showed it is put
  // back to that, and let go again before the next tile.
  let firstForced = new Set();
  function restoreFirstLooks() {
    for (const [el, [op, vis]] of firstLooks) {
      if (!el.isConnected || el.hasAttribute('data-cleanshot-hide')) continue;
      const cs = getComputedStyle(el);
      if (Math.abs(Number(cs.opacity) - Number(op)) <= 0.02 && cs.visibility === vis) continue;
      el.style.setProperty('--cleanshot-first-op', op);
      el.style.setProperty('--cleanshot-first-vis', vis);
      el.setAttribute('data-cleanshot-first', '');
      firstForced.add(el);
    }
  }
  function releaseFirstLooks() {
    for (const el of firstForced) {
      el.removeAttribute('data-cleanshot-first');
      el.style.removeProperty('--cleanshot-first-op');
      el.style.removeProperty('--cleanshot-first-vis');
    }
    firstForced = new Set();
  }

  // JS parallax below the fold (Design Museum Danmark's TweenMax handler,
  // Rellax) slides images up and down as the page scrolls, so every tile
  // catches them at a different offset: cut off at the seams, or drifted
  // away from their text. Scripts and CSS scroll-driven animations place
  // things by the scroll in other ways too: a clip that opens, a background
  // or image position that pans, a scale. While pre-scrolling, note at each
  // stop how every element is placed (HOLD), so the ones that keep changing
  // with the scroll can be held at one value later.
  //
  // Opacity is noted the same way. Webflow interactions and similar scripts
  // fade content by scroll position (17A's impact figures light up one by
  // one as they near the top of the screen), so a tile that shows one low on
  // the screen catches it faded, and a heading cut by a tile edge comes out
  // half there. A change counts as scroll-linked when it happens while the
  // element is on or near the screen; a tab or slide that changes on a timer
  // while it is out of sight doesn't count.
  //
  // The page's own background colour (html, body) is noted too: some themes
  // recolour it to match the section in view (hitt.com goes black and back).
  function sampleScrollEffects(fadesOnly = false) {
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const atTop = scroller.scrollTop === 0 && !topOffsets.size;
    for (const el of [document.documentElement, document.body]) {
      if (!el) continue;
      if (!pageColors.has(el)) pageColors.set(el, new Set());
      pageColors.get(el).add(getComputedStyle(el).backgroundColor);
    }
    const fixedNow = [];
    allElements().forEach((el) => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (cs.position === 'fixed') {
        if (r.width >= vw * 0.9 && r.height >= vh * 0.9) {
          if (!backdrops.has(el)) backdrops.set(el, new Set());
          backdrops.get(el).add(cs.backgroundColor);
        } else fixedNow.push(el);
        // Fixed from the first look on: never in the flow. Seen in it
        // before: that place is kept.
        const box = flowBoxes.get(el);
        if (!box) flowBoxes.set(el, null);
        else box.frozen = true;
      } else if (r.width > 0 && r.height > 0 && el instanceof HTMLElement &&
        (!flowBoxes.has(el) || (flowBoxes.get(el) && !flowBoxes.get(el).frozen))) {
        // Where it sits in the page's flow, for as long as it hasn't been
        // seen fixed (see placeInFlow).
        flowBoxes.set(el, { top: r.top + scroller.scrollTop, left: r.left, width: el.offsetWidth });
      }
      const near = r.height > 0 && r.bottom > -vh / 2 && r.top < vh * 1.5;
      const op = Number(cs.opacity);
      const f = fades.get(el);
      // An entrance usually moves as well as fades (AOS's fade-right slides
      // 100px in while it turns opaque), so where it sits at its most
      // visible is noted too: that is where it arrives.
      if (!f) {
        fades.set(el, { min: op, max: op, last: op, near, linked: false, tf: [cs.transform, cs.translate] });
      } else {
        if (Math.abs(op - f.last) > 0.01 && (near || f.near)) f.linked = true;
        f.min = Math.min(f.min, op);
        if (op > f.max + 0.01) f.tf = [cs.transform, cs.translate];
        f.max = Math.max(f.max, op);
        f.last = op;
        f.near = near;
      }
      // (A second look at the same scroll position says nothing about
      // what moves with the scroll.)
      if (fadesOnly) return;
      const tf = cs.transform;
      if (atTop && r.height > 0 && r.top < vh && r.bottom > 0) {
        topOffsets.set(el, matrixOf(tf).m42);
        topLooks.set(el, [op, cs.visibility]);
      }
      // Only elements placed by anything other than the defaults are worth
      // following (a background position counts only with a picture).
      const v = holdValues(cs);
      let seen = scrollLinked.get(el);
      if (!seen) {
        const plain = v[0] === 'none' && v[1] === 'none' && v[2] === 'none' && v[4] === '50% 50%' &&
          (cs.backgroundImage === 'none' || v[3] === '0% 0%');
        if (plain) return;
        // It was plain at the stops before this one.
        seen = stops.map((y) => [y, ['none', 'none', 'none', '0% 0%', '50% 50%']]);
        scrollLinked.set(el, seen);
      }
      seen.push([scroller.scrollTop, v, r.height > 0 && r.bottom > 0 && r.top < vh]);
    });
    // Whatever sat in something fixed to the screen at this stop changes
    // with the state of what floats over the page, not with the page: a
    // header that turns fixed on scroll swaps its wordmark for a compact
    // logo (www.guggenheim.org fades a "G" in over its wordmark). Held at
    // its most visible, that state would show in the first tile, where the
    // header is as it is at scroll 0. (Not a full-screen layer: a page
    // that scrolls its content through one has its fades in it.)
    for (const box of fixedNow) {
      for (const el of [box, ...box.querySelectorAll('*')]) {
        const f = fades.get(el);
        if (f) f.floats = true;
      }
    }
    if (!fadesOnly) stops.push(scroller.scrollTop);
  }

  const matrixOf = (tf) => new DOMMatrix(!tf || tf === 'none' ? undefined : tf);

  // The horizontal part of a `translate` value.
  const translateX = (v) => (v === 'none' ? '0px' : v.split(' ')[0]);

  // Two readings the same but for the last fraction of a pixel a smoothed
  // scroll handler is still easing through.
  const NUM = /-?\d*\.?\d+(?:e[-+]?\d+)?/gi;
  function steady(a, b) {
    if (a === b) return true;
    if (a.replace(NUM, '#') !== b.replace(NUM, '#')) return false;
    const na = a.match(NUM) || [], nb = b.match(NUM) || [];
    return na.every((x, i) => Math.abs(Number(x) - Number(nb[i])) <= 0.5);
  }

  // Where the layout puts an element, leaving out transforms.
  function layoutTop(el) {
    if (!(el instanceof HTMLElement)) return el.getBoundingClientRect().top + scroller.scrollTop;
    let top = 0;
    for (let a = el; a; a = a.offsetParent) top += a.offsetTop;
    return top;
  }

  // Hold each property that kept changing with the scroll (3 or more values
  // over the stops) at the value it has where a visitor looks at it: with
  // the element centred on screen, or, near the bottom of the page, as far
  // as the page scrolls. The stops can't say what that is: Design Museum
  // Danmark's parallax eases towards where the scroll puts it for a second
  // or more, so each stop caught it on the way, and a reveal that plays
  // once as it comes into view (Squarespace's clip on
  // boulderlanddesign.com's service images) was caught part-way. So go
  // there and read it once it holds still: an eased parallax has arrived, a
  // reveal has finished. Elements whose resting places are close share a
  // visit. Sideways movement is held only once the scroll is shown to drive
  // it (see below), since it is usually a carousel or marquee rather than
  // parallax. Elements on the first screen are
  // already held at scroll 0; the inside of an SVG (Lottie runs on a clock)
  // and anything that floats over the page are left alone.
  async function holdScrollLinked() {
    const vh = window.innerHeight;
    const maxScroll = Math.max(0, scroller.scrollHeight - vh);
    const todo = [], sidewaysTodo = [];
    for (const [el, samples] of scrollLinked) {
      if (firstScreen.has(el) || !el.isConnected || samples.length < 3) continue;
      if (el.closest('svg') || pinnedToScreen(el) || el.closest('[data-cleanshot-filmed]')) continue;
      const sideways = new Set(samples.map(([, v]) => Math.round(matrixOf(v[0]).m41))).size > 1;
      const sidewaysT = new Set(samples.map(([, v]) => translateX(v[1]))).size > 1;
      const values = (k) => new Set(samples.map(([, v]) => v[k])).size;
      const changing = (k) => values(k) >= 3;
      const props = HOLD.map((_, k) => k).filter((k) => changing(k) &&
        !(k === 0 && sideways) && !(k === 1 && sidewaysT));
      // Seen at only two values: a reveal that played once, or a scroll
      // effect the page updates a moment after each scroll, which the
      // pre-scroll's short stops caught late (r-o.com's footer scene of
      // parallax layers and a crane changed only at the last stop). One that
      // changed between two stops it was on screen at both times is put to
      // the test below with the sideways ones.
      const whileShown = (k) => samples.some(([, v, on], i) => i > 0 && on && samples[i - 1][2] && v[k] !== samples[i - 1][1][k]);
      const side = HOLD.map((_, k) => k).filter((k) => !props.includes(k) &&
        ((changing(k) && (k === 0 ? sideways : sidewaysT)) || (values(k) === 2 && whileShown(k))));
      if (!props.length && !side.length) continue;
      // (Its layout height too: its own transform can scale what's drawn.)
      const h = el instanceof HTMLElement ? el.offsetHeight : el.getBoundingClientRect().height;
      const rest = Math.min(maxScroll, Math.max(0, layoutTop(el) + h / 2 - vh / 2));
      if (props.length) todo.push({ el, props, rest });
      if (side.length) sidewaysTodo.push({ el, props: side, rest });
    }
    scrollLinked = new Map();
    const NEAR = 60, VISITS = 40, WAIT_MS = 2500;
    // Go to y and read the group's properties once they hold still.
    const settled = async (y, group) => {
      times.linkedVisits = (times.linkedVisits || 0) + 1;
      scroller.scrollTo(0, y);
      await raf();
      await raf();
      const read = () => group.map(({ el, props }) => {
        const v = holdValues(getComputedStyle(el));
        return props.map((k) => v[k]);
      });
      let last = read();
      for (let t = 0; t < WAIT_MS; t += 100) {
        await sleep(100);
        const now = read();
        const still = now.every((vals, g) => vals.every((v, j) => steady(v, last[g][j])));
        last = now;
        if (still && t >= 100) break;
      }
      return last;
    };
    const groups = (list) => {
      list.sort((a, b) => a.rest - b.rest);
      const out = [];
      for (let i = 0; i < list.length;) {
        const group = [];
        while (i < list.length && list[i].rest - list[group.length ? i - group.length : i].rest <= NEAR) group.push(list[i++]);
        out.push({ group, at: group[0].rest + (group[group.length - 1].rest - group[0].rest) / 2 });
      }
      return out;
    };
    const t0 = performance.now();
    let visits = 0;
    for (const { group, at } of groups(todo)) {
      if (visits++ >= VISITS || performance.now() - t0 >= 15000) break;
      const last = await settled(at, group);
      group.forEach(({ el, props }, g) => props.forEach((k, j) => hold(el, k, last[g][j])));
    }
    // Sideways movement is usually a carousel or a marquee, which runs on
    // the clock. But a scroll effect can slide sideways too
    // (www.pissetzkylaw.com's Divi column slides in 98px as the page
    // scrolls to it, and two tiles caught its photo at two offsets). Told
    // apart by asking the scroll: the same value at its resting place each
    // time it is visited, and another a third of a screen further, is the
    // scroll's doing; a clock's motion doesn't come back, and a reveal that
    // has played stays where it is. Held then.
    const T1 = performance.now();
    for (const { group, at } of groups(sidewaysTodo)) {
      if (visits >= VISITS || performance.now() - t0 >= 15000 || performance.now() - T1 >= 6000) break;
      visits += 3;
      const a = await settled(at, group);
      const b = await settled(at + (at + vh / 3 <= maxScroll ? vh / 3 : -vh / 3), group);
      const a2 = await settled(at, group);
      group.forEach(({ el, props }, g) => props.forEach((k, j) => {
        if (steady(a[g][j], a2[g][j]) && !steady(a[g][j], b[g][j])) hold(el, k, a2[g][j]);
      }));
    }
    if (!todo.length && !sidewaysTodo.length) return;
    // Back at the top, the first screen's own eased parallax takes a moment
    // to return to where it was recorded, which the first tile shows live.
    scroller.scrollTo(0, 0);
    const first = [...firstScreen].filter(([el]) => el.isConnected);
    const off = () => first.filter(([el, v]) => holdValues(getComputedStyle(el)).some((x, k) => !steady(x, v[k]))).length;
    for (let t = 0; t < 1500 && off(); t += 50) await sleep(50);
  }

  // A veil: a big flat sheet of colour with nothing in it, laid over part
  // of the page, that the page fades IN as that part scrolls away (a white
  // wash over a hero as the visitor leaves it, a dimming over the section
  // going out). Its most visible value hides what a visitor reads there,
  // so it isn't a fade to hold at that value: it is left to the page,
  // which has it clear whenever the part under it is in view.
  function isVeil(el) {
    const r = el.getBoundingClientRect();
    if (r.width * r.height < document.documentElement.clientWidth * window.innerHeight * 0.3) return false;
    if (el.textContent.trim() || el.querySelector('img, picture, video, canvas, svg, iframe')) return false;
    const cs = getComputedStyle(el);
    if (/url\(/.test(cs.backgroundImage)) return false;
    return cs.backgroundImage !== 'none' || !/rgba\([^)]*,\s*0\)|transparent/.test(cs.backgroundColor);
  }

  // Hold each scroll-linked fade at the most visible value it reached, which
  // is how a visitor sees it once it's comfortably in view. Only page
  // content: not anything that floats over the page, and not the inside of
  // an SVG (Lottie animates its layers' opacity on a clock). Layers stacked
  // in the same place (a crossfading slideshow, tab panels) only ever show
  // one at a time, so they're left to the page as well.
  function holdFades() {
    const list = [];
    for (const [el, f] of fades) {
      if (!f.linked || f.floats || f.max - f.min < 0.05 || !el.isConnected) continue;
      if (!(el instanceof HTMLElement) || el.closest('svg') || pinnedToScreen(el) || isVeil(el)) continue;
      list.push({ el, max: f.max, tf: f.tf, r: el.getBoundingClientRect() });
    }
    fades = new Map();
    const area = (r) => Math.max(0, r.width) * Math.max(0, r.height);
    const stacked = (a, b) => {
      if (a.el.contains(b.el) || b.el.contains(a.el)) return false;
      const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      return w > 0 && h > 0 && w * h > 0.5 * Math.min(area(a.r), area(b.r));
    };
    held = list.filter((a) => !list.some((b) => b !== a && stacked(a, b)))
      .map(({ el, max, tf }) => ({ el, max, tf }));
  }

  // An entrance the pre-scroll missed, seen between tiles: something near
  // the screen that was fainter at an earlier tile and is more visible now
  // has been revealed by the capture's scroll (www.clunegc.com's AOS
  // `fade-up` button, which the pre-scroll's quick stops sometimes never
  // saw change). It is held as the fades above are, from the next shot on:
  // the tile above, shot again because the two disagree, would show it as
  // not yet revealed (the page plays it again once it is scrolled back
  // below its trigger line), and the seam between the shots cut it.
  // Not what the page changes on its own clock, what floats over the page
  // or the inside of an SVG, and not a layer stacked on another held one
  // or on one that faded out meanwhile (a slideshow's or a tab set's next
  // panel coming up over the last).
  //
  // An entrance can grow instead of fading in: a part scaled down that the
  // page scales up to its own size through a transform transition when it
  // is reached (www.folk.app's section marks, an SVG's dot and fill that a
  // class switches on while the section crosses the middle of the screen).
  // The tile with the section lower down showed the mark empty, the next
  // one filled, and the seam cut it in half. Held the same way, at its
  // full size, inside an SVG too: a transition the page's stylesheet asks
  // for is not Lottie's clock, which writes each frame itself.
  let tileOps = new WeakMap();   // element -> {op, sc} as last seen near the screen at a tile
  const scaleOf = (cs) => {
    const m = /^matrix(3d)?\(([^)]*)\)/.exec(cs.transform);
    if (!m) return 1;
    const [a, b] = m[2].split(',').map(Number);
    return Math.hypot(a, b);
  };
  function noteEntrances() {
    const vh = window.innerHeight;
    const heldEls = new Set(held.map((h) => h.el));
    const fresh = [], gone = [];
    allElements().forEach((el) => {
      if (heldEls.has(el)) return;
      const html = el instanceof HTMLElement;
      if (!html && !(el instanceof SVGElement)) return;
      // (One scaled to nothing has no box of its own: where it will show
      // is its parent's.)
      let r = el.getBoundingClientRect();
      if (!(r.height > 0 && r.width > 0) && el.parentElement && /^matrix/.test(getComputedStyle(el).transform)) r = el.parentElement.getBoundingClientRect();
      if (!(r.height > 0 && r.width > 0 && r.bottom > -vh / 2 && r.top < vh * 1.5)) return;
      const cs = getComputedStyle(el);
      const op = Number(cs.opacity);
      const sc = scaleOf(cs);
      const was = tileOps.get(el);
      tileOps.set(el, { op, sc });
      if (html && was && op < was.op - 0.05) gone.push({ el, r });
      if (!was || restless.has(el)) return;
      if (was.sc <= 0.9 && sc >= 0.95 && sc <= 1.05 && op >= was.op - 0.05 && /\btransform\b/.test(cs.transitionProperty)) {
        if (!pinned.has(el) && !pinnedToScreen(el)) fresh.push({ el, max: op, tf: [cs.transform, cs.translate], sc, r, grew: true });
        return;
      }
      if (!html || op < was.op + 0.05 || el.closest('svg') || pinnedToScreen(el) || isVeil(el)) return;
      fresh.push({ el, max: op, tf: [cs.transform, cs.translate], r });
    });
    if (!fresh.length) return;
    const boxes = held.filter((h) => h.el.isConnected).map((h) => ({ el: h.el, r: h.el.getBoundingClientRect() })).concat(fresh, gone);
    const area = (r) => Math.max(0, r.width) * Math.max(0, r.height);
    const stacked = (a, b) => {
      if (a.el.contains(b.el) || b.el.contains(a.el)) return false;
      const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      return w > 0 && h > 0 && w * h > 0.5 * Math.min(area(a.r), area(b.r));
    };
    // (Parts that grow together, a dot over its fill, are one entrance, not
    // layers taking turns.)
    for (const a of fresh) {
      if (boxes.some((b) => b !== a && !(a.grew && b.grew) && stacked(a, b))) continue;
      held.push({ el: a.el, max: a.max, tf: a.tf, sc: a.sc });
    }
  }

  // Before each tile, let go of the holds and read where the page has each
  // fade now. One still below the most it has reached is held there; one at
  // or past it (a fade-in that has since finished, maybe beyond what the
  // pre-scroll caught mid-way) is left to the page, and raises the mark for
  // later tiles. Through the stylesheet, since the page's script keeps
  // writing inline opacity. Transitions are off while this happens: letting
  // go would otherwise start one, and the value read back would be where it
  // starts, the held one.
  // Its place is held with it: an entrance that moves as it fades
  // (newmanroofing.com's AOS `fade-right`, with `once: false`, starts again
  // whenever the element is below AOS's trigger line, the bottom 120px of
  // the screen) was otherwise held opaque at its starting place, 100px to
  // the side, and the tile below drew the rest of it where it belongs.
  function applyFades() {
    if (!held.length) return;
    held.forEach((h) => {
      h.el.setAttribute('data-cleanshot-probe', '');
      h.el.removeAttribute('data-cleanshot-fade');
      h.el.removeAttribute('data-cleanshot-fade-tf');
    });
    const css = held.map((h) => getComputedStyle(h.el));
    const now = css.map((cs) => Number(cs.opacity));
    held.forEach((h, k) => {
      // (One that grew in is held too where it is smaller again.)
      if (now[k] >= h.max - 0.01 && !(h.sc && scaleOf(css[k]) < h.sc - 0.05)) {
        h.max = Math.max(h.max, now[k]);
        h.tf = [css[k].transform, css[k].translate];
        return;
      }
      h.el.style.setProperty('--cleanshot-op', String(h.max));
      h.el.setAttribute('data-cleanshot-fade', '');
      if (h.tf && (h.tf[0] !== css[k].transform || h.tf[1] !== css[k].translate)) {
        h.el.style.setProperty('--cleanshot-tf', h.tf[0]);
        h.el.style.setProperty('--cleanshot-tr', h.tf[1]);
        h.el.setAttribute('data-cleanshot-fade-tf', '');
      }
    });
    held.forEach((h) => getComputedStyle(h.el).opacity);
    held.forEach((h) => h.el.removeAttribute('data-cleanshot-probe'));
  }

  // The blocks a page is stacked from, top to bottom: go down through
  // wrappers that hold most of the page, keeping what sits beside each one
  // (header, footer), and take the children of the last.
  function pageSections() {
    const vw = document.documentElement.clientWidth;
    const y = scroller.scrollTop;
    const H = pageHeight();
    const out = [];
    const wide = (el) => {
      const r = el.getBoundingClientRect();
      return r.height > 50 && r.width > vw * 0.5;
    };
    let box = document.body;
    for (let depth = 0; box && depth < 12; depth++) {
      const kids = Array.from(box.children).filter(wide);
      const big = kids.find((c) => c.getBoundingClientRect().height >= H * 0.6);
      if (!big) { out.push(...kids); break; }
      out.push(...kids.filter((c) => c !== big));
      box = big;
    }
    return out
      .map((el) => ({ el, top: el.getBoundingClientRect().top + y }))
      .sort((a, b) => a.top - b.top)
      .map((s) => s.el);
  }

  // Some pages (Design Museum Danmark) paint the whole screen with one fixed
  // layer and recolor it to match the section in view, switching the text
  // color with it. Hidden like any other fixed overlay, that leaves white
  // sections with white text. Visit each marked section once, note the
  // layer's color there and freeze the section's text colors, then turn the
  // layer into a page-tall backdrop striped with those colors.
  //
  // Others recolour the page itself, html or body (hitt.com turns black for
  // "The HITT Experience" and white again after it). A screen then has one
  // colour all over, so each tile paints the whole of its height in
  // whatever colour its scroll position chose, and the change lands at a
  // tile edge, cutting through a heading. The same visit-and-stripe fixes
  // it: each section gets the colour the page gives it while it's centered
  // on screen. Sections are the marked ones, or failing that the blocks the
  // page is built from.
  async function paintBackdrop() {
    const fixed = [...backdrops].find(([, colors]) => colors.size > 1)?.[0];
    const own = fixed ? null : [document.body, document.documentElement]
      .find((el) => el && pageColors.has(el) && pageColors.get(el).size > 1);
    const layer = fixed || own;
    backdrops = new Map();
    pageColors = new Map();
    if (!layer) return;
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const marked = Array.from(document.querySelectorAll(
      '[data-bg], [data-bg-color], [data-background], [data-background-color], [data-color]'
    )).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > vw * 0.5 && r.height < pageHeight() * 0.8;
    });
    let sections = marked.filter((el) => !marked.some((o) => o !== el && o.contains(el)));
    if (!sections.length && own) sections = pageSections();
    if (!sections.length) return;

    // The color may fade over a script tween, so read it once it holds still.
    const at = async (y) => {
      scroller.scrollTo(0, Math.max(0, y));
      let color = getComputedStyle(layer).backgroundColor;
      for (let i = 0; i < 20; i++) {
        await sleep(100);
        const next = getComputedStyle(layer).backgroundColor;
        if (next === color && i > 0) break;
        color = next;
      }
      return color;
    };
    const bands = [];
    for (const section of sections) {
      const r = section.getBoundingClientRect();
      const top = r.top + scroller.scrollTop;
      const color = await at(top + r.height / 2 - vh / 2);
      const els = [section, ...section.querySelectorAll('*')];
      const colors = els.map((el) => getComputedStyle(el).color);
      els.forEach((el, i) => {
        unwrapped.push({ el, style: el.getAttribute('style') });
        el.style.setProperty('color', colors[i], 'important');
      });
      bands.push({ top: bands.length ? Math.round(top) : 0, color });
    }
    scroller.scrollTo(0, 0);
    await sleep(150);

    const h = pageHeight();
    unwrapped.push({ el: layer, style: layer.getAttribute('style') });
    if (own) {
      // Body's background is painted across the whole page from the top of
      // html when html has none of its own, and from body's own box when it
      // does.
      const root = getComputedStyle(document.documentElement);
      const spread = layer === document.body && root.backgroundImage === 'none' &&
        /rgba\(.*,\s*0\)|transparent/.test(root.backgroundColor);
      const origin = spread ? 0 : Math.round(layer.getBoundingClientRect().top + scroller.scrollTop);
      const stops = bands.map((b, i) => `${b.color} ${Math.max(0, b.top - origin)}px ${(i + 1 < bands.length ? bands[i + 1].top : h) - origin}px`);
      layer.style.setProperty('background-color', bands[bands.length - 1].color, 'important');
      layer.style.setProperty('background-image', `linear-gradient(to bottom, ${stops.join(', ')})`, 'important');
      layer.style.setProperty('background-size', `100% ${h - origin}px`, 'important');
      layer.style.setProperty('background-repeat', 'no-repeat', 'important');
      layer.style.setProperty('background-position', '0 0', 'important');
      layer.style.setProperty('background-attachment', 'scroll', 'important');
      return;
    }
    const stops = bands.map((b, i) => `${b.color} ${b.top}px ${i + 1 < bands.length ? bands[i + 1].top : h}px`);
    layer.style.setProperty('position', 'absolute', 'important');
    layer.style.setProperty('inset', '0 0 auto 0', 'important');
    layer.style.setProperty('height', `${h}px`, 'important');
    layer.style.setProperty('transform', 'none', 'important');
    layer.style.setProperty('background-image', `linear-gradient(to bottom, ${stops.join(', ')})`, 'important');
  }

  // ScrollMagic pins (the Noguchi Museum's home slideshow) turn an element
  // `fixed` while the rest of the section scrolls past. Depending on the
  // window size it either repeats in every tile or gets hidden with the
  // overlays. ScrollMagic also slides it down the reserved space by padding
  // above it. Put it back at the top of that space and move all the padding
  // below, through the stylesheet so ScrollMagic's inline styles lose.
  function unpinScrollMagic() {
    document.querySelectorAll('.scrollmagic-pin-spacer').forEach((spacer) => {
      const cs = getComputedStyle(spacer);
      const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
      spacer.style.setProperty('--cleanshot-pad', `${pad}px`);
      spacer.setAttribute('data-cleanshot-spacer', '');
      if (spacer.firstElementChild) spacer.firstElementChild.setAttribute('data-cleanshot-unpin', '');
    });
  }

  // A full-screen layer fixed behind the page shows through wherever the
  // page's own flow leaves it bare, and a visitor sees it there, as it looks
  // with that part of the page on screen. Shown in the first tile and
  // hidden after, it leaves every such part below the first screen bare.
  //
  // Where it runs straight on from the first screen (www.maggioroofing.com's
  // `ul.cb-slideshow`, a fixed crossfading slideshow behind a hero 901px
  // tall in an 868px window), a visitor scrolling down sees the rest of it
  // through the rest of the hero, so it is laid over the page from the top
  // to where it stops showing through, and stays there for every tile.
  //
  // Further down, it is copied in: each stretch it shows through, split at
  // the page's sections, gets a copy of the layer as it looks with that
  // stretch in the middle of the screen, cut to the stretch. The way
  // settleFixedBackgrounds paints a `background-attachment: fixed` picture
  // with its section. That covers a photo seen through an empty stretch
  // between two sections (the Noguchi Museum's garden), and a layer that
  // changes with the scroll (www.tribe.ai draws its headline, then "We
  // embed. We build." over a section with nothing of its own, then orbits
  // behind its cards, all on one fixed canvas): each part of the page gets
  // what was drawn behind it. A stretch where the layer shows nothing (a
  // menu slid off screen, a canvas with nothing drawn there) gets nothing.
  //
  // Where it shows through is found at the stack under nine points across
  // every 16px row: it shows where nothing opaque in the page's flow (a
  // background colour, a picture, an image or video) lies over it, at three
  // points or more. Measured with the layer made hit-testable for the
  // while: a layer that lets clicks through (`pointer-events: none`, usual
  // for a decorative one) isn't in the stack otherwise.
  async function extendBackdrops() {
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const copied = [];
    for (const [el, role] of [...overlays]) {
      if (role !== 'backdrop' || !el.isConnected || !(el instanceof HTMLElement)) continue;
      const r0 = el.getBoundingClientRect();
      if (r0.width < vw * 0.9 || r0.height < vh * 0.9 || r0.top > 1) continue;
      // (With the rows looked at in the middle of the screen, clear of the
      // site's header; whatever else floats over the page is looked through.)
      scroller.scrollTo(0, vh / 2);
      await raf();
      const y0 = scroller.scrollTop;
      if (y0 < vh / 2 - 1) break;
      el.setAttribute('data-cleanshot-hit', '');
      let through = [];
      const shows = (pageY) => {
        const over = showsAt(el, pageY - y0, 1);
        if (over) through = over;
        return !!over;
      };
      const limit = Math.round(y0 + vh - 1);
      let end = vh;
      while (end < limit && shows(end)) end += 2;
      el.removeAttribute('data-cleanshot-hit');
      // The last rows can show only in a corner narrower than the points
      // are apart (a hero cut by a diagonal): up to the bottom of the box
      // it shows through, when that is just below.
      for (const e of through) {
        const b = Math.ceil(e.getBoundingClientRect().bottom + y0);
        if (e !== document.body && b > end && b <= end + 24 && b < limit) end = b;
      }
      scroller.scrollTo(0, 0);
      await raf();
      // Still showing a screen and a half down, it is behind the rest of the
      // page too, not one section's: copied in from the first screen on.
      if (end >= limit) end = vh;
      if (end > vh + 2) {
        unwrapped.push({ el, style: el.getAttribute('style') });
        el.setAttribute('data-cleanshot-probe', '');
        el.style.setProperty('position', 'absolute', 'important');
        el.style.setProperty('inset', '0 0 auto 0', 'important');
        el.style.setProperty('width', '100%', 'important');
        el.style.setProperty('height', `${end}px`, 'important');
        el.style.setProperty('transform', 'none', 'important');
        const placed = el.getBoundingClientRect().top + scroller.scrollTop;
        if (Math.abs(placed) > 0.5) el.style.setProperty('top', `${-placed}px`, 'important');
        getComputedStyle(el).top;
        el.removeAttribute('data-cleanshot-probe');
        overlays.set(el, 'content');
        continue;
      }
      copied.push(el);
    }
    await copyLayersIn(copied);
    scroller.scrollTo(0, 0);
  }

  // (The root's background is painted under everything, and so is body's
  // when html has none and body's is painted for it.)
  function opaqueBox(e) {
    const rootBg = getComputedStyle(document.documentElement);
    const bodyLifted = rootBg.backgroundImage === 'none' && /rgba\(.*,\s*0\)|transparent/.test(rootBg.backgroundColor);
    if (e === document.documentElement || (e === document.body && bodyLifted)) return false;
    if (/^(IMG|VIDEO|CANVAS|IFRAME|PICTURE|OBJECT|EMBED)$/.test(e.tagName)) return true;
    const cs = getComputedStyle(e);
    if (cs.visibility === 'hidden' || Number(cs.opacity) < 0.5) return false;
    if (/url\(/.test(cs.backgroundImage)) return true;
    const a = cs.backgroundColor.match(/rgba?\(([^)]*)\)/);
    const parts = a ? a[1].split(/[,\s/]+/).filter(Boolean) : [];
    return parts.length >= 3 && (parts.length < 4 || Number(parts[3]) >= 0.95);
  }

  // Whether `layer` shows at `need` or more of nine points across the screen
  // row `y`, looking through whatever else is pinned to the screen. Returns
  // what lies over it at the last such point, or null.
  function showsAt(layer, y, need) {
    const vw = document.documentElement.clientWidth;
    let n = 0, last = null;
    for (let fx = 0.05; fx < 1; fx += 0.1125) {
      const over = [];
      for (const e of document.elementsFromPoint(vw * fx, y)) {
        if (e === layer || layer.contains(e)) { n++; last = over; break; }
        if (opaqueBox(e) && !pinnedToScreen(e)) break;
        over.push(e);
      }
      if (n >= need) return last;
    }
    return null;
  }

  // Copy each layer in below the first screen (see extendBackdrops). One
  // walk down the page finds, for all of them at once, the 16px rows each
  // shows through, and whether it shows anything at all on the way (a menu
  // parked off the screen, a canvas with nothing drawn: no copies).
  //
  // A stretch is split at the page's sections, a sliver under 100px going
  // with the piece above, and each piece gets one copy, as the layer looks
  // with the piece in the middle of the screen. A piece taller than the
  // screen shows the layer only behind its middle, as a section's fixed
  // picture does (settleFixedBackgrounds).
  //
  // Where a copy meets something opaque (the stretch ends at a section with
  // a background of its own) it ends sharp, a window onto the layer. Where
  // it runs out in open page (a piece taller than the screen, or one whose
  // neighbour showed nothing) it fades out over 64px rather than cutting
  // across what is drawn, and where it meets the next copy, drawn at
  // another scroll position, the two blend over those 64px.
  async function copyLayersIn(layers) {
    if (!layers.length) return;
    const vh = window.innerHeight;
    const H = pageHeight();
    const maxScroll = Math.max(0, H - vh);
    const ts = performance.now();
    const found = layers.map((layer) => ({ layer, runs: [], shows: false }));
    layers.forEach((l) => l.setAttribute('data-cleanshot-hit', ''));
    let y0 = -Infinity;
    for (let y = vh; y < H; y += 16) {
      if (y + 16 > y0 + vh) {
        scroller.scrollTo(0, Math.min(y, maxScroll));
        await raf();
        y0 = scroller.scrollTop;
        // (Only a layer with something on screen here is looked for
        // through the page, row by row.)
        for (const f of found) {
          f.here = layerShows(f.layer);
          if (f.here) f.shows = true;
        }
      }
      for (const f of found) {
        if (!f.here || !showsAt(f.layer, y - y0 + 8, 3)) continue;
        const run = f.runs[f.runs.length - 1];
        if (run && run.bottom === y) run.bottom = Math.min(H, y + 16);
        else f.runs.push({ top: y, bottom: Math.min(H, y + 16) });
      }
    }
    layers.forEach((l) => l.removeAttribute('data-cleanshot-hit'));
    spentOn('layerScan', ts);
    const y = scroller.scrollTop;
    const edges = [...new Set(pageSections().flatMap((sec) => {
      const r = sec.getBoundingClientRect();
      return [Math.round(r.top + y), Math.round(r.bottom + y)];
    }))].sort((a, b) => a - b);
    for (const { layer, runs, shows } of found) {
      if (!shows) continue;
      const pieces = [];
      for (const run of runs) {
        const cuts = [run.top, ...edges.filter((e) => e > run.top && e < run.bottom), run.bottom];
        for (let i = 1; i < cuts.length; i++) {
          const last = pieces[pieces.length - 1];
          if (last && last.bottom === cuts[i - 1] && cuts[i] - cuts[i - 1] < 100) last.bottom = cuts[i];
          else pieces.push({ top: cuts[i - 1], bottom: cuts[i], opaqueAbove: i === 1, opaqueBelow: false });
        }
        pieces[pieces.length - 1].opaqueBelow = true;
      }
      // The first screen shows the layer itself, down to where the copies
      // start.
      if (pieces.length && pieces[0].top === vh) pieces[0].opaqueAbove = true;
      const copies = [];
      for (const piece of pieces) {
        if (piece.bottom - piece.top < 100) continue;
        times.layerPieces = (times.layerPieces || 0) + 1;
        const tw = performance.now();
        const at = Math.max(0, Math.min(maxScroll, (piece.top + piece.bottom) / 2 - vh / 2));
        scroller.scrollTo(0, at);
        await raf();
        await raf();
        await sleep(150);
        await sceneSettles(layer);
        spentOn('layerSettle', tw);
        if (!layerShows(layer)) continue;
        const node = layer.cloneNode(true);
        await copyCanvases(layer, node);
        const cs = getComputedStyle(layer);
        const r = layer.getBoundingClientRect();
        const shown = { top: Math.max(piece.top, at + r.top), bottom: Math.min(piece.bottom, at + r.bottom) };
        copies.push({ piece, node, at, shown, look: { transform: cs.transform, translate: cs.translate, opacity: cs.opacity } });
      }
      // (Two copies that meet blend into each other over the fade, each run
      // on half of it past where they meet.)
      const fade = 64;
      let after = layer;
      copies.forEach((c, i) => {
        const meets = (o) => !!o && Math.abs(o) < 1;
        const above = meets(copies[i - 1] && copies[i - 1].shown.bottom - c.shown.top);
        const below = meets(copies[i + 1] && copies[i + 1].shown.top - c.shown.bottom);
        const sharpTop = c.shown.top === c.piece.top && c.piece.opaqueAbove;
        const sharpBottom = c.shown.bottom === c.piece.bottom && c.piece.opaqueBelow;
        const shown = { top: c.shown.top - (above ? fade / 2 : 0), bottom: c.shown.bottom + (below ? fade / 2 : 0) };
        after = placeCopy(layer, { ...c, shown }, sharpTop, sharpBottom, fade, after);
      });
    }
    scroller.scrollTo(0, 0);
    await sleep(150);
  }

  // Put a copy of a fixed layer into the page where it sat on screen with
  // the page scrolled to `at`, showing only the rows `shown`, each end sharp
  // or faded.
  function placeCopy(layer, { node, at, shown, look }, sharpTop, sharpBottom, fade, after) {
    const r = layer.getBoundingClientRect();
    const sy = scroller.scrollTop;
    const top = at + r.top;
    const clipTop = Math.max(0, shown.top - top), clipBottom = Math.max(0, top + r.height - shown.bottom);
    const a = clipTop + (sharpTop ? 0 : fade), b = r.height - clipBottom - (sharpBottom ? 0 : fade);
    times.layerCopies = (times.layerCopies || 0) + 1;
    node.setAttribute('data-cleanshot-clone', '');
    node.setAttribute('aria-hidden', 'true');
    for (const [p, v] of [['position', 'absolute'], ['inset', 'auto'], ['top', '0px'], ['left', '0px'],
      ['width', `${r.width}px`], ['height', `${r.height}px`], ['margin', '0'], ['transform', look.transform],
      ['translate', look.translate], ['opacity', look.opacity], ['pointer-events', 'none'],
      ['clip-path', `inset(${clipTop}px 0 ${clipBottom}px 0)`],
      ['mask-image', `linear-gradient(to bottom, transparent ${clipTop}px, #000 ${a}px, #000 ${b}px, transparent ${r.height - clipBottom}px)`]]) {
      node.style.setProperty(p, v, 'important');
    }
    layer.parentNode.insertBefore(node, after.nextSibling);
    const placed = node.getBoundingClientRect();
    node.style.setProperty('top', `${top - (placed.top + sy)}px`, 'important');
    node.style.setProperty('left', `${r.left - placed.left}px`, 'important');
    holdCopyStyles(node);
    return node;
  }

  // A canvas the page draws on as it scrolls redraws over a few frames as
  // it eases to the new place. Wait until its picture stops changing, or
  // has kept changing about as much for 600ms (a drawing that moves on its
  // own never holds still; a transition still under way changes less and
  // less, or stops), up to 1.5s.
  async function sceneSettles(layer) {
    const canvases = [layer, ...layer.querySelectorAll('canvas')].filter((c) => c.tagName === 'CANVAS');
    if (!canvases.length) return;
    let prev = canvasSample(canvases);
    let was = Infinity, steady = 0;
    for (let t = 0; prev && t < 1500; t += 100) {
      await sleep(100);
      const next = canvasSample(canvases);
      if (!next) return;
      let d = 0;
      for (let i = 0; i < next.length; i++) d += Math.abs(next[i] - prev[i]);
      d /= next.length;
      prev = next;
      if (d < 1) return;
      steady = d >= was * 0.8 ? steady + 100 : 0;
      if (steady >= 600) return;
      was = d;
    }
  }

  // Each canvas shrunk to 24x16, RGBA, end to end; null when one can't be
  // read (drawn from another site).
  function canvasSample(canvases) {
    const probe = document.createElement('canvas');
    probe.width = 24;
    probe.height = 16;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    const out = [];
    try {
      for (const c of canvases) {
        ctx.clearRect(0, 0, 24, 16);
        if (c.width && c.height) ctx.drawImage(c, 0, 0, 24, 16);
        out.push(...ctx.getImageData(0, 0, 24, 16).data);
      }
    } catch (_) {
      return null;
    }
    return out;
  }

  // Whether a layer shows anything on screen now: some part of it, not
  // hidden or faded out, that paints (text, a picture, a background, a
  // canvas with something drawn on it). Not counting what floats over the
  // page inside it: a layer that only holds popups (nuu.no's Angular
  // overlay container, a modal and its dimming) shows nothing of its own.
  function layerShows(layer) {
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const seen = (e) => !e.checkVisibility || e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    if (!seen(layer)) return false;
    const floats = (e) => {
      for (let a = e; a && a !== layer; a = a.parentElement) {
        if (a.matches(DIALOG) || overlays.get(a) === 'extra' || a.hasAttribute('data-cleanshot-hide')) return true;
      }
      return false;
    };
    for (const e of [layer, ...layer.querySelectorAll('*')]) {
      const r = e.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || r.right <= 0 || r.left >= vw || r.bottom <= 0 || r.top >= vh || !seen(e) || floats(e)) continue;
      if (e.tagName === 'CANVAS') {
        const px = canvasSample([e]);
        if (!px || px.some((v, i) => i % 4 === 3 && v > 0)) return true;
        continue;
      }
      if (/^(IMG|VIDEO|svg|PICTURE|IFRAME)$/.test(e.tagName)) return true;
      if (Array.from(e.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim())) return true;
      const cs = getComputedStyle(e);
      if (cs.backgroundImage !== 'none' || !/rgba\([^)]*,\s*0\)|transparent/.test(cs.backgroundColor)) return true;
    }
    return false;
  }

  // A copy of an element shows its canvases blank: their pictures aren't
  // part of the DOM. Draw each into its copy. (A WebGL canvas keeps its
  // picture only through the frame that drew it, so this runs in a frame
  // callback, after the page's own.)
  function copyCanvases(from, to) {
    const all = (e) => [e, ...e.querySelectorAll('canvas')].filter((c) => c.tagName === 'CANVAS');
    const src = all(from), dst = all(to);
    if (!src.length) return Promise.resolve();
    return new Promise((resolve) => requestAnimationFrame(() => {
      src.forEach((c, i) => {
        const d = dst[i];
        if (!d || !c.width || !c.height) return;
        d.width = c.width;
        d.height = c.height;
        try { d.getContext('2d').drawImage(c, 0, 0); } catch (_) {}
        // (A picture of one moment, not a canvas the page draws: nothing
        // for the worker to shoot around.)
        d.setAttribute('data-cleanshot-still', '');
      });
      resolve();
    }));
  }

  // The page's script can find a copy too and restyle it as it goes
  // (agcsf.com's slides every row of photos it can find, every frame), so
  // the copy's inline styles, as they stand, are held through the
  // stylesheet, where the script's inline writes lose. With `looks` (each
  // part's opacity and visibility, in document order) the parts keep how
  // they looked too: a script that swaps pictures by inline opacity.
  function holdCopyStyles(node, looks) {
    const parts = Array.from(node.querySelectorAll('*'));
    // (With `looks`, every part that has a look to keep or a style of its
    // own; a look left out (null) is one that never changes.)
    const list = looks ? [node, ...parts.filter((c, k) => looks[k] || c.hasAttribute('style'))] : [node, ...node.querySelectorAll('[style]')];
    const place = looks ? new Map(parts.map((c, k) => [c, k])) : null;
    const rules = list.map((c) => {
      const id = String(clones.length);
      clones.push(c);
      c.setAttribute('data-cleanshot-cid', id);
      const props = Array.from(c.style);
      let decl = props.map((p) => `${p}: ${c.style.getPropertyValue(p)} !important;`).join(' ');
      const look = looks && c !== node ? looks[place.get(c)] : null;
      if (look) {
        if (!props.includes('opacity')) decl += ` opacity: ${look[0]} !important;`;
        if (!props.includes('visibility')) decl += ` visibility: ${look[1]} !important;`;
        if (look[2] && !props.includes('display')) decl += ` display: ${look[2]} !important;`;
      }
      return `[data-cleanshot-cid="${id}"] { ${decl} }`;
    });
    styleEl.textContent += `\n${rules.join('\n')}`;
  }

  // Scroll through the whole page (top→bottom) once to trigger
  // IntersectionObserver reveals and lazy-loading before real capture.
  //
  // A page that recolours itself can take 100ms or more to react to a
  // scroll (hitt.com does), longer than each stop lasts. The injected style
  // gives every change a 1ms transition, so a change to the page's own
  // background announces itself with a transitionend whenever it comes.
  async function preScroll() {
    const vh = window.innerHeight;
    const h = Math.min(pageHeight(), MAX_PAGE_HEIGHT);
    const own = [document.documentElement, document.body].filter(Boolean);
    own.forEach((el) => { if (!pageColors.has(el)) pageColors.set(el, new Set()); });
    const recoloured = (e) => {
      if (own.includes(e.target) && /background/.test(e.propertyName)) {
        pageColors.get(e.target).add(getComputedStyle(e.target).backgroundColor);
      }
    };
    document.addEventListener('transitionend', recoloured, true);
    // Each stop lasts until the images it brought on screen have loaded, up
    // to a limit: a lazy loader that swapped in a source has then done its
    // part, and the later tiles find the images ready.
    for (let y = 0; y < h; y += vh) {
      scroller.scrollTo(0, y);
      await sleep(60);
      // And two frames, however long they take: on a busy machine none may
      // come in that time, and a page that reveals its sections from a
      // frame loop (Webflow's) then never learns this stop happened. Its
      // loop isn't seen fading anything in, isn't let answer the tiles'
      // scrolls later, and the sections stay hidden: www.dentiq.dental
      // lost two of them, blank, whenever the machine was loaded.
      await raf();
      await raf();
      let t = performance.now();
      await waitForVisibleImages(PRESCROLL_IMAGES_MS);
      spentOn('preScrollImages', t);
      t = performance.now();
      sampleScrollEffects();
      spentOn('preScrollSample', t);
      times.preScrollStops = (times.preScrollStops || 0) + 1;
    }
    // One extra stop at the very bottom, looked at twice: fades started by
    // the last few stops are still running when the first look comes. The
    // first look counts for placement too when the page ends short of a
    // whole stop: a footer scene on screen at only two stops before it
    // (r-o.com's layered parallax) was otherwise seen in too few places
    // to be held, now and then.
    scroller.scrollTo(0, h);
    await sleep(120);
    sampleScrollEffects(Math.abs(scroller.scrollTop - stops[stops.length - 1]) < 1);
    await sleep(300);
    sampleScrollEffects(true);
    scroller.scrollTo(0, 0);
    await sleep(200);
    document.removeEventListener('transitionend', recoloured, true);
  }

  // How tall an element looks on screen. Some sticky headers (the Field
  // Museum's) are a zero-height box whose contents spill out of it, so
  // their own height says nothing.
  function shownHeight(el) {
    return Math.max(el.getBoundingClientRect().height, el.scrollHeight);
  }

  // At scroll position 0, identify sticky elements that behave like a top
  // navigation bar: anchored in the header zone and spanning most of the
  // page width. These repeat at every tile top and should be hidden after
  // tile 0. Pinned scroll-storytelling sections are also `sticky` but start
  // below the fold, so they fail this test and are left intact (hiding them
  // would punch blank voids into the capture).
  function findStickyHeaders() {
    const vw = document.documentElement.clientWidth;
    const HEADER_ZONE = 150; // px from top
    document.querySelectorAll('body *').forEach((el) => {
      if (getComputedStyle(el).position !== 'sticky') return;
      const r = el.getBoundingClientRect();
      if (r.top < HEADER_ZONE && r.width > vw * 0.5 && shownHeight(el) > 0) {
        stickyHeaders.add(el);
      }
    });
  }

  // Every element on the page, including ones inside shadow roots, where
  // chat widgets (LeadConnector, Intercom and the like) usually live. Many
  // widgets close their shadow root so page scripts can't reach in; an
  // extension can still open it. Only HTML elements can host one, and the
  // call throws on anything else (SVG).
  const shadowOf = chrome.dom && chrome.dom.openOrClosedShadowRoot
    ? (el) => {
      if (!(el instanceof HTMLElement)) return null;
      try { return chrome.dom.openOrClosedShadowRoot(el); } catch (_) { return el.shadowRoot; }
    }
    : (el) => el.shadowRoot;

  //
  // The walk is costly on a big page (www.britishmuseum.org's 45,000
  // elements: 110 ms, nearly all of it asking each one for a closed shadow
  // root), and a tile asked for it seven times. So only an element that may
  // host a shadow root is asked (a custom element, or one of the tags the
  // DOM lets attachShadow use), and the list is kept until an element is
  // added or removed anywhere it covers (the page and every shadow root
  // found). It is walked afresh at the start of every tile all the same, to
  // find a shadow root attached since to an element already in the page (a
  // custom element whose definition loaded late).
  //
  // The body isn't the whole page: a script can mount its box on <html>
  // itself, beside the body (Transcend's consent manager on www.clay.com: a
  // zero-size fixed host after </body>, its "We use cookies" box inside a
  // closed shadow root, was never met by a walk of the body and was stamped
  // into every tile). So whatever <html> holds besides the head and the
  // body is walked too, and watched for.
  const SHADOW_HOSTS = /^(ARTICLE|ASIDE|BLOCKQUOTE|BODY|DIV|FOOTER|H[1-6]|HEADER|MAIN|NAV|P|SECTION|SPAN)$|-/;
  let walked = null;
  const walkWatch = new MutationObserver(() => { walked = null; });
  function allElements() {
    if (walked && !walkWatch.takeRecords().length) return walked;
    walkWatch.disconnect();
    const out = [];
    const visit = (el) => {
      out.push(el);
      const shadow = SHADOW_HOSTS.test(el.tagName) ? shadowOf(el) : null;
      if (shadow) walk(shadow);
    };
    const walk = (root) => {
      walkWatch.observe(root, { childList: true, subtree: true });
      root.querySelectorAll('*').forEach(visit);
    };
    if (document.body) walk(document.body);
    const html = document.documentElement;
    walkWatch.observe(html, { childList: true });
    for (const el of html.children) {
      if (el === document.body || el === document.head || /^(HEAD|BODY|SCRIPT|STYLE|LINK|META|NOSCRIPT|TEMPLATE)$/.test(el.tagName)) continue;
      visit(el);
      walk(el);
    }
    walked = out;
    return out;
  }

  // Where a fixed element shows on screen. A wrapper with no size of its own
  // (a zero-height header, a widget root whose bubble is positioned inside
  // it) is measured by what it holds.
  function screenBox(el) {
    const r = el.getBoundingClientRect();
    if (r.width >= 2 && r.height >= 2) return r;
    let box = null;
    const inner = el.querySelectorAll('*');
    for (let i = 0; i < inner.length && i < 300; i++) {
      const c = inner[i].getBoundingClientRect();
      if (c.width < 2 || c.height < 2) continue;
      box = box
        ? { left: Math.min(box.left, c.left), top: Math.min(box.top, c.top), right: Math.max(box.right, c.right), bottom: Math.max(box.bottom, c.bottom) }
        : { left: c.left, top: c.top, right: c.right, bottom: c.bottom };
    }
    return box && { ...box, width: box.right - box.left, height: box.bottom - box.top };
  }

  const DIALOG = 'dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]';
  const NAV = 'nav, header, [role="navigation"], [role="banner"]';
  const CLICKABLE = 'a[href], button, input, select, textarea, iframe, [role="button"], [role="link"], [onclick], [tabindex]:not([tabindex="-1"])';

  const shows = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && Number(cs.opacity) > 0;
  };

  // A full-screen layer that sits over the page rather than behind it: an
  // open dialog, or a dimming scrim (a see-through colour with no picture in
  // it). A page's own full-screen background or hero (a recoloured layer, a
  // garden photo, a fixed video with a tint over it) holds a picture or is
  // opaque, and isn't one.
  function isScrimOrDialog(el) {
    if (el.matches(DIALOG) || [...el.querySelectorAll(DIALOG)].some(shows)) return true;
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    // Only a picture that fills most of the screen makes the layer a
    // background. A popup's card can hold pictures of its own (Lindsey
    // Brothers' Elementor event flyer, which has no dialog role).
    const fills = (m) => {
      const r = m.getBoundingClientRect();
      return r.width * r.height >= vw * vh * 0.5;
    };
    if ([...el.querySelectorAll('img, picture, video, canvas, iframe, svg image')].some(fills)) return false;
    const layers = [el, ...Array.from(el.children)].filter((c) => {
      const r = c.getBoundingClientRect();
      return r.width >= vw * 0.9 && r.height >= vh * 0.9;
    });
    // A gradient is still a scrim (New Christendom Press tints with one); a
    // background picture isn't.
    const seeThrough = (color) => {
      const a = color.match(/rgba\([^)]*,\s*([\d.]+)\)/);
      return !!a && Number(a[1]) > 0 && Number(a[1]) < 1;
    };
    return layers.some((c) => {
      const cs = getComputedStyle(c);
      if (/url\(/.test(cs.backgroundImage)) return false;
      if (cs.backdropFilter && cs.backdropFilter !== 'none') return true;
      const stops = cs.backgroundImage.match(/rgba?\([^)]*\)/g) || [];
      return seeThrough(cs.backgroundColor) || (stops.length > 0 && stops.every(seeThrough));
    });
  }

  // The one rule for things that stay put while the page scrolls, decided
  // at scroll 0 and applied before every tile:
  // - 'nav': the site's own header, kept in the first tile and hidden after
  //   (it would repeat at every tile top otherwise). Anchored to the top of
  //   the screen and either wide and not too tall, or holding the site's
  //   navigation (a nav or header, several links, or a short logo or menu
  //   button in the corner).
  // - 'backdrop': part of the first screen's design that stays put while
  //   the page scrolls over it: a full-screen background or hero layer, or
  //   a big fixed panel low in the stacking order. Like the header, it
  //   shows in the first tile only.
  // - 'extra': everything else floats over the page and isn't part of it:
  //   cookie banners and consent boxes, newsletter and promo popups and their
  //   dimming, chat bubbles, accessibility widgets, call buttons, back-to-top
  //   buttons. Anything that is a dialog counts here too, wherever it sits.
  //   Hidden for the whole capture, the first tile included.
  function overlayRole(el) {
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    let r = screenBox(el);
    if (el.matches(DIALOG)) return 'extra';
    let held = null;
    if (r.width >= vw * 0.9 && r.height >= vh * 0.9) {
      if (isScrimOrDialog(el)) return 'extra';
      held = heldFloats(el);
      if (!held) return 'backdrop';
      r = held;
    }
    if (r.top <= 150) {
      const h = held ? r.height : Math.max(r.height, el.scrollHeight);
      if (r.width >= vw * 0.5 && h < vh * 0.6) return 'nav';
      if (el.matches(NAV) || el.querySelector(NAV) || el.querySelectorAll('a[href]').length >= 3) return 'nav';
      if (h < 150 && el.querySelector('a[href], button, img, svg')) return 'nav';
    }
    // A big panel that isn't a dialog and sits low in the stacking order is
    // first-screen content the page scrolls over (a fixed hero title or
    // promo). Cookie boxes, chat windows and popups that big are stacked
    // far above everything else.
    if (r.width * r.height >= vw * vh * 0.2 && stackLevel(el) <= 10 && !isScrimOrDialog(el)) return 'backdrop';
    // A bar across the screen with nothing in it to press or type into
    // (www.tribe.ai's tagline and row of client logos, fixed to the bottom
    // of the window) is part of the first screen's design. Cookie and
    // consent boxes, popups, promo bars, chat and call buttons all have
    // something to press.
    if (r.width >= vw * 0.5 && !isScrimOrDialog(el) && !pressable(el)) return 'backdrop';
    return 'extra';
  }

  // Whether anything in an element can be pressed or typed into: a link, a
  // button, a field, or anything the page shows a pointer over (a "button"
  // made of a div with a click handler).
  function pressable(el) {
    if (el.matches(CLICKABLE) || el.querySelector(CLICKABLE)) return true;
    const all = [el, ...el.querySelectorAll('*')];
    for (let i = 0; i < all.length && i < 300; i++) {
      if (getComputedStyle(all[i]).cursor === 'pointer') return true;
    }
    return false;
  }

  // A full-screen layer stacked over the page that paints nothing itself,
  // only a few small things inside it: a widget's root spread over the
  // window so its launcher can be placed anywhere (www.bloomdentist.com's
  // chat, a transparent 1388x868 layer at z-index 10000 in a shadow root
  // with its "Chat with us" pill in the corner, was taken for a backdrop
  // and kept in the first tile). Returns the box of what it shows, to be
  // sorted by that, or null when the layer is a real backdrop.
  function heldFloats(el) {
    if (stackLevel(el) <= 10) return null;
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const bare = (e) => {
      const cs = getComputedStyle(e);
      return cs.backgroundImage === 'none' && (!cs.backdropFilter || cs.backdropFilter === 'none') &&
        /^(transparent|rgba\(.*,\s*0\))$/.test(cs.backgroundColor);
    };
    if (!bare(el)) return null;
    let box = null;
    const inner = el.querySelectorAll('*');
    for (let i = 0; i < inner.length && i < 300; i++) {
      const c = inner[i].getBoundingClientRect();
      if (c.width < 2 || c.height < 2) continue;
      if (c.right <= 0 || c.left >= vw || c.bottom <= 0 || c.top >= vh) continue;
      // A wrapper as big as the layer and as bare is more of the same.
      if (c.width >= vw * 0.9 && c.height >= vh * 0.9 && bare(inner[i])) continue;
      if (inner[i].checkVisibility && !inner[i].checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      box = box
        ? { left: Math.min(box.left, c.left), top: Math.min(box.top, c.top), right: Math.max(box.right, c.right), bottom: Math.max(box.bottom, c.bottom) }
        : { left: c.left, top: c.top, right: c.right, bottom: c.bottom };
    }
    if (!box) return null;
    box = { ...box, width: box.right - box.left, height: box.bottom - box.top };
    return box.width * box.height < vw * vh * 0.2 ? box : null;
  }

  // The z-index an element is painted at: its own, or the nearest
  // ancestor's that sets one.
  function stackLevel(el) {
    for (let a = el; a; a = a.parentElement) {
      const z = getComputedStyle(a).zIndex;
      if (z !== 'auto') return Number(z);
    }
    return 0;
  }

  // Something that turned `fixed` only after the page scrolled: a "sticky on
  // scroll" header, a chat bubble that slid in, a popup on a timer, or a
  // content section pinned while the rest scrolls past. Only the last is
  // part of the page: tall, wide and not a dialog or a scrim.
  // The header that turns fixed on scroll sat in the page's flow at the top
  // when the visitor arrived, where the first tile shows it: it is the
  // site's header, like one fixed from the start, kept in the first tile and
  // hidden after. Known by sitting at the top of the screen and holding the
  // site's navigation, so a promo bar that slides in up there stays extra.
  //
  // One the pre-scroll saw in the page's flow before it turned fixed (a
  // header or a column a script makes sticky: terrenlandscapes.com's
  // Elementor "Our Symphony of Services" column turns `position: fixed`
  // once scrolled to, and was hidden with the extras, its lower half lost)
  // is page content the page pins while it is read: 'flow', put back where
  // the page had it (see placeInFlow).
  function lateRole(el) {
    let r = screenBox(el);
    if (el.matches(DIALOG) || isScrimOrDialog(el)) return 'extra';
    const held = r.width >= document.documentElement.clientWidth * 0.9 && r.height >= window.innerHeight * 0.9 && heldFloats(el);
    if (held) r = held;
    const tall = r.height >= window.innerHeight * 0.6 && r.width >= document.documentElement.clientWidth * 0.5;
    // (A tall one narrower than the page that was in the page's flow first
    // is a column pinned beside what scrolls past it, not a section pinned
    // alone: spaceandcompany.com holds a picture two thirds of the page
    // wide in place, by a class that makes it fixed, while the cards
    // beside it scroll by. Left fixed it rode along in every tile, and the
    // tiles, matched against it, were placed 700px out and the capture
    // ended 2300px short.)
    if (tall && flowBoxes.get(el) && r.width < document.documentElement.clientWidth * 0.9) return 'flow';
    if (tall) return 'content';
    if (flowBoxes.get(el)) return 'flow';
    if (r.top <= 150 && r.top > -r.height && r.height < window.innerHeight * 0.6 &&
      (el.matches(NAV) || el.querySelector(NAV) || el.querySelectorAll('a[href]').length >= 3)) return 'nav';
    return 'extra';
  }

  // Sort every fixed element on screen that hasn't been sorted yet. At scroll
  // 0 that is the rule above; further down, only the late rule can apply.
  // Elements with nothing to show yet (a closed drawer, a popup not opened)
  // wait until they do.
  //
  // One parked wholly off the screen at scroll 0 (a closed drawer, a panel
  // slid out to the side, a bar waiting below the bottom edge) shows nothing
  // of itself, only what spills from it, a shadow or a glow
  // (www.richardscriminallaw.com's accessibility panel, a <nav> 580px off
  // the left edge, cast its shadow on the first screen). It isn't the
  // header a visitor sees there, so it is an extra. One big enough to be a
  // pinned section is left to be sorted when it shows.
  //
  // Sticky elements the page adds later are looked at too (see floatsLow):
  // a "back to top" box made sticky once the page has scrolled (www.louvre.fr
  // adds one at the end of its content) would otherwise ride along in every
  // tile.
  function sortOverlays(atTop) {
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    allElements().forEach((el) => {
      if (overlays.has(el)) return;
      const cs = getComputedStyle(el);
      if (cs.position === 'sticky') {
        if (!stickySeen.has(el)) {
          stickySeen.add(el);
          if (floatsLow(el, cs)) overlays.set(el, 'extra');
        }
        return;
      }
      if (cs.position !== 'fixed') return;
      const r = screenBox(el);
      if (!r || r.width <= 0 || r.height <= 0) return;
      if (atTop && (r.right <= 0 || r.left >= vw || r.bottom <= 0 || r.top >= vh)) {
        if (r.height >= vh * 0.6 && r.width >= vw * 0.5) return;
        overlays.set(el, 'extra');
        return;
      }
      overlays.set(el, atTop ? overlayRole(el) : lateRole(el));
      if (!atTop) lateSorted.add(el);
    });
  }

  // Popups usually lock the page while they're open: overflow hidden on html
  // or body, or the body pinned in place with a negative top. Hiding the
  // popup leaves the lock, so undo it for the capture; restore() puts it
  // back. The overflow lock is only touched while a popup is up, since some
  // pages lock the document for good and scroll an inner div instead.
  function unlockScroll() {
    const b = document.body;
    const h = document.documentElement;
    if (!b) return;
    const bs = getComputedStyle(b);
    if (bs.position === 'fixed' && (parseFloat(bs.top) < 0 || b.scrollHeight > window.innerHeight + 10)) {
      unwrapped.push({ el: b, style: b.getAttribute('style') });
      b.style.setProperty('position', 'static', 'important');
      b.style.setProperty('top', 'auto', 'important');
    }
    const popupUp = [...overlays].some(([el, role]) => role === 'extra' && el.isConnected &&
      getComputedStyle(el).display !== 'none' && (el.matches(DIALOG) || isScrimOrDialog(el)));
    if (!popupUp) return;
    for (const el of [h, b]) {
      if (!/hidden|clip/.test(getComputedStyle(el).overflowY)) continue;
      unwrapped.push({ el, style: el.getAttribute('style') });
      el.style.setProperty('overflow-y', 'visible', 'important');
    }
  }

  // Hide what shouldn't be in this tile: the floating extras always, and from
  // the second tile on also the header and backdrop seen at scroll 0, the
  // sticky top-navs, and late fixed elements other than pinned sections.
  // Runs before every tile, because some of these only appear partway
  // through (a popup on a timer, a header that turns fixed on scroll).
  // Hidden with opacity as well as visibility: a child can override its
  // parent's `visibility: hidden` (Elementor buttons do), but not opacity.
  //
  // The worker can ask for the first tile again (to reshoot it next to the
  // second when the two disagree), so at index 0 the header and the rest
  // that only later tiles hide are shown again.
  //
  // Hidden through the stylesheet as well, by an attribute: a widget that
  // writes its whole style attribute again (shiftelectricco.com's chat
  // bubble sets `style="bottom:0px;position:fixed;…"` a few seconds after it
  // mounts) wipes an inline hide, and the bubble came back in every later
  // tile. The inline one stays for a widget that sets visibility or opacity
  // inline with !important of its own. Each tile checks again that what it
  // hid is still hidden.
  function unhide(h) {
    h.el.removeAttribute('data-cleanshot-hide');
    // Only what the hide wrote: the page may have rewritten the style since.
    const ours = (p, v) => h.el.style.getPropertyPriority(p) === 'important' && h.el.style.getPropertyValue(p) === v;
    if (ours('visibility', 'hidden')) {
      if (h.prev) h.el.style.setProperty('visibility', h.prev);
      else h.el.style.removeProperty('visibility');
    }
    if (ours('opacity', '0')) {
      if (h.prevOpacity) h.el.style.setProperty('opacity', h.prevOpacity);
      else h.el.style.removeProperty('opacity');
    }
  }

  // Where the page has it fixed now, put it back where the pre-scroll saw
  // it in the page's flow, through the stylesheet (the page's script keeps
  // writing `position: fixed` inline). Where the page has it in flow
  // itself (at the top again, for a header), it is left alone. The script
  // usually leaves a spacer where it was, so it goes back over that, out of
  // the flow: put back in the flow it would take the space twice.
  //
  // A page rule that is more specific and !important wins over the
  // capture's (hermansplumbing.com's Divi header: `#main-header.et-fixed-header
  // { position: fixed !important }`), and the header stayed fixed at the
  // top of every tile, its edge showing below each overlap. Only an inline
  // !important beats that, so where the rule lost, the same declarations
  // are written inline too, and taken off again before the next look.
  // Taken off only where they are still what the capture wrote: a script
  // that writes the place inline itself (arnettcustomhomes.com's Divi
  // sticky row, `position: fixed !important` inline while stuck) clears
  // it again once the page scrolls back up, and the stuck values put back
  // over that kept the row fixed at the top with its spacer gone, the
  // page under it moved up by its height.
  const INFLOW_PROPS = ['position', 'top', 'left', 'right', 'bottom', 'width', 'margin'];
  const INFLOW_SET = { position: 'absolute', top: 'var(--cleanshot-top)', left: 'var(--cleanshot-left)', right: 'auto', bottom: 'auto', width: 'var(--cleanshot-width)', margin: '0' };
  let inflow = new Set();
  let inflowInline = new Map(); // element -> [[property, value, priority, as written]] as the page had them
  function dropInflowInline(el) {
    const prev = inflowInline.get(el);
    if (!prev) return;
    for (const [p, v, pr, ours] of prev) {
      if (el.style.getPropertyValue(p) !== ours || el.style.getPropertyPriority(p) !== 'important') continue;
      if (v) el.style.setProperty(p, v, pr);
      else el.style.removeProperty(p);
    }
    inflowInline.delete(el);
  }
  function placeInFlow(el) {
    // (Transitions off meanwhile, or the box read back is where a 1ms
    // transition from the old place starts.)
    const box = flowBoxes.get(el);
    el.setAttribute('data-cleanshot-probe', '');
    el.removeAttribute('data-cleanshot-inflow');
    dropInflowInline(el);
    // (Or parked somewhere else: a script that pins a column by making it
    // fixed often leaves it `absolute` at the foot of its container once
    // the page has scrolled past, and spaceandcompany.com's picture showed
    // a second time there.)
    const pos = box && el.isConnected ? getComputedStyle(el).position : '';
    const parked = pos === 'absolute' && Math.abs(el.getBoundingClientRect().top + scroller.scrollTop - box.top) > 4;
    if (pos === 'fixed' || parked) {
      el.style.setProperty('--cleanshot-top', '0px');
      el.style.setProperty('--cleanshot-left', '0px');
      el.style.setProperty('--cleanshot-width', `${box.width}px`);
      el.setAttribute('data-cleanshot-inflow', '');
      if (getComputedStyle(el).position !== 'absolute') {
        const prev = INFLOW_PROPS.map((p) => [p, el.style.getPropertyValue(p), el.style.getPropertyPriority(p)]);
        for (const p of INFLOW_PROPS) el.style.setProperty(p, INFLOW_SET[p], 'important');
        inflowInline.set(el, prev.map(([p, v, pr]) => [p, v, pr, el.style.getPropertyValue(p)]));
      }
      const r = el.getBoundingClientRect();
      el.style.setProperty('--cleanshot-top', `${box.top - (r.top + scroller.scrollTop)}px`);
      el.style.setProperty('--cleanshot-left', `${box.left - r.left}px`);
      getComputedStyle(el).top;
      inflow.add(el);
    }
    el.removeAttribute('data-cleanshot-probe');
  }

  function hideOverlays(index, keepBackdrops = false) {
    const vh = window.innerHeight;
    if (index === 0) {
      hiddenEls = hiddenEls.filter((h) => {
        if (!h.later) return true;
        unhide(h);
        return false;
      });
    }
    const hide = (el, later) => {
      const known = hiddenEls.find((h) => h.el === el);
      if (!known) {
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none') return;
      }
      // Where it sat on screen: the last tile showed it there, this one
      // won't, so the worker leaves that area out when it lines them up.
      // (One already hidden that the page showed again counts too.)
      const r = el.getBoundingClientRect();
      const showing = !known || (getComputedStyle(el).visibility !== 'hidden' && Number(getComputedStyle(el).opacity) > 0);
      if (showing && r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh) {
        covered.push({ top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) });
      }
      if (!known) hiddenEls.push({ el, later, prev: el.style.visibility, prevOpacity: el.style.opacity });
      el.setAttribute('data-cleanshot-hide', '');
      el.style.setProperty('visibility', 'hidden', 'important');
      el.style.setProperty('opacity', '0', 'important');
    };
    sortOverlays(index === 0);
    for (const [el, role] of overlays) {
      // (Filming, the page is shot as it shows itself: what it pins stays
      // pinned, and of what turned up fixed further down only a dialog or
      // a small thing to press is taken for a floating extra.)
      if (filming && (role === 'flow' || role === 'content' || role === 'backdrop')) continue;
      if (filming && role === 'extra' && lateSorted.has(el) && !filmExtra(el)) continue;
      if (role === 'flow') {
        const h = hiddenEls.find((x) => x.el === el);
        if (h) { unhide(h); hiddenEls = hiddenEls.filter((x) => x !== h); }
        placeInFlow(el);
        continue;
      }
      // Sorted because it was fixed, and back in the page's flow now: part
      // of the page here, whatever it was before (a header that turns fixed
      // only once the page scrolls, back at scroll 0 when the worker shoots
      // the first tile again: emcocooling.com and icaboston.org lost their
      // headers from the top of the capture that way).
      if (/^(static|relative)$/.test(getComputedStyle(el).position)) {
        const h = hiddenEls.find((x) => x.el === el);
        if (h) { unhide(h); hiddenEls = hiddenEls.filter((x) => x !== h); }
        continue;
      }
      if (role === 'extra') hide(el, false);
      // (For a shot of a pinned section's stage, a layer fixed behind the
      // page stays: it is part of what that stage shows.)
      else if (index > 0 && role !== 'content' && !(keepBackdrops && role === 'backdrop')) hide(el, true);
    }
    if (index > 0) stickyHeaders.forEach((el) => hide(el, true));
  }

  // Some sites (instant.ai) lock html and body to the window height and
  // scroll an inner div instead, so the document itself never moves. Let
  // that div and everything around it grow to full height, which hands the
  // scrolling back to the document.
  function unwrapInnerScroller() {
    if (scroller.scrollHeight > window.innerHeight + 10) return;
    let best = null;
    allElements().forEach((el) => {
      const cs = getComputedStyle(el);
      if (!/(auto|scroll)/.test(cs.overflowY)) return;
      if (el.scrollHeight <= el.clientHeight + 50) return;
      if (!best || el.scrollHeight > best.scrollHeight) best = el;
    });
    if (!best) return;
    for (let el = best; el; el = el.parentElement) {
      unwrapped.push({ el, style: el.getAttribute('style') });
      el.style.setProperty('height', 'auto', 'important');
      el.style.setProperty('max-height', 'none', 'important');
      el.style.setProperty('overflow', 'visible', 'important');
      // A fixed full-screen wrapper takes no space in the page, so the
      // document would stay one screen tall. Put it back in normal flow.
      if (getComputedStyle(el).position === 'fixed') {
        el.style.setProperty('position', 'relative', 'important');
        el.style.setProperty('inset', 'auto', 'important');
      }
    }
  }

  // Overlays that would otherwise repeat or float in the capture:
  // - sticky bar pinned to the bottom of the screen (instant.ai's partner
  //   logos) show once at the screen edge and again where they really sit,
  //   so put them back where they belong;
  // - a site's own fake scrollbar, a thin fixed strip at the edge, isn't
  //   part of the design;
  // - a parallax background (Squarespace "fixed" image sections) is a fixed
  //   element seen through a clipped section. Left fixed it would be hidden
  //   with the other overlays and leave a blank band, so pin it to the
  //   section it belongs to instead.
  // - Squarespace 7.0 parallax images (Brine, Bedford and kin) sit in one
  //   layer at the end of the page: each is `fixed` at its section's page
  //   coordinates and slid into view by script. Make them `absolute` at those
  //   same coordinates, through the stylesheet so the script's per-scroll
  //   inline transforms can't move them again.
  function clippedByAncestor(el) {
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (cs.clipPath !== 'none' || cs.clip !== 'auto') return a;
    }
    return null;
  }

  // A sticky element follows the reader down through its container, so it
  // lands in every tile it passes through, each time somewhere else: 17A's
  // "A decade of supporting public leaders", Whitney's Lichtenstein feature
  // beside the exhibitions list, CLC Roofing's left-column heading, folk's
  // section eyebrows. Each goes back to where the layout puts it, with its
  // sticky offset cancelled (left in place, `position: relative` would
  // shift it down by its `top`, onto the heading below). Measured at scroll
  // 0, two kinds stay as they are: the site's top nav, in the header zone
  // (hidden after the first tile with the other headers), and a pinned
  // section that fills the screen while the page scrolls a long way past it
  // (see filmPinnedSections), which back in flow would leave the rest of its
  // container blank.
  function inHeaderZone(el) {
    return el.getBoundingClientRect().top + scroller.scrollTop <= 150 || shownHeight(el) <= 0;
  }

  // A deck of cards: several sticky boxes in one container, one under the
  // other and as wide as each other, each sticking where the one before it
  // stuck, so that it slides up over it (www.clay.com's four feature cards,
  // 747px each in a container 2796px tall). The first card looks like a
  // section pinned for three screens, and was filmed as one: four copies of
  // it down the container, over the other three cards. But nothing in a
  // deck takes turns in one place: laid out in the page's flow, each card
  // already has a place of its own, where a visitor reads it before the
  // next one covers it. So a card of a deck is never filmed and always goes
  // back to its place in the flow, each one shown once.
  function inStickyDeck(el) {
    const p = el.parentElement;
    if (!p) return false;
    const r = el.getBoundingClientRect();
    return Array.from(p.children).some((s) => {
      if (s === el || !(s instanceof HTMLElement) || getComputedStyle(s).position !== 'sticky' || inHeaderZone(s)) return false;
      const q = s.getBoundingClientRect();
      const across = Math.min(r.right, q.right) - Math.max(r.left, q.left);
      return q.height >= 150 && across >= Math.max(r.width, q.width) * 0.8;
    });
  }

  function isPinnedSection(el) {
    const r = el.getBoundingClientRect();
    const h = shownHeight(el);
    const box = el.parentElement && el.parentElement.getBoundingClientRect();
    return r.width >= document.documentElement.clientWidth * 0.7 && h >= window.innerHeight * 0.6 &&
      !!box && box.height >= h * 1.5;
  }

  // A pinned section that changes as the page scrolls past it (agcsf.com's
  // project galleries: a full-screen frame stuck for four screens while a
  // script slides a row of photos sideways through it) shows a different
  // stage in every tile, cut at every seam. A visitor sees it as a run of
  // stages, so that is how it's shown: visit each stage, one screen of
  // scrolling apart, copy the section as it stands there, and stack the
  // copies down the space the page reserves for it, which they fill. The
  // section itself is hidden. One that looks the same at every stage is
  // left as it is.
  //
  // A smaller sticky panel can do the same beside a column of content
  // (saybriefly.com's meeting features: a picture stuck beside a list of
  // four, swapped by script for the item level with it). Back in flow it
  // would show the first picture once and leave empty space beside the
  // other three. It is laid out as its stages too, but only when what it
  // shows changes from stage to stage (another picture, other text, a part
  // shown or hidden) over a quarter of it or more: a table of contents
  // that lights up the heading in view changes one line, and stays a
  // single panel.
  function stickyPanel(el) {
    const cs = getComputedStyle(el);
    const r = screenBox(el);
    const h = shownHeight(el);
    const box = el.parentElement && el.parentElement.getBoundingClientRect();
    return !!r && r.width >= 150 && h >= 150 && h < window.innerHeight && !floatsLow(el, cs) &&
      !!box && box.height >= h * 1.5;
  }

  // What a panel shows, for telling its stages apart: each visible part
  // that paints something (text, a picture, a canvas, a background), with
  // where it sits in the panel and how much of the panel it covers. The
  // panel's own opacity doesn't count: a panel that fades or slides in as
  // a whole (newmanroofing.com's, an AOS fade-right that the page plays
  // again on the way back up) shows the same thing at every stage, only
  // arriving, and the parts' places are read against the panel's own box.
  function shownParts(frame) {
    const fr = frame.getBoundingClientRect();
    const out = new Map();
    const walk = (el, op) => {
      const cs = getComputedStyle(el);
      if (cs.display === 'none') return;
      const o = el === frame ? 1 : op * Number(cs.opacity);
      if (o < 0.5) return;
      const r = el.getBoundingClientRect();
      if (cs.visibility === 'visible' && r.width > 0 && r.height > 0) {
        const text = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ');
        const media = el.currentSrc || (el.getAttribute && el.getAttribute('src')) || '';
        const bg = cs.backgroundImage !== 'none' ? cs.backgroundImage : '';
        const fill = /rgba\([^)]*,\s*0\)|transparent/.test(cs.backgroundColor) ? '' : cs.backgroundColor;
        if (text || media || bg || fill || /^(CANVAS|svg|VIDEO)$/.test(el.tagName)) {
          const w = Math.min(r.right, fr.right) - Math.max(r.left, fr.left);
          const h = Math.min(r.bottom, fr.bottom) - Math.max(r.top, fr.top);
          const key = `${el.tagName}|${text}|${media}|${bg}|${fill}|${Math.round((r.left - fr.left) / 8)},${Math.round((r.top - fr.top) / 8)}`;
          out.set(key, (out.get(key) || 0) + Math.max(0, w) * Math.max(0, h));
        }
      }
      for (const c of el.children) walk(c, o);
    };
    walk(frame, 1);
    return out;
  }

  // The share of a panel's area whose parts differ between two looks.
  function partsChanged(a, b, area) {
    let gone = 0, came = 0;
    for (const [k, v] of a) if (!b.has(k)) gone += v;
    for (const [k, v] of b) if (!a.has(k)) came += v;
    return area > 0 ? Math.min(1, Math.max(gone, came) / area) : 0;
  }

  // Where each part of a frame sits against the frame's own box, slid out
  // of view or not: text and pictures, keyed by what they are, and whether
  // it is text a visitor can see in the frame. A part that appears twice is
  // left out, since it can't be followed from one stage to the next.
  function partPlaces(frame) {
    const fr = frame.getBoundingClientRect();
    const out = new Map();
    for (const el of frame.querySelectorAll('*')) {
      const text = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ');
      const media = el.currentSrc || el.getAttribute('src') || '';
      if (!text && !media) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const key = `${el.tagName}|${text}|${media}`;
      const seen = !!text && r.right > fr.left && r.left < fr.right && r.bottom > fr.top && r.top < fr.bottom;
      out.set(key, out.has(key) ? null : [r.left - fr.left, r.top - fr.top, seen]);
    }
    return out;
  }

  // Whether a frame's next stage is its first with a row slid sideways past
  // text that stays put: the parts that moved all moved across, most of
  // them by the same distance (a row of cards on one track), while a
  // heading or intro in view didn't move. A frame that swaps what it shows
  // in place moves nothing, one that scrolls a column moves its parts up,
  // and a gallery of photos sliding through the whole frame (agcsf.com's)
  // keeps nothing in place, so its stages still read as a gallery.
  function slidesPastHeading(a, b) {
    const moved = [];
    let held = 0;
    for (const [k, p] of a) {
      const q = b.get(k);
      if (!p || !q) continue;
      const dx = q[0] - p[0], dy = q[1] - p[1];
      if (Math.abs(dx) >= 24 || Math.abs(dy) >= 24) moved.push([dx, dy]);
      else if (p[2] && Math.abs(dx) < 4 && Math.abs(dy) < 4) held++;
    }
    if (!held || moved.length < 3) return false;
    const across = moved.filter(([, dy]) => Math.abs(dy) < 8).map(([dx]) => dx).sort((x, y) => x - y);
    if (across.length < moved.length * 0.8) return false;
    const mid = across[Math.floor(across.length / 2)];
    return across.filter((dx) => Math.abs(dx - mid) <= 12).length >= moved.length * 0.6;
  }

  // A copy of an element shows its videos empty too: a copied <video> has
  // no frame. Each video with a frame to show is swapped, in the copy, for
  // a canvas holding that frame, laid out as the video was (the page's
  // rules for `video` don't reach a canvas, so its box, fit and place are
  // written on it).
  const STILL_PROPS = ['position', 'top', 'right', 'bottom', 'left', 'width', 'height', 'box-sizing', 'display', 'float',
    'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'border-radius', 'transform', 'transform-origin', 'translate',
    'z-index', 'object-fit', 'object-position', 'opacity', 'filter', 'mix-blend-mode', 'clip-path', 'mask-image', 'mask-size',
    'mask-position', 'mask-repeat', 'mask-composite', 'flex-grow', 'flex-shrink', 'flex-basis', 'align-self', 'justify-self',
    'order', 'grid-row', 'grid-column', 'min-width', 'min-height', 'max-width', 'max-height', 'aspect-ratio', 'vertical-align'];
  function copyVideos(from, to) {
    const all = (e) => [e, ...e.querySelectorAll('video')].filter((v) => v.tagName === 'VIDEO');
    const src = all(from), dst = all(to);
    src.forEach((v, i) => {
      const d = dst[i];
      if (!d || !d.parentNode || v.readyState < 2 || !v.videoWidth) return;
      const c = document.createElement('canvas');
      // (At most 1920 across: a frame of a 4K film is 33 MB a copy.)
      const k = Math.min(1, 1920 / v.videoWidth);
      c.width = Math.round(v.videoWidth * k);
      c.height = Math.round(v.videoHeight * k);
      try { c.getContext('2d').drawImage(v, 0, 0, c.width, c.height); } catch (_) { return; }
      const cs = getComputedStyle(v);
      if (v.getAttribute('class')) c.setAttribute('class', v.getAttribute('class'));
      for (const prop of STILL_PROPS) c.style.setProperty(prop, cs.getPropertyValue(prop), 'important');
      if (cs.display === 'inline') c.style.setProperty('display', 'inline-block', 'important');
      c.setAttribute('data-cleanshot-still', '');
      d.replaceWith(c);
    });
  }

  // What a frame's videos and canvases show, apart from its DOM: a film
  // the page plays by the scroll (a paused video whose time a script sets,
  // a canvas it redraws) changes nothing in the markup. A video that is
  // playing shows the clock's doing, not the scroll's, and says nothing
  // here; nor does a canvas in `live`, seen changing while the page stood
  // still. Canvases are read in a frame callback, after the page's own: a
  // WebGL canvas holds its picture only through the frame that drew it.
  // `unknown` says a canvas couldn't be read at all (drawn from another
  // site, or empty outside the frame that drew it), or that the browser is
  // playing an animation in the frame by the scroll position (a CSS
  // scroll timeline, noted in `clock`), so the frame may change in ways
  // this can't see.
  const frameSamples = (canvases) => new Promise((resolve) => {
    if (!canvases.length) return resolve([]);
    requestAnimationFrame(() => resolve(canvases.map((c) => canvasSample([c]))));
  });
  async function mediaState(frame, live) {
    const videos = Array.from(frame.querySelectorAll('video')).map((v) => (v.paused && v.readyState >= 2 ? v.currentTime : null));
    const cv = Array.from(frame.querySelectorAll('canvas'));
    const samples = await frameSamples(cv);
    const blank = (x) => !x || !x.some((v, j) => j % 4 === 3 && v > 0);
    const unknown = cv.some((c, i) => !live.has(c) && c.getBoundingClientRect().width >= 100 && blank(samples[i]));
    let clock = [];
    try {
      clock = frame.getAnimations({ subtree: true }).filter((a) => a.timeline && !(a.timeline instanceof DocumentTimeline))
        .map((a) => { const t = a.currentTime; return t == null ? null : typeof t === 'number' ? t : t.value; });
    } catch (_) {}
    return { videos, canvases: samples.map((x, i) => (live.has(cv[i]) ? null : x)), unknown, clock };
  }
  function mediaChanged(a, b) {
    if (a.videos.some((t, i) => t != null && b.videos[i] != null && Math.abs(t - b.videos[i]) >= 0.05)) return true;
    return a.canvases.some((x, i) => {
      const y = b.canvases[i];
      if (!x || !y || x.length !== y.length) return false;
      let d = 0;
      for (let j = 0; j < x.length; j++) d += Math.abs(x[j] - y[j]);
      return d / x.length >= 3;
    });
  }

  // Whether the scroll distance a container reserves below its pinned
  // frame holds nothing of the page's flow: no other child reaches below
  // the frame's own place (`depth` px down the container). Content that
  // scrolls up over a pinned picture does, and that container is left
  // alone.
  function emptyTravel(frame, parent, depth) {
    const top = parent.getBoundingClientRect().top;
    return Array.from(parent.children).every((c) => {
      if (c === frame || c.hasAttribute('data-cleanshot-clone')) return true;
      const cs = getComputedStyle(c);
      if (cs.display === 'none' || cs.position === 'absolute' || cs.position === 'fixed') return true;
      const r = c.getBoundingClientRect();
      return r.height < 2 || r.bottom - top <= depth + 2;
    });
  }

  // Where a pinned frame sits in its container, and how many stages the
  // scroll distance the container gives it makes: one a screen.
  function pinGeometry(frame) {
    const parent = frame.parentElement;
    const y = scroller.scrollTop;
    const r = frame.getBoundingClientRect();
    const pr = parent.getBoundingClientRect();
    const off = r.top - pr.top;
    const h = r.height;
    const travel = pr.height - off - h;
    return { panel: !isPinnedSection(frame), parent, stick: parseFloat(getComputedStyle(frame).top) || 0, y, r, pr, off, h, travel, n: Math.round(travel / h) + 1, pageTop: r.top + y };
  }

  // A background that stays put behind a section while the page scrolls:
  // a picture or video, with nothing to read in it, stuck to the window
  // inside a box much taller than the section, which the section clips to
  // itself. A visitor sees it through the section as through a window (Wix
  // builds its "fixed" and parallax section backgrounds this way: on
  // www.creativeandnumbers.co.uk a 397px testimonials strip holds a box
  // 2133px tall with the picture stuck in it). It looks like a section
  // pinned alone for a screen and a half, and was filmed as one: the
  // "stages" were shots of whatever scrolled over its place, laid into a
  // box only 397px of which shows, the quote twice and the blog's pictures
  // across it. It is a backdrop, not a section: never filmed, and held
  // where a visitor sees it with the section in the middle of the window
  // (settleOverlays). Returns the box that clips it (the window), or null.
  function stickyBackdrop(el) {
    if (getComputedStyle(el).position !== 'sticky') return null;
    const p = el.parentElement;
    if (!p) return null;
    const r = el.getBoundingClientRect(), pr = p.getBoundingClientRect();
    if (r.width < document.documentElement.clientWidth * 0.5 || pr.height < r.height + 100) return null;
    if ((el.innerText || '').trim()) return null;
    if (!el.matches('img, video, canvas, picture') && !el.querySelector('img, video, canvas, picture') && !getComputedStyle(el).backgroundImage.includes('url(')) return null;
    for (let a = p.parentElement, k = 0; a && a !== document.body && k < 3; a = a.parentElement, k++) {
      const cs = getComputedStyle(a);
      if (cs.overflowY === 'visible' && cs.clipPath === 'none') continue;
      const ar = a.getBoundingClientRect();
      // (The box the picture travels in runs well past the one that clips
      // it, and the picture is big enough to fill that one.)
      return ar.height > 0 && pr.height >= ar.height + 100 && pr.top < ar.top + 1 && pr.bottom > ar.bottom - 1 && r.height >= Math.min(ar.height, window.innerHeight) - 1 ? a : null;
    }
    return null;
  }

  // A section pinned in a container that holds nothing else in the
  // distance it scrolls through.
  function pinnedAlone(el) {
    if (shownHeight(el) <= 0 || !isPinnedSection(el) || !el.parentElement) return false;
    const r = el.getBoundingClientRect();
    return emptyTravel(el, el.parentElement, r.top - el.parentElement.getBoundingClientRect().top + r.height);
  }

  // Visit each stage of a pinned frame and copy it as it stands there.
  async function visitStages(frame, g) {
    const { panel, stick, off, travel, n, pageTop } = g;
    const stages = [];
    const liveCanvases = new Set();
    const hadStyle = frame.hasAttribute('style');
    let stillCap = 1500;
    for (let k = 0; k < n; k++) {
      if (g.inward && !g.inward.has(k)) { stages.push(null); continue; }
      // (A film the page plays once is put away at the very end of its
      // distance: mercury.com's was back on its first frame by the time
      // the last stage was copied. Filmed ahead of the pre-scroll, the last
      // stage stops a hair short, where the last frame is still showing.)
      // (`inward`: this stage again, half a stage further in. See below.)
      const inward = g.inward && g.inward.has(k) ? (k < (n - 1) / 2 ? 0.5 : -0.5) : 0;
      scroller.scrollTo(0, Math.max(0, pageTop + travel * (k + inward) / (n - 1) - stick - (g.early && k === n - 1 ? 2 : 0)));
      const tw = performance.now();
      await raf();
      await raf();
      await sleep(g.dwell || 150);
      spentOn('filmWait', tw);
      const t = performance.now();
      await waitForVisibleImages(800);
      spentOn('filmImages', t);
      // (What the page eases towards where the scroll puts it, a scrubbed
      // timeline or anything driven from a smoothed scroll position, is
      // still arriving: www.agcsf.com's testimonials turn a second after
      // the scroll does. One that never holds still is given up on, and
      // the later stages wait less.)
      const still = await holdsStill(frame, stillCap);
      if (!still) stillCap = 400;
      const eased = !still || holdsStill.took > 450;
      times.filmStages = (times.filmStages || 0) + 1;
      const tc = performance.now();
      // (A video the page set to this stage's time may still be seeking.)
      for (const v of frame.querySelectorAll('video')) {
        if (!v.seeking) continue;
        await new Promise((resolve) => {
          v.addEventListener('seeked', resolve, { once: true });
          setTimeout(resolve, 600);
        });
      }
      // Canvases that change while the page stands still are drawn by
      // the clock: found once, at the first stage.
      if (k === 0) {
        const cv = Array.from(frame.querySelectorAll('canvas'));
        if (cv.length) {
          const a = await frameSamples(cv);
          await sleep(120);
          const b = await frameSamples(cv);
          cv.forEach((c, i) => {
            if (a[i] && b[i] && a[i].some((x, j) => Math.abs(x - b[i][j]) > 8)) liveCanvases.add(c);
          });
        }
      }
      const media = await mediaState(frame, liveCanvases);
      const stage = { at: off + travel * k / (n - 1), node: frame.cloneNode(true), media };
      // (Its markup as the page has it, before the copy's canvases are
      // drawn and its videos swapped for their frames.)
      // (A frame a script pins has its own place rewritten at every stage:
      // only what is in it counts.)
      stage.html = panel ? null : g.spacer ? frame.innerHTML : stage.node.outerHTML;
      await copyCanvases(frame, stage.node);
      copyVideos(frame, stage.node);
      // The panel's own look and place at this stage, for the copies (see
      // below).
      // (Its place is read with its own transform off: the copies carry
      // that transform themselves.)
      const box = frame.getBoundingClientRect();
      const fcs = getComputedStyle(frame);
      const look = { opacity: Number(fcs.opacity), transform: fcs.transform, translate: fcs.translate };
      const saved = ['transform', 'translate'].map((p) => [p, frame.style.getPropertyValue(p), frame.style.getPropertyPriority(p)]);
      frame.setAttribute('data-cleanshot-probe', '');
      frame.style.setProperty('transform', 'none', 'important');
      frame.style.setProperty('translate', 'none', 'important');
      const fr = frame.getBoundingClientRect();
      for (const [p, v, pr] of saved) { if (v) frame.style.setProperty(p, v, pr); else frame.style.removeProperty(p); }
      // (Leaving no empty style attribute behind: the next stage's copy
      // would differ from the first by it alone, and a section that
      // never changes was laid out as its stages, the same screen over
      // and over.)
      if (!hadStyle && frame.getAttribute('style') === '') frame.removeAttribute('style');
      frame.removeAttribute('data-cleanshot-probe');
      stage.frameLook = { ...look, left: fr.left, width: fr.width };
      stage.box = box;
      stage.eased = eased;
      stage.places = partPlaces(frame);
      if (panel) stage.parts = shownParts(frame);
      // How each part looks here, for the copy to keep: a script that
      // swaps the pictures by inline opacity finds the copies too, and a
      // page that marks the stage on something around the frame (a class
      // or a number on its section, which its stylesheet turns into which
      // quote or slide shows: www.agcsf.com's testimonials) changes
      // nothing inside it at all.
      stage.looks = Array.from(frame.querySelectorAll('*')).map((e) => {
        const cs = getComputedStyle(e);
        return [cs.opacity, cs.visibility, cs.display];
      });
      stages.push(stage);
      spentOn('filmCopy', tc);
    }
    return stages;
  }

  // Lay a pinned frame out as its stages, if it has any (see
  // filmPinnedSections).
  function layStages(frame, g, stages) {
    const { panel, parent, y, r, pr, off, h, travel, n } = g;
    const tq = performance.now();
    // The same at every stage, in its markup and in what its videos and
    // canvases show.
    const shot = !!stages[0].photo;
    // (Photographs are compared over the rows that are the frame's own in
    // all of them, and the one shown for a frame that never changes is
    // the one with most of it clear.)
    const c0 = shot ? Math.max(...stages.map((s) => s.clear ? s.clear[0] : 0)) : 0, c1 = shot ? Math.min(...stages.map((s) => s.clear ? s.clear[1] : 1)) : 1;
    const alike = (a, b) => (c1 - c0 >= 0.4 ? photoSame(a.photo, b.photo, Math.ceil(c0 * 30), Math.floor(c1 * 30)) : photoSame(a.photo, b.photo));
    const clearest = shot ? stages.reduce((m, s) => ((s.clear ? s.clear[1] - s.clear[0] : 1) > (m.clear ? m.clear[1] - m.clear[0] : 1) + 0.01 ? s : m), stages[stages.length - 1]) : stages[0];
    const filmed = shot ? stages.some((s) => !alike(stages[0], s)) : stages.some((s) => mediaChanged(stages[0].media, s.media));
    // (A section also counts as changed when a part of it shows at one
    // stage and not at another, whatever its markup says.)
    const relooked = (a, b) => a.length !== b.length || a.some((x, k) => x[1] !== b[k][1] || x[2] !== b[k][2] || Math.abs(x[0] - b[k][0]) > 0.5);
    const same = !filmed && (panel
      ? stages.every((s) => partsChanged(stages[0].parts, s.parts, r.width * h) < 0.25)
      : shot || stages.every((s) => s.html === stages[0].html && !relooked(stages[0].looks, s.looks)));
    let once = false;
    if (same) {
      spentOn('filmCompare', tq);
      if (g.retired) return;
      // A section held on screen through a scroll distance that holds
      // nothing else, never changing (a film the page meant to play by
      // the scroll that didn't load, or one that only answers the
      // mouse): every tile down that distance shows the same screen
      // again. It is shown once, and the distance is taken out.
      // (Only when all of it could be seen to hold still: a canvas that
      // can't be read, or an animation the browser runs by the scroll
      // position, may be playing a film this didn't see. Left pinned,
      // each tile down its distance shows it as it stands there.)
      const unseen = stages.some((st) => st.media.unknown || st.media.clock.some((t, i) => t !== stages[0].media.clock[i]));
      if (panel || unseen || !emptyTravel(frame, parent, off + h)) return;
      if (!shot) {
        parent.style.setProperty('--cleanshot-height', `${off + h}px`);
        parent.setAttribute('data-cleanshot-keep', '');
        // (No longer pinned, and so not taken for the site's header.)
        frame.setAttribute('data-cleanshot-unstick', '');
        const top = Math.round(parent.getBoundingClientRect().top + scroller.scrollTop);
        notes.push({ kind: 'pinned-once', y0: top, y1: Math.round(top + off + h), note: `a section that stays on screen while the page scrolls past it, without changing (y ${top}-${Math.round(top + pr.height)}), is shown once, ${Math.round(travel)}px shorter` });
        return;
      }
      // (Photographed, the one shot stands for it: what the frame shows
      // out of its pinned place, with the page's script still working
      // from where the frame was, can be nothing at all.)
      once = true;
    }
    // A frame that slides a row of cards sideways past a heading that
    // stays put (tiquo.co's "Get to know Tiquo") repeats that heading in
    // every copy, with cards cut off at both edges each time, and reads as
    // a broken capture. It is shown
    // once, as a visitor first meets it, and the space the page scrolls
    // through for the slide is taken out.
    const slide = !shot && slidesPastHeading(stages[0].places, stages[1].places);
    const shown = slide ? [stages[0]] : once ? [clearest] : stages.slice();
    spentOn('filmCompare', tq);
    const ti = performance.now();
    // The page's script may size the container by how many frames it
    // holds (agcsf.com's grew a screen per copy), so it keeps its height.
    // A section alone in its container is laid out as whole screens, one
    // under the other, and the container made as tall as they are: the
    // distance the page scrolls through is rarely a whole number of
    // screens, and copies spread over it overlapped or left gaps. (Where
    // the container holds other content, or the copies sit beside a
    // column, they keep their places down it.)
    // (A stage at which the page has moved the frame off the side of the
    // screen shows nothing of it.)
    const vw = document.documentElement.clientWidth;
    for (let k = shown.length - 1; k >= 0 && shown.length > 1; k--) {
      const b = shown[k].box;
      if (b && b.width > 0 && Math.min(b.right, vw) - Math.max(b.left, 0) < b.width * 0.25) shown.splice(k, 1);
    }
    const whole = !panel && !slide && emptyTravel(frame, parent, off + h);
    // (Photographs go below what lies over the top of the container.)
    const lead = shot && whole ? g.lead || 0 : 0;
    if (whole) {
      // (A stage that shows what the one before it shows adds nothing.)
      for (let k = shown.length - 1; k > 0; k--) {
        const twin = shot ? photoSame(shown[k - 1].photo, shown[k].photo)
          : shown[k].html === shown[k - 1].html && !relooked(shown[k - 1].looks, shown[k].looks) && !mediaChanged(shown[k - 1].media, shown[k].media);
        if (twin) shown.splice(k, 1);
      }
      shown.forEach((st, k) => { st.at = off + lead + k * h; });
    }
    const height = slide ? off + h : whole ? off + lead + shown.length * h : pr.height;
    parent.style.setProperty('--cleanshot-height', `${height}px`);
    parent.setAttribute('data-cleanshot-keep', '');
    const ps = getComputedStyle(parent);
    if (ps.position === 'static') {
      unwrapped.push({ el: parent, style: parent.getAttribute('style') });
      parent.style.setProperty('position', 'relative', 'important');
    }
    unwrapped.push({ el: frame, style: frame.getAttribute('style') });
    frame.style.setProperty('visibility', 'hidden', 'important');
    frame.style.setProperty('opacity', '0', 'important');
    frame.setAttribute('data-cleanshot-filmed', '');
    // A panel that slides or fades in as a whole was measured, and may
    // have been copied, partway in (newmanroofing.com's sat 100px to the
    // left and transparent until the page played its entrance, and every
    // copy came out cut off at the left edge). Every copy takes the
    // panel's look and place from the stage where it showed most, the
    // way it rests once arrived.
    const rest = stages.reduce((a, s) => (s.frameLook.opacity >= a.frameLook.opacity ? s : a), stages[0]).frameLook;
    // Where the panel doesn't arrive but is moved by the page from stage to
    // stage (www.agcsf.com slides a full-screen frame out to the left as
    // the next section comes up: every copy took the last stage's place,
    // off the side of the page, and the section came out blank), each
    // copy keeps the place and look of its own stage.
    const arriving = stages.some((s) => s.frameLook.opacity < rest.opacity - 0.05);
    const lookOf = (st) => (arriving ? rest : st.frameLook);
    const edge = pr.left + parseFloat(ps.borderLeftWidth);
    // (Read once: read again after each copy went in, with the stylesheet
    // just rewritten, it made the browser restyle the whole page, 200 ms a
    // copy on agcsf.com.)
    const borderTop = parseFloat(ps.borderTopWidth);
    let after = frame;
    for (const st of shown) {
      const { at, node, looks } = st;
      const look = lookOf(st);
      node.setAttribute('data-cleanshot-clone', '');
      node.setAttribute('aria-hidden', 'true');
      for (const [p, v] of [['position', 'absolute'], ['top', `${at - borderTop}px`], ['left', `${look.left - edge}px`],
        ['bottom', 'auto'], ['right', 'auto'], ['width', `${look.width}px`], ['height', `${h}px`], ['margin', '0'],
        ['opacity', String(look.opacity)], ['transform', look.transform], ['translate', look.translate]]) {
        node.style.setProperty(p, v, 'important');
      }
      // (Its parts keep how they looked at that stage as well.)
      holdCopyStyles(node, panel ? looks : looks.map((x, k) => (stages.some((o) => o.looks.length !== looks.length || o.looks[k].join() !== x.join()) ? x : null)));
      parent.insertBefore(node, after.nextSibling);
      after = node;
    }
    spentOn('filmInsert', ti);
    const top = Math.round(parent.getBoundingClientRect().top + scroller.scrollTop);
    if (slide) notes.push({ kind: 'pinned-slide', y0: top, y1: Math.round(top + pr.height), note: `${panel ? 'a panel' : 'a section'} that stays on screen while the page scrolls past it, sliding sideways as it goes (y ${top}-${Math.round(top + pr.height)}), is shown once at its first stage, ${Math.round(pr.height - off - h)}px shorter` });
    else if (once) notes.push({ kind: 'pinned-once', y0: top, y1: Math.round(top + height), note: `a section that stays on screen while the page scrolls past it, without changing (y ${top}-${Math.round(top + pr.height)}), is shown once (photographed), ${Math.round(travel - lead)}px shorter` });
    else notes.push({ kind: 'pinned-stages', y0: top, y1: Math.round(top + height), note: `${panel ? 'a panel' : 'a section'} that stays on screen while the page scrolls past it, changing as it goes (y ${top}-${Math.round(top + height)}), is shown as ${shown.length} ${panel ? 'copies down its column' : shown.length === 1 ? 'screen' : 'screens'}, one for each stage${shot ? ' (photographed)' : ''}` });
  }

  // A film the page plays once: a section pinned at the top of its
  // container with a video or a canvas the scroll drives, whose scroll
  // distance the page takes away for good once a visitor has scrolled
  // through it (mercury.com's hero: a video scrubbed from a desk in the
  // hills into the laptop on it, in a container that drops from 2170px to
  // one screen at the end). The pre-scroll plays it out, and by the time
  // the pinned sections are looked at there is one screen left, showing
  // the first frame. So such a section is filmed first, before anything
  // else scrolls the page, the way a visitor arriving meets it; its stages
  // are kept, and used if the page has since retired it.
  // The stages of a frame as photographs (see photoStages), or null where
  // they can't be had: the shots' budget is spent, the worker didn't
  // answer, or every shot came out showing nothing.
  async function shotStages(frame, g) {
    if (g.panel || g.n > 8 || photos + g.n > MAX_PHOTOS) return null;
    stickyHeaders.delete(frame);
    let shots = await photoStages(frame, g);
    // How far the section before lies over the top of the frame's
    // container in the page's flow (it covers the frame's place for that
    // much of the scroll, then slides off): by where its edge was in the
    // first shot with most of the frame clear, and how far the page had
    // scrolled by then. The stages are laid out below it (layStages).
    g.lead = 0;
    if (shots) {
      const k = shots.findIndex((st) => st.clear[1] - st.clear[0] > 0.5);
      if (k >= 0) {
        const by = (st) => st.at - g.off;
        g.lead = Math.round(shots[k].clear[0] > 0.02 ? shots[k].clear[0] * g.h + by(shots[k]) : k > 0 ? Math.min(by(shots[k]), g.h + by(shots[k - 1])) : 0);
      }
    }
    if (shots) shots = shots.filter((st) => !photoBlank(st.photo));
    // (A stage at which another section still lies over half the frame or
    // more is that section's picture: left out, unless that leaves none.)
    if (shots && shots.some((st) => st.clear[1] - st.clear[0] > 0.5)) shots = shots.filter((st) => st.clear[1] - st.clear[0] > 0.5);
    if (!shots || !shots.length) return null;
    if (shots.length < g.n) shots.forEach((st, k) => { st.at = g.off + g.travel * k / Math.max(1, shots.length - 1); });
    return shots;
  }

  let prefilmed = [];
  async function prefilmScrubs() {
    const frames = allElements().filter((el) => el instanceof HTMLElement && getComputedStyle(el).position === 'sticky' &&
      !inStickyDeck(el) && pinnedAlone(el) && !stickyBackdrop(el) &&
      (el.querySelector('canvas') || Array.from(el.querySelectorAll('video')).some((v) => v.paused)));
    for (const frame of frames) {
      if (frames.some((f) => f !== frame && f.contains(frame))) continue;
      const g = pinGeometry(frame);
      if (g.n < 2 || g.n > 8) continue;
      prefilmed.push({ frame, g, stages: (await shotStages(frame, { ...g, early: true })) || await visitStages(frame, { ...g, early: true }) });
    }
  }

  // Resolves once `frame` holds still: true, or false if it was still
  // moving after `maxMs`. `took` is how long that was.
  //
  // Still means nothing in it, or in what holds it, has changed for a
  // moment (markup, styles, a video seeking, an animation running), or,
  // for a page that never stops writing styles, that nothing in it has
  // moved or faded between four looks 100ms apart. A page that eases
  // everything towards where the scroll is closes a share of the gap each
  // frame for a second or more and goes on writing the same numbers after
  // it has arrived; one with a ticker in the frame never arrives at all,
  // and is given up on at `maxMs`.
  function holdsStill(frame, maxMs) {
    return new Promise((resolve) => {
      const t0 = performance.now();
      let last = t0;
      const mo = new MutationObserver((list) => {
        // (On the page's root only its inline style counts, where a script
        // that eases the scroll keeps its numbers; other scripts mark the
        // root with classes for reasons of their own.)
        const root = (t) => t === document.body || t === document.documentElement;
        if (list.some((m) => frame.contains(m.target) || (m.target.nodeType === 1 && m.target.contains(frame) && (!root(m.target) || m.attributeName === 'style')))) last = performance.now();
      });
      mo.observe(document.documentElement, { subtree: true, attributes: true, childList: true, characterData: true });
      // Where the frame's larger parts are and how much they show.
      const parts = [frame, ...Array.from(frame.querySelectorAll('*')).filter((e) => { const r = e.getBoundingClientRect(); return r.width >= 60 && r.height >= 24; }).slice(0, 80)];
      const look = () => parts.map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height, Number(getComputedStyle(e).opacity)]; });
      let was = look(), steady = 0, lookAt = t0;
      const done = (ok, now) => {
        mo.disconnect();
        holdsStill.took = now - t0;
        resolve(ok);
      };
      const tick = () => {
        const now = performance.now();
        if (Array.from(frame.querySelectorAll('video')).some((v) => v.seeking)) last = now;
        // (A fade still running is finished, and what it sets off waited for.)
        if (finishAnimations(frame.parentElement || frame, false)) { last = now; steady = 0; }
        if (now - lookAt >= 100) {
          const is = look();
          steady = is.every((v, k) => v.every((x, j) => Math.abs(x - was[k][j]) <= (j === 4 ? 0.01 : 0.5))) ? steady + 1 : 0;
          was = is;
          lookAt = now;
        }
        // (The looks count only for a page that has kept writing for over
        // half a second: before that, a frame nothing has touched yet looks
        // as still as one that has arrived.)
        if (now - last >= 150 || (steady >= 3 && now - t0 >= 600)) return done(true, now);
        if (now - t0 >= maxMs) return done(false, now);
        setTimeout(tick, 50);
      };
      setTimeout(tick, 50);
    });
  }

  // A stage photographed. A copy of a frame's markup shows the stage only
  // when the stage is written in that markup. It isn't when the page marks
  // the stage on something around the frame for its stylesheet to act on,
  // when the browser itself plays the frame by the scroll position (a CSS
  // scroll timeline), when the picture is on a canvas that can't be read,
  // or when the page eases everything towards the scroll position and the
  // copies are made on the way. For those, the part of the screen the
  // frame is pinned to is shot at each stage, once the page holds still,
  // and the shots stand for the stages: what a visitor sees there, by
  // construction. The worker takes the shot (its quota allows two a
  // second); what floats over the page is hidden for it as for a tile.
  const MAX_PHOTOS = 16;
  let photos = 0;
  async function shootBand(top, left, width, height) {
    const url = await new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'cleanshot-shoot' }, (r) => { void chrome.runtime.lastError; resolve(r || null); });
      } catch (_) { resolve(null); }
    });
    if (!url || typeof url !== 'string') return null;
    try {
      const bin = atob(url.slice(url.indexOf(',') + 1));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const k = bmp.width / window.innerWidth;
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(width * k));
      c.height = Math.max(1, Math.round(height * k));
      c.getContext('2d').drawImage(bmp, Math.round(left * k), Math.round(top * k), c.width, c.height, 0, 0, c.width, c.height);
      bmp.close();
      return c;
    } catch (_) { return null; }
  }
  // A shot shrunk to 48x30 greys, to tell two stages apart by.
  function photoMarks(c) {
    const t = document.createElement('canvas');
    t.width = 48;
    t.height = 30;
    const x = t.getContext('2d', { willReadFrequently: true });
    x.drawImage(c, 0, 0, 48, 30);
    const d = x.getImageData(0, 0, 48, 30).data;
    const out = new Uint8Array(48 * 30);
    for (let i = 0; i < out.length; i++) out[i] = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8;
    return out;
  }
  // (A shot of one flat colour shows nothing of the stage.)
  const photoBlank = (a) => {
    let lo = 255, hi = 0;
    for (let i = 0; i < a.length; i++) { if (a[i] < lo) lo = a[i]; if (a[i] > hi) hi = a[i]; }
    return hi - lo < 10;
  };
  // (Over the marks' rows [r0, r1): all thirty unless said.)
  const photoSame = (a, b, r0 = 0, r1 = 30) => {
    let d = 0;
    for (let i = r0 * 48; i < r1 * 48; i++) d += Math.abs(a[i] - b[i]);
    return r1 > r0 && d / ((r1 - r0) * 48) < 3;
  };
  // How much of a pinned frame's place on screen is the frame's to show
  // at this stage: the rows of the box (as fractions of it, [from, to))
  // not covered by another part of the page. The section before a pinned
  // one can still lie over it when it first sticks, and slide off it like
  // a curtain (attio.com's dark "Build anything" block over its quote);
  // a shot of the place then shows that section, not a stage of the
  // frame. What sits in the frame's own container is the frame's.
  function stageClear(frame, box) {
    const own = (el) => !el || frame.contains(el) || el.contains(frame) || (frame.parentElement && frame.parentElement.contains(el));
    const rows = Math.max(1, Math.floor(box.height / 24));
    const clear = [];
    for (let k = 0; k < rows; k++) {
      const y = box.top + (k + 0.5) * box.height / rows;
      let mine = 0;
      for (const f of [0.25, 0.5, 0.75]) if (own(document.elementFromPoint(box.left + box.width * f, y))) mine++;
      clear.push(mine >= 2);
    }
    // (The longest run of the frame's own rows.)
    let best = [0, 0], from = -1;
    for (let k = 0; k <= rows; k++) {
      if (k < rows && clear[k]) { if (from < 0) from = k; } else if (from >= 0) { if (k - from > best[1] - best[0]) best = [from, k]; from = -1; }
    }
    return [best[0] / rows, best[1] / rows];
  }
  async function photoStages(frame, g) {
    const { stick, off, h, travel, n, pageTop, pr } = g;
    const vw = document.documentElement.clientWidth;
    const left = Math.max(0, pr.left), width = Math.min(vw, pr.right) - left;
    // (Where on screen the frame is held: where it sticks, or where a
    // script pins it.)
    const bandTop = g.bandTop != null ? g.bandTop : stick;
    const out = [];
    let cap = 2500;
    for (let k = 0; k < n; k++) {
      scroller.scrollTo(0, Math.max(0, pageTop + travel * k / (n - 1) - stick - (k === n - 1 && k > 0 ? 2 : 0)));
      await raf();
      await raf();
      hideOverlays(1, true);
      await waitForVisibleImages(800);
      cap = (await holdsStill(frame, cap)) ? cap : 800;
      await raf();
      await raf();
      const tp = performance.now();
      // (A section a script pins is shot where it sits at this stage: the
      // box of its spacer, measured before, need not be where the script
      // holds it.)
      let box = { top: Math.max(0, bandTop), left, width, height: Math.min(h, window.innerHeight - Math.max(0, bandTop)) };
      if (g.spacer) {
        const b = frame.getBoundingClientRect();
        const t = Math.max(0, b.top), l = Math.max(0, b.left);
        box = { top: t, left: l, width: Math.min(vw, b.right) - l, height: Math.min(window.innerHeight, b.bottom) - t };
        if (box.width < 50 || box.height < 50) return null;
      }
      const clear = stageClear(frame, box);
      const c = await shootBand(box.top, box.left, box.width, box.height);
      spentOn('filmShots', tp);
      if (!c) return null;
      photos++;
      c.setAttribute('data-cleanshot-still', '');
      // (At its own size, whatever room the copy is given.)
      for (const [p, v] of [['display', 'block'], ['width', `${box.width}px`], ['height', `${box.height}px`], ['max-width', 'none'], ['margin', '0']]) c.style.setProperty(p, v, 'important');
      const node = document.createElement('div');
      node.appendChild(c);
      out.push({ at: off + travel * k / (n - 1), node, photo: photoMarks(c), clear, html: '', looks: [], places: new Map(), media: { videos: [], canvases: [], unknown: false, clock: [] },
        frameLook: { opacity: 1, transform: 'none', translate: 'none', left: box.left, width: box.width }, box: null });
    }
    return out;
  }

  // A section a script pins: GSAP's ScrollTrigger wraps it in a
  // `div.pin-spacer` padded by the distance the page scrolls while the
  // section stays on screen, and holds it there (`position: fixed`, or a
  // transform that follows the scroll) as it plays an animation by how far
  // that has gone: slides that take turns, a product assembled step by
  // step, text swapped beside a picture. The capture switches ScrollTrigger
  // off before it measures the page, which leaves the section in one state,
  // its last: the rest of the story was lost. So before that, such a
  // section is filmed like a pinned one: each stage visited, a screen
  // apart, and copied as it stands. The copies go in once the page is
  // prepared (layPinStages).
  //
  // Where the pin starts isn't written anywhere a page can't hide (the
  // library is often bundled out of reach), so it is found by looking:
  // half-way down the spacer's distance the section must sit at the same
  // place on screen from one scroll position to the next, and where it
  // sits there says where the scroll was when it was pinned.
  async function prefilmPins() {
    const vh = window.innerHeight;
    const done = new Set(prefilmed.map((f) => f.frame));
    for (const spacer of document.querySelectorAll('.pin-spacer')) {
      const frame = spacer.firstElementChild;
      if (!(frame instanceof HTMLElement) || done.has(frame) || spacer.parentElement.closest('.pin-spacer')) continue;
      const h = frame.offsetHeight;
      const sr = spacer.getBoundingClientRect();
      const travel = parseFloat(getComputedStyle(spacer).paddingBottom) || sr.height - h;
      if (h < vh * 0.4 || h > vh * 1.5 || frame.offsetWidth < document.documentElement.clientWidth * 0.5 || travel < h * 0.5) continue;
      const spacerTop = sr.top + scroller.scrollTop;
      const at = async (y) => {
        scroller.scrollTo(0, y);
        await raf();
        await raf();
        return frame.getBoundingClientRect().top;
      };
      const a = await at(spacerTop + travel / 2 - 20);
      const b = await at(spacerTop + travel / 2 + 20);
      if (Math.abs(a - b) > 2 || a < -h / 2 || a > vh / 2) continue;
      const start = Math.max(0, spacerTop - a);
      // (At most six stages: a section pinned for ten screens is shown at
      // six moments, evenly spread.)
      const n = Math.max(2, Math.min(6, Math.round(travel / h) + 1));
      const g = { panel: false, parent: spacer, spacer, stick: 0, bandTop: a, y: 0, r: frame.getBoundingClientRect(), pr: sr, off: 0, h, travel, n, pageTop: start, early: true };
      prefilmed.push({ frame, g, stages: (await shotStages(frame, g)) || await visitStages(frame, g) });
      done.add(frame);
    }
  }

  // Put a script-pinned section's stages in its place: a block as tall as
  // the stages, one screen under the other, where the section sits in the
  // page's flow now (ScrollTrigger switched off, back in its place; or
  // still in its spacer, where the library couldn't be reached). Only when
  // the stages differ; a section that slides a row sideways past a heading
  // is left as it stands, like a sticky one (slidesPastHeading).
  function layPinStages(frame, g, stages) {
    if (!frame.isConnected || stages.length < 2) return;
    const shot = !!stages[0].photo;
    const twin = (a, b) => (shot ? photoSame(a.photo, b.photo) : a.html === b.html && !mediaChanged(a.media, b.media));
    const changed = stages.some((st) => !twin(stages[0], st));
    if (!changed || (!shot && slidesPastHeading(stages[0].places, stages[1].places))) return;
    const shown = stages.slice();
    for (let k = shown.length - 1; k > 0; k--) {
      if (twin(shown[k - 1], shown[k])) shown.splice(k, 1);
    }
    if (shown.length < 2) return;
    const out = g.spacer.isConnected && g.spacer.contains(frame) ? g.spacer : frame;
    const flow = out.getBoundingClientRect();
    // A shot is as wide as the part of the screen it was taken of. The
    // section itself can be far wider: a row of panels the script slides
    // sideways while it holds the section (gsap.com's is 9000px across),
    // which copies of the markup, their place on the page put back, would
    // all show from its first panel. Those are left as the script leaves
    // them when there are no shots to show instead.
    const vw = document.documentElement.clientWidth;
    if (!shot && flow.width > vw * 1.5) return;
    const r = shot ? { width: Math.min(vw, Math.max(...shown.map((st) => st.frameLook.width))) } : flow;
    const cs = getComputedStyle(out);
    const rest = stages.reduce((a, st) => (st.frameLook.opacity >= a.frameLook.opacity ? st : a), stages[0]).frameLook;
    const holder = document.createElement('div');
    holder.setAttribute('data-cleanshot-clone', '');
    holder.setAttribute('aria-hidden', 'true');
    for (const [p, v] of [['display', 'block'], ['position', 'relative'], ['width', `${r.width}px`], ['height', `${shown.length * g.h}px`],
      ['margin', `${cs.marginTop} ${cs.marginRight} ${cs.marginBottom} ${cs.marginLeft}`], ['padding', '0'], ['flex', 'none'], ['overflow', 'hidden']]) {
      holder.style.setProperty(p, v, 'important');
    }
    shown.forEach(({ node }, k) => {
      node.setAttribute('aria-hidden', 'true');
      for (const [p, v] of [['position', 'absolute'], ['top', `${k * g.h}px`], ['left', '0px'], ['bottom', 'auto'], ['right', 'auto'],
        ['width', `${r.width}px`], ['height', `${g.h}px`], ['margin', '0'], ['transform', 'none'], ['translate', 'none'],
        ['opacity', String(rest.opacity)], ['visibility', 'visible']]) {
        node.style.setProperty(p, v, 'important');
      }
      holder.appendChild(node);
      holdCopyStyles(node);
    });
    holdCopyStyles(holder);
    out.parentNode.insertBefore(holder, out);
    unwrapped.push({ el: out, style: out.getAttribute('style') });
    out.style.setProperty('display', 'none', 'important');
    out.setAttribute('data-cleanshot-filmed', '');
    const top = Math.round(holder.getBoundingClientRect().top + scroller.scrollTop);
    notes.push({ kind: 'pinned-stages', y0: top, y1: top + shown.length * g.h, note: `a section the page holds on screen while it scrolls, changing as it goes (y ${top}-${top + shown.length * g.h}), is shown as ${shown.length} screens, one for each stage${shot ? ' (photographed)' : ''}` });
  }

  // Everything filmed ahead: before the page is prepared, and before the
  // worker switches the page's scroll animations off. Scrolling is made
  // immediate for the while, as it is for the capture.
  async function prefilm() {
    const y0 = scroller.scrollTop;
    const had = !!styleEl;
    injectStyle();
    // (What floats over the page is sorted as it stands at the top, as for
    // the tiles: it is hidden for the stages' shots.)
    const any = document.querySelector('.pin-spacer') || allElements().some((el) => el instanceof HTMLElement && getComputedStyle(el).position === 'sticky' && pinnedAlone(el) && !stickyBackdrop(el));
    if (any) {
      scroller.scrollTo(0, 0);
      await raf();
      await raf();
      findStickyHeaders();
      sortOverlays(true);
    }
    await prefilmScrubs();
    await prefilmPins();
    if (photos) {
      scroller.scrollTo(0, 0);
      await raf();
      hideOverlays(0);
    }
    if (!had && styleEl) {
      styleEl.remove();
      styleEl = null;
    }
    if (prefilmed.length) {
      scroller.scrollTo(0, y0);
      await sleep(150);
    }
  }

  async function filmPinnedSections() {
    const vh = window.innerHeight;
    const tf = performance.now();
    const frames = allElements().filter((el) => {
      if (!(el instanceof HTMLElement) || getComputedStyle(el).position !== 'sticky') return false;
      if (inStickyDeck(el) || stickyBackdrop(el)) return false;
      // At the top of the page a sticky box is the site's header, unless
      // it is a section pinned alone in a container made to scroll past
      // (a hero that plays as the page first scrolls).
      if (inHeaderZone(el)) return pinnedAlone(el);
      return isPinnedSection(el) || stickyPanel(el);
    });
    spentOn('filmFind', tf);
    // (A frame inside another is the other's to show, unless the other has
    // no stages of its own: www.agcsf.com's testimonials turn in a frame
    // pinned inside a section that is itself sticky, by its bottom edge,
    // for less than a screen.)
    //
    // Every frame is filmed before any is laid out. Laying one out can
    // change its container's height, which moves everything below it, and a
    // page's script goes on working from where it measured its sections
    // when it loaded: www.agcsf.com, with its first pinned section a screen
    // shorter, played the next one as if the scroll were a screen and a
    // half further up, and that section's stages were copied slid half off
    // the page.
    const staged = frames.filter((f) => pinGeometry(f).n >= 2);
    const films = [];
    const vw = document.documentElement.clientWidth;
    let sorted = false, slowLooks = 0;
    for (const frame of staged) {
      if (staged.some((f) => f !== frame && f.contains(frame))) continue;
      const g = pinGeometry(frame);
      // A full-screen section alone in its container is photographed at
      // each stage (see photoStages): the shot shows the stage whatever
      // the page builds it from. A panel beside a column, and a section
      // other content scrolls over, are copied instead: a shot of their
      // part of the screen would hold what scrolls past them as well.
      if (!g.panel && emptyTravel(frame, g.parent, g.off + g.h)) {
        if (!sorted) {
          // (What floats over the page is sorted as it stands at the top,
          // as for the tiles, and hidden for the shots.)
          sorted = true;
          scroller.scrollTo(0, 0);
          await raf();
          await raf();
          findStickyHeaders();
          sortOverlays(true);
        }
        const shots = await shotStages(frame, g);
        if (shots) { films.push({ frame, g, stages: shots }); continue; }
      }
      let stages = await visitStages(frame, g);
      // A panel that swaps what it shows for the item level with it can
      // take its time over the swap: www.framer.com's chat panel types its
      // next message in a moment after the row beside it comes level, and
      // visited briskly it looked the same at every stage, two runs in
      // three (one panel, then empty space beside the other rows). So a
      // panel that looked the same throughout is looked at once more at
      // its last stage, after a longer wait; if it has changed by then,
      // every stage is visited again at that pace. (For a few panels a
      // page: most that look the same are the same.)
      if (g.panel && slowLooks < 3 && stages.length >= 2 && stages.every((st) => st && partsChanged(stages[0].parts, st.parts, g.r.width * g.h) < 0.25)) {
        slowLooks++;
        scroller.scrollTo(0, Math.max(0, g.pageTop + g.travel - g.stick));
        await raf();
        await sleep(900);
        if (partsChanged(stages[0].parts, shownParts(frame), g.r.width * g.h) >= 0.25) stages = await visitStages(frame, { ...g, dwell: 900 });
      }
      // A page can carry a pinned frame across the screen as it goes (in
      // from one side as the section arrives, out the other as it leaves),
      // so that at the ends of its distance the frame is mostly off the
      // screen and only in between is it whole. A stage that caught it
      // that way is looked at again half a stage further in, and that look
      // kept if it shows more of the frame.
      const onScreen = (st) => (st.box && st.box.width > 0 ? Math.max(0, Math.min(st.box.right, vw) - Math.max(st.box.left, 0)) / st.box.width : 1);
      const inward = new Set(stages.map((st, k) => (onScreen(st) < 0.6 ? k : -1)).filter((k) => k >= 0));
      if (inward.size && !g.panel) {
        const again = await visitStages(frame, { ...g, inward });
        again.forEach((st, k) => { if (st && onScreen(st) > onScreen(stages[k])) stages[k] = st; });
      }
      films.push({ frame, g, stages });
    }
    if (sorted) {
      scroller.scrollTo(0, 0);
      await raf();
      hideOverlays(0);
    }
    for (const { frame, g, stages } of films) layStages(frame, g, stages);
    // Sections filmed before the pre-scroll whose container the page has
    // since cut down to the section itself: the container gets its room
    // back, and the stages filmed then go into it. One still pinned was
    // looked at afresh above.
    for (const { frame, g, stages } of prefilmed) {
      if (g.spacer) { layPinStages(frame, g, stages); continue; }
      if (!frame.isConnected || frame.parentElement !== g.parent || frame.hasAttribute('data-cleanshot-filmed')) continue;
      if (g.parent.getBoundingClientRect().height >= g.pr.height - g.h * 0.5) continue;
      layStages(frame, { ...g, retired: true }, stages);
    }
    prefilmed = [];
    scroller.scrollTo(0, 0);
    await sleep(150);
  }

  // A background with `background-attachment: fixed` is painted against the
  // window, not its section, so every tile shows a different part of the
  // picture through the section and it breaks at every seam (Cofa
  // Dentistry's "A better dental experience", Dentiq's and Hendo Roofing's
  // call-to-action photos). Paint it with the section instead, sized and
  // placed as a visitor sees it with the section centred on screen (or at
  // the top of the page for one on the first screen).
  async function settleFixedBackgrounds() {
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const maxScroll = Math.max(0, scroller.scrollHeight - vh);
    const y = scroller.scrollTop;
    // Top-level commas only: gradients have commas of their own.
    const layers = (s) => {
      const out = [];
      let depth = 0, cur = '';
      for (const ch of s) {
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
      }
      out.push(cur.trim());
      return out;
    };
    const natural = (img) => new Promise((resolve) => {
      const m = img.match(/^url\(["']?(.*?)["']?\)$/);
      if (!m) return resolve(null);
      const probe = new Image();
      const done = () => resolve(probe.naturalWidth ? [probe.naturalWidth, probe.naturalHeight] : null);
      probe.onload = done;
      probe.onerror = done;
      setTimeout(done, 1500);
      probe.src = m[1];
      if (probe.complete) done();
    });
    const len = (t, ref) => (t === 'auto' || t == null ? null : t.endsWith('%') ? ref * parseFloat(t) / 100 : parseFloat(t));
    for (const el of allElements()) {
      const cs = getComputedStyle(el);
      if (!cs.backgroundAttachment.includes('fixed') || cs.backgroundImage === 'none' || pinnedToScreen(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const images = layers(cs.backgroundImage);
      const at = (list, i) => list[i % list.length];
      const att = layers(cs.backgroundAttachment), size = layers(cs.backgroundSize), pos = layers(cs.backgroundPosition);
      const top = r.top + y + parseFloat(cs.borderTopWidth);
      const left = r.left + parseFloat(cs.borderLeftWidth);
      const rest = top < vh ? 0 : Math.min(maxScroll, Math.max(0, top + r.height / 2 - vh / 2));
      const out = { att: [], size: [], pos: [] };
      for (let i = 0; i < images.length; i++) {
        if (at(att, i) !== 'fixed') {
          out.att.push(at(att, i)); out.size.push(at(size, i)); out.pos.push(at(pos, i));
          continue;
        }
        const nat = await natural(images[i]);
        const st = at(size, i).split(/\s+/);
        let w, h;
        if (st[0] === 'cover' || st[0] === 'contain') {
          const s = nat ? (st[0] === 'cover' ? Math.max(vw / nat[0], vh / nat[1]) : Math.min(vw / nat[0], vh / nat[1])) : 1;
          [w, h] = nat ? [nat[0] * s, nat[1] * s] : [vw, vh];
        } else {
          w = len(st[0], vw); h = len(st[1], vh);
          if (w == null && h == null) [w, h] = nat || [vw, vh];
          else if (w == null) w = nat ? h * nat[0] / nat[1] : vw;
          else if (h == null) h = nat ? w * nat[1] / nat[0] : vh;
        }
        const pt = /calc/.test(at(pos, i)) ? ['50%', '50%'] : at(pos, i).split(/\s+/);
        const px = pt[0].endsWith('%') ? (vw - w) * parseFloat(pt[0]) / 100 : parseFloat(pt[0]) || 0;
        const py = (pt[1] || '50%').endsWith('%') ? (vh - h) * parseFloat(pt[1] || '50') / 100 : parseFloat(pt[1]) || 0;
        let x = px - left, yy = rest + py - top;
        // A section taller (or wider) than what that leaves covered: a
        // visitor scrolling through it sees the picture behind every part
        // of it in turn, but one window's worth of picture, placed for the
        // section centred, leaves its top and bottom bare
        // (schlueterplumbing.com's 1269px services section: 200px of white
        // over its white "PLUMBING SERVICES" heading). Grow the picture
        // until it covers the section, about the same centre. A picture
        // that repeats in that direction has no bare part to cover.
        const rep = at(layers(cs.backgroundRepeat), i).split(/\s+/);
        const repX = !/no-repeat/.test(rep[0]) && !/^repeat-y$/.test(rep[0]);
        const repY = !/no-repeat/.test(rep[rep.length - 1]) && !/^repeat-x$/.test(rep[0]);
        const bareX = !repX && (x > 0.5 || x + w < r.width - 0.5);
        const bareY = !repY && (yy > 0.5 || yy + h < r.height - 0.5);
        if ((bareX || bareY) && w > 0 && h > 0 && w >= vw - 1 && h >= vh - 1) {
          const s = Math.max(1, r.width / w, r.height / h);
          const cx = x + w / 2, cy = yy + h / 2;
          w *= s; h *= s;
          x = Math.min(0, Math.max(r.width - w, cx - w / 2));
          yy = Math.min(0, Math.max(r.height - h, cy - h / 2));
        }
        out.att.push('scroll');
        out.size.push(`${w}px ${h}px`);
        out.pos.push(`${x}px ${yy}px`);
      }
      unwrapped.push({ el, style: el.getAttribute('style') });
      el.style.setProperty('background-attachment', out.att.join(', '), 'important');
      el.style.setProperty('background-size', out.size.join(', '), 'important');
      el.style.setProperty('background-position', out.pos.join(', '), 'important');
    }
  }

  // A small sticky element told to stick in the lower half of the screen
  // (Loops' "Book a demo" card, `top: calc(100vh - …)`) is a floating button
  // that follows the reader, not a heading. Put back in flow it lands in
  // the middle of the content, so it's hidden like the other extras. So is
  // a small one stuck by its bottom edge (`top: auto; bottom: 24px`): it
  // rides the bottom of the screen, the way a "back to top" button or a
  // floating call button does (www.louvre.fr's is a zero-height box whose
  // button hangs out of it, measured by what it holds).
  function floatsLow(el, cs) {
    const top = parseFloat(cs.top);
    const byBottom = cs.top === 'auto' && cs.bottom !== 'auto';
    const r = screenBox(el);
    return (top >= window.innerHeight * 0.5 || byBottom) && !!r && r.width > 0 && r.height > 0 &&
      r.height < window.innerHeight * 0.3 && r.width < document.documentElement.clientWidth * 0.5;
  }

  function settleOverlays() {
    allElements().forEach((el) => {
      const cs = getComputedStyle(el);
      if (cs.position === 'sticky') {
        stickySeen.add(el);
        const win = stickyBackdrop(el);
        if (win) {
          // Held where it shows with its section in the middle of the
          // window (at the top of the page, with the page at its top):
          // back in its box's flow, and moved down it to there.
          const r = el.getBoundingClientRect(), pr = el.parentElement.getBoundingClientRect(), wr = win.getBoundingClientRect();
          const y = scroller.scrollTop;
          const at = Math.max(0, wr.top + y + (wr.height - r.height) / 2);
          unwrapped.push({ el, style: el.getAttribute('style') });
          for (const [k, v] of [['position', 'relative'], ['top', `${Math.round(at - (pr.top + y))}px`], ['bottom', 'auto'], ['left', 'auto'], ['right', 'auto']]) el.style.setProperty(k, v, 'important');
          stickyHeaders.delete(el);
        } else if (floatsLow(el, cs)) overlays.set(el, 'extra');
        else if (!inHeaderZone(el) && (!isPinnedSection(el) || inStickyDeck(el))) el.setAttribute('data-cleanshot-unstick', '');
      } else if (cs.position === 'fixed' && el.classList.contains('Parallax-item')) {
        el.setAttribute('data-cleanshot-parallax', '');
      } else if (cs.position === 'fixed' && clippedByAncestor(el)) {
        unwrapped.push({ el, style: el.getAttribute('style') });
        el.style.setProperty('position', 'absolute', 'important');
        el.style.setProperty('inset', '0', 'important');
        el.style.setProperty('width', '100%', 'important');
        el.style.setProperty('height', '100%', 'important');
        el.querySelectorAll('img, video').forEach((media) => {
          unwrapped.push({ el: media, style: media.getAttribute('style') });
          media.style.setProperty('height', '100%', 'important');
          media.style.setProperty('object-fit', 'cover', 'important');
        });
      } else if (cs.position === 'fixed') {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.width <= 16 && r.height >= 60) {
          unwrapped.push({ el, style: el.getAttribute('style') });
          el.style.setProperty('visibility', 'hidden', 'important');
        }
      }
    });
  }

  // The page can move under the capture between two tiles: a carousel that
  // resizes to each slide (Premier Roofing's testimonials swing by 300px), a
  // header that shrinks once the page scrolls, an embed that loads late. To
  // tell the worker where the next tile belongs, note a few pieces of
  // ordinary page content in the lower part of each tile, where the next
  // one overlaps it, and on the next tile measure how far they moved.
  function pinnedToScreen(el) {
    for (let a = el; a && a !== document.body; a = a.parentElement) {
      if (/^(fixed|sticky)$/.test(getComputedStyle(a).position)) return true;
    }
    return false;
  }

  // Sampled from the bottom third of the screen, where the next tile picks
  // up. Each piece must start close above the point it was found at, so a
  // big section box whose top sits far away (above a carousel that resizes)
  // doesn't stand in for the content at the seam.
  function recordAnchors() {
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const y = scroller.scrollTop;
    const seen = new Set();
    anchors = [];
    anchorsHeight = pageHeight();
    // (The last thing on the page that takes up room, wherever it is.)
    anchorsTail = null;
    const every = document.body.getElementsByTagName('*');
    for (let i = every.length - 1; i >= 0 && i >= every.length - 400; i--) {
      const r = every[i].getBoundingClientRect();
      if (r.height > 0 && r.width > 0 && !pinnedToScreen(every[i])) { anchorsTail = { el: every[i], y: r.top + y }; break; }
    }
    for (let row = 0; row < 6; row++) {
      for (let col = 0; col < 7; col++) {
        const py = vh * (0.7 + 0.05 * row);
        const el = document.elementFromPoint(vw * (col + 0.5) / 7, py);
        if (!el || seen.has(el) || el === document.body || el === document.documentElement) continue;
        seen.add(el);
        const r = el.getBoundingClientRect();
        if (r.height === 0 || r.top < py - 300 || pinnedToScreen(el)) continue;
        anchors.push({ el, y: r.top + y });
      }
    }
  }

  // How far the content noted on the last tile has moved since, in page px
  // (positive: it moved down). Null when too few pieces agree to trust.
  // A piece pinned to the screen since (a column a script made sticky) left
  // the page's flow; where it went says nothing about the content.
  function measureDrift() {
    const y = scroller.scrollTop;
    const deltas = anchors
      .filter((a) => a.el.isConnected && !pinnedToScreen(a.el))
      .map((a) => ({ a, r: a.el.getBoundingClientRect() }))
      .filter(({ r }) => r.height > 0)
      .map(({ a, r }) => r.top + y - a.y)
      .sort((p, q) => p - q);
    if (deltas.length < 3) return null;
    const mid = deltas[deltas.length >> 1];
    const agree = deltas.filter((d) => Math.abs(d - mid) <= 2).length;
    if (agree < Math.max(3, deltas.length / 2)) return null;
    // Content that moved down or up the page because something above it
    // grew or shrank takes the rest of the page with it: the page's end
    // (it is longer or shorter by as much), or at least the last thing on
    // it. Pieces that moved while neither did moved on their own: a window
    // the page slides about, a column on its way to its place (posthog.com,
    // a desktop of windows, under load: the pieces noted sat in one that
    // settled 88px lower, the tile was placed 88px up, and so was every
    // tile after it; the capture ended 300px short). Not a measure of the
    // page then: the worker goes by where the page scrolled to and by what
    // the shots show.
    if (Math.abs(mid) > 2 && Math.abs((pageHeight() - anchorsHeight) - mid) > 8) {
      const tail = anchorsTail && anchorsTail.el.isConnected ? anchorsTail.el.getBoundingClientRect().top + y - anchorsTail.y : null;
      if (tail == null || Math.abs(tail - mid) > 8) return null;
    }
    return mid;
  }

  // Canvases on screen: a WebGL image effect (Squarespace's section and
  // image effects on boulderlanddesign.com) or an animation draws them
  // itself, by the scroll or the clock, out of reach of the stylesheet, so
  // they can't be held still. The worker takes each one that fits on a
  // screen whole from one shot, and reports the ones it couldn't.
  // The same goes for everything else whose content runs on a clock the
  // capture can't stop: a frame from another site (a YouTube or Vimeo
  // player, a Google map), which the extension can't reach into; a video
  // that is still playing when the tile is shot (the page started it again,
  // or it never had a frame to stop on); and elements the page keeps
  // changing on its own (see watchRestless). A wrapper taller than two
  // screens that the page restyles (a body class, a section marked as
  // visited) says nothing about where the motion is, so it's left out.
  let frameSeen = new WeakMap(); // frame from another site -> when it came on screen (null: off screen)
  const frameWatch = new IntersectionObserver((list) => {
    for (const e of list) frameSeen.set(e.target, e.isIntersecting ? (frameSeen.get(e.target) ?? e.time) : null);
  });
  function liveRegions() {
    const vh = window.innerHeight;
    const vw = document.documentElement.clientWidth;
    const out = [];
    // What shows of it: a background video frame is often made larger than
    // its section (r-o.com's Vimeo hero runs 212px above and below) and cut
    // to it by the section's overflow, so it's only as tall as the section.
    // A slider's track, slid sideways by thousands of pixels, lies outside
    // the window it is seen through; it shows as that window.
    const shownRect = (el) => {
      const b = el.getBoundingClientRect();
      let top = b.top, bottom = b.bottom, left = b.left, right = b.right;
      let win = null;
      for (let a = el.parentElement, k = 0; a && a !== document.body && k < 30; a = a.parentElement, k++) {
        const cs = getComputedStyle(a);
        const clip = cs.clipPath !== 'none';
        const cy = clip || cs.overflowY !== 'visible', cx = clip || cs.overflowX !== 'visible';
        if (!cx && !cy) continue;
        const p = a.getBoundingClientRect();
        if (cy) { top = Math.max(top, p.top); bottom = Math.min(bottom, p.bottom); }
        if (cx) {
          if (!win) win = p;
          left = Math.max(left, p.left); right = Math.min(right, p.right);
        }
      }
      if (right - left < 1 && win && b.bottom > win.top && b.top < win.bottom) ({ left, right } = win);
      return { top, bottom, left, right, width: right - left, height: bottom - top };
    };
    const add = (el, kind) => {
      const r = shownRect(el);
      if (r.width < 100 || r.height < 60 || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) return;
      if (kind === 'moving' && r.height > 2 * vh) return;
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || pinnedToScreen(el)) return;
      if (!liveIds.has(el)) liveIds.set(el, ++liveCount);
      // (Outwards: a frame that starts half a pixel into a row paints part of
      // that row, which must come from the same shot as the rest of it.)
      out.push({ id: liveIds.get(el), kind, top: Math.floor(r.top), bottom: Math.ceil(r.bottom), left: Math.floor(Math.max(0, r.left)), right: Math.ceil(Math.min(vw, r.right)) });
    };
    // (A still that stands in for a canvas or video holds one frame.)
    document.querySelectorAll('canvas:not([data-cleanshot-still])').forEach((el) => add(el, 'canvas'));
    document.querySelectorAll('iframe, embed, object').forEach((el) => {
      let reachable = false;
      try { reachable = !!el.contentDocument; } catch (_) {}
      if (reachable) return;
      add(el, 'frame');
      // (How long it has been on screen without a break, for the worker's
      // wait for it to finish painting.)
      if (!frameSeen.has(el)) { frameSeen.set(el, null); frameWatch.observe(el); }
      const since = frameSeen.get(el);
      const r = out[out.length - 1];
      if (r && r.id === liveIds.get(el)) {
        r.shownMs = since == null ? 0 : Math.round(performance.now() - since);
        // (A player that takes commands can be moved off a frame that
        // shows nothing: see 'playerSeek'.)
        r.player = PLAYERS.some(([re]) => re.test(el.src || ''));
      }
    });
    for (const v of frozenVideos.keys()) if (v.isConnected && !v.paused) add(v, 'video');
    // A small part that changes (a slider's dots, a line of text a demo
    // types out, a counter) stands for the nearest box around it big enough
    // to matter: the slider, the card.
    // Slides that take turns (a crossfade gallery: each changes only as it
    // comes in or goes out, and the hidden ones can't be seen) stand for
    // what holds them once two of them have been seen changing.
    const moving = new Set();
    const siblings = new Map();
    for (const el of restless) if (el.isConnected && el.parentElement) siblings.set(el.parentElement, (siblings.get(el.parentElement) || 0) + 1);
    for (const el of restless) {
      if (!el.isConnected) { restless.delete(el); continue; }
      let box = siblings.get(el.parentElement) >= 2 ? el.parentElement : el;
      for (let k = 0; box && box !== document.body && k < 8; k++, box = box.parentElement) {
        const r = box.getBoundingClientRect();
        if (r.width >= 100 && r.height >= 60) break;
      }
      if (!box || box === document.body || moving.has(box) || box.closest('[data-cleanshot-clone]')) continue;
      moving.add(box);
      add(box, 'moving');
    }
    return out;
  }

  function restore() {
    // Newest first, so an element changed twice ends up with its original style.
    for (const { el, style } of unwrapped.reverse()) {
      if (style === null) el.removeAttribute('style');
      else el.setAttribute('style', style);
    }
    unwrapped = [];
    hiddenEls.forEach(unhide);
    hiddenEls = [];
    for (const el of inflow) {
      el.removeAttribute('data-cleanshot-inflow');
      dropInflowInline(el);
      ['--cleanshot-top', '--cleanshot-left', '--cleanshot-width'].forEach((p) => el.style.removeProperty(p));
    }
    inflow = new Set();
    flowBoxes = new Map();
    for (const [v, { wasPlaying }] of frozenVideos) {
      if (wasPlaying) v.play().catch(() => {});
    }
    frozenVideos = new Map();
    pausedAnimations.forEach((anim) => anim.play());
    pausedAnimations = [];
    clockHeld = false;
    settleSilent = false;
    document.documentElement.removeAttribute('data-cleanshot-shot');
    retried = new WeakSet();
    failedImages = new Set();
    brokenIds = new WeakMap();
    for (const { f, play, resume } of players) {
      if (resume && f.isConnected) try { f.contentWindow.postMessage(play, '*'); } catch (_) {}
    }
    players = [];
    if (restlessWatch) restlessWatch.disconnect();
    restlessWatch = null;
    restless = new Set();
    changedOnce = new WeakMap();
    for (const el of pinned) {
      el.removeAttribute('data-cleanshot-hold');
      HOLD.forEach(([, css]) => el.style.removeProperty(`--cleanshot-${css}`));
    }
    pinned = new Set();
    document.querySelectorAll('[data-cleanshot-clone]').forEach((el) => el.remove());
    document.querySelectorAll('[data-cleanshot-filmed]').forEach((el) => el.removeAttribute('data-cleanshot-filmed'));
    document.querySelectorAll('[data-cleanshot-unstick]').forEach((el) => el.removeAttribute('data-cleanshot-unstick'));
    document.querySelectorAll('[data-cleanshot-keep]').forEach((el) => {
      el.removeAttribute('data-cleanshot-keep');
      el.style.removeProperty('--cleanshot-height');
    });
    clones = [];
    photos = 0;
    prefilmed = [];
    notes = [];
    stops = [];
    for (const { el } of held) {
      el.removeAttribute('data-cleanshot-fade');
      el.removeAttribute('data-cleanshot-fade-tf');
      el.removeAttribute('data-cleanshot-probe');
      el.style.removeProperty('--cleanshot-op');
      el.style.removeProperty('--cleanshot-tf');
      el.style.removeProperty('--cleanshot-tr');
    }
    held = [];
    tileOps = new WeakMap();
    scrollLinked = new Map();
    topOffsets = new Map();
    topLooks = new Map();
    fades = new Map();
    backdrops = new Map();
    pageColors = new Map();
    document.querySelectorAll('[data-cleanshot-parallax]').forEach((el) => el.removeAttribute('data-cleanshot-parallax'));
    document.querySelectorAll('[data-cleanshot-unpin]').forEach((el) => el.removeAttribute('data-cleanshot-unpin'));
    document.querySelectorAll('[data-cleanshot-spacer]').forEach((el) => {
      el.removeAttribute('data-cleanshot-spacer');
      el.style.removeProperty('--cleanshot-pad');
    });
    firstScreen = new Map();
    releaseFirstLooks();
    firstLooks = new Map();
    stickySeen = new WeakSet();
    lateSorted = new WeakSet();
    filming = null;
    filmNoted = [];
    filmTops = { at: null, of: new Map() };
    filmParts = null;
    filmEdge = new Map();
    anchors = [];
    stickyHeaders = new Set();
    overlays = new Map();
    if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
    styleEl = null;
    scroller.scrollTo(0, originalScrollY);
  }

  // A page that plays by the scroll, captured as a film. Some pages aren't
  // a tall sheet moved past the window, but a show the window watches: one
  // canvas fixed to the window draws the scene for wherever the scroll is
  // (lenis.darkroom.engineering's chrome hand, behind every section), the
  // page's colours turn with it, and nothing of that can be put into the
  // page's flow or copied: the capture came out black where the scene was,
  // with the sections' text missing. Others don't scroll at all: the
  // document is one screen tall, and a script moves the content, or flies a
  // camera, by the wheel (lusion.co, www.igloo.inc), so the capture was the
  // first screen and nothing else. Such a page is captured the way a
  // visitor sees it: left to run, moved one screen at a time, by scrolling
  // it or by turning the wheel for it, and the window shot each time once
  // it holds still. The worker lays the shots one under another (see
  // stitchFilm in background.js). Where the page scrolls its content past,
  // they join into the page; where it holds a section and plays it, they
  // are its stages, one for each screen of scrolling.

  // A canvas fixed to the window, over half of it, with something drawn on
  // it. (Read in a frame callback, after the page's own: a WebGL canvas
  // keeps its picture only through the frame that drew it. One that can't
  // be read counts as drawn.)
  async function fixedScene() {
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const fixed = (el) => {
      for (let a = el; a && a !== document.documentElement; a = a.parentElement) {
        if (getComputedStyle(a).position === 'fixed') return true;
      }
      return false;
    };
    const big = allElements().filter((c) => {
      if (c.tagName !== 'CANVAS') return false;
      const r = c.getBoundingClientRect();
      const w = Math.min(vw, r.right) - Math.max(0, r.left), h = Math.min(vh, r.bottom) - Math.max(0, r.top);
      return w > 0 && h > 0 && w * h >= vw * vh * 0.5 && fixed(c) &&
        (!c.checkVisibility || c.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
    });
    if (!big.length) return false;
    // (Shrunk with every pixel counted: a scene of thin lines, or one
    // small mark, falls between the points a quick shrink picks.)
    const probe = document.createElement('canvas');
    probe.width = 64;
    probe.height = 40;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    for (let k = 0; k < 3; k++) {
      await raf();
      for (const c of big) {
        try {
          ctx.clearRect(0, 0, 64, 40);
          if (c.width && c.height) ctx.drawImage(c, 0, 0, 64, 40);
          const px = ctx.getImageData(0, 0, 64, 40).data;
          for (let i = 3; i < px.length; i += 4) if (px[i] > 0) return true;
        } catch (_) { return true; }
      }
    }
    return false;
  }

  // Turn the wheel for the page: the events a visitor's wheel sends, to
  // whatever is under the middle of the window, from where they bubble up
  // to the document and the window. Scripts that move a page by the wheel
  // read the distance from them and don't ask whether a hand sent them.
  async function wheelBy(dy) {
    const x = Math.round(document.documentElement.clientWidth / 2), y = Math.round(window.innerHeight / 2);
    // (The innermost thing there, as for a real wheel: a scene's canvas can
    // sit in a shadow root, www.igloo.inc's, and listens there itself.)
    let el = document.elementFromPoint(x, y) || document.body;
    for (let root = shadowOf(el), k = 0; root && k < 8; root = shadowOf(el), k++) {
      const inner = root.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    for (let left = dy; Math.abs(left) > 0.5;) {
      const d = Math.sign(left) * Math.min(100, Math.abs(left));
      left -= d;
      try {
        // (False when a script took the turn for itself: it moves the page.)
        if (!el.dispatchEvent(new WheelEvent('wheel', { deltaY: d, deltaMode: 0, bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, screenX: x, screenY: y }))) wheelBy.taken = true;
      } catch (_) {}
      await sleep(16);
    }
  }

  // The page has stopped writing to itself: nothing changed in it for a
  // moment (a script easing things towards the scroll position writes every
  // frame until it arrives), and what was fading or sliding in has arrived.
  // False when it was still at it after `maxMs`. What a canvas draws isn't
  // seen from here: the worker settles that by sight, shot against shot.
  function pageStill(minMs, maxMs) {
    return new Promise((resolve) => {
      const t0 = performance.now();
      let last = t0;
      const mo = new MutationObserver((list) => {
        if (list.some((m) => { const t = m.target.nodeType === 1 ? m.target : m.target.parentElement; return !(t && restless.has(t)); })) last = performance.now();
      });
      mo.observe(document.documentElement, { subtree: true, attributes: true, childList: true, characterData: true });
      const tick = () => {
        const now = performance.now();
        if (finishAnimations(document, true)) last = now;
        if ((now - last >= 150 && now - t0 >= minMs) || now - t0 >= maxMs) {
          mo.disconnect();
          resolve(now - t0 < maxMs);
          return;
        }
        setTimeout(tick, 50);
      };
      setTimeout(tick, 50);
    });
  }

  // How far a turn of the wheel moved the page's content up, in px: pieces
  // of it noted across the screen before the turn, and where they are
  // after. A script makes what it will of a turn (its own speed, its own
  // end), so the distance is read off the page rather than assumed. Null
  // when too few pieces agree: the page isn't moved as a sheet there (a
  // scene flown through, slides that take turns).
  let filmTops = { at: null, of: new Map() };   // big things on the last screen filmed, and where they sat
  let filmParts = null;                         // what the last screen filmed showed, piece by piece (filmContent)
  let filmEdge = new Map();                     // the pieces that crossed its bottom edge, in the page

  // What a screen shows that a join between two shots must not cut: each
  // piece of the page's own content on it (a run of text, a picture, a
  // control, a box with a ground or an edge of its own), where it sits on
  // screen and how much it shows. Not what is fixed to the window from the
  // top of the page (a scene, a backdrop): that is the same place on every
  // screen, and no join can keep it whole.
  function filmContent() {
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const out = new Map();
    const shows = new Map();
    const opacity = (el) => {
      if (!el || el === document.documentElement) return 1;
      if (shows.has(el)) return shows.get(el);
      const cs = getComputedStyle(el);
      const v = (cs.visibility === 'hidden' ? 0 : Number(cs.opacity)) * opacity(el.parentElement);
      shows.set(el, v);
      return v;
    };
    const fixedAtTop = (el) => { for (let a = el; a && a !== document.body; a = a.parentElement) if (overlays.has(a) && !lateSorted.has(a)) return true; return false; };
    for (const el of allElements()) {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) continue;
      let piece = /^(IMG|VIDEO|svg|CANVAS|PICTURE|BUTTON|INPUT|IFRAME)$/.test(el.tagName);
      if (!piece) for (let n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 3 && n.nodeValue.trim()) { piece = true; break; }
      if (!piece) {
        // (A picture set as a background, whatever its size; a box with a
        // ground or an edge of its own, unless it is a whole section.)
        const cs = getComputedStyle(el);
        piece = cs.backgroundImage.includes('url(') || (r.height < vh * 0.9 && (cs.backgroundImage !== 'none' || !/rgba\([^)]*,\s*0\)|transparent/.test(cs.backgroundColor) || parseFloat(cs.borderTopWidth) > 0));
      }
      if (!piece || fixedAtTop(el)) continue;
      out.set(el, { top: r.top, bottom: r.bottom, shows: opacity(el) });
    }
    return out;
  }

  // The strip two shots share (`ov` rows at the top of this one): for each
  // place a join could go (before row 0, 1, ... `ov`), what it would cut
  // through. 2: a piece of content that isn't in both shots the same
  // (moved against the page, grown, faded, swapped: the page plays it by
  // the scroll, or on its own); 1: a piece that is; 0: nothing. A join
  // belongs in the clear, or failing that through what sat still; never
  // through what changed. A join at a piece's edge cuts nothing. `shift`
  // is how far the page's content moved up between the shots.
  function filmStrip(was, now, shift, ov) {
    const cuts = new Uint8Array(Math.max(0, Math.round(ov)) + 1);
    const mark = (top, bottom, v) => {
      for (let c = Math.max(0, Math.floor(top) + 2); c <= Math.min(cuts.length - 1, Math.ceil(bottom) - 2); c++) if (cuts[c] < v) cuts[c] = v;
    };
    for (const el of new Set([...was.keys(), ...now.keys()])) {
      const p = was.get(el), c = now.get(el);
      if ((!p || p.shows < 0.02) && (!c || c.shows < 0.02)) continue;
      const same = !!p && !!c && Math.abs(c.top - (p.top - shift)) <= 1.5 && Math.abs((c.bottom - c.top) - (p.bottom - p.top)) <= 1.5 && Math.abs(c.shows - p.shows) <= 0.05;
      if (same) mark(c.top, c.bottom, 1);
      // (Where it was and where it is, as one stretch.)
      else mark(Math.min(c ? c.top : Infinity, p ? p.top - shift : Infinity), Math.max(c ? c.bottom : -Infinity, p ? p.bottom - shift : -Infinity), 2);
    }
    return Array.from(cuts);
  }

  let filmNoted = [];
  function filmNote() {
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const seen = new Set();
    filmNoted = [];
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 7; col++) {
        const el = document.elementFromPoint(vw * (col + 0.5) / 7, vh * (row + 0.5) / 8);
        if (!el || seen.has(el) || el === document.body || el === document.documentElement) continue;
        seen.add(el);
        const r = el.getBoundingClientRect();
        if (r.height === 0 || r.height > vh * 1.5) continue;
        filmNoted.push({ el, top: r.top });
      }
    }
  }
  function filmMoved() {
    const deltas = filmNoted.filter((a) => a.el.isConnected).map((a) => ({ a, r: a.el.getBoundingClientRect() }))
      .filter(({ r }) => r.height > 0).map(({ a, r }) => a.top - r.top).sort((p, q) => p - q);
    filmMoved.sure = false;
    if (deltas.length < 4) return null;
    const mid = deltas[deltas.length >> 1];
    const agree = deltas.filter((d) => Math.abs(d - mid) <= 2).length;
    // (Nearly all of them: the page moved as one sheet.)
    filmMoved.sure = agree >= Math.max(6, deltas.length * 0.7);
    return agree >= Math.max(4, deltas.length / 2) ? Math.round(mid) : null;
  }

  // The page eases its content towards where the wheel sent it (lusion.co
  // takes over a second and a half): wait until it has arrived, by the
  // pieces noted, before the screen is measured and shot. Nothing to go by
  // (a scene on a canvas): the worker settles it by sight.
  async function wheelArrived() {
    const t0 = performance.now();
    for (let was = filmMoved(), same = 0; performance.now() - t0 < 4000;) {
      await sleep(100);
      const m = filmMoved();
      if (m == null && performance.now() - t0 >= 600) break;
      same = m != null && was != null && Math.abs(m - was) < 1 ? same + 1 : 0;
      if (same >= 3) break;
      was = m;
    }
  }

  // (Of what turned up fixed while a film was shot.)
  function filmExtra(el) {
    if (el.matches(DIALOG) || isScrimOrDialog(el)) return true;
    const r = el.getBoundingClientRect();
    return r.width * r.height < document.documentElement.clientWidth * window.innerHeight * 0.15 && pressable(el);
  }

  // What about the page says it plays by the scroll: a script that eases
  // its scrolling (known by the marks the common ones leave), sections
  // stuck to the window through a scroll distance of their own (cards of a
  // deck aside), sections a script pins.
  function filmFacts() {
    const vh = window.innerHeight;
    const root = document.documentElement;
    const smooth = /\b(lenis|has-scroll-smooth|locomotive)/.test(root.className + ' ' + document.body.className) ||
      !!document.querySelector('[data-scroll-container], #smooth-wrapper, [data-lenis-prevent], [data-scroll-section]');
    let stuck = 0;
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el);
      if (cs.position !== 'sticky') continue;
      const r = el.getBoundingClientRect();
      const p = el.parentElement && el.parentElement.getBoundingClientRect();
      if (r.height >= vh * 0.6 && r.width >= document.documentElement.clientWidth * 0.5 && p && p.height - r.height >= vh * 0.5 && !inStickyDeck(el)) stuck++;
    }
    return { smooth, stuck, spacers: document.querySelectorAll('.pin-spacer').length };
  }

  // Whether this page is one to film, and how it is moved.
  async function filmProbe() {
    wheelBy.taken = false;
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    if (scroller.scrollHeight > vh + 10) {
      const facts = filmFacts();
      // A page that eases its scrolling and pins section after section is
      // choreographed from end to end: its script carries the sections on
      // and off the screen from positions it measured when the page
      // loaded (www.agcsf.com: six of them on a sideways conveyor), and
      // laid out as a sheet they came out empty or cut. Filmed.
      if (facts.smooth && facts.stuck >= 3) return { how: 'scroll', why: 'pinned', ...facts };
      if (!(await fixedScene())) return { how: null, why: 'scene', ...facts };
      // (Still there a screen and a half down: a scene behind the first
      // screen only is part of that screen.)
      const y0 = scroller.scrollTop;
      scroller.scrollTo(0, y0 + Math.round(vh * 1.5));
      await sleep(250);
      const stays = scroller.scrollTop > y0 + vh && await fixedScene();
      scroller.scrollTo(0, y0);
      await sleep(250);
      // A scene behind a page that is otherwise a sheet (www.tribe.ai's
      // orbits behind its text and cards) is a backdrop: the usual capture
      // carries it along. With sections pinned to the window over it, the
      // page is a show the scene is part of (lenis.darkroom.engineering:
      // the hand turns, the colours change, the sections play): filmed.
      return { how: stays && facts.stuck + facts.spacers > 0 ? 'scroll' : null, why: 'scene', scene: !!stays, ...facts };
    }
    // One screen tall. A box inside it that scrolls is the page (see
    // unwrapInnerScroller); otherwise see whether the wheel moves it.
    if (allElements().some((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 50)) return null;
    const shot = async () => { const c = await shootBand(0, 0, vw, vh); return c && photoMarks(c); };
    const diff = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]); return d / a.length; };
    const a = await shot();
    if (!a) return null;
    await sleep(900);
    const b = await shot();
    if (!b) return null;
    // (Two turns: a scene flown through with some weight to it,
    // www.igloo.inc's, hardly stirs on the first.
    // And time to answer: what a canvas does isn't seen from here.)
    filmNote();
    await wheelBy(vh);
    await pageStill(700, 1500);
    await wheelBy(vh);
    await pageStill(1200, 1800);
    const down = filmMoved();
    const c = await shot();
    // And back as far: a scene that goes round has no top to stop at. A
    // page whose content moved has one: turned back until it moves no
    // further (its script may make more of a turn one way than the other).
    filmNote();
    await wheelBy(-2 * vh);
    await wheelArrived();
    for (let k = 0; down != null && Math.abs(down) >= 2 && k < 6; k++) {
      filmNote();
      await wheelBy(-vh);
      await wheelArrived();
      const m = filmMoved();
      if (m == null || Math.abs(m) < 2) break;
    }
    await pageStill(300, 1500);
    if (!c) return null;
    // (Against what it does left alone: a slideshow or a video changes the
    // screen with no wheel turned.)
    const idle = diff(a, b), moved = diff(b, c);
    // Or the page says so itself: a script that cancels the turns of the
    // wheel keeps them for its own use. (By looks alone a grey scene flown
    // through, www.igloo.inc's, changes no more than it stirs left alone.)
    const taken = !!wheelBy.taken;
    return { how: taken || (moved >= 3 && moved >= idle * 2) ? 'wheel' : null, why: 'wheel', idle: Math.round(idle * 10) / 10, moved: Math.round(moved * 10) / 10, taken };
  }


  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
      try {
        if (msg.cmd === 'wake') {
          // (Watched from once the page has settled after waking: what the
          // woken scripts do as they start up is setting up, not a clock.)
          const woke = await wakePage();
          watchRestless();
          sendResponse({ ok: true, ...woke });
        } else if (msg.cmd === 'prefilm') {
          lapStart();
          await prefilm();
          lap('prefilm');
          sendResponse({ ok: true, filmed: prefilmed.length, times: lapTimes() });
        } else if (msg.cmd === 'filmProbe') {
          const film = await filmProbe().catch(() => null);
          sendResponse({ ok: true, film });
        } else if (msg.cmd === 'filmStart') {
          lapStart();
          originalScrollY = scroller.scrollTop || window.scrollY || 0;
          // (A page that scrolls a box inside it is handed its scrolling
          // back first, as for the usual capture.)
          unlockScroll();
          unwrapInnerScroller();
          // (Asked for without saying how: by scrolling, if the page scrolls.)
          const how = msg.how === 'auto' ? (scroller.scrollHeight > window.innerHeight + 10 ? 'scroll' : 'wheel') : msg.how;
          filming = { how };
          pauseLoopingAnimations();
          injectStyle();
          if (how === 'scroll') scroller.scrollTo(0, 0);
          await raf();
          await raf();
          await waitForFonts();
          findStickyHeaders();
          // What sticks beside the page's content, or over it card by card,
          // has a place of its own in the page's flow and goes back there,
          // as in the usual capture: a heading stuck beside a list would
          // repeat on every screen of the film, and a deck's cards lie one
          // over another (www.tribe.ai, filmed for the scene it draws
          // behind the page). A section pinned to the whole window stays:
          // that one plays, and the screens are its stages.
          for (const el of allElements()) {
            const cs = getComputedStyle(el);
            if (cs.position !== 'sticky') continue;
            stickySeen.add(el);
            if (floatsLow(el, cs)) overlays.set(el, 'extra');
            else if (!inHeaderZone(el) && (!isPinnedSection(el) || inStickyDeck(el))) el.setAttribute('data-cleanshot-unstick', '');
          }
          sortOverlays(true);
          lap('filmStart');
          sendResponse({
            ok: true,
            how,
            pageHeight: Math.min(pageHeight(), MAX_PAGE_HEIGHT),
            viewportHeight: window.innerHeight,
            pageWidth: document.documentElement.clientWidth,
            dpr: window.devicePixelRatio || 1,
            times: lapTimes()
          });
        } else if (msg.cmd === 'filmFrame') {
          lapStart();
          walked = null;
          covered = [];
          if (filming.how === 'scroll') scrollPage(msg.y);
          else if (msg.index > 0) {
            filmNote();
            await wheelBy(msg.wheel || window.innerHeight);
            await wheelArrived();
          }
          await raf();
          await raf();
          lap('scroll');
          hideOverlays(msg.index, true);
          await waitForVisibleImages(800);
          lap('images');
          // (A page moved by the wheel has been waited for already.)
          const still = await pageStill(250, filming.how === 'wheel' && msg.index > 0 ? 500 : 1500);
          lap('still');
          await waitForVisibleImages(800);
          hideOverlays(msg.index, true);
          await raf();
          await raf();
          lap('frames');
          // (Nothing on screen that changes without the page being written
          // to: one shot is enough for the worker.)
          const vh = window.innerHeight;
          const calm = still && !allElements().some((el) => {
            if (!/^(CANVAS|VIDEO|IFRAME)$/.test(el.tagName)) return false;
            const r = el.getBoundingClientRect();
            return r.width >= 40 && r.height >= 40 && r.bottom > 0 && r.top < vh && (!el.checkVisibility || el.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
          });
          // Something the page holds in place over the scroll here (a
          // section stuck to the window, a panel a script fixed there
          // since the top): this screen is a stage of it, not a stretch
          // of the page's flow.
          const vw = document.documentElement.clientWidth;
          const stuck = filming.how === 'wheel' || allElements().some((el) => {
            const cs = getComputedStyle(el);
            if (cs.position !== 'sticky' && !(cs.position === 'fixed' && lateSorted.has(el))) return false;
            if (stickyHeaders.has(el) || el.hasAttribute('data-cleanshot-hide') || /^(nav|extra)$/.test(overlays.get(el) || '')) return false;
            const r = el.getBoundingClientRect();
            const w = Math.min(vw, r.right) - Math.max(0, r.left), h = Math.min(vh, r.bottom) - Math.max(0, r.top);
            if (w <= 0 || h <= 0 || w * h < vw * vh * 0.04) return false;
            if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
            if (cs.position === 'fixed') return true;
            // (Stuck: at its sticking place, its parent's top gone past it.)
            const top = parseFloat(cs.top);
            return Number.isFinite(top) && Math.abs(r.top - top) <= 2 && el.parentElement && el.parentElement.getBoundingClientRect().top < r.top - 2;
          });
          // Or holds there by moving it against the scroll (a script that
          // pins with a transform): something big on screen that sits
          // where it sat a screen of scrolling ago. (Not what was fixed to
          // the window from the top of the page, a scene or a backdrop,
          // nor anything inside it.)
          let held = false;
          if (filming.how === 'scroll') {
            const y = scroller.scrollTop;
            const tops = new Map();
            const fixedAtTop = (el) => { for (let a = el; a && a !== document.body; a = a.parentElement) if (overlays.has(a) && !lateSorted.has(a)) return true; return false; };
            for (const [fx, fy] of [[0.5, 0.5], [0.25, 0.3], [0.75, 0.3], [0.25, 0.7], [0.75, 0.7]]) {
              for (let a = document.elementFromPoint(vw * fx, vh * fy); a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
                if (tops.has(a)) break;
                const r = a.getBoundingClientRect();
                if (r.width < vw * 0.5 || r.height < vh * 0.4 || r.height > vh * 1.5 || fixedAtTop(a)) continue;
                tops.set(a, r.top);
                if (filmTops.at != null && Math.abs(y - filmTops.at) >= vh * 0.5 && filmTops.of.has(a) && Math.abs(filmTops.of.get(a) - r.top) <= 1) held = true;
              }
            }
            filmTops = { at: y, of: tops };
          }
          // What this screen shows, and the strip it shares with the last
          // (by how far the page moved between them), for the worker to
          // join them in.
          const parts = filmContent();
          const movedBy = filming.how === 'wheel' ? (msg.index > 0 ? filmMoved() : null) : (filmParts && filmParts.at != null ? scroller.scrollTop - filmParts.at : null);
          const strip = filmParts && movedBy != null && movedBy > 0 && movedBy < vh ? filmStrip(filmParts.of, parts, movedBy, vh - movedBy) : null;
          filmParts = { at: filming.how === 'wheel' ? null : scroller.scrollTop, of: parts };
          // What the lower half of this screen shows, piece by piece, in
          // the page: looked at again from half a screen on (filmHalf). A
          // page that plays its content in by the scroll often hasn't
          // finished with what has only just come on screen (a heading
          // whose letters light up once it is well in view, a card on its
          // way to its place), and what crosses the bottom edge is cut by
          // it where the next screen starts. `edge` counts the pieces that
          // give a reason to look: one across the edge, or one not fully
          // showing yet.
          filmEdge = new Map();
          let edge = 0;
          if (filming.how === 'scroll') {
            const at = scroller.scrollTop;
            for (const [el, r] of parts) {
              if (r.bottom <= vh / 2 || r.bottom - r.top > vh * 0.8) continue;
              filmEdge.set(el, { top: r.top + at, height: r.bottom - r.top, shows: r.shows });
              if ((r.top < vh - 2 && r.bottom > vh + 2) || (r.shows < 0.98 && r.top < vh)) edge++;
            }
          }
          sendResponse({
            ok: true, calm, stuck: stuck || held, strip, edge,
            moved: filming.how === 'wheel' && msg.index > 0 ? filmMoved() : null,
            sure: filming.how === 'wheel' && msg.index > 0 && !!filmMoved.sure,
            href: location.href,
            actualY: scroller.scrollTop || window.scrollY || 0,
            pageHeight: pageHeight(),
            maxScroll: Math.max(0, scroller.scrollHeight - vh),
            times: lapTimes()
          });
        } else if (msg.cmd === 'filmHalf') {
          // Half a screen on from the last one shot: do the pieces in its
          // lower half still look as they did there? The rows of this
          // screen those that don't lie in ([from, to), a few px to
          // spare), for the worker to shoot and draw over what it has;
          // null when they all do.
          lapStart();
          walked = null;
          scrollPage(msg.y);
          await raf();
          await raf();
          hideOverlays(msg.index, true);
          await waitForVisibleImages(400);
          // (Until the page has stopped writing to itself: a reveal played
          // letter by letter takes a second or two.)
          const still = await pageStill(200, 2000);
          hideOverlays(msg.index, true);
          await raf();
          const vh = window.innerHeight;
          const at = scroller.scrollTop;
          const shows = new Map();
          const opacity = (el) => {
            if (!el || el === document.documentElement) return 1;
            if (shows.has(el)) return shows.get(el);
            const cs = getComputedStyle(el);
            const v = (cs.visibility === 'hidden' ? 0 : Number(cs.opacity)) * opacity(el.parentElement);
            shows.set(el, v);
            return v;
          };
          let a = Infinity, b = -Infinity;
          for (const [el, was] of filmEdge) {
            if (!el.isConnected) continue;
            const r = el.getBoundingClientRect();
            const now = opacity(el);
            if (was.shows < 0.02 && now < 0.02) continue;
            if (Math.abs(r.top + at - was.top) <= 1.5 && Math.abs(r.height - was.height) <= 1.5 && Math.abs(now - was.shows) <= 0.05) continue;
            // (Where it was and where it is, as one stretch.)
            a = Math.min(a, r.top, was.top - at);
            b = Math.max(b, r.bottom, was.top - at + was.height);
          }
          lap('half');
          const rows = b > a ? [Math.max(0, Math.floor(a) - 4), Math.min(vh, Math.ceil(b) + 4)] : null;
          sendResponse({ ok: true, rows: rows && rows[1] - rows[0] >= 4 ? rows : null, calm: still, actualY: at, times: lapTimes() });
        } else if (msg.cmd === 'hold') {
          clockHeld = true;
          pauseClockAnimations();
          pausePlayers();
          sendResponse({ ok: true });
        } else if (msg.cmd === 'prepare') {
          lapStart();
          watchRestless();
          originalScrollY = scroller.scrollTop || window.scrollY || 0;
          unlockScroll();
          pauseLoopingAnimations();
          injectStyle();
          unwrapInnerScroller();
          lap('setup');
          await preScroll();
          lap('preScroll');
          await waitForFonts();
          lap('fonts');
          await paintBackdrop();
          unpinScrollMagic();
          lap('backdrop');
          await filmPinnedSections();
          lap('filmPinned');
          await settleFixedBackgrounds();
          lap('fixedBackgrounds');
          settleOverlays();
          holdFades();
          findStickyHeaders(); // measured at scroll 0, after preScroll settles
          sortOverlays(true);
          lap('overlays');
          await extendBackdrops();
          lap('extendBackdrops');
          await settleAtTop();
          lap('settleAtTop');
          recordFirstScreen();
          lap('firstScreen');
          await holdScrollLinked();
          lap('scrollLinked');
          // (The visits above left the top once more.)
          scroller.scrollTo(0, 0);
          await firstScreenBack();
          topLooks = new Map();
          lap('firstScreenBack');
          const rawH = pageHeight();
          const capped = Math.min(rawH, MAX_PAGE_HEIGHT);
          if (rawH > MAX_PAGE_HEIGHT) {
            console.warn(`[CleanShot] page height ${rawH}px exceeds cap; capturing first ${MAX_PAGE_HEIGHT}px.`);
          }
          anchors = [];
          sendResponse({
            ok: true,
            pageHeight: capped,
            rawPageHeight: rawH,
            viewportHeight: window.innerHeight,
            pageWidth: document.documentElement.clientWidth,
            dpr: window.devicePixelRatio || 1,
            notes,
            times: lapTimes()
          });
        } else if (msg.cmd === 'tile') {
          lapStart();
          walked = null;
          covered = [];
          unlockScroll();
          if (msg.from != null && msg.from < msg.y) {
            scrollPage(msg.from);
            await raf();
            await raf();
          }
          scrollPage(msg.y);
          await raf();
          await raf();
          lap('scroll');
          await waitForVisibleImages();
          lap('images');
          // Hide once before the settle wait and again after it. Headers
          // that turn fixed on scroll appear within a frame or two, and
          // hiding them only at the last moment isn't always painted by the
          // time the tile is shot. The second pass catches anything slower.
          hideOverlays(msg.index);
          if (msg.index > 0) pinFirstScreen();
          if (msg.index === 0 && msg.keepAnchors) { pinFirstScreen(); restoreFirstLooks(); } else releaseFirstLooks();
          applyFades();
          lap('overlays');
          await sleep(SETTLE_GRACE_MS);
          // What is still fading or sliding in on screen arrives now, and
          // what its arrival sets off (the next step of a staggered reveal)
          // gets a frame to start, twice over.
          for (let k = 0; k < 2 && finishAnimations(document, true); k++) {
            await raf();
            await raf();
          }
          lap('grace');
          // Lazy loaders that wait for the scroll to stop (a debounced
          // handler) only swap their images in during the settle wait.
          await waitForVisibleImages();
          lap('images');
          hideOverlays(msg.index);
          if (msg.index > 0) pinFirstScreen();
          if (msg.index === 0 && msg.keepAnchors) { pinFirstScreen(); restoreFirstLooks(); }
          applyFades();
          lap('overlays');
          noteEntrances();
          lap('entrances');
          await freezeVideos();
          lap('videos');
          let dirty = [];
          if (clockHeld) {
            await waitForSettle();
            lap('settle');
            pauseClockAnimations();
            pausePlayers();
            lap('pause');
            // (A page that plays its videos again when they come into view
            // has had the settle wait to do it: back on their frame first.)
            await freezeVideos();
            lap('videos');
            const st = await requestStills();
            if (st && st.dirty) dirty = st.dirty;
            lap('stills');
          }
          await raf();
          await raf();
          lap('frames');
          // Report where we actually landed (bottom tile clamps short), how
          // far the page moved since the last tile, and how far it scrolls
          // now, measured as late as possible before the shot. A tile shot
          // again out of turn leaves the anchors to the tile it was shot for.
          const drift = msg.keepAnchors ? null : measureDrift();
          if (!msg.keepAnchors) recordAnchors();
          const actualY = scroller.scrollTop || window.scrollY || 0;
          // From here on what is on screen counts as shot, and the page
          // isn't let change it (background.js pageClock).
          if (clockHeld) {
            const shotTo = Math.max(Number(document.documentElement.getAttribute('data-cleanshot-shot')) || 0, Math.ceil(actualY + window.innerHeight));
            document.documentElement.setAttribute('data-cleanshot-shot', String(shotTo));
          }
          // Only where a visitor would see its empty place, and under one
          // name wherever it is: an image in a header the capture hides
          // after the first tile rides along with the screen, at a new page
          // position in every tile (www.clay.com's banner icon: fourteen
          // notices for one image).
          const broken = [...failedImages].filter((img) => img.isConnected && !(img.complete && img.naturalWidth > 0) &&
            img.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })).map((img) => {
            const r = img.getBoundingClientRect();
            if (r.bottom <= 0 || r.top >= window.innerHeight) return null;
            if (!brokenIds.has(img)) brokenIds.set(img, ++brokenCount);
            return { id: brokenIds.get(img), y0: Math.round(r.top + actualY), y1: Math.round(r.bottom + actualY) };
          }).filter((b) => b && b.y1 - b.y0 >= 24);
          // A video meant to play on its own, on screen with no frame to
          // show and nothing standing in for it (its file still loading,
          // or never coming), is an empty box in the capture: said, not
          // left silent. (One that waits for a click and never loaded is
          // the page's choice, and its picture is often drawn over it by
          // something else: www.chrisdriscollplumbing.com's players.) Nor
          // is it empty when a picture stands in for it: the video's own
          // background, or a thumbnail the player lays over it
          // or a second video that did load (www.clcroofing.com's Wistia
          // player plays a preview over the video it hasn't fetched).
          // A video that has played keeps its last frame on screen while
          // it waits for more of its file, whatever its readyState says.
          const shown = (v) => v.played.length > 0 || v.currentTime > 0;
          const pictured = (el) => el.tagName === 'IMG' || el.tagName === 'CANVAS' ||
            (el.tagName === 'VIDEO' && (el.readyState >= 2 || shown(el) || el.hasAttribute('data-cleanshot-stilled'))) ||
            getComputedStyle(el).backgroundImage.includes('url(');
          const stoodFor = (v, r) => {
            if (pictured(v)) return true;
            const root = v.getRootNode();
            for (const [fx, fy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
              const x = r.left + r.width * fx, y = r.top + r.height * fy;
              if (y < 0 || y >= window.innerHeight) continue;
              // Over it or under it: a video with no frame is see-through.
              // (A player keeps its thumbnail in a shadow root of its own.)
              const seen = new Set();
              const look = (scope) => {
                for (const el of scope.elementsFromPoint(x, y)) {
                  if (el === v || seen.has(el)) continue;
                  seen.add(el);
                  const b = el.getBoundingClientRect(), part = b.width * b.height / (r.width * r.height);
                  if (part >= 0.5 && part <= 1.5 && pictured(el)) return true;
                  if (el.shadowRoot && el.shadowRoot !== scope && look(el.shadowRoot)) return true;
                }
                return false;
              };
              if (look(root.elementsFromPoint ? root : document)) return true;
            }
            return false;
          };
          const noFrame = [...frozenVideos].filter(([v, f]) => (v.autoplay || f.wasPlaying) && v.isConnected && v.readyState < 2 && !shown(v) &&
            !v.hasAttribute('data-cleanshot-stilled') && v.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })).map(([v]) => {
            const r = v.getBoundingClientRect();
            return r.width >= 100 && r.height >= 60 && r.bottom > 0 && r.top < window.innerHeight && !stoodFor(v, r) ? { y0: Math.round(r.top + actualY), y1: Math.round(r.bottom + actualY) } : null;
          }).filter(Boolean);
          const live = liveRegions();
          lap('report');
          sendResponse({
            ok: true, actualY, drift, covered, live, broken, noFrame, dirty,
            pageHeight: pageHeight(),
            maxScroll: Math.max(0, scroller.scrollHeight - window.innerHeight),
            times: lapTimes()
          });
        } else if (msg.cmd === 'playerSeek') {
          // A player from another site, paused where it happened to be,
          // can be on a frame that shows nothing: black before a fade in,
          // the dark between two shots of a montage (www.hitt.com's Vimeo
          // hero, one capture in a few: a black first screen). The worker
          // sees that in its shot and asks for another time; the player
          // is put there and paused again.
          let moved = false;
          for (const f of document.querySelectorAll('iframe')) {
            if (liveIds.get(f) !== msg.id) continue;
            const src = f.src || '';
            try {
              if (PLAYERS[0][0].test(src)) {
                f.contentWindow.postMessage({ method: 'setCurrentTime', value: msg.time }, '*');
                f.contentWindow.postMessage({ method: 'pause' }, '*');
                moved = true;
              } else if (PLAYERS[1][0].test(src)) {
                f.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'seekTo', args: [msg.time, true] }), '*');
                f.contentWindow.postMessage(PLAYERS[1][1], '*');
                moved = true;
              }
            } catch (_) {}
          }
          if (moved) await sleep(900);
          sendResponse({ ok: true, moved });
        } else if (msg.cmd === 'sleep') {
          // A wait timed for the worker, whose own timers run late.
          await sleep(msg.ms);
          sendResponse({ ok: true });
        } else if (msg.cmd === 'finish') {
          restore();
          walkWatch.disconnect();
          walked = null;
          sendResponse({ ok: true });
        }
      } catch (err) {
        sendResponse({ ok: false, error: String(err && err.message || err) });
      }
    })();
    return true; // keep the message channel open for async sendResponse
  });
})();
