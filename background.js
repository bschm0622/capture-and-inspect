// Service worker: orchestrates a scroll-and-stitch full-page capture. The
// toolbar popup asks it to start and shows the progress bar; this worker
// drives the injected content script, captures one PNG per viewport tile
// (throttled to Chrome's quota), stitches them on an OffscreenCanvas, and
// opens the editor tab with the result. Progress is streamed to the popup so
// the indicator lives in browser chrome and never touches the page.

importScripts('png.js', 'capture-store.js');

const CAPTURE_MIN_INTERVAL_MS = 600; // Chrome allows ~2 captureVisibleTab/sec
const MAX_CANVAS_AREA = 268435456;   // Chrome canvas area cap (px^2)
// Chrome's limit on either side of a canvas. Past it a canvas is created but
// holds nothing ("The size of the OffscreenCanvas is zero"), so the capture
// is painted into a stack of canvases (bands), each within both limits.
const MAX_CANVAS_SIDE = 65535;
const MAX_PAGE_HEIGHT = 100000;      // CSS px, as in content.js: infinite-scroll safeguard
// The largest image Chrome will decode (2^31 bytes of RGBA): a capture past
// it couldn't be shown on the result page or opened in a Chrome tab. At
// 1388 CSS px wide and 2x that is about 96,700 CSS px of page. It also
// bounds the stitcher's memory, which holds the raw pixels: 2.9 GB at the
// worker's peak for 2776 x 200000 px, measured.
const MAX_IMAGE_BYTES = 2 ** 31 - 1;

let capturing = false;
let lastCaptureTs = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The worker's own timers can't be trusted to keep time: Chrome runs the
// extension's worker as a background process, and its timeouts come late,
// by seconds at a time (a 100 ms timeout measured at up to 13 s; the 800 ms
// hold grace took 8 s, and the 600 ms capture quota 7 s a shot). The page's
// timers keep time, so while a capture runs its waits are timed by the page
// side, with the worker's own timer as the fallback should the page not
// answer.
let waitTab = null;
function wait(ms) {
  if (waitTab == null) return sleep(ms);
  return Promise.race([sleep(ms), sendToTab(waitTab, { cmd: 'sleep', ms }).catch(() => sleep(ms))]);
}

// Where the time goes, for the test record (runCapture's `timings`): ms
// per step, and per tile the worker's own steps with the page side's.
let perf = null;
const now = () => performance.now();
function spent(k, since) {
  const t = now();
  const into = perf && (perf.cur || perf.steps);
  if (into) into[k] = (into[k] || 0) + t - since;
  return t;
}
const rounded = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v) : v]));

// Push a progress update to the popup. Ignore "no receiver" errors — the
// popup may be closed, in which case the capture still completes fine.
function notify(update) {
  chrome.runtime.sendMessage({ type: 'capture-progress', ...update }).catch(() => {});
}

function sendToTab(tabId, msg) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, msg, (resp) => {
      const err = chrome.runtime.lastError;
      if (err) return reject(new Error(err.message));
      resolve(resp);
    });
  });
}

// Wait until Chrome's quota allows the next shot.
async function captureReady() {
  const left = CAPTURE_MIN_INTERVAL_MS - (Date.now() - lastCaptureTs);
  if (left > 0) await wait(left);
}

async function throttledCapture(windowId) {
  let t = now();
  await captureReady();
  t = spent('throttle', t);
  const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  lastCaptureTs = Date.now();
  spent('capture', t);
  if (perf && perf.cur) perf.cur.shots = (perf.cur.shots || 0) + 1;
  return dataUrl;
}

function setBadge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}

function clearBadgeLater(ms) {
  setTimeout(() => setBadge('', null), ms);
}

function isCapturable(url) {
  return /^https?:\/\//i.test(url || '') || /^file:\/\//i.test(url || '');
}

async function dataUrlToBitmap(dataUrl) {
  const t = now();
  const blob = await (await fetch(dataUrl)).blob();
  const bmp = await createImageBitmap(blob);
  spent('decode', t);
  return bmp;
}

// The page can move while it is being shot: a carousel resizes, a header
// shrinks, an embed loads late. So the page isn't cut into a tile plan fixed
// up front. Each tile re-shoots the bottom of the one before, is placed by
// how far the content there moved (measured in the page) and checked by
// matching those overlap rows against what is already on the canvas, and
// only rows not yet painted are drawn. The loop runs until the page's real
// bottom, wherever that ends up.
const OVERLAP = 96;      // CSS px each tile re-shoots of the one before
const MIN_OVERLAP = 24;  // if the page moved and left less than this, shoot again
const MAX_RETAKES = 2;   // per tile
const MATCH_ROWS = 80;   // canvas rows compared with each new tile
const MATCH_OK = 6;      // mean |Δluma| under this counts as the same pixels
const GRID_PX = 4;       // CSS px per column of the matching grid
const GROWTH_TILES = 2;  // room for the page to grow during the capture, in screens

// Two kinds of evidence say where a tile belongs: position (where the page
// scrolled to, corrected by how far the content at the seam measurably
// moved) and pixels (where the tile's overlap matches the canvas). Pixels
// are trusted only when the rows matched are distinctive (textured, and
// matching clearly better there than anywhere else in the tile) and the
// match is within reach of where position says the tile is: on the
// regression set the page moved a tile by at most 266px between two shots.
// A match a whole screen away (Cooper Hewitt: a shot whose bottom rows
// matched the first tile's own bottom rows, 772px up) isn't the page
// moving, it's a shot gone wrong, and position wins.
const MATCH_REACH = 0.5;  // of a screen
// When the page itself says nothing moved (the content noted at the seam
// is where it was, and the page is as tall as at the last shot), a match
// may only fine-tune the placement. Pixels that match farther off are
// something drawn at a new offset in each shot, not content that moved: on
// milanodentalstudio.com a section's photo background matched 231px up and
// the heading over it was painted over, and the capture came out 231px
// short. The largest fine-tuning on the regression set is 5px.
const FIRM_REACH = 8;     // CSS px
// When the overlap doesn't match and the page can't say how far it moved,
// the tile is shot again from half a screen higher, in case the content
// moved up past the shot's top. On a page where that keeps finding nothing
// (parallax images at a new offset in every shot, agcsf.com), it only
// doubles the shots, so it stops after this many misses in a row.
const MAX_LIFT_MISSES = 2;
// Every extra shot (a retake, a lift, a reshoot) must leave enough of the
// shot budget to reach the bottom of the page one plain tile at a time, so
// running out of budget costs certainty at some seams, never content.
const SHOTS_PER_TILE = 2;
const SPARE_SHOTS = 10;
const STALE_WAIT_MS = 250;  // before shooting again a frame that didn't change
// After the page's clock is held, work already under way (a slide moving,
// a fade) gets this long to finish before it is held too (see pageClock).
const HOLD_GRACE_MS = 800;
// What the page starts after the hold, answering the capture's scrolling (a
// reveal and its staggered delays), runs this long before it is held.
const HOLD_AFTER_MS = 3000;

// Two tiles placed right show the same pixels where they overlap. Where they
// don't, in part of the width, the page changed between the two shots: a tab
// or slide that turned on a timer, a fade that moved on, an image that
// finished loading. The tile above is then shot again right before this one,
// so the two agree in time. Bounded, since some things never hold still (a
// canvas animation), and what is left is reported.
const AGREE_CELL = 24;     // |Δluma| at which a grid cell counts as changed
const AGREE_SHARE = 0.03;  // share of a column block's cells that may change
// A tile half a pixel off the grid (the clamped bottom one) renders text a
// little differently from either neighbouring row, up to 5% of a block's
// cells on the regression set, so it gets more room.
const AGREE_SHARE_FRACTIONAL = 0.08;
const AGREE_BLOCKS = 16;
const RESHOOTS_PER_SEAM = 1;
const MAX_RESHOOTS = 3;

// Luma of a bitmap on a coarse grid: one row per CSS px and one column per
// GRID_PX, plenty to tell where two tiles line up and cheap to compare.
function lumaGrid(bmp, w, h) {
  const c = new OffscreenCanvas(w, h);
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(bmp, 0, 0, w, h);
  const d = x.getImageData(0, 0, w, h).data;
  const out = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) out[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
  return out;
}

function rowStd(g, w, y) {
  let s = 0, s2 = 0;
  for (let x = y * w, e = x + w; x < e; x++) { s += g[x]; s2 += g[x] * g[x]; }
  const m = s / w;
  return Math.sqrt(Math.max(0, s2 / w - m * m));
}

// Column blocks of the strip worth matching on: mostly clear of overlays
// the page hid since the last shot, and not one flat colour, which matches
// anywhere and says nothing. `use` marks the strip's cells to compare.
function texturedBlocks(sig, w, stripTop, K, edges, use) {
  const out = [];
  for (let b = 0; b + 1 < edges.length; b++) {
    let s = 0, s2 = 0, n = 0;
    for (let j = 0; j < K; j++) {
      for (let x = edges[b]; x < edges[b + 1]; x++) {
        if (!use[j * w + x]) continue;
        const v = sig[(stripTop + j) * w + x];
        s += v; s2 += v * v; n++;
      }
    }
    if (n < K * (edges[b + 1] - edges[b]) / 2) continue;
    const m = s / n;
    if (Math.sqrt(Math.max(0, s2 / n - m * m)) > 12) out.push({ b, n });
  }
  return out;
}

// For every row r of the new tile, how well the canvas strip starting at
// stripTop matches the tile from r down. Compared per column block and
// scored on the better half of the blocks, so something that differs
// between the two shots in part of the width (a sticky sidebar, an image
// that finished loading) doesn't hide an otherwise clean match.
// Every decision placeTile makes compares scores under SCORE_CAP (a match
// is under MATCH_OK; one that is distinctive has nothing else under twice
// that), so a row is given up (Infinity) as soon as its score can't come
// under it: the sums only grow row by row, and the better half of the
// blocks' sums so far is already as much. Only row `exact` (where position
// puts the tile) is always scored in full, for the report. The same
// decisions, at a fraction of the work: this ran 0.1-0.35 s a tile.
const SCORE_CAP = 2 * MATCH_OK;
function overlapScores(sig, w, stripTop, K, blocks, edges, use, tile, tileH, exact) {
  const keep = Math.max(2, Math.ceil(blocks.length / 2));
  const scores = new Float32Array(tileH - K + 1);
  const nb = blocks.length;
  const per = new Float64Array(nb);
  const means = new Float64Array(nb);
  const lo = blocks.map(({ b }) => edges[b]), hi = blocks.map(({ b }) => edges[b + 1]);
  const ns = blocks.map(({ n }) => n);
  const masked = use.indexOf(0) >= 0;
  // The mean of the `keep` smallest of the blocks' sums so far.
  const bestHalf = () => {
    for (let k = 0; k < nb; k++) means[k] = per[k] / ns[k];
    means.sort();
    let sum = 0;
    for (let k = 0; k < keep; k++) sum += means[k];
    return sum / keep;
  };
  for (let r = 0; r <= tileH - K; r++) {
    per.fill(0);
    let gaveUp = false;
    for (let j = 0; j < K; j++) {
      const a = (stripTop + j) * w, t = (r + j) * w, u = j * w;
      for (let k = 0; k < nb; k++) {
        let s = 0;
        if (masked) {
          for (let x = lo[k]; x < hi[k]; x++) if (use[u + x]) s += Math.abs(sig[a + x] - tile[t + x]);
        } else {
          for (let x = lo[k]; x < hi[k]; x++) s += Math.abs(sig[a + x] - tile[t + x]);
        }
        per[k] += s;
      }
      if ((j & 3) === 3 && r !== exact && bestHalf() >= SCORE_CAP) { gaveUp = true; break; }
    }
    scores[r] = gaveUp ? Infinity : bestHalf();
  }
  return scores;
}

// Where the new tile belongs, given where the page says (predicted). Keeps
// the prediction when the overlap confirms it or has too little texture to
// say; moves the tile when the overlap clearly matches somewhere else
// within `reach` CSS px of the prediction, and nowhere else in the tile
// nearly as well. A clean match farther away is reported (`far`) but not
// followed.
// `hidden` lists canvas rects (CSS px) of overlays the last shot showed and
// this one doesn't; they're left out of the comparison.
function placeTile(sig, w, seam, predicted, tile, tileH, hidden, reach) {
  const s = Math.floor(seam);
  const K = Math.min(s, MATCH_ROWS, Math.max(MIN_OVERLAP, Math.round(seam - predicted)));
  if (K < MIN_OVERLAP) return { top: predicted, match: 'none' };
  const stripTop = s - K;
  const use = new Uint8Array(K * w).fill(1);
  for (const h of hidden) {
    const x0 = Math.max(0, Math.floor(h.left / GRID_PX)), x1 = Math.min(w, Math.ceil(h.right / GRID_PX));
    for (let j = Math.max(0, Math.floor(h.top) - stripTop); j < Math.min(K, Math.ceil(h.bottom) - stripTop); j++) {
      use.fill(0, j * w + x0, j * w + Math.max(x0, x1));
    }
  }
  const edges = Array.from({ length: 9 }, (_, b) => Math.floor(w * b / 8));
  const blocks = texturedBlocks(sig, w, stripTop, K, edges, use);
  if (blocks.length < 2) return { top: predicted, match: 'flat' };
  const r0 = Math.round(stripTop - predicted);
  const scores = overlapScores(sig, w, stripTop, K, blocks, edges, use, tile, tileH, r0);
  // Best match within reach of the prediction, and best anywhere.
  let best = -1, any = 0;
  for (let r = 0; r < scores.length; r++) {
    if (scores[r] < scores[any]) any = r;
    if (Math.abs(r - r0) <= reach && (best < 0 || scores[r] < scores[best])) best = r;
  }
  const at0 = r0 >= 0 && r0 < scores.length ? scores[r0] : Infinity;
  const round = (v) => Math.round(v * 10) / 10;
  const far = Math.abs(any - r0) > reach && scores[any] < MATCH_OK ? { far: stripTop - any, farScore: round(scores[any]) } : {};
  if (best < 0) return { top: predicted, match: 'mismatch', score: round(at0), blocks: blocks.length, ...far };
  // Distinctive: nothing more than 4 rows off, in reach or not, matches
  // nearly as well.
  let second = Infinity;
  for (let r = 0; r < scores.length; r++) if (Math.abs(r - best) > 4) second = Math.min(second, scores[r]);
  if (at0 < MATCH_OK && at0 <= scores[best] + 1.5) return { top: predicted, match: 'ok', score: round(at0) };
  if (scores[best] < MATCH_OK && second > Math.max(2 * scores[best], scores[best] + 3)) {
    return { top: stripTop - best, match: 'moved', score: round(scores[best]), predicted, blocks: blocks.length };
  }
  return { top: predicted, match: 'mismatch', score: round(at0), best: round(scores[best]), blocks: blocks.length, ...far };
}

// A shot that shows the same screen as the one before it, although the
// page scrolled at least `MIN_OVERLAP` px in between, is a stale frame:
// Chrome handed back what it had painted before the scroll. Needs texture
// to say: two shots of a plain section look the same wherever they are.
function sameFrame(a, b, w, h) {
  let diff = 0, textured = 0;
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = o; x < o + w; x++) diff += Math.abs(a[x] - b[x]);
    if (rowStd(a, w, y) > 12) textured++;
  }
  return textured >= h * 0.1 && diff / (w * h) < 1;
}

// How many column blocks of a tile placed at `top` differ from what the
// canvas already shows over their overlap, and the largest share of changed
// cells in any block, leaving out overlays the page hid since the last
// shot. Null when they barely overlap.
// The bottom tile can sit half a pixel off the grid (the page's last scroll
// position is fractional), so a cell only counts as changed when it differs
// from the tile's rows on both sides.
function disagreement(sig, w, seam, top, tile, tileH, hidden) {
  const t0 = Math.floor(top), t1 = Math.ceil(top);
  const y0 = Math.max(0, t1), y1 = Math.min(Math.floor(seam), t0 + tileH);
  if (y1 - y0 < 8) return null;
  const use = new Uint8Array((y1 - y0) * w).fill(1);
  for (const h of hidden) {
    const x0 = Math.max(0, Math.floor(h.left / GRID_PX)), x1 = Math.min(w, Math.ceil(h.right / GRID_PX));
    for (let y = Math.max(y0, Math.floor(h.top)); y < Math.min(y1, Math.ceil(h.bottom)); y++) {
      use.fill(0, (y - y0) * w + x0, (y - y0) * w + Math.max(x0, x1));
    }
  }
  let blocks = 0, worst = 0;
  for (let b = 0; b < AGREE_BLOCKS; b++) {
    const xa = Math.floor(w * b / AGREE_BLOCKS), xb = Math.floor(w * (b + 1) / AGREE_BLOCKS);
    let n = 0, d = 0;
    for (let y = y0; y < y1; y++) {
      const a = y * w, t = (y - t0) * w, s = (y - t1) * w, u = (y - y0) * w;
      for (let x = xa; x < xb; x++) {
        if (!use[u + x]) continue;
        n++;
        if (Math.min(Math.abs(sig[a + x] - tile[t + x]), Math.abs(sig[a + x] - tile[s + x])) > AGREE_CELL) d++;
      }
    }
    if (n < 40) continue;
    if (d / n > (t0 === t1 ? AGREE_SHARE : AGREE_SHARE_FRACTIONAL)) blocks++;
    worst = Math.max(worst, d / n);
  }
  return { y0, y1, blocks, worst: Math.round(worst * 1000) / 1000 };
}

// Frames from other sites: shots taken again, at most this many, until two
// in a row show the frame's box the same (within the luma grid's noise).
// (Where a video player on a frame that shows nothing is moved to, in turn.)
const PLAYER_TIMES = [3, 6, 1.5];
const FRAME_SETTLE_SHOTS = 6;
const FRAME_MIN_MS = 2000;
function boxSame(a, b, w, h, r) {
  const y0 = Math.max(0, Math.floor(r.top)), y1 = Math.min(h, Math.ceil(r.bottom));
  const x0 = Math.max(0, Math.floor(r.left / GRID_PX)), x1 = Math.min(w, Math.ceil(r.right / GRID_PX));
  let n = 0, changed = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = y * w + x0, e = y * w + x1; x < e; x++) {
      n++;
      if (Math.abs(a[x] - b[x]) > AGREE_CELL) changed++;
    }
  }
  return n === 0 || changed / n < 0.002;
}

async function stitchTiles(tab, info) {
  const { viewportHeight: vh, pageWidth, dpr } = info;
  const warnings = [];
  const placements = [];
  // Always full resolution: the device's own pixels, never scaled down.
  const scale = dpr;
  const width = Math.round(pageWidth * scale);
  // How much of the page one image may hold (CSS px), and how far the tiles
  // may scroll to fill it.
  const cap = Math.min(MAX_PAGE_HEIGHT, Math.floor(MAX_IMAGE_BYTES / 4 / width / scale));
  const capOut = Math.round(cap * scale);
  const capScroll = Math.max(0, cap - vh);
  const rawHeight = Math.max(info.rawPageHeight || 0, info.pageHeight);
  const pageHeight = Math.min(rawHeight, cap);
  let capWarned = false;
  const warnCap = (y1) => {
    if (capWarned) return;
    capWarned = true;
    warnings.push({ kind: 'truncated', reason: 'too-tall', y0: cap, y1: Math.max(cap, y1), note: `page not fully captured: it is ${y1}px tall; only the first ${cap}px are captured` });
  };
  if (rawHeight > cap) warnCap(rawHeight);
  // What the page side changed so it could be shown at all (a pinned
  // section laid out as its stages).
  warnings.push(...(info.notes || []));

  // The capture is painted into bands: canvases stacked top to bottom, each
  // as tall as a canvas may be at this width (one band for any page up to
  // about 32,700 CSS px at 2x). They leave room for the page to grow during
  // the capture; rows it doesn't use are cut off at the end.
  const bandRows = Math.max(1, Math.min(MAX_CANVAS_SIDE, Math.floor(MAX_CANVAS_AREA / width)));
  const bands = []; // { canvas, ctx, top } (top in output px)
  const allocated = () => (bands.length ? bands[bands.length - 1].top + bands[bands.length - 1].canvas.height : 0);
  // Bands to cover output rows [0, rows). The last band, if short, is made
  // taller first (only its own rows are copied), then new bands are added.
  const allocate = (rows) => {
    const last = bands[bands.length - 1];
    if (last && last.canvas.height < bandRows && allocated() < rows) {
      const c = new OffscreenCanvas(width, Math.min(bandRows, rows - last.top));
      const x = c.getContext('2d');
      x.drawImage(last.canvas, 0, 0);
      last.canvas = c; last.ctx = x;
      // (For the test harness: where this canvas sits in the capture.)
      c.bandTop = last.top;
    }
    while (allocated() < rows) {
      const top = allocated();
      const c = new OffscreenCanvas(width, Math.min(bandRows, rows - top));
      c.bandTop = top;
      bands.push({ canvas: c, ctx: c.getContext('2d'), top });
    }
  };
  let room = Math.min(pageHeight + GROWTH_TILES * vh, cap);
  allocate(Math.round(room * scale));
  // The same capture as a luma grid, for matching each tile's overlap.
  const gw = Math.max(8, Math.round(pageWidth / GRID_PX));
  let gh = Math.ceil(room);
  let grid = new Uint8Array(gw * gh);

  // The page grew past the room left for it: add room, as far as the cap
  // allows. False when there is no more.
  const grow = (bottom) => {
    const want = Math.min(Math.ceil(bottom + GROWTH_TILES * vh), cap);
    if (want <= room) return false;
    allocate(Math.round(want * scale));
    const g = new Uint8Array(gw * Math.ceil(want));
    g.set(grid);
    grid = g; room = want; gh = Math.ceil(want);
    return true;
  };

  const step = vh - OVERLAP;
  let total = 1 + Math.ceil(Math.max(0, pageHeight - vh) / step);
  // Grows with the page, which can only grow as far as the canvas can.
  const shotBudget = () => total * SHOTS_PER_TILE + SPARE_SHOTS;
  const reach = Math.round(vh * MATCH_REACH);
  let cursor = 0;  // canvas rows painted so far, top down (output px)
  let offset = 0;  // capture y minus page y of the content at the seam (CSS px)
  // (From the page's real height: past the cap, `pageHeight` is the cap,
  // and every tile's height would look like a change from it.)
  let minH = rawHeight, maxH = rawHeight;
  // The offset was last set from the scroll position alone (the page
  // couldn't say how far its content moved): a guess, until a pixel match
  // confirms it. www.icaboston.org's header script scrolls the page 139px
  // past where it was asked without moving any content; read as content
  // that moved, that put every later tile 139px too high, and since the
  // page then said nothing moved, the overlap match that saw it could
  // correct no more than FIRM_REACH.
  let guessed = false;
  let shots = 0, retakes = 0;
  let lift = 0;    // extra CSS px to shoot higher on a retake after a failed match
  let liftMisses = 0; // lifted shots in a row whose overlap matched nowhere either
  let prevTop = 0; // where the last tile drawn sits in the capture (CSS px)
  let hidden = []; // overlays it showed that the page has hidden since, in capture px
  const holes = [];
  let last = null; // the last tile drawn: where it was shot and which rows it painted
  let prevShot = null; // the last frame shot in order: its luma grid and scroll position
  let reshoots = 0, seamReshoots = 0;
  let skipped = 0; // extra shots the budget didn't allow
  // Canvases the page draws itself (WebGL effects, animations) look
  // different in every shot, so one cut by a seam shows two moments; so do
  // frames from other sites, videos that kept playing and whatever else the
  // page changes on a clock that couldn't be held (content.js liveRegions).
  // The last tile drawn's such regions, in capture px: the next tile is shot from
  // the top of one the seam would cut, if it fits on a screen, and draws it
  // whole. They're left out of overlap matching, which they'd only confuse.
  let live = [];
  const liveSeen = new Map(); // canvas id -> where it sits in the capture
  const paintStarts = [];     // capture px where each tile's painted rows start
  const changedAt = [];       // seams (CSS px) where two tiles disagreed or didn't match: the page changed between them
  const settledFrames = new Set(); // ids of frames from other sites seen holding still
  const brokenSeen = new Set();

  // Whether `n` more shots for this tile leave enough of the budget to
  // reach the bottom of the page one plain tile at a time. Asked only when
  // the shots are otherwise wanted, so a no counts as one skipped.
  const affords = (n, res) => {
    const below = res.actualY >= res.maxScroll - 1 ? 0 : Math.ceil((res.maxScroll - res.actualY) / step);
    if (shots + n + below <= shotBudget()) return true;
    skipped++;
    return false;
  };

  // Draw rows [from, to) of the capture (output px) from a tile placed at
  // `top`, and copy them into the matching grid. A tile that straddles two
  // bands is drawn in two parts, each band the rows it holds.
  const paint = (bmp, tileGrid, tileH, top, from, to) => {
    const topOut = Math.round(top * scale);
    for (const b of bands) {
      const a = Math.max(from, b.top), z = Math.min(to, b.top + b.canvas.height);
      if (z <= a) continue;
      const sy = (a - topOut) * dpr / scale;
      const sh = (z - a) * dpr / scale;
      b.ctx.drawImage(bmp, 0, sy, bmp.width, sh, 0, a - b.top, Math.round(bmp.width * scale / dpr), z - a);
    }
    const t0 = Math.round(top);
    for (let c = Math.ceil(from / scale); c < Math.min(gh, Math.ceil(to / scale)); c++) {
      const t = c - t0;
      if (t >= 0 && t < tileH) grid.set(tileGrid.subarray(t * gw, (t + 1) * gw), c * gw);
    }
  };

  let lastRes = null;
  for (let i = 0; ;) {
    if (perf) {
      perf.cur = perf.tiles[i] || (perf.tiles[i] = { at: now() - perf.t0 });
    }
    if (shots++ >= shotBudget()) {
      const y = Math.round(cursor / scale);
      const end = lastRes ? lastRes.pageHeight : pageHeight;
      warnings.push({ kind: 'truncated', y0: y, y1: Math.max(y, end), note: `page not fully captured: stopped after ${shots - 1} shots with the page still moving; ${Math.max(0, end - y)}px below ${y}px missing` });
      break;
    }
    const seam = cursor / scale;
    let wantY = i === 0 ? 0 : Math.max(0, Math.round(seam - OVERLAP - offset - lift));
    if (i > 0 && !lift && last) {
      const cut = live.filter((r) => !(liveSeen.get(r.id) || {}).follows && r.top < seam - 4 && r.bottom > seam + 4 && r.bottom - r.top <= vh && r.top > prevTop);
      if (cut.length) {
        const from = Math.min(...cut.map((r) => r.top - Math.min(8, vh - (r.bottom - r.top))));
        wantY = Math.max(last.actualY + 1, Math.min(wantY, Math.round(from - offset)));
      }
    }
    let tq = now();
    const res = await sendToTab(tab.id, { cmd: 'tile', y: Math.min(wantY, capScroll), index: i, total });
    if (!res || !res.ok) throw new Error(res && res.error || 'tile failed');
    tq = spent('tileMsg', tq);
    if (perf && res.times) {
      const p = perf.cur.page || (perf.cur.page = {});
      for (const k in res.times) p[k] = (p[k] || 0) + res.times[k];
    }
    // The height cap holds for the tiles too: past it the page counts as
    // ended. (Without this the loop followed the page's real bottom past the
    // cap until the canvas was full.)
    if (res.maxScroll > capScroll) { warnCap(res.pageHeight); res.maxScroll = capScroll; }
    // The page's own account of whether it moved since the last shot: the
    // drift is measured from the anchors that shot noted.
    const unmoved = !guessed && res.drift != null && lastRes != null && Math.abs(res.pageHeight - lastRes.pageHeight) < 1;
    lastRes = res;
    minH = Math.min(minH, res.pageHeight);
    maxH = Math.max(maxH, res.pageHeight);
    for (const c of res.covered || []) {
      hidden.push({ top: prevTop + c.top, bottom: prevTop + c.bottom, left: c.left, right: c.right });
    }
    const atBottom = res.actualY >= res.maxScroll - 1;

    // Follow the content at the seam. Without a measurement, fall back to
    // the scroll position: when a header shrinks once the page scrolls,
    // Chrome moves the scroll to keep the same content in view.
    if (res.drift != null) offset -= res.drift;
    else if (res.actualY !== wantY && !atBottom) { offset += wantY - res.actualY; guessed = true; }
    let top = res.actualY + offset;

    // The content moved up past the seam since the last tile, so this shot
    // would leave a gap. Shoot again from higher up.
    if (i > 0 && top > seam - MIN_OVERLAP && retakes < MAX_RETAKES && affords(1, res)) {
      retakes++;
      placements.push({ index: i, y: wantY, actualY: res.actualY, drift: res.drift, top, retake: true });
      continue;
    }

    // A canvas this shot would cut that the last one didn't show (the page
    // switches its effect on once the section is in view): shoot again from
    // its top, if it fits on a screen.
    const appeared = i === 0 ? [] : (res.live || [])
      .map((r) => ({ id: r.id, top: top + r.top, bottom: top + r.bottom, left: r.left, right: r.right }))
      .filter((r) => r.top < top && r.top < seam - 4 && r.bottom > seam + 4 && r.bottom - r.top <= vh && r.top > prevTop &&
        !live.some((l) => l.id === r.id) && !(liveSeen.get(r.id) || {}).follows);
    if (appeared.length && !lift && retakes < MAX_RETAKES && affords(1, res)) {
      retakes++;
      live.push(...appeared);
      placements.push({ index: i, y: wantY, actualY: res.actualY, drift: res.drift, top, retake: true, canvas: true });
      continue;
    }

    setBadge(`${i + 1}/${total}`, '#555');
    notify({ phase: 'tile', index: i, total });

    let bmp = await dataUrlToBitmap(await throttledCapture(tab.windowId));
    const tileH = Math.round(bmp.height / dpr);
    let tg = now();
    let tileGrid = lumaGrid(bmp, gw, tileH);
    spent('grid', tg);
    // A frame from another site paints on its own time (a Google map draws
    // blurry tiles first and its controls last), out of the page's reach.
    // The first time one is on screen, shoot again until two shots in a
    // row show its box the same, a few times at most.
    // A frame that has only just come on screen may not have started
    // painting at all (a placeholder looks as still as a finished map), so
    // the earlier shot of the agreeing two must also come FRAME_MIN_MS after
    // it came on screen.
    const fresh = (res.live || []).filter((r) => r.kind === 'frame' && !settledFrames.has(r.id));
    if (fresh.length) {
      const shownAt = Date.now() - Math.min(...fresh.map((r) => r.shownMs || 0));
      let same = false, shotAt = lastCaptureTs;
      for (let k = 0; k < FRAME_SETTLE_SHOTS && !same; k++) {
        const b2 = await dataUrlToBitmap(await throttledCapture(tab.windowId));
        const g2 = lumaGrid(b2, gw, tileH);
        same = shotAt - shownAt >= FRAME_MIN_MS && fresh.every((r) => boxSame(tileGrid, g2, gw, tileH, r));
        shotAt = lastCaptureTs;
        bmp.close();
        bmp = b2;
        tileGrid = g2;
      }
      fresh.forEach((r) => settledFrames.add(r.id));
      // A video player among them, holding still on a frame that shows
      // nothing (near black, near white, or one flat colour): moved on to
      // another time and shot again, a few times at most. (As for a video
      // of the page's own: content.js freezeVideos. `__playerDark` is set
      // by a test, to take this path once on a frame that does show.)
      const nothing = (r) => {
        const x0 = Math.max(0, Math.floor(r.left / GRID_PX)), x1 = Math.min(gw, Math.ceil(r.right / GRID_PX));
        const y0 = Math.max(0, Math.floor(r.top)), y1 = Math.min(tileH, Math.ceil(r.bottom));
        let n = 0, m = 0, m2 = 0;
        for (let yy = y0; yy < y1; yy += 2) for (let xx = x0; xx < x1; xx++) { const v = tileGrid[yy * gw + xx]; n++; m += v; m2 += v * v; }
        if (!n) return false;
        m /= n;
        return Math.sqrt(Math.max(0, m2 / n - m * m)) < 12 || m < 16 || m > 240;
      };
      for (const r of fresh.filter((f) => f.player)) {
        for (const time of PLAYER_TIMES) {
          if (!(nothing(r) || self.__playerDark)) break;
          self.__playerDark = false;
          const moved = await sendToTab(tab.id, { cmd: 'playerSeek', id: r.id, time }).catch(() => null);
          if (!moved || !moved.moved) break;
          const b2 = await dataUrlToBitmap(await throttledCapture(tab.windowId));
          bmp.close();
          bmp = b2;
          tileGrid = lumaGrid(bmp, gw, tileH);
        }
      }
      if (!same) {
        for (const r of fresh) warnings.push({ kind: 'frame-unsettled', y0: Math.round(top + r.top), y1: Math.round(top + r.bottom), note: `a frame from another site (y ${Math.round(top + r.top)}-${Math.round(top + r.bottom)}) was still changing after ${FRAME_SETTLE_SHOTS + 1} shots; it is shown as the last one saw it` });
      }
    }
    for (const b of res.broken || []) {
      const key = b.id != null ? `image ${b.id}` : `${b.y0} ${b.y1}`;
      if (brokenSeen.has(key)) continue;
      brokenSeen.add(key);
      warnings.push({ kind: 'image-failed', y0: b.y0, y1: b.y1, note: `an image (y ${b.y0}-${b.y1}) failed to load, and again when asked for once more; its place is empty` });
    }
    for (const b of res.noFrame || []) {
      if (brokenSeen.has(`video ${b.y0} ${b.y1}`)) continue;
      brokenSeen.add(`video ${b.y0} ${b.y1}`);
      warnings.push({ kind: 'video-no-frame', y0: b.y0, y1: b.y1, note: `a video (y ${b.y0}-${b.y1}) had no frame to show when it was shot (it hadn't loaded); its place shows what was behind it` });
    }

    // The page scrolled but the shot didn't change: shoot it again.
    let stale = false;
    if (prevShot && Math.abs(res.actualY - prevShot.actualY) >= MIN_OVERLAP && prevShot.h === tileH &&
        sameFrame(tileGrid, prevShot.grid, gw, tileH)) {
      if (retakes < MAX_RETAKES && affords(1, res)) {
        retakes++;
        placements.push({ index: i, y: wantY, actualY: res.actualY, drift: res.drift, top, stale: true, retake: true });
        bmp.close();
        await wait(STALE_WAIT_MS);
        continue;
      }
      stale = true;
    }
    prevShot = { grid: tileGrid, actualY: res.actualY, h: tileH };

    let match = null, agree = null;
    const tm = now();
    if (i > 0) {
      // What this shot says can't be held still is left out as well as what
      // the last one said: a slider first seen moving now differs from the
      // tile above for that reason alone, and would make the overlap look
      // like a mismatch (blossompdx.com's gallery, cut after retakes ran out).
      const unheld = hidden.concat((res.live || []).map((r) => ({ top: top + r.top, bottom: top + r.bottom, left: r.left, right: r.right })));
      match = placeTile(grid, gw, seam, top, tileGrid, tileH, unheld, unmoved ? FIRM_REACH : reach);
      if (lift && match.match === 'mismatch') liftMisses++;
      else if (!lift && match.match !== 'mismatch' && match.match !== 'flat' && match.match !== 'none') liftMisses = 0;
      if (match.match === 'ok' || match.match === 'moved') guessed = false;
      if (match.match === 'moved') {
        top = match.top;
        offset = top - res.actualY;
      } else if (match.match === 'mismatch' && res.drift == null && !lift && liftMisses < MAX_LIFT_MISSES && affords(1, res)) {
        // Nothing to go on: the page couldn't say how far it moved and the
        // overlap isn't anywhere in this shot. If the content moved up past
        // the shot's top, a shot from half a screen higher still holds it.
        lift = Math.round(step / 2);
        placements.push({ index: i, y: wantY, actualY: res.actualY, drift: res.drift, top, match, retake: true });
        bmp.close();
        continue;
      } else if (match.match !== 'mismatch' || res.drift != null) {
        // (After a mismatch the tile stays where position puts it: the
        // measured drift when the page gave one, which a mismatch doesn't
        // overrule, since it is usually something that changed between the
        // two shots, like an image that finished loading, and shooting the
        // tile above again can settle it; else the scroll position.)
        agree = disagreement(grid, gw, seam, top, tileGrid, tileH, unheld);
        // (And with them, only as evidence for the report below: did what
        // couldn't be held change between the two shots?)
        const all = disagreement(grid, gw, seam, top, tileGrid, tileH, hidden);
        if (all && all.blocks > 0) changedAt.push(seam);
      }
    }

    spent('match', tm);
    // The page changed between this shot and the one above. Shoot that one
    // again, then this one, back to back. The repeat keeps the page's
    // anchors from this shot, so this one is still measured from here.
    if ((agree && agree.blocks > 0) || (match && match.match === 'mismatch')) changedAt.push(seam);
    // The page also says so itself: something it changed in answer to this
    // tile's scroll (a reveal, a decoration that dropped in) reaches into
    // rows the tile above painted (background.js pageClock, `dirty`). Too
    // small a change to tell from the pixels, it is still a cut.
    const off = top - res.actualY;
    // Only when the tile above holds all of the change that was shot: one
    // reaching higher was painted by older tiles too, which a new shot of
    // the tile above would leave behind (hitt.com's project cards, which
    // change as the page scrolls, came out cut where they had been whole).
    // And only a change the seam goes through: one wholly above it is
    // another moment of the page, not a cut (whitney.org's hero changes as
    // the page scrolls, and shooting the first tile again for it lost the
    // place of the second).
    const dirtyAbove = i > 0 && last && (res.dirty || []).some(([a, b]) =>
      a + off < seam - 1 && b + off > seam + 1 && a + off >= last.from / scale - 1);
    // A new shot of the tile above repaints its rows from where it began
    // painting; something the page changed that reaches above that row was
    // painted there by an older tile, and would be cut there instead
    // (www.pvhvac.com's hero panel, which the page changes as it scrolls).
    const straddles = i > 0 && last && (res.dirty || []).some(([a, b]) =>
      a + off < last.from / scale - 1 && b + off > last.from / scale + 1);
    if (((agree && agree.blocks > 0) || dirtyAbove) && !straddles && last && seamReshoots < RESHOOTS_PER_SEAM && reshoots < MAX_RESHOOTS && affords(2, res)) {
      seamReshoots++;
      reshoots++;
      if (perf) perf.cur.reshoots = (perf.cur.reshoots || 0) + 1;
      placements.push({ index: i, y: wantY, actualY: res.actualY, drift: res.drift, top, match, agree, retake: true });
      bmp.close();
      // Wait out the capture quota first, so the shot follows right after
      // the page has hidden its overlays and put its videos back on their
      // frozen frame, with no time for the page to start them again.
      await captureReady();
      shots++;
      // (Reached from above, the way it was the first time: some pages
      // set things by the direction the page last scrolled, r-o.com's
      // footer crane leaning with it.)
      const ta = now();
      const again = await sendToTab(tab.id, { cmd: 'tile', y: last.actualY, index: last.index, total, keepAnchors: true, from: Math.max(0, last.actualY - step) });
      if (!again || !again.ok) throw new Error(again && again.error || 'tile failed');
      spent('reshootMsg', ta);
      if (Math.abs(again.actualY - last.actualY) < 1) {
        const b2 = await dataUrlToBitmap(await throttledCapture(tab.windowId));
        const h2 = Math.round(b2.height / dpr);
        paint(b2, lumaGrid(b2, gw, h2), h2, last.top, last.from, cursor);
        b2.close();
        placements.push({ index: last.index, y: last.actualY, actualY: again.actualY, top: last.top, reshot: true });
      }
      prevShot = null;
      continue;
    }
    if (agree && agree.blocks > 0) {
      warnings.push({ kind: 'tiles-disagree', y0: agree.y0, y1: agree.y1, note: `tile ${i + 1} differs from the tile above where they overlap (${agree.blocks} of ${AGREE_BLOCKS} column blocks): the page changed between the shots` });
    }
    if (stale || (match && match.match === 'mismatch')) {
      const why = stale
        ? 'the shot showed the same screen as the one before it'
        : `its overlap doesn't match the tile above${match.far != null ? `, except ${Math.round(Math.abs(match.far - top))}px away, too far to believe` : ''}`;
      warnings.push({ kind: 'position-only', y0: Math.round(top), y1: Math.round(seam), note: `placed by position only at y ${Math.round(top)}: tile ${i + 1} (${why}) is placed by ${res.drift != null ? 'how far the page content measurably moved' : 'scroll position'}` });
    }

    // captureVisibleTab returns device pixels (vh*dpr tall). Draw only the
    // rows below what is already painted, rescaled to our output scale.
    const topOut = Math.round(top * scale);
    const tileOut = Math.round(bmp.height * scale / dpr);
    if (topOut + tileOut > allocated()) grow(Math.min(topOut + tileOut, capOut) / scale);
    // This tile reaches the cap: the capture stops with it.
    const outOfRoom = topOut + tileOut > capOut;
    // A canvas this shot holds whole that the seam would cut is drawn
    // from this shot alone, from its top down.
    const shown = (res.live || []).map((r) => ({ id: r.id, kind: r.kind, top: top + r.top, bottom: top + r.bottom, left: r.left, right: r.right, whole: r.top >= 0 && r.bottom <= tileH }));
    // A canvas the page keeps moving along with the screen (Squarespace
    // draws all of a page's image effects on one) isn't anywhere in
    // particular, so it can't be taken whole; it's reported as such.
    for (const r of shown) {
      const s = liveSeen.get(r.id);
      if (!s) liveSeen.set(r.id, { y0: r.top, y1: r.bottom, at: r.top, follows: false, kind: r.kind });
      else {
        s.follows = s.follows || Math.abs(r.top - s.at) > 8;
        s.y0 = Math.min(s.y0, r.top);
        s.y1 = Math.max(s.y1, r.bottom);
      }
    }
    for (const r of shown) r.whole = r.whole && !liveSeen.get(r.id).follows;
    // (And one the tile above saw live and cut, which this tile was shot
    // from the top of and holds whole, though it no longer reports it: a
    // video the page side has since put on its still. saybriefly.com's demo
    // video, playing again when the tile above was shot, was cut where the
    // still began.)
    const carried = live.filter((r) => r.top < seam && r.bottom > seam && r.top >= top && r.bottom <= top + tileH &&
      !shown.some((s) => s.id === r.id) && !(liveSeen.get(r.id) || {}).follows);
    const redraw = shown.filter((r) => r.whole && r.top < seam && r.bottom > seam).concat(carried).map((r) => Math.round(r.top * scale));
    let from = Math.max(Math.min(cursor, ...redraw), topOut, 0);
    // But not from inside one the tile above already held whole: two such
    // boxes can overlap (saybriefly.com's stacked demo cards share 56px),
    // and starting there would cut the upper one instead. Start below it.
    for (let moved = true, k = 0; moved && k < 8; k++) {
      moved = false;
      for (const r of live) {
        const t = Math.round(r.top * scale), b = Math.round(r.bottom * scale);
        if (r.whole && from > t && from < b && b <= cursor) { from = b; moved = true; }
      }
    }
    const to = Math.min(topOut + tileOut, allocated());
    if (from > cursor) holes.push([cursor, from]);
    if (to > from) {
      const tp = now();
      paint(bmp, tileGrid, tileH, top, from, to);
      spent('paint', tp);
      paintStarts.push(from / scale);
      cursor = to;
    }
    bmp.close();
    placements.push({ index: i, y: wantY, actualY: res.actualY, drift: res.drift, top, match, agree, ...(stale ? { stale } : {}) });
    last = { index: i, actualY: res.actualY, top, from: Math.min(from, cursor) };

    i++;
    retakes = 0;
    seamReshoots = 0;
    lift = 0;
    prevTop = top;
    live = shown;
    hidden = shown.map(({ top: t, bottom, left, right }) => ({ top: t, bottom, left, right }));
    total = Math.max(total, i + (atBottom ? 0 : Math.ceil((res.maxScroll - res.actualY) / step)));
    if (outOfRoom) {
      if (res.pageHeight > cap) warnCap(res.pageHeight);
      break;
    }
    if (atBottom) break;
  }

  // What couldn't be held still, so say how each one is shown. A canvas
  // always gets a word. The rest (a frame from another site, a video, an
  // element the page kept changing) only when a tile edge cut it and two
  // tiles disagreed (or their overlap didn't match at all) at a seam inside
  // it, which is the evidence it changed:
  // a player that took the pause command, or a slider that stood still
  // while it was shot, came out of one moment.
  const said = new Set();
  const NAMES = {
    canvas: 'a canvas the page draws itself',
    video: 'a video that kept playing',
    frame: 'a frame from another site (a video player, a map)',
    moving: 'something the page kept changing on its own (a slider on a timer, an animation)'
  };
  for (const { y0, y1, follows, kind } of liveSeen.values()) {
    const a = Math.round(y0), b = Math.round(y1);
    if (said.has(`${a} ${b}`)) continue;
    const edges = paintStarts.filter((s) => s > y0 + 2 && s < y1 - 2).map(Math.round);
    if (kind && kind !== 'canvas' && !(edges.length && changedAt.some((y) => y > y0 && y < y1))) continue;
    said.add(`${a} ${b}`);
    const what = NAMES[kind] || NAMES.canvas;
    warnings.push({ kind: 'live-effect', y0: a, y1: b,
      note: follows
        ? `${what} moves along with the screen over the page (y ${a}-${b}); it can't be held still, so what it shows in each tile is from a different moment${edges.length ? `, and tile edges at y ${edges.join(', ')} may show a step` : ''}`
        : edges.length
        ? `${what} (y ${a}-${b}) can't be held still, and no one shot could hold it whole: tile edges at y ${edges.join(', ')} cut it, so its parts come from different moments`
        : `${what} (y ${a}-${b}) can't be held still; it is shown whole as one shot saw it` });
  }

  // Rows that no tile reached are reported, not hidden.
  for (const [a, b] of holes) {
    warnings.push({ kind: 'unpainted', y0: Math.round(a / scale), y1: Math.round(b / scale), note: `${Math.round((b - a) / scale)}px never painted: the page moved and the retakes didn't catch up` });
  }
  if (skipped) {
    warnings.push({ kind: 'budget', y0: 0, y1: Math.round(cursor / scale), note: `shot budget ran low: ${skipped} retake(s) or reshoot(s) skipped so the capture could reach the bottom of the page` });
  }
  if (maxH - minH > vh) {
    warnings.push({ kind: 'page-height-changed', y0: minH, y1: maxH, note: `page height ranged from ${minH}px to ${maxH}px while it was captured` });
  }

  // Rows below the last tile (room the page didn't grow into) are left out
  // of the image. Rows above it that no tile painted are transparent, and
  // reported above as `unpainted`.
  const image = { bands, width, height: Math.max(1, cursor), holes: holes.length > 0 };
  return { image, tileCount: placements.filter((p) => !p.retake).length, warnings, placements };
}

// A film: the capture of a page that plays by the scroll (see filmProbe in
// content.js). The page is left running and moved a screen at a time; each
// screen is shot once it holds still and the shots are laid one under
// another, whole. No overlap and no matching: where the page scrolls its
// content past the window, shots a screen apart join into the page as it
// is; where it holds a section and plays it, they are that section's
// stages, in order.
//
// A screen counts as still when two shots of it in a row agree (a canvas
// eased towards the scroll position, a scene still loading, are seen only
// by sight), within a few shots: a scene that never rests is taken as it
// is. A shot that shows what the one before it showed, although the page
// moved a screen, is a section held with nothing left to play: shown once.
// A page moved by the wheel has no height to say where it ends: it ends
// when turning the wheel changes nothing any more.
const FILM_SETTLE_SHOTS = 3;
const FILM_WHEEL_FRAMES = 30;
// (A scene with nothing in it to say how far it has moved, or whether it
// has come to its end: a canvas flown through.)
const FILM_SCENE_FRAMES = 16;
const FILM_W = 64, FILM_H = 40, FILM_BLOCK = 4;

function filmMarks(bmp) {
  return lumaGrid(bmp, FILM_W, FILM_H);
}

// Two shots compared in blocks: how many show something (`textured`), how
// many of those are the same in both (`held`), and how many blocks changed
// at all.
function filmCompare(a, b) {
  let textured = 0, held = 0, changed = 0, all = 0;
  for (let i = 0; i < a.length; i++) all += Math.abs(a[i] - b[i]);
  for (let by = 0; by < FILM_H; by += FILM_BLOCK) {
    for (let bx = 0; bx < FILM_W; bx += FILM_BLOCK) {
      let lo = 255, hi = 0, d = 0;
      for (let y = by; y < by + FILM_BLOCK; y++) {
        for (let x = bx; x < bx + FILM_BLOCK; x++) {
          const i = y * FILM_W + x;
          lo = Math.min(lo, a[i], b[i]);
          hi = Math.max(hi, a[i], b[i]);
          d += Math.abs(a[i] - b[i]);
        }
      }
      d /= FILM_BLOCK * FILM_BLOCK;
      const same = d < 4;
      if (!same) changed++;
      if (hi - lo >= 16) { textured++; if (same) held++; }
    }
  }
  return { textured, held, changed, diff: all / a.length };
}

// Where to join a shot to the one before it, when the page's content moved
// up by less than a screen between them and the two share `ov` CSS px of
// it: the last `ov` rows of the first are the first `ov` of the second, in
// the page. They needn't look the same there. Something the page fades or
// slides in by the scroll shows one way in the first shot and another in
// the second, and a join through it cuts it (www.tribe.ai, filmed: a
// heading with its top line missing, a card with a strip of itself out of
// place). The page side says what a join at each place in the strip would
// cut through (`strip`, from filmStrip in content.js: 2 for content that
// changed between the shots, 1 for content that sits still, 0 for
// nothing). The join goes where it cuts nothing that changed, in the
// clear if it can; and of those places, where the two shots look most
// alike for a few rows either side, which keeps it off what the page
// can't speak for (a scene drawn on a canvas fixed to the window is in
// another place in each shot). The grids hold one row a CSS px.
const JOIN_ROWS = 8;
// (A page moved by the wheel is turned to bring up this much less than a
// screen, so a turn that carries a little further passes over nothing.)
const FILM_WHEEL_MARGIN = 64;
function filmJoin(a, b, w, h, ov, strip) {
  const n = Math.max(0, Math.min(h, Math.round(ov)));
  if (n < 2) return n;
  // (How much of each shared row is the same in both.)
  const same = new Float32Array(n);
  for (let r = 0; r < n; r++) {
    const p = (h - n + r) * w, q = r * w;
    let k = 0;
    for (let x = 0; x < w; x++) if (Math.abs(a[p + x] - b[q + x]) <= 10) k++;
    same[r] = k / w;
  }
  let best = Math.round(n / 2), bestScore = -Infinity;
  for (let c = 0; c <= n; c++) {
    let score = 0;
    for (let r = Math.max(0, c - JOIN_ROWS); r < Math.min(n, c + JOIN_ROWS); r++) score += same[r];
    // (What changed rules a place out against any that doesn't cut it; a
    // place in the clear beats one through something that sits still.)
    const cuts = strip && c < strip.length ? strip[c] : 0;
    score += cuts === 2 ? -1000 : cuts === 1 ? 0 : 4;
    // (Of places about as good as each other, the lowest: where the strip
    // shows nothing of the page's own, only what is fixed to the window (a
    // picture the next section slides up over), the first shot has it
    // down to its last row, and the join is the edge of the screen.)
    if (score >= bestScore - 0.5) { best = c; bestScore = Math.max(score, bestScore); }
  }
  return best;
}

async function stitchFilm(tab, info) {
  const { viewportHeight: vh, pageWidth, dpr, how } = info;
  const warnings = [];
  const placements = [];
  const scale = dpr;
  const width = Math.round(pageWidth * scale);
  const cap = Math.min(MAX_PAGE_HEIGHT, Math.floor(MAX_IMAGE_BYTES / 4 / width / scale));
  const bandRows = Math.max(1, Math.min(MAX_CANVAS_SIDE, Math.floor(MAX_CANVAS_AREA / width)));
  const bands = [];
  const allocated = () => (bands.length ? bands[bands.length - 1].top + bands[bands.length - 1].canvas.height : 0);
  const allocate = (rows) => {
    const last = bands[bands.length - 1];
    if (last && last.canvas.height < bandRows && allocated() < rows) {
      const c = new OffscreenCanvas(width, Math.min(bandRows, rows - last.top));
      const x = c.getContext('2d');
      x.drawImage(last.canvas, 0, 0);
      last.canvas = c; last.ctx = x;
      c.bandTop = last.top;
    }
    while (allocated() < rows) {
      const top = allocated();
      const c = new OffscreenCanvas(width, Math.min(bandRows, rows - top));
      c.bandTop = top;
      bands.push({ canvas: c, ctx: c.getContext('2d'), top });
    }
  };
  // Rows [cut, upto) of a shot (CSS px), drawn at `at` in the capture.
  // (Room is added several screens at a time: a band that grows is copied.)
  const paint = (bmp, cut, at, upto = vh, alpha = 1) => {
    const from = Math.round(at * scale), to = Math.round((at + upto - cut) * scale);
    if (allocated() < to) allocate(Math.min(Math.round(cap * scale), to + Math.round(8 * vh * scale)));
    for (const b of bands) {
      const a = Math.max(from, b.top), z = Math.min(to, b.top + b.canvas.height);
      if (z <= a) continue;
      b.ctx.globalAlpha = alpha;
      b.ctx.drawImage(bmp, 0, Math.round(cut * dpr) + (a - from), bmp.width, z - a, 0, a - b.top, width, z - a);
      b.ctx.globalAlpha = 1;
    }
  };
  // A shot joined to the last inside the strip they share, from row `row`
  // on, and faded in over the rows just above it. Where the two shots
  // show the same thing there (the page's own content, in the same place
  // in both) the fade changes nothing; where they don't (a scene fixed to
  // the window, its glow lighter at the foot of one screen than at the
  // head of the next) it turns a hard line across the capture into a
  // gradual one. Only over rows the page says hold nothing of its own
  // (`strip`): content a pixel out of place between the shots, or changed,
  // would show twice, one faint.
  const BLEND_ROWS = 48, BLEND_STEP = 4;
  const paintJoined = (bmp, row, top, strip) => {
    let n = 0;
    while (n < BLEND_ROWS && row - n - BLEND_STEP >= 0 && strip && !strip.slice(row - n - BLEND_STEP, row - n + 1).some(Boolean)) n += BLEND_STEP;
    for (let k = 0; k < n; k += BLEND_STEP) paint(bmp, row - n + k, top + row - n + k, row - n + k + BLEND_STEP, (k + BLEND_STEP / 2) / n);
    paint(bmp, row, top + row);
  };

  // The screen, shot until two shots in a row agree.
  let restless = 0;
  const shoot = async (calm, known) => {
    let bmp = null, marks = null, still = !!calm, n = 0;
    // (A scene that never rests, a hand turning in the air, is given a
    // moment to catch up with the scroll and taken as it is.)
    //
    // A page moved by the wheel has only its looks to say whether a turn
    // moved it, so there a restless scene is still shot twice: how much it
    // changes from one shot to the next, left alone, is what a turn of the
    // wheel must beat to count as having moved anything (`noise`).
    // (Not when the page's own content says how far it moved.)
    const most = calm ? 1 : restless >= 2 ? (how === 'wheel' && !known ? 2 : 1) : FILM_SETTLE_SHOTS;
    if (!calm && restless >= 2) await wait(350);
    let noise = 0;
    while (n < most) {
      const b = await dataUrlToBitmap(await throttledCapture(tab.windowId));
      const m = filmMarks(b);
      n++;
      if (bmp) bmp.close();
      const c = marks ? filmCompare(marks, m) : null;
      bmp = b; marks = m;
      if (c) noise = c.diff;
      if (c && c.changed <= 3) { still = true; break; }
    }
    restless = still ? 0 : restless + 1;
    return { bmp, marks, still, shots: n, noise: still ? 0 : noise, grid: lumaGrid(bmp, gw, vh) };
  };
  const gw = Math.max(8, Math.round(pageWidth / 8));
  let prevGrid = null;
  // Each shot is of a screen; how it joins the one before depends on what
  // the page did between them.
  // - It held something on the screen (a section stuck to the window or
  //   held against the scroll, as the page side reports): the shot is a
  //   stage, drawn whole. A stage that shows what the last one showed is
  //   left out.
  // - It moved its content up by a screen: the shot goes under the last,
  //   and they meet at the screen's edge.
  // - It moved it up by less (the page's last screen; a page moved by the
  //   wheel, as far as its script makes of a turn): the two share a strip
  //   of the page, and are joined inside it (filmJoin).
  // A page moved by the wheel says how far through its own elements
  // (filmMoved in content.js); the turns are sized to bring up a little
  // under a screen, and a turn that moved the page further than a screen,
  // passing over part of it, makes the next ones smaller.
  let wheel = vh;
  const total = how === 'scroll' ? Math.max(1, Math.ceil(Math.min(info.pageHeight, cap) / vh)) : FILM_WHEEL_FRAMES;
  if (how === 'scroll') allocate(Math.round(Math.min(info.pageHeight + vh, cap) * scale));
  let cursor = 0;      // CSS px of the capture painted so far
  let kept = null;     // marks of the last shot drawn
  let y = 0, prevY = -vh;
  let twins = 0, dropped = 0, unsettled = 0, skippedPx = 0, href = null, first = null;
  let sheet = false;   // the page's own content has been seen to move: it has an end to reach
  const waiting = [];  // shots that showed too little new to say, until a later one says
  const noises = [];   // how much each restless screen changed between two shots of it
  const held = [];     // [top, bottom] of runs of shots the page held a section through (CSS px of the capture)
  let run = null, wasPinned = false, prevTop = 0;
  let patch = null;    // a shot from half a screen on, and the rows of it to draw over the join
  for (let i = 0; i < total + 4; i++) {
    if (perf) perf.cur = perf.tiles[i] || (perf.tiles[i] = { at: now() - perf.t0 });
    setBadge(how === 'scroll' ? `${Math.min(i + 1, total)}/${total}` : `${i + 1}`, '#555');
    notify({ phase: 'tile', index: i, total: how === 'scroll' ? total : Math.max(total, i + 1) });
    let t = now();
    const res = await sendToTab(tab.id, { cmd: 'filmFrame', index: i, y, wheel });
    if (!res || !res.ok) throw new Error(res && res.error || 'film frame failed');
    t = spent('tileMsg', t);
    if (perf) perf.cur.page = res.times;
    // The wheel took the page somewhere else (the next page of a site
    // that turns its pages by it), or back to its start: the end.
    if (how === 'wheel' && i > 0 && ((href && res.href !== href) || (res.moved != null && res.moved < -vh))) break;
    href = res.href;
    const known = res.moved != null && Math.abs(res.moved) >= 2;
    const { bmp, marks, still, shots, noise, grid } = await shoot(res.calm, known);
    if (!still) unsettled++;
    if (known) sheet = true;
    // What this shot shares with the last one, in the page (`ov` rows), and
    // whether it is a stage (`whole`: drawn under the last one, all of it).
    let ov = 0, whole = true, pinned = false, moved = null, row = 0, drew = false;
    if (how === 'scroll' && i > 0) {
      ov = Math.max(0, Math.min(vh, Math.round(prevY + vh - res.actualY)));
      pinned = !!res.stuck;
      // (After a stage the next screen starts afresh: what the stage
      // showed was held there, not a strip of the page to join into.)
      whole = pinned || wasPinned || ov === 0;
    } else if (how === 'wheel' && i > 0) {
      moved = res.moved;
      if (moved != null && moved >= 2) {
        if (moved > vh * 1.05) {
          skippedPx += moved - vh;
          wheel = Math.round(Math.max(100, Math.min(vh, wheel * vh / moved)));
        } else if (res.sure) {
          if (moved < vh - 2) { ov = vh - moved; whole = false; }
          // (Towards a little under a screen a turn, unless this was the
          // page's last short step. Never more than a screen of wheel at
          // once: a hard turn at the end of a page can mean "next page",
          // as lusion.co's does.)
          if (moved >= wheel * 0.5) wheel = Math.round(Math.max(100, Math.min(vh, wheel * (vh - FILM_WHEEL_MARGIN) / moved)));
        }
      }
    }
    if (!whole) row = filmJoin(prevGrid, grid, gw, vh, ov, res.strip);
    prevGrid = grid;
    const cmp = kept ? filmCompare(kept, marks) : null;
    const exact = !!cmp && whole && i > 0 && cmp.changed <= 3 && (how === 'wheel' ? !known : cmp.textured > 0);
    // A scene that never rests, changed by no more than it changes left
    // alone: nothing new, as far as looks can say. They can't say much
    // (flown through, a grey scene changes little more: www.igloo.inc's),
    // so such a shot waits: drawn after all if a later one shows the
    // wheel is still taking the page somewhere, left out if it was the end.
    // (How much it changes left alone is taken from the calmest of the
    // last few screens: shot while the scene was still on its way from a
    // turn, two shots differ by the journey as well.)
    if (noise > 0) noises.push(noise);
    const ambient = noises.length ? Math.min(...noises.slice(-4)) : 0;
    const faint = !exact && how === 'wheel' && !!cmp && !known && ambient > 0 && cmp.diff <= ambient * 1.25;
    const twin = exact || faint;
    // (Round to where it began: the end as well.)
    const lap = how === 'wheel' && i >= 4 && !known && first && ambient <= 12 && filmCompare(first, marks).diff <= Math.max(2, ambient * 1.2);
    const last = how === 'scroll' ? res.actualY >= res.maxScroll - 1 : false;
    // (How much of the page a shot left out would have added.)
    const adds = whole && how === 'scroll' ? vh - ov : vh;
    if (lap) {
      bmp.close();
      break;
    }
    if (twin) {
      twins++;
      dropped++;
      placements.push({ index: i, y, actualY: res.actualY, twin: true, faint, adds, shots, noise: Math.round(noise * 10) / 10, diff: Math.round(cmp.diff * 10) / 10 });
      if (faint) {
        waiting.push({ bmp, marks, index: i });
        // (Not before a few turns: a scene with some weight to it is
        // slow to start.)
        if ((twins >= 3 && i >= 5) || i + 1 >= (sheet ? FILM_WHEEL_FRAMES : FILM_SCENE_FRAMES)) break;
        continue;
      }
    } else if (whole || ov < vh - 1) {
      // (The shots that waited showed the way here.)
      for (const w of waiting.splice(0)) {
        if (cursor + vh <= cap) {
          paint(w.bmp, 0, cursor);
          placements.push({ index: w.index, top: cursor, cut: 0, waited: true });
          cursor += vh;
          dropped--;
        }
        w.bmp.close();
      }
      // Where this shot's first row sits in the capture: where the page
      // has it, over the strip it shares with the last shot, unless the
      // last was a stage (the page's last screen, a short step on from a
      // stage with a scene in another pose: each is shown whole).
      const top = wasPinned || i === 0 ? cursor : cursor - ov;
      if (top + vh > cap) {
        warnings.push({ kind: 'truncated', reason: 'too-tall', y0: cap, y1: cap, note: `page not fully captured: it is too long for one image; only the first ${Math.round(cursor)}px are captured` });
        bmp.close();
        break;
      }
      twins = 0;
      // The page holds a section here: by its own word (something stuck to
      // the window or held in place against the scroll), or, moved by the
      // wheel, by the shots (part of what the last one showed is still in
      // place a turn later).
      const seen = how === 'wheel' && !!cmp && whole && cmp.textured >= 8 && cmp.held / cmp.textured >= 0.4;
      if (i > 0 && (pinned || seen)) {
        const from = seen || wasPinned ? prevTop : top;
        if (run && run[1] >= from) run[1] = top + vh;
        else held.push(run = [from, top + vh]);
      }
      wasPinned = pinned;
      prevTop = top;
      if (row > 0) paintJoined(bmp, row, top, res.strip); else paint(bmp, 0, top);
      drew = true;
      // (The rows a thing lay in that changed between the last shot and
      // this one, from the shot that has it whole: only where this screen
      // carries straight on from the last in the page.)
      let patched = null;
      if (patch && how === 'scroll' && !pinned && !wasPinned && patch.top + (res.actualY - patch.from) === top) {
        const [a, b] = patch.rows;
        patched = [Math.round(patch.top + patch.at - patch.from + a), Math.round(patch.top + patch.at - patch.from + b)];
        paint(patch.bmp, a, patched[0], b);
      }
      placements.push({ index: i, y, actualY: res.actualY, top, cut: row, ov, whole, patched, shots, still, moved, wheel, noise: Math.round(noise * 10) / 10, diff: cmp ? Math.round(cmp.diff * 10) / 10 : null });
      cursor = top + vh;
      kept = marks;
      if (!first) first = marks;
    }
    bmp.close();
    if (last) break;
    // (The wheel turned three times and nothing changed: the end. Each
    // shot is held against the last one drawn, so a scene that a turn
    // moves only a little, less than it stirs by itself, adds up to a
    // change within a turn or two.)
    if (how === 'wheel' && ((twins >= 3 && (exact || i >= 5)) || i + 1 >= (sheet ? FILM_WHEEL_FRAMES : FILM_SCENE_FRAMES))) break;
    prevY = res.actualY;
    y = res.actualY + vh;
    // Something in the lower half of this screen crosses its bottom edge,
    // where the next screen will meet it, or isn't fully showing yet. If
    // the page plays it in by the scroll (a heading whose letters light up
    // once it is well on screen, a card that slides to its place), this
    // shot has it one way and the next will have the rest of it another:
    // cut, or caught before it showed. So half a screen on, with it in the
    // middle of the window, the page is asked whether what was there
    // still looks as it did; if not, that screen is shot too, and the
    // rows the changed pieces lie in are drawn from it, over both
    // (www.tribe.ai, filmed: a heading with its top line missing, a card
    // with a strip of itself out of place).
    if (patch) { patch.bmp.close(); patch = null; }
    if (how === 'scroll' && drew && res.edge && !res.stuck && res.actualY + vh / 2 < res.maxScroll) {
      const half = await sendToTab(tab.id, { cmd: 'filmHalf', index: i + 1, y: res.actualY + Math.round(vh / 2) }).catch(() => null);
      if (half && half.rows) {
        const got = await shoot(half.calm, true);
        patch = { bmp: got.bmp, rows: half.rows, at: half.actualY, from: res.actualY, top: prevTop };
      }
    }
  }
  if (patch) patch.bmp.close();
  for (const w of waiting) w.bmp.close();
  for (const [a, b] of how === 'wheel' ? [] : held) {
    const n = Math.round((b - a) / vh);
    if (n < 2) continue;
    warnings.push({ kind: 'pinned-stages', film: true, y0: Math.round(a), y1: Math.round(b), note: `a section the page holds on screen while it scrolls, changing as it goes (y ${Math.round(a)}-${Math.round(b)}), is shown as ${n} screens, one for each screen of scrolling` });
  }
  warnings.push({ kind: 'film', how, why: info.why || null, y0: 0, y1: Math.round(cursor), note: how === 'wheel'
    ? `the page doesn't scroll: it moves by the wheel, so it was captured a screen at a time as it shows itself${dropped ? ` (${dropped} screen(s) that showed nothing new left out)` : ''}`
    : `${info.why === 'asked' ? 'as asked' : info.why === 'pinned' ? 'the page eases its scrolling and pins section after section, so' : 'the page draws a scene fixed to the window as it scrolls, so'} it was captured a screen at a time as it shows itself${dropped ? ` (${dropped} screen(s) that showed nothing new left out)` : ''}` });
  if (skippedPx > 8) warnings.push({ kind: 'film-skipped', y0: 0, y1: Math.round(cursor), note: `the page moved further than a screen on a turn of the wheel: about ${Math.round(skippedPx)}px of it were not shot` });
  if (unsettled) warnings.push({ kind: 'film-moving', y0: 0, y1: Math.round(cursor), note: `${unsettled} screen(s) were still moving when they were shot` });
  const image = { bands, width, height: Math.max(1, Math.round(cursor * scale)), holes: false };
  return { image, tileCount: placements.filter((p) => !p.twin).length, warnings, placements };
}

// The stitched bands as one PNG Blob. A capture that fits one band is
// encoded by the canvas, as before: Chrome's encoder is 3-4x faster than
// the PNG writer (2.0 s against 7.6 s for 2776 x 39190 px), though its
// files are 25-30% bigger. Taller captures go through the PNG writer, a
// strip at a time. Either way the bands are released once encoded.
async function encodeCapture(image) {
  const { bands, width, height } = image;
  try {
    if (bands.length === 1 || height <= bands[0].canvas.height) {
      // Cut off the rows below the last tile.
      let out = bands[0].canvas;
      if (height < out.height) {
        out = new OffscreenCanvas(width, height);
        out.getContext('2d').drawImage(bands[0].canvas, 0, 0);
      }
      return await out.convertToBlob({ type: 'image/png' });
    }
    const STRIP = 256;
    async function* strips() {
      for (const b of bands) {
        const end = Math.min(b.canvas.height, height - b.top);
        for (let y = 0; y < end; y += STRIP) {
          const n = Math.min(STRIP, end - y);
          yield { data: b.ctx.getImageData(0, y, width, n).data, rows: n };
        }
        // Done with this band: let its memory go before the next is read.
        const last = b.top + end >= height;
        b.canvas.width = b.canvas.height = 1;
        if (last) break;
      }
    }
    // RGB unless some rows were never painted: those stay transparent, as
    // on a one-band capture, so they show as holes rather than black.
    let shown = -1;
    return await Png.encode({
      width, height, alpha: image.holes, strips: strips(),
      onProgress: (f) => {
        const pct = Math.floor(f * 100);
        if (pct !== shown) { shown = pct; notify({ phase: 'encode', fraction: f }); }
      }
    });
  } finally {
    for (const b of bands) b.canvas.width = b.canvas.height = 1;
  }
}

async function runCapture(tab, opts = {}) {
  if (capturing) return { error: 'A capture is already running.' };
  if (!tab || !isCapturable(tab.url)) {
    setBadge('!', '#c0392b');
    clearBadgeLater(2500);
    notify({ phase: 'error', error: "This page can't be captured (try a normal http/https page)." });
    return { error: 'not-capturable' };
  }

  capturing = true;
  setBadge('…', '#555');
  notify({ phase: 'prepare' });
  perf = { t0: now(), steps: {}, tiles: [], cur: null };
  let ts = now();
  const step = (k) => { perf.cur = null; ts = spent(k, ts); };

  const clock = (cmd) => chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'MAIN',
    func: pageClock,
    args: [cmd, HOLD_GRACE_MS, HOLD_AFTER_MS]
  }).then((r) => r && r[0] && r[0].result).catch(() => null);

  try {
    // Follow the page's timers from before the wake-up, so the sliders the
    // woken scripts start can be held once the page is prepared.
    await clock('watch');
    step('watch');
    // Inject the page-side worker (activeTab grant covers this tab) and let
    // it wake the page first: scripts held back until the first mouse move
    // start carousels and scroll animations the steps below must see.
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content.js']
    });
    waitTab = tab.id;
    step('inject');
    await sendToTab(tab.id, { cmd: 'wake' }).catch(() => {});
    step('wake');
    // Sections that play as the page scrolls past them (a film scrubbed by
    // the scroll, a section a script pins) are filmed now, stage by stage,
    // while the page still runs them: the next step switches them off.
    // (The page's other scroll triggers are held off meanwhile: see
    // quietTriggers.)
    const main = (func, args = []) => chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func, args }).catch(() => {});
    // A page that plays by the scroll (a scene drawn on a canvas fixed to
    // the window, or a page moved by the wheel alone) is filmed instead: see
    // stitchFilm.
    // The choice can be made for it: the result page offers to take a
    // capture again the other way (`opts.film`: 'film' or 'off'), and the
    // tests film pages that wouldn't be (`__film`).
    const asked = opts.film || self.__film || null;
    const probe = asked ? null : await sendToTab(tab.id, { cmd: 'filmProbe' }).catch(() => null);
    const film = asked ? (asked === 'off' ? null : { how: asked === 'film' ? 'auto' : asked, why: 'asked' })
      : probe && probe.film && probe.film.how ? probe.film : null;
    step('filmProbe');
    let info = null;
    if (film) {
      // (The page runs on its own clock while it is filmed.)
      await clock('release');
      await main(stopCarousels);
      info = await sendToTab(tab.id, { cmd: 'filmStart', how: film.how });
      if (!info || !info.ok) throw new Error(info && info.error || 'film start failed');
      film.how = info.how;
      step('filmStart');
    } else {
    await main(quietTriggers, [true]);
    const pre = await sendToTab(tab.id, { cmd: 'prefilm' }).catch(() => null);
    await main(quietTriggers, [false]);
    step('prefilm');
    perf.prefilm = pre && pre.times || null;

    // Switch off GSAP ScrollTrigger before measuring the page. Pinned
    // scroll-storytelling sections add screens of scroll distance, so tiling
    // through them repeats the same section. Runs in the page's own world
    // because ScrollTrigger lives on the page's window, not the extension's.
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: unpinScrollAnimations
    }).catch(() => {});
    step('unpin');

    // Stop auto-advancing carousels. A hero slideshow that changes slide
    // while the tiles are being shot (the Children's Museum turns every 7s)
    // shows one slide above the seam and another below it.
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: stopCarousels
    }).catch(() => {});
    step('carousels');

    info = await sendToTab(tab.id, { cmd: 'prepare' });
    if (!info || !info.ok) throw new Error(info && info.error || 'prepare failed');
    step('prepare');
    perf.prepare = info.times || null;

    // The page is prepared: stop its clock for the tiles. Carousels the
    // pre-scroll brought to life (a slider set up when it scrolls into
    // view) are stopped through their library as well, and the page side
    // pauses what the browser animates. The grace lets a slide or fade
    // already under way finish before the first shot.
    await clock('hold');
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: stopCarousels }).catch(() => {});
    await sendToTab(tab.id, { cmd: 'hold' }).catch(() => {});
    step('hold');
    await wait(HOLD_GRACE_MS);
    step('holdGrace');
    }

    const t0 = Date.now();
    const { image, tileCount, warnings, placements } = film ? await stitchFilm(tab, { ...info, why: film.why }) : await stitchTiles(tab, info);
    const t1 = Date.now();
    step('tiles');

    await sendToTab(tab.id, { cmd: 'finish' }).catch(() => {});
    step('finish');
    await clock('release');
    step('release');

    const t2 = Date.now();
    const outBlob = await encodeCapture(image);
    const t3 = Date.now();
    step('encode');

    let host = 'page';
    try { host = new URL(tab.url).hostname; } catch (_) {}
    // Local date, not UTC: an evening capture shouldn't be named for tomorrow.
    const now = new Date();
    const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map((n) => String(n).padStart(2, '0'))
      .join('-');
    const baseName = `${host}_${date}`;

    // Hand the stitched image to the editor tab, which handles crop, format
    // choice, copy-to-clipboard, and download. The PNG goes into the
    // extension's IndexedDB as a Blob (Chrome keeps it on disk; a data URL
    // in storage would not survive a file of several hundred MB), and its
    // description into storage.
    await CaptureStore.put(outBlob);
    step('store');
    const timings = {
      tilesMs: t1 - t0, encodeMs: t3 - t2, storeMs: Date.now() - t3, bands: image.bands.length,
      steps: rounded(perf.steps), prefilm: perf.prefilm, prepare: perf.prepare,
      tiles: perf.tiles.map((t) => ({ ...rounded(t), ...(t.page ? { page: rounded(t.page) } : {}) }))
    };
    await chrome.storage.local.set({
      capture: {
        baseName,
        width: image.width,
        height: image.height,
        size: outBlob.size,
        sourceUrl: tab.url,
        sourceTabId: tab.id,
        filmed: film ? film.how : null,
        warnings
      }
    });
    notify({ phase: 'done', filename: `${baseName}.png` });
    setBadge('✓', '#27ae60');
    clearBadgeLater(2000);
    await chrome.tabs.create({ url: chrome.runtime.getURL('result.html') });

    return { filename: `${baseName}.png`, size: outBlob.size, width: image.width, height: image.height, timings, tileCount, warnings, placements, film };
  } catch (err) {
    console.error('[CleanShot]', err);
    // Best-effort page restore even on failure.
    try { await sendToTab(tab.id, { cmd: 'finish' }); } catch (_) {}
    await clock('release');
    setBadge('!', '#c0392b');
    clearBadgeLater(3000);
    notify({ phase: 'error', error: String(err && err.message || err) });
    return { error: String(err && err.message || err) };
  } finally {
    capturing = false;
    waitTab = null;
    perf = null;
  }
}

// Expose for automated testing (harness calls this from the SW context).
self.__runCapture = runCapture;

// The popup triggers capture (the action opens the popup, which grants
// activeTab for the current tab). onClicked won't fire while a popup is set,
// but keep it as a fallback if the popup is ever removed.
async function resolveTab(tabId) {
  return tabId != null
    ? await chrome.tabs.get(tabId).catch(() => null)
    : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  if (msg.type === 'startCapture') {
    (async () => sendResponse(await runCapture(await resolveTab(msg.tabId))))();
    return true; // async response
  }

  // The result page asks for the capture it shows to be taken again the
  // other way: as a film, a screen at a time, or as one page. The page it
  // came from must still be there, where it was; its tab is brought back
  // to the front (a tab is shot as it shows), and the result page that
  // asked makes way for the new one.
  if (msg.type === 'retake') {
    (async () => {
      try {
        const { capture } = await chrome.storage.local.get('capture');
        const tab = capture && capture.sourceTabId != null ? await chrome.tabs.get(capture.sourceTabId).catch(() => null) : null;
        if (!tab || (tab.url && capture.sourceUrl && tab.url !== capture.sourceUrl)) { sendResponse({ error: 'gone' }); return; }
        await chrome.tabs.update(tab.id, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        await sleep(400);
        const r = await runCapture(tab, { film: msg.film === 'off' ? 'off' : 'film' });
        if (r && r.error) { sendResponse({ error: r.error }); return; }
        sendResponse({ ok: true });
        if (sender.tab) chrome.tabs.remove(sender.tab.id).catch(() => {});
      } catch (e) { sendResponse({ error: String(e && e.message || e) }); }
    })();
    return true;
  }

  // The page side asks for a shot of the screen while it prepares the
  // page: a pinned section photographed at one of its stages (content.js
  // photoStages). Only while a capture is running, and only for its tab.
  if (msg.type === 'cleanshot-shoot') {
    if (!capturing || !sender.tab || sender.tab.id !== waitTab) { sendResponse(null); return; }
    (async () => {
      try { sendResponse(await throttledCapture(sender.tab.windowId)); } catch (e) { sendResponse(null); }
    })();
    return true;
  }
});

chrome.action.onClicked.addListener((tab) => { runCapture(tab); });

// Injected into the page (MAIN world), so it must be self-contained. While
// the page side films the sections a script pins (content.js prefilm), it
// scrolls the page through them, and every other scroll trigger the page
// has would answer that scrolling: a reveal further down starts playing,
// out of sight, and is then in a state that switching ScrollTrigger off
// (below) leaves hidden (www.clunegc.com's row of photographs, whose
// trigger sits a pinned section's length too high, vanished that way). So
// for the filming, triggers that pin nothing and aren't inside something
// pinned are disabled as they stand, and enabled again after it, before
// they are all switched off for good.
function quietTriggers(off) {
  const ST = window.ScrollTrigger ||
    (window.gsap && window.gsap.core && window.gsap.core.globals().ScrollTrigger);
  if (!ST) return -1;
  const KEY = '__cleanShotQuiet';
  if (off) {
    const all = ST.getAll();
    const pins = all.map((t) => t.pin).filter(Boolean);
    if (!pins.length) return 0;
    const held = all.filter((t) => !t.pin && t.enabled !== false && !(t.trigger && pins.some((p) => p.contains(t.trigger))));
    held.forEach((t) => { try { t.disable(false, true); } catch (e) {} });
    Object.defineProperty(window, KEY, { value: held, configurable: true, enumerable: false });
    return held.length;
  }
  const held = window[KEY] || [];
  held.forEach((t) => { try { t.enable(false, false); } catch (e) {} });
  delete window[KEY];
  return held.length;
}

// Injected into the page (MAIN world), so it must be self-contained. Kills
// every ScrollTrigger, which removes pin spacers and puts pinned sections
// back in normal flow, then leaves each animation at whichever end shows
// its targets more: the finished state for an entrance, the start for an
// exit. mattinglygc.com's hero column fades out as the page scrolls away
// (`to {opacity: 0}`), and jumped to its end it vanished from the capture.
// With nothing to choose between them (a slide, a scrubbed parallax), the
// finished state. Smooth-scroll libraries go too, since they fight the
// tile-by-tile scrolling. The page stays this way until it reloads.
function unpinScrollAnimations() {
  const ST = window.ScrollTrigger ||
    (window.gsap && window.gsap.core && window.gsap.core.globals().ScrollTrigger);
  if (ST) {
    const gsap = window.gsap;
    const targetsOf = (a) => {
      try {
        if (a.targets) return a.targets();
        return a.getChildren(true, true, false).flatMap((c) => (c.targets ? c.targets() : []));
      } catch (e) { return []; }
    };
    const shown = (els) => els.reduce((s, el) => {
      const v = gsap && gsap.getProperty ? Number(gsap.getProperty(el, 'opacity')) : Number(getComputedStyle(el).opacity);
      return s + (Number.isFinite(v) ? v : 1);
    }, 0);
    const triggers = ST.getAll();
    const animations = triggers.map((t) => t.animation).filter(Boolean);
    const ends = animations.map((a) => {
      try {
        const els = targetsOf(a).filter((el) => el instanceof Element);
        const was = a.progress();
        a.progress(0);
        const atStart = shown(els);
        a.progress(1);
        const atEnd = shown(els);
        a.progress(was);
        return atStart > atEnd + 0.01 ? 0 : 1;
      } catch (e) { return 1; }
    });
    // A trigger with no animation of its own and nothing to pin only
    // calls the page back: "this has come into view". What the page does
    // then is out of sight here, and it is often a reveal (webflow.com's
    // headings sit at `opacity: 0; visibility: hidden` until their
    // trigger's onEnter plays a timeline the page keeps to itself). With
    // the trigger killed nothing would ever call, and the heading stayed
    // hidden: a blank band where "Turn your website into a growth engine"
    // belongs. So each such trigger is told once that its element has come
    // into view, as it would be by the time a visitor had scrolled the
    // page, before it is killed. What the same calls do to the page's own
    // chrome (a header restyled for the section in view, a bar shown from
    // some point down) is put back: the capture starts at the top.
    const callers = triggers.filter((t) => !t.animation && !t.pin && t.vars && typeof t.vars.onEnter === 'function');
    if (callers.length) {
      const chrome_ = [document.documentElement, document.body, ...Array.from(document.querySelectorAll('body *')).filter((el) => /^(fixed|sticky)$/.test(getComputedStyle(el).position)).slice(0, 200)]
        .filter(Boolean).map((el) => [el, el.getAttribute('class'), el.getAttribute('style')]);
      callers.forEach((t) => { try { t.vars.onEnter(t); } catch (e) {} });
      for (const [el, cls, style] of chrome_) {
        for (const [name, was] of [['class', cls], ['style', style]]) {
          if (el.getAttribute(name) === was) continue;
          if (was === null) el.removeAttribute(name); else el.setAttribute(name, was);
        }
      }
    }
    triggers.forEach((t) => t.kill(true, true));
    animations.forEach((a, i) => { try { a.progress(ends[i]); } catch (e) {} });
  }
  for (const s of [window.lenis, window.__lenis, window.locomotiveScroll]) {
    if (s && typeof s.destroy === 'function') s.destroy();
  }
  window.scrollTo(0, 0);
  return ST ? ST.getAll().length : -1;
}

function stopCarousels() {
  let stopped = 0;
  const attempt = (fn) => { try { if (fn() !== false) stopped++; } catch (e) {} };

  if (window.UIkit) {
    document.querySelectorAll('[uk-slideshow], [data-uk-slideshow], [uk-slider], [data-uk-slider]').forEach((el) => {
      const c = UIkit.getComponent(el, 'slideshow') || UIkit.getComponent(el, 'slider');
      if (!c) return;
      attempt(() => {
        c.autoplay = false;
        if (c.$props) c.$props.autoplay = false;
        c.stopAutoplay();
      });
    });
  }

  // The rest are found by the instance their library leaves on the element,
  // not by class name, which themes change: Premier Roofing's Swiper is an
  // Avada `awb-swiper` with no `.swiper` class anywhere. Glide, Embla, Keen
  // and Splide keep their instances to themselves; only a pause button (below)
  // reaches those.
  const $ = window.jQuery;
  const BSCarousel = window.bootstrap && window.bootstrap.Carousel;
  const Flickity = window.Flickity;
  // Pages often start a slider again when it scrolls into view (17A's "What
  // we do" calls slickPlay from an IntersectionObserver), so slick's own
  // start is switched off on the instance as well, for as long as the page
  // stays loaded.
  document.querySelectorAll('*').forEach((el) => {
    if (el.swiper && el.swiper.autoplay) attempt(() => el.swiper.autoplay.stop());
    if (el.slick && typeof el.slick.slickPause === 'function') {
      attempt(() => {
        el.slick.slickPause();
        el.slick.slickPlay = () => {};
        el.slick.autoPlay = () => {};
      });
    }
    if (el.splide && el.splide.Components && el.splide.Components.Autoplay) attempt(() => el.splide.Components.Autoplay.pause());
    if (Flickity && Flickity.data) {
      const f = Flickity.data(el);
      if (f) attempt(() => f.stopPlayer());
    }
    if (BSCarousel && BSCarousel.getInstance) {
      const c = BSCarousel.getInstance(el);
      if (c) attempt(() => c.pause());
    }
    // (hasData first: asking jQuery for data on an element creates a store.)
    if ($ && $.hasData && $.hasData(el)) {
      if ($.data(el, 'owl.carousel')) attempt(() => $(el).trigger('stop.owl.autoplay'));
      if ($.data(el, 'bs.carousel')) attempt(() => $(el).carousel('pause'));
    }
  });

  // And by class, for older slick and Owl builds that leave no instance.
  if ($ && $.fn) {
    if ($.fn.slick) attempt(() => $('.slick-initialized').slick('slickPause'));
    if ($.fn.owlCarousel) attempt(() => $('.owl-carousel').trigger('stop.owl.autoplay'));
  }

  // Anything else: press a visible pause button that belongs to a carousel.
  const carousel = '[aria-roledescription="carousel"], [class*="slide" i], [class*="carousel" i], [class*="swiper" i], [class*="splide" i], [class*="glide" i]';
  document.querySelectorAll('button, [role="button"]').forEach((btn) => {
    const label = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('title') || ''} ${btn.textContent || ''}`.trim();
    if (!/^(pause|stop)\b/i.test(label) || !btn.closest(carousel)) return;
    const r = btn.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return;
    attempt(() => { btn.click(); btn.blur(); });
  });

  return stopped;
}


// Injected into the page (MAIN world), so it must be self-contained. The
// page's own clock: timers and animation frames that turn sliders, run
// marquees, count numbers up and draw canvas animations. A seam between two
// shots of one of those shows two different moments.
//
// 'watch' goes in before the page is woken, and only wraps the page's
// setTimeout, setInterval and requestAnimationFrame so that every one
// registered from then on (scripts the wake-up lets go of start their
// sliders then) can be held later. It changes nothing yet.
// 'hold' comes once the page is prepared (the pre-scroll, the lazy content
// and the stage visits need the clock running) and stops time-driven work.
// Of what was already going at the hold: a timer of a second or more (an
// autoplay step, a popup on a timer) that comes due is kept back, an
// interval of a second or more skips its ticks, and anything that keeps
// itself going (a frame loop, a chain of timeouts, a fast interval) is kept
// back once it has run HOLD_GRACE_MS past the hold, which lets a slide or
// fade already under way finish. What starts after the hold is the page
// answering the capture's own scrolling (a section revealed as it comes into
// view, with its staggered delays; arcodb.com's FAQ never appeared when
// those were held), so it runs for HOLD_AFTER_MS from its own start before
// it is kept back too. A slider's next step is asked for from inside its
// last one, so it belongs to the old chain and stays held.
// Except that a frame loop the page keeps going from before the hold (or
// a short timer chain) may answer the capture's scroll too: Webflow runs
// every interaction from one frame loop started at load, so a section
// that fades in as it comes into view, and that the pre-scroll's quick
// stops didn't set off, stayed at opacity 0 in its tile, a blank band
// (www.calldad.com's "Find a location near you", one capture in four).
// After each of the capture's scrolls such a loop runs for PROBE_MS, and on
// while it is fading something in (up to ANSWER_MS), but only a fade in
// gets through: anything else it changes is put back at once, so a loop
// that only animates (www.newmuseum.org's rolling footer word,
// www.boulderlanddesign.com's background photo) stays as still as when it
// was held. A fade in on rows already shot has the tile above shot again.
// And the page side asks before each shot ('cleanshot-settle') and waits
// while something on screen is still being faded in, up to RISE_MS after
// the scroll.
// A chain that writes numbers into the page's text is the exception: a
// statistic counting up to its value as it comes into view. Held, it shows
// a number it was only passing through (www.calldad.com's "75,000+
// customers" came out as 66,875+, rodanbuilders.com's 1,585 projects as
// 227: both start counting at the pre-scroll's stop and were held at the
// end of the grace). It runs on until it stops, up to COUNT_MS from its
// start, so a live ticker is still held in the end, and the page side's
// 'cleanshot-settle' before each shot waits while one on screen is still
// counting.
// 'release' puts the page's functions back and runs what was held, so the
// page carries on as if it had only been paused.
//
// Two things the wrappers can't reach are handled by what they change
// instead of by their timers:
// - Timers the page registered at load, before 'watch' (www.novellahomes.com
//   turns its 1000px hero every 8s from one; Squarespace galleries and
//   taylorsway.com's slider the same way), and work the page starts again
//   after the hold in answer to the capture's scrolling (saybriefly.com
//   restarts its hero animation on the first scroll). Once a part of the
//   page has been shot, it must look the same in every later shot, or a
//   tile edge through it shows two moments. So from the first shot on, a
//   change the page makes to an element already shot (its class, style or
//   other attributes, its text, and from the page's own timers and frames
//   its children) is put back as it was, at once: a MutationObserver's
//   callback runs before the browser paints, so the change never shows.
//   What the capture itself needs is let through: changes made in answer
//   to an image (or other resource) loading or to a transition ending, a
//   direct answer to the capture's scroll (a reveal), image sources, and
//   the capture's own marks. The page keeps its own idea of where it is
//   and carries on from there after 'release'.
// - Canvases (and paused videos) taller than a screen: their pixels are out
//   of the DOM's reach. 'stills' (asked for by the page side before each
//   shot) copies each one on screen into a plain 2D canvas that takes its
//   place for the rest of the capture, so every tile shows the same frame.
//   A WebGL canvas without preserveDrawingBuffer is empty outside the frame
//   that drew it, so it is copied in a frame callback that runs right after
//   the page's own (the frames the hold kept back are let run once for it).
//   A canvas that can't be read (drawn from another site without CORS still
//   copies, since only reading pixels back is refused; one moved to a
//   worker by transferControlToOffscreen can come out empty) is left live,
//   and the worker shoots it whole where it can.
function pageClock(cmd, graceMs, afterMs) {
  const KEY = '__cleanShotClock';
  const LONG_MS = 1000;
  const COUNT_MS = 10000;
  const ANSWER_MS = 1600;
  const PROBE_MS = 900;
  const FADE_ON_MS = 300;
  // A fade in on screen that hasn't moved on for this long is done, and one
  // still going this long after the scroll is waited for no longer (a
  // Webflow fade ends about 1050ms after the scroll; an opacity that pulses
  // on a loop never does).
  const RISE_IDLE_MS = 150;
  const RISE_MS = 1200;
  // A counting chain that hasn't written a number for this long has stopped.
  const COUNT_IDLE_MS = 300;
  let S = window[KEY];
  const now = () => performance.now();
  if (cmd === 'watch') {
    if (S) return 'watching';
    S = {
      holding: false, holdAt: 0, grace: 1000, after: 3000, heldTimeouts: new Map(), heldFrames: new Map(), skipped: 0, ctx: null,
      lastScroll: -1e9, lastLoad: -1e9, lastSettle: -1e9, mo: null, reverted: 0, fights: new WeakMap(),
      stills: [], stilled: new WeakSet(), dirty: [], provisional: new WeakMap()
    };
    Object.defineProperty(window, KEY, { value: S, configurable: true, enumerable: false, writable: true });
    const o = S.orig = {
      setTimeout: window.setTimeout, setInterval: window.setInterval, clearTimeout: window.clearTimeout,
      requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame: window.cancelAnimationFrame
    };
    // What set off the work being done now: the capture's scroll (a scroll
    // event, then the observers and handlers it wakes, come within a few
    // frames), a resource that finished loading, or a transition or
    // animation that ended. Nothing: the page's own clock.
    // (Only the browser's own events: the stills below send the page a
    // scroll event of their own.)
    const mark = (k) => (e) => { if (e.isTrusted) S[k] = now(); };
    // Work from before the hold that was kept back, to be let go again for
    // the window after the capture's next scroll: frames, and timers asked
    // for less than LONG_MS ahead.
    S.parkedFrames = new Map();
    S.parkedTimeouts = new Map();
    const answer = (e) => {
      if (!e.isTrusted) return;
      S.lastScroll = now();
      if (!S.holding) return;
      for (const [id, [c, again]] of S.parkedFrames) if (S.heldFrames.delete(id)) { c.resumed = true; again(); }
      for (const [id, [c, again]] of S.parkedTimeouts) if (S.heldTimeouts.delete(id)) { c.resumed = true; again(); }
      S.parkedFrames.clear();
      S.parkedTimeouts.clear();
    };
    S.listeners = [['scroll', answer], ['load', mark('lastLoad')], ['error', mark('lastLoad')],
      ['transitionend', mark('lastSettle')], ['animationend', mark('lastSettle')]];
    for (const [type, f] of S.listeners) window.addEventListener(type, f, { capture: true, passive: true });
    // Inline styles changed from here on, to tell which of the page's
    // chains fade things in (see answers): only those are let answer the
    // capture's scrolls after the hold.
    S.fadeMo = new MutationObserver(() => {});
    S.fadeMo.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['style'], attributeOldValue: true });
    const cause = () => {
      const t = now();
      return t - S.lastLoad < 30 ? 'load' : t - S.lastSettle < 30 ? 'settle' : t - S.lastScroll < 60 ? 'scroll' : null;
    };
    // Each callback carries the time its chain started, and what started
    // it: a timer or frame asked for from inside another one continues that
    // one's chain.
    // A callback of a chain the capture has let answer its scrolls (see
    // answers), asked for again from outside it, is that chain started
    // again: a loop that went to sleep while it ran and that the page wakes
    // later (GSAP's ticker wakes with the same function). As new work it
    // would run free in answer to the scroll.
    S.callbackChain = new WeakMap();
    const chain = (cb) => {
      if (S.ctx) return S.ctx;
      const was = cb && S.callbackChain.get(cb);
      return was && was.resumed ? was : { start: now(), cause: cause() };
    };
    const run = (c, cb, self, args) => {
      const prev = S.ctx;
      S.ctx = c;
      try { return cb.apply(self, args); } finally {
        // (The observer's records are taken here, while it is still known
        // which chain made the changes.)
        // (Whether this chain fades something in, watched from the start.)
        if (S.fadeMo && !prev && !c.fader) {
          try {
            for (const m of S.fadeMo.takeRecords()) {
              if (m.target instanceof HTMLElement && fadeIn(m.oldValue, m.target.getAttribute('style'), m.target)) { c.fader = true; break; }
            }
          } catch (e) {}
        }
        if (S.mo && !prev) {
          try {
            const records = S.mo.takeRecords();
            counts(records, c);
            rises(records);
            S.freeze(records, c);
          } catch (e) {}
        }
        S.ctx = prev;
      }
    };
    // A chain whose changes leave a short number as an element's whole
    // text, again and again in quick succession, is counting. Not a clock
    // (a colon isn't part of a number) nor a slider's "02" turning every
    // few seconds.
    const NUMBER = /^[^\d\s:]{0,3}\s?\d[\d,.'\s\u00a0\u202f]*\s?[^\d:]{0,4}$/;
    const COUNT_STEP_MS = 250;
    S.counting = new Set();
    const counts = (records, c) => {
      const els = new Set();
      for (const m of records) {
        if (m.type !== 'characterData' && m.type !== 'childList') continue;
        const e = m.type === 'characterData' ? m.target.parentElement : m.target;
        if (!e || e.nodeType !== 1 || e.childElementCount > 1) continue;
        const text = e.textContent.trim();
        if (text.length <= 24 && NUMBER.test(text)) els.add(e);
      }
      if (!els.size) return;
      const t = now();
      c.countRun = c.lastCount && t - c.lastCount < COUNT_STEP_MS ? (c.countRun || 1) + 1 : 1;
      c.lastCount = t;
      if (!c.countEls) c.countEls = new Set();
      els.forEach((e) => c.countEls.add(e));
      if (c.countRun >= 3 && !c.counting) {
        c.counting = true;
        S.counting.add(c);
      }
    };
    const counting = (c) => c.counting && now() - c.start < COUNT_MS;
    // Whether a chain from before the hold may run now, in answer to the
    // capture's last scroll: only one seen fading something in since the
    // capture began (Webflow's loop, during the pre-scroll), for PROBE_MS
    // after the scroll, and on (up to ANSWER_MS) while it still is. Any
    // other loop stays held: let run, one that only animates can finish
    // and go to sleep, and the page then starts it again as new work in
    // answer to the next scroll, free to run (www.newmuseum.org's GSAP
    // ticker, woken by the footer's word roll restarting).
    const answers = (c) => {
      const since = now() - S.lastScroll;
      return !!c.fader && since < ANSWER_MS && (since < PROBE_MS || now() - (c.lastFade || -1e9) < FADE_ON_MS);
    };
    // Something on screen having its inline opacity raised: a fade in,
    // answering the scroll.
    S.lastRise = -1e9;
    const opacityIn = (v) => {
      const x = parseFloat(decls(v).get('opacity'));
      return Number.isFinite(x) ? x : null;
    };
    const rises = (records) => {
      for (const m of records) {
        if (m.type !== 'attributes' || m.attributeName !== 'style' || !(m.target instanceof HTMLElement)) continue;
        const was = opacityIn(m.oldValue), is = opacityIn(m.target.getAttribute('style'));
        if (was == null || is == null || is <= was) continue;
        const r = m.target.getBoundingClientRect();
        if (r.height > 0 && r.bottom > 0 && r.top < innerHeight) { S.lastRise = now(); return; }
      }
    };
    // Whether a callback of chain `c` (asked for `delay` ms ahead) is held now.
    const held = (c, delay) => {
      if (!S.holding) return false;
      if (counting(c)) return false;
      if (c.start < S.holdAt) return delay >= LONG_MS || (now() - S.holdAt >= S.grace && !answers(c));
      return now() - c.start >= S.after;
    };
    window.setTimeout = function (cb, ms, ...args) {
      if (typeof cb !== 'function') return o.setTimeout.call(window, cb, ms, ...args);
      const c = chain(cb);
      const delay = Number(ms) || 0;
      let id;
      const fire = function () {
        if (held(c, delay)) {
          S.heldTimeouts.set(id, () => run(c, cb, window, args));
          if (c.start < S.holdAt && c.fader && delay < LONG_MS) {
            S.parkedTimeouts.set(id, [c, () => o.setTimeout.call(window, fire, 0)]);
            S.callbackChain.set(cb, c);
          }
          return;
        }
        // (Counted like frames: an animation stepped by timeouts, as older
        // jQuery does, is a chain of them; a debounce is one.)
        c.frames = (c.frames || 0) + 1;
        return run(c, cb, this, args);
      };
      id = o.setTimeout.call(window, fire, ms);
      return id;
    };
    window.setInterval = function (cb, ms, ...args) {
      if (typeof cb !== 'function') return o.setInterval.call(window, cb, ms, ...args);
      const c = { start: now(), cause: cause() };
      const delay = Number(ms) || 0;
      return o.setInterval.call(window, function () {
        if (held(c, delay)) { S.skipped++; return; }
        c.frames = (c.frames || 0) + 1;
        return run(c, cb, this, args);
      }, ms);
    };
    window.clearTimeout = function (id) {
      S.heldTimeouts.delete(id);
      return o.clearTimeout.call(window, id);
    };
    window.requestAnimationFrame = function (cb) {
      if (typeof cb !== 'function') return o.requestAnimationFrame.call(window, cb);
      const c = chain(cb);
      let id;
      const fire = function (t) {
        if (held(c, 0)) {
          S.heldFrames.set(id, (t2) => run(c, cb, window, [t2]));
          if (c.start < S.holdAt && c.fader) {
            S.parkedFrames.set(id, [c, () => o.requestAnimationFrame.call(window, fire)]);
            S.callbackChain.set(cb, c);
          }
          return;
        }
        c.frames = (c.frames || 0) + 1;
        return run(c, cb, this, [t]);
      };
      id = o.requestAnimationFrame.call(window, fire);
      return id;
    };
    window.cancelAnimationFrame = function (id) {
      S.heldFrames.delete(id);
      return o.cancelAnimationFrame.call(window, id);
    };

    // Changes to what has been shot, put back (see above). `c` is the chain
    // that made them, or null for work the wrappers don't see.
    const LOADING = /^(src|srcset|sizes|poster|loading|decoding|fetchpriority|href|xlink:href)$|^data-cleanshot|^data-(.*-)?(src|srcset|bg|background|lazy[\w-]*|ll-status|was-processed)$/i;
    const MEDIA = /^(IFRAME|VIDEO|AUDIO|SOURCE|IMG|PICTURE|OBJECT|EMBED)$/;
    const SKIP_NODES = /^(SCRIPT|STYLE|LINK|META|NOSCRIPT|IFRAME|TEMPLATE|BASE|TITLE)$/;
    // The capture's own style writes: !important declarations and its
    // --cleanshot variables.
    const pageStyle = (s) => (s || '').split(';').map((d) => d.trim())
      .filter((d) => d && !/!\s*important$/i.test(d) && !d.startsWith('--cleanshot')).join(';');
    // A page that answers every revert with the same change again (its own
    // observer, a framework re-rendering) would spin forever: an element
    // reverted more than this many times in a second is let go.
    // Whether two inline styles differ only in where the element is placed.
    const PLACE = /^(-webkit-)?(transform|translate|rotate|scale|clip-path|background-position|object-position|transform-origin|will-change)$/;
    const decls = (v) => new Map(pageStyle(v).split(';').map((d) => {
      const i = d.indexOf(':');
      return i < 0 ? null : [d.slice(0, i).trim().toLowerCase(), d.slice(i + 1).trim()];
    }).filter(Boolean));
    const onlyPlacement = (a, b) => {
      const x = decls(a), z = decls(b);
      let changed = 0;
      for (const k of new Set([...x.keys(), ...z.keys()])) {
        if (x.get(k) === z.get(k)) continue;
        if (!PLACE.test(k)) return false;
        changed++;
      }
      return changed > 0;
    };
    // Whether two inline styles differ only in opacity, and maybe where the
    // element is placed (a fade that moves up as it comes in) or how an
    // entrance dresses it on the way in: a tint that settles to the text's
    // colour (www.tribe.ai fades each letter in from its accent cyan), a
    // blur that clears, a shadow, or `visibility` made visible with the
    // opacity (GSAP's autoAlpha). Not hidden: that is a fade out.
    const ENTRANCE = /^(color|-webkit-text-fill-color|filter|-webkit-filter|text-shadow|visibility)$/;
    const onlyFade = (a, b) => {
      const x = decls(a), z = decls(b);
      if (z.get('visibility') === 'hidden' && x.get('visibility') !== 'hidden') return false;
      for (const k of new Set([...x.keys(), ...z.keys()])) {
        if (x.get(k) !== z.get(k) && k !== 'opacity' && !PLACE.test(k) && !ENTRANCE.test(k)) return false;
      }
      return true;
    };
    // Whether a batch of changes hid an element that was shot and on show.
    // Each element changed is looked at as it was (its attributes put back
    // for a moment) and as it is.
    const shows = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true, checkOpacity: true, checkVisibilityCSS: true });
    const swapsShown = (records, bottom, y) => {
      const olds = new Map();
      for (const m of records) {
        if (m.type !== 'attributes' || !/^(class|style|hidden)$/.test(m.attributeName) || m.target.nodeType !== 1) continue;
        if (!olds.has(m.target)) olds.set(m.target, new Map());
        const o = olds.get(m.target);
        if (!o.has(m.attributeName)) o.set(m.attributeName, m.oldValue);
      }
      for (const [el, o] of olds) {
        if (el === document.body || el === document.documentElement || el instanceof SVGElement) continue;
        // (Or changed the picture it shows: a background slideshow.)
        if (o.has('style') && shows(el) && !pinned(el)) {
          const bg = (v) => decls(v).get('background-image') || decls(v).get('background') || '';
          // (A lazy loader putting the first picture in isn't one.)
          const was = bg(o.get('style'));
          if (was && !/^none$|data:/i.test(was) && was !== bg(el.getAttribute('style'))) {
            const r = el.getBoundingClientRect();
            if (r.top + y < bottom && r.bottom + y > 0 && r.width > 0 && r.height > 0) return true;
          }
        }
        if (shows(el)) continue;
        const now = new Map([...o.keys()].map((k) => [k, el.getAttribute(k)]));
        const set = (vals) => vals.forEach((v, k) => (v == null ? el.removeAttribute(k) : el.setAttribute(k, v)));
        set(o);
        const r = el.getBoundingClientRect();
        const was = shows(el) && r.width > 0 && r.height > 0 && r.top + y < bottom && r.bottom + y > 0 && !pinned(el);
        set(now);
        if (was) { S.mo.takeRecords(); return true; }
      }
      // (The look's own writes are no change of the page's.)
      if (olds.size) S.mo.takeRecords();
      return false;
    };
    // Put an attribute back as the page had it. For a style, the capture's
    // own declarations in it now (its !important ones and --cleanshot
    // variables, written since) stay: put back without them, an element
    // the capture holds through its stylesheet lost its hold
    // (arnettcustomhomes.com's hero picture dropped its parallax place).
    // (Split at the semicolons between declarations, not those inside a
    // url() or a string.)
    const splitDecls = (v) => {
      const out = [];
      let depth = 0, q = '', cur = '';
      for (const ch of v || '') {
        if (q) { if (ch === q) q = ''; }
        else if (ch === '"' || ch === "'") q = ch;
        else if (ch === '(') depth++;
        else if (ch === ')') depth--;
        else if (ch === ';' && depth <= 0) { out.push(cur.trim()); cur = ''; continue; }
        cur += ch;
      }
      out.push(cur.trim());
      return out.filter(Boolean);
    };
    const putBack = (el, name, value) => {
      if (name === 'style') {
        const cur = el.getAttribute('style') || '';
        const ours = splitDecls(cur).filter((d) => /!\s*important$/i.test(d) || d.startsWith('--cleanshot'));
        const page = splitDecls(value).filter((d) => !/!\s*important$/i.test(d) && !d.startsWith('--cleanshot'));
        if (!ours.length && value == null) { el.removeAttribute('style'); return; }
        const next = page.concat(ours).join('; ');
        if (next !== cur) el.setAttribute('style', next);
        return;
      }
      if (value == null) el.removeAttribute(name);
      else el.setAttribute(name, value);
    };
    const FIGHT = 150;
    const PROVISIONAL_MS = 1500;
    const fighting = (t) => {
      const f = S.fights.get(t) || { n: 0, at: now() };
      if (now() - f.at > 1000) { f.n = 0; f.at = now(); }
      f.n++;
      S.fights.set(t, f);
      return f.n > FIGHT;
    };
    // What a chain from before the hold changes while it answers the
    // capture's scroll: only a fade in is let through (and, where it was
    // shot, the worker told, so the tile above is shot again where the seam
    // goes through it); anything else it changes, shot or not, is put back
    // at once, so a loop that only animates (a word roll, a parallax, a
    // background slideshow) stays as still as when it was held.
    // Once an element has been seen rising, the rest of its entrance gets
    // through while its opacity holds (a letter at full opacity still
    // turning from its tint to the text's colour), for as long as a chain
    // may answer a scroll.
    S.entering = new WeakMap();
    const fadeIn = (a, b, el) => {
      const was = opacityIn(a), is = opacityIn(b);
      if (was == null || is == null || is < was || !onlyFade(a, b)) return false;
      if (is > was) {
        if (el) S.entering.set(el, now());
        return true;
      }
      return !!el && now() - (S.entering.get(el) ?? -1e9) < ANSWER_MS;
    };
    const onlyFades = (records, c) => {
      const bottom = Number(document.documentElement.getAttribute('data-cleanshot-shot')) || 0;
      const y = window.scrollY;
      const fades = new Map();
      let done = false;
      // A fade in that comes with a fade out is a swap: the tab that was
      // current dims as the next one comes up, one slide gives way to
      // another. Its two halves belong together. Let the half that rises
      // through and put the other back, and both are at full strength at
      // once (www.group17a.com's audience tabs, turned on a timer: two
      // tabs current, one capture in three). So while something is rising
      // in this batch, what the same batch only dims or moves, on a part
      // of the page not shot yet, goes through with it. (What was shot
      // stays as it was shot.)
      const styled = (m) => m.type === 'attributes' && m.attributeName === 'style' && m.target instanceof HTMLElement;
      const rising = records.some((m) => styled(m) && fadeIn(m.oldValue, m.target.getAttribute('style'), null));
      const dressOnly = (a, b) => {
        const x = decls(a), z = decls(b);
        for (const k of new Set([...x.keys(), ...z.keys()])) {
          if (x.get(k) !== z.get(k) && k !== 'opacity' && !PLACE.test(k) && !ENTRANCE.test(k)) return false;
        }
        return true;
      };
      const unshot = (t) => { const r = t.getBoundingClientRect(); return !(r.height > 0 && r.top + y < bottom); };
      for (let i = records.length - 1; i >= 0; i--) {
        const m = records[i], t = m.target;
        if (t === document.documentElement || t === document.body || (document.head && document.head.contains(t))) continue;
        if (t.nodeType === 1 && t.closest('[data-cleanshot-still]')) continue;
        if (m.type === 'attributes') {
          const name = m.attributeName;
          if (LOADING.test(name) || MEDIA.test(t.nodeName)) continue;
          const cur = t.getAttribute(name);
          if (cur === m.oldValue) continue;
          if (name === 'style' && t instanceof HTMLElement) {
            if (!fades.has(t)) fades.set(t, fadeIn(m.oldValue, cur, t));
            if (fades.get(t)) {
              c.lastFade = now();
              const r = t.getBoundingClientRect();
              if (r.height > 0 && r.top + y < bottom) {
                S.dirty.push([Math.floor(r.top + y), Math.ceil(r.bottom + y), { done: false }]);
                if (S.dirty.length > 200) S.dirty.shift();
              }
              continue;
            }
            if (rising && dressOnly(m.oldValue, cur) && unshot(t)) continue;
          }
          if (fighting(t)) continue;
          putBack(t, name, m.oldValue);
          done = true;
        } else if (m.type === 'characterData') {
          if (t.data === m.oldValue || fighting(t)) continue;
          t.data = m.oldValue;
          done = true;
        } else if (m.type === 'childList') {
          const nodes = [...m.addedNodes, ...m.removedNodes];
          if (!nodes.length || nodes.some((n) => n.nodeType === 1 && (SKIP_NODES.test(n.nodeName) || n.hasAttribute('data-cleanshot-still')))) continue;
          if (fighting(t)) continue;
          for (const n of m.addedNodes) if (n.parentNode === t) t.removeChild(n);
          const before = m.nextSibling && m.nextSibling.parentNode === t ? m.nextSibling
            : m.previousSibling && m.previousSibling.parentNode === t ? m.previousSibling.nextSibling : null;
          for (const n of m.removedNodes) if (!n.parentNode) t.insertBefore(n, before);
          done = true;
        }
      }
      if (done) {
        S.reverted++;
        S.mo.takeRecords();
      }
    };
    S.freeze = (records, c) => {
      if (!records.length || !S.holding || now() - S.holdAt < S.grace) return;
      if (c && c.start < S.holdAt && c.fader && !counting(c)) { onlyFades(records, c); return; }
      const bottom = Number(document.documentElement.getAttribute('data-cleanshot-shot')) || 0;
      if (!bottom) return;
      const why = c ? c.cause : cause();
      if (why === 'load' || why === 'settle') return;
      const y = window.scrollY;
      // A direct answer to the capture's scroll is let through (a reveal,
      // a decoration that drops in), but where it touches what was shot
      // the page side is told, and the worker shoots the tile above again.
      // So is a timer the page set in that answer (a debounce that clears a
      // 'scrolling' class) and the first frame of an animation it started.
      // The animation's later frames are put back where they touch what was
      // shot: saybriefly.com plays its hero again on every scroll.
      if (why === 'scroll' && !(c && c.frames >= 2)) {
        const back = [];
        // A reveal only shows things. One that hides something already shot
        // and on show is the page turning a slide or a panel
        // (www.pvhvac.com's hero panel swapped pictures as the capture
        // scrolled, and a tile edge cut the two): all of it is put back.
        if (swapsShown(records, bottom, y)) {
          for (let i = records.length - 1; i >= 0; i--) {
            const m = records[i];
            if (m.type !== 'attributes' || !/^(class|style|hidden)$/.test(m.attributeName) || pinned(m.target) || fighting(m.target)) continue;
            putBack(m.target, m.attributeName, m.oldValue);
          }
          S.reverted++;
          S.mo.takeRecords();
          return;
        }
        // What every attribute of what was shot was before this answer to
        // the scroll, kept together, in case the page goes on to animate
        // it: see the put-back below.
        const batch = { at: now(), entries: [], done: false };
        for (const m of records) {
          if (m.type !== 'attributes' || m.target.nodeType !== 1 || LOADING.test(m.attributeName) || MEDIA.test(m.target.nodeName)) continue;
          const t = m.target;
          if (t === document.body || t === document.documentElement || pinned(t)) continue;
          let e = t;
          while (e.ownerSVGElement) e = e.ownerSVGElement;
          let r = e.getBoundingClientRect();
          for (let a = e, k = 0; r.width === 0 && r.height === 0 && a.parentElement && k < 4; k++) { a = a.parentElement; r = a.getBoundingClientRect(); }
          if (!(r.height > 0 && r.top + y < bottom && r.bottom + y > 0)) continue;
          if (!S.provisional.has(t)) S.provisional.set(t, new Map());
          const p = S.provisional.get(t);
          if (p.get(m.attributeName) === batch) continue;
          p.set(m.attributeName, batch);
          batch.entries.push([t, m.attributeName, m.oldValue]);
        }
        for (const m of records) {
          // (Only what can change how it looks; and not the inline style of
          // an element the capture holds through its stylesheet, whose
          // writes then show nothing: hitt.com's project cards move with the
          // scroll, held still, and their every write would have cost a
          // shot of the tile above for nothing.)
          if (m.type === 'attributes') {
            if (!/^(class|style|hidden|d|transform|fill|opacity)$/.test(m.attributeName)) continue;
            if (m.attributeName === 'style' && m.target.matches('[data-cleanshot-hold], [data-cleanshot-fade]')) continue;
          }
          const els = m.type === 'childList' ? [...m.addedNodes].filter((n) => n.nodeType === 1) : [m.target.nodeType === 1 ? m.target : m.target.parentElement];
          for (let e of els) {
            if (!e || e === document.body || e === document.documentElement) continue;
            while (e.ownerSVGElement) e = e.ownerSVGElement;
            // (What floats over the page, a header that changes as the page
            // scrolls, is the page side's to place, not part of a tile.)
            if (pinned(e)) continue;
            const r = e.getBoundingClientRect();
            if (r.height > 0 && r.width > 0 && r.top + y < bottom && r.bottom + y > 0 && r.height < 4 * innerHeight) {
              // Only where it is placed changed, inline (a transform, a
              // background position): that is the scroll moving something
              // already shot, a parallax or a sway the pre-scroll's short
              // stops missed (r-o.com's footer crane, one run in two), not a
              // reveal. Kept as shot.
              if (m.type === 'attributes' && m.attributeName === 'style' && onlyPlacement(m.oldValue, m.target.getAttribute('style'))) {
                back.push(m);
                continue;
              }
              S.dirty.push([Math.floor(r.top + y), Math.ceil(r.bottom + y), batch]);
              if (S.dirty.length > 200) S.dirty.shift();
            }
          }
        }
        for (let i = back.length - 1; i >= 0; i--) {
          const m = back[i];
          if (fighting(m.target)) continue;
          putBack(m.target, 'style', m.oldValue);
        }
        if (back.length) { S.reverted++; S.mo.takeRecords(); }
        return;
      }
      const memo = new Map();
      // Shot already: above the bottom of the last screen shot. The inside
      // of an SVG goes by the SVG; a box with no size (a slide hidden by
      // display: none) by its nearest parent that has one.
      const shot = (n) => {
        let e = n.nodeType === 1 ? n : n.parentElement;
        if (!e) return false;
        while (e.ownerSVGElement) e = e.ownerSVGElement;
        if (memo.has(e)) return memo.get(e);
        let a = e, r = a.getBoundingClientRect();
        for (let k = 0; r.width === 0 && r.height === 0 && a.parentElement && k < 4; k++) { a = a.parentElement; r = a.getBoundingClientRect(); }
        // (What floats over the page is the page side's to hide and show.)
        const v = r.height > 0 && r.top + y < bottom && r.bottom + y > 0 && !pinned(a);
        memo.set(e, v);
        return v;
      };
      let done = false;
      const restored = new Map();
      for (let i = records.length - 1; i >= 0; i--) {
        const m = records[i], t = m.target;
        if (t === document.documentElement || t === document.body || (document.head && document.head.contains(t))) continue;
        if (t.nodeType === 1 && t.closest('[data-cleanshot-still]')) continue;
        if (m.type === 'attributes') {
          const name = m.attributeName;
          if (LOADING.test(name) || MEDIA.test(t.nodeName)) continue;
          const cur = t.getAttribute(name);
          if (cur === m.oldValue || (name === 'style' && pageStyle(cur) === pageStyle(m.oldValue))) continue;
          if (!shot(t) || fighting(t)) continue;
          // A change let through as an answer to the scroll that the page
          // then keeps animating is a passing effect, not a new state: a
          // sway with the scroll's speed (r-o.com's footer crane leans one
          // way scrolling down and the other scrolling up, and the tile
          // above was shot again after a scroll up), an animation started
          // again. It goes back to how it was before that scroll, as the
          // tile above shot it. (Within PROVISIONAL_MS of the scroll only;
          // a reveal that stays put is left.)
          // (Records are taken newest first: once put back that far, the
          // older ones of the same batch are not to undo it.)
          if (restored.get(t) && restored.get(t).has(name)) continue;
          const prov = S.provisional.get(t) && S.provisional.get(t).get(name);
          if (prov && !prov.done && now() - prov.at < PROVISIONAL_MS) {
            // All of that answer goes back, not just this attribute: a
            // slider's turn sets the next slide's class and the counter as
            // well as starting the fade (arnettcustomhomes.com's hero).
            prov.done = true;
            for (const [el, n, v] of prov.entries) {
              if (S.provisional.get(el)) S.provisional.get(el).delete(n);
              if (!restored.has(el)) restored.set(el, new Set());
              restored.get(el).add(n);
              if (el.getAttribute(n) === v) continue;
              putBack(el, n, v);
            }
            done = true;
            continue;
          }
          if (prov) S.provisional.get(t).delete(name);
          putBack(t, name, m.oldValue);
          done = true;
        } else if (m.type === 'characterData') {
          if (t.data === m.oldValue || !shot(t) || fighting(t)) continue;
          t.data = m.oldValue;
          done = true;
        } else if (m.type === 'childList' && c) {
          // Only from the page's own timers and frames: children that
          // arrive otherwise are mostly content loading (a widget filling in).
          const nodes = [...m.addedNodes, ...m.removedNodes];
          if (!nodes.length || nodes.some((n) => n.nodeType === 1 && (SKIP_NODES.test(n.nodeName) || n.hasAttribute('data-cleanshot-still')))) continue;
          if (!shot(t) || fighting(t)) continue;
          for (const n of m.addedNodes) if (n.parentNode === t) t.removeChild(n);
          const before = m.nextSibling && m.nextSibling.parentNode === t ? m.nextSibling
            : m.previousSibling && m.previousSibling.parentNode === t ? m.previousSibling.nextSibling : null;
          for (const n of m.removedNodes) if (!n.parentNode) t.insertBefore(n, before);
          done = true;
        }
      }
      if (done) {
        S.reverted++;
        // (The reverts' own records.)
        S.mo.takeRecords();
      }
    };

    // Stills: the page side asks with a 'cleanshot-stills' event before each
    // shot and waits for 'cleanshot-stills-done'.
    const stillProps = ['position', 'top', 'right', 'bottom', 'left', 'width', 'height', 'box-sizing',
      'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
      'border-top', 'border-right', 'border-bottom', 'border-left', 'border-radius', 'display', 'vertical-align', 'float',
      'transform', 'transform-origin', 'z-index', 'object-fit', 'object-position', 'opacity', 'filter', 'mix-blend-mode',
      'clip-path', 'flex-grow', 'flex-shrink', 'flex-basis', 'align-self', 'order', 'grid-row', 'grid-column', 'min-width', 'min-height', 'max-width', 'max-height'];
    const pinned = (el) => {
      for (let a = el; a && a !== document.body; a = a.parentElement) {
        if (/^(fixed|sticky)$/.test(getComputedStyle(a).position)) return true;
      }
      return false;
    };
    const blank = (c) => {
      try {
        const t = document.createElement('canvas');
        t.width = t.height = 16;
        const x = t.getContext('2d', { willReadFrequently: true });
        x.drawImage(c, 0, 0, 16, 16);
        const d = x.getImageData(0, 0, 16, 16).data;
        for (let i = 3; i < d.length; i += 4) if (d[i]) return false;
        return true;
      } catch (e) { return false; } // tainted: shown all the same
    };
    // A copy of `src` (a canvas, a video or an image) in a canvas that
    // takes `el`'s place, styled to the same box.
    const stand = (el, src, w, h) => {
      const c = document.createElement('canvas');
      c.width = Math.max(1, w);
      c.height = Math.max(1, h);
      try { c.getContext('2d').drawImage(src, 0, 0, c.width, c.height); } catch (e) { return null; }
      return c;
    };
    const place = (el, c) => {
      const cs = getComputedStyle(el);
      if (el.getAttribute('class')) c.setAttribute('class', el.getAttribute('class'));
      c.setAttribute('data-cleanshot-still', '');
      c.setAttribute('aria-hidden', 'true');
      for (const p of stillProps) c.style.setProperty(p, cs.getPropertyValue(p), 'important');
      if (cs.display === 'none') c.style.setProperty('display', 'block', 'important');
      const style = el.getAttribute('style');
      el.after(c);
      el.setAttribute('data-cleanshot-stilled', '');
      el.style.setProperty('display', 'none', 'important');
      S.stills.push({ el, c, style });
      S.stilled.add(el);
    };
    const loadImage = (url) => new Promise((resolve) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => resolve(null);
      o.setTimeout.call(window, () => resolve(null), 2000);
      im.src = url;
    });
    S.makeStills = async () => {
      const vh = innerHeight, vw = document.documentElement.clientWidth;
      const list = [...document.querySelectorAll('canvas:not([data-cleanshot-still]), video')].filter((el) => {
        if (S.stilled.has(el) || !el.isConnected) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 100 || r.height < 60 || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) return false;
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || pinned(el)) return false;
        return el.tagName === 'CANVAS' || (el.paused && (el.readyState >= 2 || el.poster));
      });
      let made = 0;
      const later = [];
      for (const el of list) {
        if (el.tagName === 'VIDEO') {
          // A poster is what the page chose to stand for the video; else
          // the frame the page side put it on. A poster a few px across or
          // with nothing in it is a lazy loader's placeholder, not a
          // picture (www.thetaylordocs.com's hero: a 1x1 transparent GIF
          // stood in for the video, and the hero came out its dark tint).
          //
          // Nor is a thumbnail: a poster far smaller than the video is shown
          // was never meant to be seen at that size (wolfceramics.com's
          // 1080p hero video names a 100px Shopify thumbnail, shown only
          // while the video loads; blown up to the hero it came out as a
          // few dozen blurred blocks). A video with a frame to show is
          // shown by that frame then; one with none has only the poster.
          const im = el.poster ? await loadImage(el.poster) : null;
          const box = el.getBoundingClientRect();
          const sharp = !!im && (im.naturalWidth >= box.width * 0.75 || im.naturalHeight >= box.height * 0.75);
          let c = im && im.naturalWidth >= 16 && im.naturalHeight >= 16 && (sharp || el.readyState < 2) ? stand(el, im, im.naturalWidth, im.naturalHeight) : null;
          if (c && blank(c)) c = null;
          if (!c && el.readyState >= 2) c = stand(el, el, el.videoWidth, el.videoHeight);
          if (c && !blank(c)) { place(el, c); made++; }
          continue;
        }
        const c = stand(el, el, el.width, el.height);
        if (c && !blank(c)) { place(el, c); made++; } else later.push(el);
      }
      // Empty outside the frame that drew it (WebGL): copy right after the
      // page's next frame, with what the hold kept back let run once. A
      // canvas the page draws only when the page scrolls (Squarespace's
      // image effects) is told it scrolled, where it already is.
      if (later.length) {
        const copies = await new Promise((resolve) => {
          const frames = [...S.heldFrames.values()];
          S.heldFrames.clear();
          try { document.dispatchEvent(new Event('scroll', { bubbles: true })); } catch (e) {}
          frames.forEach((f) => o.requestAnimationFrame.call(window, f));
          o.requestAnimationFrame.call(window, () => resolve(later.map((el) => stand(el, el, el.width, el.height))));
          o.setTimeout.call(window, () => resolve([]), 1000);
        });
        later.forEach((el, k) => {
          const c = copies[k];
          if (c && !blank(c)) { place(el, c); made++; }
        });
      }
      return { made, failed: later.filter((el) => !S.stilled.has(el)).length };
    };
    S.onStills = () => {
      S.makeStills().catch(() => ({ made: 0, failed: -1 })).then((r) => {
        // (And the page rows the page changed in answer to the scroll since
        // the last ask, merged.)
        if (S.mo) { try { S.freeze(S.mo.takeRecords(), null); } catch (e) {} }
        const runs = [];
        // (Not what was put back since: an answer the page went on to
        // animate, rolled back to how the tile above shot it.)
        for (const [a, b] of S.dirty.filter((d) => !d[2].done).sort((p, q) => p[0] - q[0])) {
          const last = runs[runs.length - 1];
          if (last && a <= last[1]) last[1] = Math.max(last[1], b); else runs.push([a, b]);
        }
        S.dirty = [];
        r.dirty = runs;
        document.dispatchEvent(new CustomEvent('cleanshot-stills-done', { detail: JSON.stringify(r) }));
      });
    };
    document.addEventListener('cleanshot-stills', S.onStills);
    // Settle: answered once no number on screen is still counting and
    // nothing on screen is still fading in after the capture's scroll.
    S.onSettle = () => {
      const t0 = now();
      const check = () => {
        const vh = innerHeight;
        const busy = [...S.counting].some((c) => {
          if (!counting(c) || now() - c.lastCount > COUNT_IDLE_MS) return false;
          return [...c.countEls].some((e) => {
            if (!e.isConnected) return false;
            const r = e.getBoundingClientRect();
            return r.bottom > 0 && r.top < vh && r.width > 0;
          });
        });
        const fading = now() - S.lastRise < RISE_IDLE_MS && now() - S.lastScroll < RISE_MS;
        if ((busy || fading) && now() - t0 < COUNT_MS) { o.setTimeout.call(window, check, 50); return; }
        document.dispatchEvent(new CustomEvent('cleanshot-settle-done', { detail: String(Math.round(now() - t0)) }));
      };
      check();
    };
    document.addEventListener('cleanshot-settle', S.onSettle);
    return 'watching';
  }
  if (!S) return 'not watching';
  if (cmd === 'hold') {
    S.grace = graceMs || 1000;
    S.after = afterMs || 3000;
    S.holdAt = now();
    S.holding = true;
    if (!S.mo) {
      S.mo = new MutationObserver((list) => { try { S.freeze(list, null); } catch (e) {} });
      S.mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true, characterDataOldValue: true });
    }
    return 'holding';
  }
  if (cmd === 'release') {
    const o = S.orig;
    S.holding = false;
    if (S.mo) S.mo.disconnect();
    if (S.fadeMo) S.fadeMo.disconnect();
    S.mo = null;
    for (const [type, f] of S.listeners) window.removeEventListener(type, f, { capture: true });
    document.removeEventListener('cleanshot-stills', S.onStills);
    document.removeEventListener('cleanshot-settle', S.onSettle);
    for (const { el, c, style } of S.stills.reverse()) {
      c.remove();
      el.removeAttribute('data-cleanshot-stilled');
      if (style == null) el.removeAttribute('style');
      else el.setAttribute('style', style);
    }
    for (const k of Object.keys(o)) window[k] = o[k];
    const timeouts = [...S.heldTimeouts.values()], frames = [...S.heldFrames.values()];
    S.heldTimeouts.clear();
    S.heldFrames.clear();
    timeouts.forEach((f) => o.setTimeout.call(window, f, 0));
    frames.forEach((f) => o.requestAnimationFrame.call(window, f));
    delete window[KEY];
    return { timeouts: timeouts.length, frames: frames.length, skipped: S.skipped, reverted: S.reverted, stills: S.stills.length };
  }
}
