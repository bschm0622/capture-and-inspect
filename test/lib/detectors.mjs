// Generic capture-defect detectors. Each works on the analysis grid from
// image.mjs (one row per CSS px) plus the tile geometry recorded during the
// capture, and returns { pass, value, detail, flags: [{ y0, y1, note }] }
// with y in CSS px of the capture. Thresholds were tuned on the regression
// set's real captures; see test/README.md for what each one can't see.

import sharp from 'sharp';
import { cols, rowDiff, rowStdIn, median } from './image.mjs';
import { textSameColour, contentIn, usableDom } from './page-checks.mjs';

export const T = {
  // blank band
  flatStd: 3,          // a row whose luma std is under this is "flat"
  flatDrift: 4,        // ...and stays within this of the run's colour
  blankMinFrac: 0.45,  // band at least this × viewport height is flagged (no page facts)
  blankWithContent: 150, // CSS px: a flat run this tall over content the page has
  blankClaimedMax: 0.1,  // a tall run with no more than this share inside the page's boxes is spacing
  // repeated overlay
  textured: 12,        // row luma std above this counts as content
  matchDiff: 2,        // mean |Δluma| under this = rows are the same pixels
  repeatMin: 24,       // CSS px of matched content rows to flag
  repeatOffRow: 12,    // ...of which at least this many unlike their commonest row
  repeatBlocks: 8,
  // repeated overlay, small (smallRepeats)
  smallMatch: 4,       // |Δluma| at which a grid pixel is the same in two tiles
  smallMinPx: 40,      // grid pixels (4x1 CSS px each) in an island
  smallMinRows: 16,    // ...over at least this many rows
  smallMinInk: 8,      // ...with at least this many marks of its own
  smallMaxW: 0.25,     // ...no wider than this share of the width
  smallMaxH: 0.3,      // ...no taller than this share of the window
  smallMinPairs: 3,    // ...there between this many consecutive tile pairs (4 copies)
  // seam
  seamBlocks: 8,
  seamNotFlat: 4,      // block row luma std; flatter blocks are skipped
  seamJump: 12,        // jump at the boundary, mean |Δluma|, absolute floor
  seamRatio: 4,        // ...at least this × the typical jump around it
  seamSharp: 2,        // ...and this × the larger jump one row either side
  seamCoverage: 0.15,  // ...in at least this share of the block's columns
  seamMinBlocks: 2,
  // seam, with the harness's own evidence from the two shots
  ovDisagree: 6,       // mean |Δluma| between the shots over the 6 rows above the seam
  ovStep: 8,           // the capture's jump exceeds the later shot's own by this
  ovMinBlocks: 2,      // column blocks (~350 CSS px): one block alone was a live map tile twice in three
  // cut at a seam the extension warned about (seamCuts)
  cutDisagree: 6,      // mean |Δluma| between the shots, per evidence column, for the column to count
  cutBg: 8,            // grey levels from the page's background for a row above the seam to be empty
  cutInk: 40,          // grey levels from it for a row below to be ink
  cutMaxW: 12,         // CSS px: a stroke no wider than this (a wider start is an edge in the page)
  cutMinStrokes: 2,
  // copies of a pinned panel (stagedCopies)
  copyBlocks: 16,
  copyMatch: 2,        // median over rows of mean |Δluma| (each row's own level taken out) for a block to repeat a copy above
  copyRun: 3,          // neighbouring blocks that repeat, every copy alike
  copyShare: 0.9,      // ...and, for a full-width section, this share of the blocks with texture
  edgeInk: 0.1,        // share of the staged rows with marks at the capture's side edge
  edgeRatio: 3,        // ...this many times the share over the rest of the capture
  // truncation
  truncSlack: 16       // CSS px the capture may fall short of the page
};

// Tile rectangles in CSS px of the capture, from the recorded drawImage calls.
// `y` and `h` are where the whole shot (one screen) sits in the capture;
// `drawY` is where its painted part starts. They differ when the extension
// draws only the part of a tile below what an earlier tile already painted.
export function tileRects(cap) {
  const scale = cap.canvas.width / (cap.prepare ? cap.prepare.pageWidth : cap.canvas.width / 2);
  const out = [];
  for (const d of cap.draws) {
    const k = d.dh / d.sh; // output px per source px
    const t = { y: Math.round((d.dy - d.sy * k) / scale), h: Math.round((d.sy + d.sh) * k / scale), drawY: Math.round(d.dy / scale) };
    if (d.ov) t.ov = d.ov;
    // A tile shot again (when two tiles disagreed) repaints rows already
    // painted, and replaces the tile that painted them.
    while (out.length && out[out.length - 1].drawY >= t.drawY) out.pop();
    out.push(t);
  }
  return out;
}

// Rows where one tile's pixels start (every tile but the first): the row
// where pixels from two different shots meet.
export function boundaries(tiles, H) {
  const out = [];
  for (let i = 1; i < tiles.length; i++) {
    const y = tiles[i].drawY ?? tiles[i].y;
    if (y > 0 && y < H) out.push(y);
  }
  return out;
}

// (a) Blank band: a run of rows that are each one flat colour, the same
// colour all the way down. Pixels alone can't tell deliberate space from a
// section that didn't paint, so with the page's account of what is there
// it is judged by that (below); without it, by height: taller than about
// half a screen. The very bottom of the page is excluded: empty space below
// a footer is common and harmless.
export function blankBands(img, { vh, region = null, minFrac = T.blankMinFrac, dom = null } = {}) {
  const [y0, y1] = region ? [Math.max(0, region.y0), Math.min(img.H, region.y1)] : [0, img.H];
  const [x0, x1] = region && region.x != null ? cols(img, region.x, region.w) : [0, img.W];
  const minH = Math.round(vh * minFrac);
  const runs = [];
  let start = -1, ref = null;
  const color = (y) => [img.rowMean[y * 3], img.rowMean[y * 3 + 1], img.rowMean[y * 3 + 2]];
  const flush = (end) => { if (start >= 0 && end - start >= 1) runs.push({ y0: start, y1: end, color: ref }); start = -1; };
  for (let y = y0; y < y1; y++) {
    const flat = rowStdIn(img, y, x0, x1) < T.flatStd;
    if (!flat) { flush(y); continue; }
    const c = color(y);
    if (start >= 0 && Math.max(...c.map((v, i) => Math.abs(v - ref[i]))) > T.flatDrift) flush(y);
    if (start < 0) { start = y; ref = c; }
  }
  flush(y1);
  const longest = runs.reduce((m, r) => Math.max(m, r.y1 - r.y0), 0);
  const notBottom = (r) => !(region == null && r.y1 >= img.H - 2);
  // A run at least minH tall fails on height alone. With the page's account
  // of what is there, a shorter one (down to T.blankWithContent) fails too
  // when the page has text, images or embeds in it that didn't paint. The
  // account never clears a tall run: content a script never put in the page
  // (a reviews widget, a gallery) leaves the page empty there too, so it
  // can't tell that from deliberate space.
  const withDom = dom && !usableDom(img, dom);
  const flags = [];
  let spacing = 0;
  for (const r of runs) {
    const h = r.y1 - r.y0;
    if (!notBottom(r) || h < (withDom ? Math.min(T.blankWithContent, minH) : minH)) continue;
    const col = `flat rgb(${r.color.map(Math.round).join(',')}) ${h}px`;
    const c = withDom ? contentIn(dom, r.y0, r.y1) : null;
    const has = c && (c.chars >= 10 || c.images || c.embeds);
    if (has) flags.push({ y0: r.y0, y1: r.y1, note: `${col} where the page has ${[c.lines ? `${c.lines} text line(s)` : '', c.images ? `${c.images} image(s)` : '', c.embeds ? `${c.embeds} embed(s)` : ''].filter(Boolean).join(', ')}` });
    else if (h >= minH) {
      // A tall run over rows no box on the page claims (the space between
      // sections, their padding and margins) is the page's own spacing.
      // Over a claimed box with nothing showing (a widget's empty frame,
      // content still hidden for an entrance) it is something that didn't
      // paint. Records from before the harness kept the claims can't tell.
      const share = withDom && dom.claimed ? claimedShare(dom.claimed, r.y0, r.y1) : null;
      if (share != null && share <= T.blankClaimedMax) spacing++;
      else flags.push({ y0: r.y0, y1: r.y1, note: `${col}${share != null ? `; ${Math.round(share * 100)}% of it inside boxes the page has there` : ''}` });
    }
  }
  return { pass: flags.length === 0, value: longest, detail: `longest flat run ${longest}px (limit ${minH}px${withDom ? `, ${T.blankWithContent}px over content the page has` : ''})${spacing ? `; ${spacing} tall run(s) cleared: space between the page's boxes` : ''}`, flags };
}

// Share of rows [y0, y1) inside the page's claimed runs (capture.mjs).
function claimedShare(claimed, y0, y1) {
  let n = 0;
  for (const [a, b] of claimed) {
    if (a >= y1) break;
    n += Math.max(0, Math.min(b, y1) - Math.max(a, y0));
  }
  return n / Math.max(1, y1 - y0);
}

// (b) Repeated overlay: the same textured strip at the same place in two
// consecutive tiles, i.e. exactly one tile step apart in the capture. That
// is what a header, popup or sticky heading that followed the scroll leaves
// behind. A matched strip that would match nearly as well a few px off the
// tile step is dropped: that is a periodic pattern (dots, stripes, a tiled
// texture) or plain text-on-flat rows, not an overlay.
// Overlays can land a pixel or two off the exact step (fractional scroll
// positions), so matches may float by JITTER; the periodic test looks
// further off than that.
const JITTER = [-2, -1, 0, 1, 2];
const SHIFTS = [-12, -9, -6, -4, 4, 6, 9, 12];
function runDiff(img, ya, yb, rows, shift, x0, x1) {
  let s = 0;
  for (const o of rows) s += rowDiff(img, ya + o, yb + o + shift, x0, x1);
  return s / rows.length;
}

// Matching is done per vertical block of the width, so an overlay that
// covers only part of the screen (a popup card, a chat bubble, a sidebar)
// is found even though the rest of its rows differ.
//
// A match only means something if the matched rows change down the strip.
// Rows whose only texture is vertical edges (a card's side against a dark
// gutter, a coloured bar beside a panel, a column of dots) are one row
// profile repeated: they match every other row of the same column, so two
// such stretches one tile step apart match without anything having
// followed the scroll. Between the lines of a text block those rows come
// in short runs, and the gaps in the text let them join into a strip long
// enough to flag, while the shifted comparison below lands on text rows and
// can't tell. The evidence a real overlay leaves is the opposite: its
// varied rows (text, an outline, a picture) match too. So a run needs
// T.repeatOffRow matched rows that differ from its commonest row (beyond
// |Δluma| 2). Over every capture kept in test/out on 2026-11-11,
// the false repeats had 2-6 such rows (a6c3f84 sweep: dark footer and card
// grids, green service cards, coloured cards on a dotted ground; and two
// card edges on older runs), every real one 14 or more (chat bubbles,
// newsletter popup, sticky headings and nav, the Field Museum's header).
function offRow(img, ys, x0, x1) {
  let best = 0;
  for (const r of ys) {
    let n = 0;
    for (const y of ys) if (rowDiff(img, r, y, x0, x1) <= T.matchDiff) n++;
    if (n > best) best = n;
  }
  return ys.length - best;
}

// Small overlays. A floating button (a round "back to top", a call button)
// is narrower than a column block, so over a background that changes from
// tile to tile its rows never match as a whole block, and an icon on it has
// fewer than T.repeatMin textured rows (www.louvre.fr's 52px button, six
// copies, passed). Looked at pixel by pixel instead: the grid pixels that
// are the same in two consecutive tiles at the same offset (one tile step
// apart) form a small island amid pixels that changed, with marks of its
// own inside it (an arrow on the button), and the island is there again,
// in the same place, between the next tiles. One pair alone can be chance,
// and so can two: on the a6c3f84 sweep, mona.net.au's letter headings (a
// pink ornament that every letter shares) and two faint blueprint
// backgrounds on roofingbymidsouth.com lined up at the tile step twice
// running. Four copies of the same marks at the same place in the window,
// three pairs in a row, are what something that followed the scroll leaves
// (louvre's button 5-6 times, shiftelectricco.com's chat button on every
// tile).
function stableMask(img, a, b, oMin, oMax) {
  const { luma, W } = img;
  const n = oMax - oMin;
  const m = new Uint8Array(n * W);
  for (let o = oMin; o < oMax; o++) {
    for (let x = 0; x < W; x++) {
      const v = luma[(a + o) * W + x];
      if (Math.abs(v - luma[(b + o) * W + x]) <= T.smallMatch) m[(o - oMin) * W + x] = 1;
    }
  }
  return m;
}

function smallIslands(img, a, b, oMin, oMax, vh) {
  const { luma, W } = img;
  const n = oMax - oMin;
  if (n <= 0) return [];
  const m = stableMask(img, a, b, oMin, oMax);
  const seen = new Uint8Array(n * W);
  const maxW = Math.round(W * T.smallMaxW), maxH = Math.round(vh * T.smallMaxH);
  const out = [];
  const stack = [];
  for (let i = 0; i < m.length; i++) {
    if (!m[i] || seen[i]) continue;
    // Flood the island, giving up once it is too big to be one.
    const px = [];
    let big = false, x0 = W, x1 = 0, y0 = n, y1 = 0;
    stack.push(i); seen[i] = 1;
    while (stack.length) {
      const p = stack.pop();
      const y = (p / W) | 0, x = p - y * W;
      if (!big) {
        px.push(p);
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x1 - x0 >= maxW || y1 - y0 >= maxH) big = true;
      }
      if (x > 0 && m[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack.push(p - 1); }
      if (x + 1 < W && m[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack.push(p + 1); }
      if (y > 0 && m[p - W] && !seen[p - W]) { seen[p - W] = 1; stack.push(p - W); }
      if (y + 1 < n && m[p + W] && !seen[p + W]) { seen[p + W] = 1; stack.push(p + W); }
    }
    if (big || px.length < T.smallMinPx || y1 - y0 + 1 < T.smallMinRows || x1 - x0 + 1 < 3) continue;
    // Marks of its own: pixels well apart from the island's commonest grey.
    const hist = new Uint32Array(256);
    for (const p of px) hist[luma[(b + oMin) * W + p]]++;
    let mode = 0;
    for (let v = 1; v < 256; v++) if (hist[v] > hist[mode]) mode = v;
    let ink = 0;
    for (let v = 0; v < 256; v++) if (Math.abs(v - mode) > 40) ink += hist[v];
    if (ink < T.smallMinInk || ink > px.length * 0.9) continue;
    // Amid change: around the island, most pixels differ between the tiles.
    let around = 0, changed = 0;
    const ax0 = Math.max(0, x0 - 4), ax1 = Math.min(W - 1, x1 + 4), ay0 = Math.max(0, y0 - 16), ay1 = Math.min(n - 1, y1 + 16);
    for (let y = ay0; y <= ay1; y++) for (let x = ax0; x <= ax1; x++) {
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1) continue;
      around++;
      if (!m[y * W + x]) changed++;
    }
    if (!around || changed / around < 0.5) continue;
    out.push({ x0, x1: x1 + 1, o0: oMin + y0, o1: oMin + y1 + 1 });
  }
  return out;
}

function smallRepeats(img, tiles, vh) {
  const pairs = [];
  for (let k = 0; k + 1 < tiles.length; k++) {
    const a = tiles[k].y, b = tiles[k + 1].y;
    if (b - a <= 0) { pairs.push(null); continue; }
    const h = Math.min(tiles[k].h, tiles[k + 1].h, img.H - b);
    const oMin = tiles[k + 1].drawY != null ? Math.max(0, tiles[k + 1].drawY - b) : 0;
    pairs.push({ k, a, b, d: b - a, islands: smallIslands(img, a, b, oMin, h, vh) });
  }
  const same = (p, q) => {
    const w = Math.min(p.x1, q.x1) - Math.max(p.x0, q.x0), h = Math.min(p.o1, q.o1) - Math.max(p.o0, q.o0);
    return w > 0 && h > 0 && w * h >= 0.5 * Math.min((p.x1 - p.x0) * (p.o1 - p.o0), (q.x1 - q.x0) * (q.o1 - q.o0));
  };
  // How many consecutive pairs, this one included, have the island there.
  const chain = (i, s) => {
    let n = 1;
    for (let j = i - 1, t = s; j >= 0; j--) {
      const u = pairs[j] && pairs[j].islands.find((v) => same(t, v));
      if (!u) break;
      n++; t = u;
    }
    for (let j = i + 1, t = s; j < pairs.length; j++) {
      const u = pairs[j] && pairs[j].islands.find((v) => same(t, v));
      if (!u) break;
      n++; t = u;
    }
    return n;
  };
  const out = [];
  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i];
    if (!p) continue;
    for (const s of p.islands) {
      if (chain(i, s) < T.smallMinPairs) continue;
      out.push({ k: p.k, d: p.d, x0: s.x0, x1: s.x1, y0: p.b + s.o0, y1: p.b + s.o1 });
    }
  }
  return out;
}

export function repeatedOverlays(img, tiles, { zone = null, region = null, blocks = T.repeatBlocks, fixedBoxes = null, vh = 868 } = {}) {
  const raw = [];
  let uniform = 0;
  const [rx0, rx1] = region && region.x != null ? cols(img, region.x, region.w) : [0, img.W];
  for (let k = 0; k + 1 < tiles.length; k++) {
    const a = tiles[k].y, b = tiles[k + 1].y, d = b - a;
    if (d <= 0) continue;
    const h = Math.min(tiles[k].h, tiles[k + 1].h, img.H - b - 2);
    const oMax = zone ? Math.min(h, zone) : h;
    // Only rows the later tile painted: where tiles overlap, the rows above
    // its painted part came from the earlier tile, and comparing those
    // would compare a tile with itself.
    const oMin = tiles[k + 1].drawY != null ? Math.max(0, tiles[k + 1].drawY - b) : 0;
    for (let bi = 0; bi < blocks; bi++) {
      const x0 = rx0 + Math.floor((rx1 - rx0) * bi / blocks), x1 = rx0 + Math.floor((rx1 - rx0) * (bi + 1) / blocks);
      let run = null;
      const close = () => {
        if (run && run.rows.length >= T.repeatMin) {
          const inner = run.rows.filter((o) => b + o + 12 < img.H && a + o - 12 >= 0);
          const at0 = Math.min(...JITTER.map((j) => runDiff(img, a, b, inner, j, x0, x1)));
          const off = Math.min(...SHIFTS.map((sh) => runDiff(img, a, b, inner, sh, x0, x1)));
          if (inner.length >= T.repeatMin && off > 1 + 2 * at0) {
            const other = offRow(img, run.rows.map((o) => b + o), x0, x1);
            if (other < T.repeatOffRow) uniform++;
            else raw.push({ k, d, bi, y0: b + run.o0, y1: b + run.o1, n: run.rows.length, at0, off });
          }
        }
        run = null;
      };
      for (let o = oMin; o < oMax; o++) {
        const ya = a + o, yb = b + o;
        if (region && (yb < region.y0 || yb >= region.y1)) { close(); continue; }
        if (rowStdIn(img, yb, x0, x1) <= T.textured) { if (run && ++run.gap > 12) close(); continue; }
        if (JITTER.some((j) => rowDiff(img, ya, yb + j, x0, x1) < T.matchDiff)) {
          if (!run) run = { o0: o, o1: o + 1, rows: [], gap: 0 };
          run.rows.push(o); run.o1 = o + 1; run.gap = 0;
        } else if (run && ++run.gap > 12) close();
      }
      close();
    }
  }
  // Merge block hits of the same tile pair that overlap vertically.
  const flags = [];
  for (const r of raw.sort((p, q) => p.k - q.k || p.y0 - q.y0)) {
    const f = flags.find((g) => g.k === r.k && r.y0 <= g.y1 && r.y1 >= g.y0);
    if (f) { f.y0 = Math.min(f.y0, r.y0); f.y1 = Math.max(f.y1, r.y1); f.blocks.add(r.bi); f.n = Math.max(f.n, r.n); f.off = Math.min(f.off, r.off); }
    else flags.push({ k: r.k, d: r.d, y0: r.y0, y1: r.y1, blocks: new Set([r.bi]), n: r.n, off: r.off });
  }
  // Small overlays, over the whole capture only (site checks that look in a
  // region or a zone ask about something else). One a block hit already
  // covers adds nothing.
  if (!region && !zone) {
    const scale = img.cssWidth / img.W;
    for (const s of smallRepeats(img, tiles, vh)) {
      if (flags.some((f) => f.k === s.k && s.y0 < f.y1 && s.y1 > f.y0)) continue;
      flags.push({ k: s.k, d: s.d, y0: s.y0, y1: s.y1, small: true, cx0: s.x0 * scale, cx1: s.x1 * scale });
    }
  }
  // With the page's account of what is fixed to the window (before and
  // after the capture), a repeat only counts where something is: a fixed
  // or sticky box covering the strip's place in the window. A repeat with
  // nothing there is a background that repeats at the tile step (a
  // window-fixed photo, a tiled texture) or a detail that recurs by chance.
  let cleared = 0;
  const kept = fixedBoxes == null ? flags : flags.filter((f) => {
    const scale = img.cssWidth / img.W;
    let x0, x1;
    if (f.small) [x0, x1] = [f.cx0, f.cx1];
    else {
      const bs = [...f.blocks];
      x0 = (rx0 + Math.floor((rx1 - rx0) * Math.min(...bs) / blocks)) * scale;
      x1 = (rx0 + Math.floor((rx1 - rx0) * (Math.max(...bs) + 1) / blocks)) * scale;
    }
    const o0 = f.y0 - tiles[f.k + 1].y, o1 = f.y1 - tiles[f.k + 1].y;
    const hit = fixedBoxes.some(([bx, by, bw, bh]) => {
      const iw = Math.min(x1, bx + bw) - Math.max(x0, bx), ih = Math.min(o1, by + bh) - Math.max(o0, by);
      return iw > 0 && ih > 0 && iw * ih >= 0.25 * Math.min((x1 - x0) * (o1 - o0), bw * bh);
    });
    if (!hit) cleared++;
    return hit;
  });
  const total = kept.reduce((s, f) => s + (f.y1 - f.y0), 0);
  return {
    pass: kept.length === 0, value: total,
    detail: `${kept.length} strip(s), ${total}px in all, repeated at the tile step${cleared ? `; ${cleared} more cleared: nothing fixed to the window there` : ''}${uniform ? `; ${uniform} block match(es) dropped: mostly one row repeated` : ''}`,
    flags: kept.map((f) => ({ y0: f.y0, y1: f.y1, note: f.small
      ? `${Math.round(f.cx1 - f.cx0)}x${f.y1 - f.y0}px floating element (x ${Math.round(f.cx0)}-${Math.round(f.cx1)}) identical to ${f.d}px above amid content that changed, tiles ${f.k + 1}/${f.k + 2}, and between the tiles next to them`
      : `${f.y1 - f.y0}px strip (${f.blocks.size}/${blocks} column blocks) identical to ${f.d}px above, tiles ${f.k + 1}/${f.k + 2}` }))
  };
}

// (c) Seam: at a tile boundary, a break exactly one row thick. The jump
// between the last row of one tile and the first row of the next is far
// bigger than the typical row-to-row jump around it AND than the jumps one
// row either side. The second test is what separates a seam from text or
// photo texture that happens to sit on the boundary: glyphs and grain make
// big jumps over several consecutive rows, a seam makes one. Checked in
// vertical blocks so a seam in part of the width (a video, a carousel)
// still shows, and blocks that are flat on either side are skipped, which
// lets an ordinary edge between a flat section and its neighbour through,
// and a block counts only when most of its columns break (see coverage).
// Share of columns in [x0, x1) where the boundary row breaks sharply from
// the row above, while both are smooth against their own neighbours and
// neither pixel is the block's background colour. Text lying across a
// boundary scores near zero: every glyph edge has background on one side.
// A photo, video frame or overlay that changed between two shots has
// content on both sides and scores high.
function coverage(img, B, x0, x1) {
  const L = (x, y) => img.luma[y * img.W + x];
  const hist = new Array(64).fill(0);
  for (let y = B - 6; y < B + 6; y++) for (let x = x0; x < x1; x++) hist[L(x, y) >> 2]++;
  const bg = hist.indexOf(Math.max(...hist)) * 4 + 2;
  const isBg = (v) => Math.abs(v - bg) <= 6;
  let n = 0;
  for (let x = x0; x < x1; x++) {
    if (isBg(L(x, B)) || isBg(L(x, B - 1))) continue;
    const d = Math.abs(L(x, B) - L(x, B - 1));
    const around = Math.max(Math.abs(L(x, B - 1) - L(x, B - 2)), Math.abs(L(x, B + 1) - L(x, B)));
    if (d >= 8 && d > 2 * around) n++;
  }
  return n / (x1 - x0);
}


// The seam evidence the harness kept for a tile (capture.mjs): rows just
// above where it starts painting, as already on the canvas (`prev`, the
// tile above) and as this tile shot them (`own`, plus a few rows below).
// Per column range: `dis`, how much the two shots of the same page rows
// differ; `cap`, the jump the capture shows at the seam; `own`, the jump
// this tile itself shows there. Null without evidence.
const OV_COLS = 347;
const decoded = new WeakMap();
export function seamEvidence(tile, x0, x1, W) {
  const ov = tile && tile.ov;
  if (!ov) return null;
  // Decoded once per tile, kept off the record (which is written as JSON).
  let dec = decoded.get(ov);
  if (!dec) decoded.set(ov, dec = { prev: Buffer.from(ov.prev, 'base64'), own: Buffer.from(ov.own, 'base64') });
  const { n } = ov, { prev, own } = dec;
  const c0 = Math.floor(x0 * OV_COLS / W), c1 = Math.max(c0 + 1, Math.floor(x1 * OV_COLS / W));
  let dis = 0, cap = 0, mine = 0;
  const rows = Math.min(6, n);
  for (let r = n - rows; r < n; r++) for (let c = c0; c < c1; c++) dis += Math.abs(prev[r * OV_COLS + c] - own[r * OV_COLS + c]);
  for (let c = c0; c < c1; c++) {
    cap += Math.abs(prev[(n - 1) * OV_COLS + c] - own[n * OV_COLS + c]);
    mine += Math.abs(own[(n - 1) * OV_COLS + c] - own[n * OV_COLS + c]);
  }
  const k = c1 - c0;
  return { dis: dis / (k * rows), cap: cap / k, own: mine / k };
}

// Whether the extension itself found this tile's overlap matching the tile
// above (placements, from 15e3544 on): its pixel match came out 'ok', or
// (from c539d2d on) no column block disagreed. Null when it didn't say.
function placementAgrees(p) {
  if (!p) return null;
  if (p.agree) return p.agree.blocks === 0;
  if (p.match && p.match.match === 'ok') return true;
  if (p.match && (p.match.match === 'mismatch' || p.match.match === 'moved')) return false;
  return null;
}

export function seams(img, tiles, { region = null, minBlocks = T.seamMinBlocks, placements = null } = {}) {
  const flags = [];
  let worst = 0, cleared = 0;
  const [rx0, rx1] = region && region.x != null ? cols(img, region.x, region.w) : [0, img.W];
  const nb = region && region.x != null ? Math.max(1, Math.round(T.seamBlocks * (rx1 - rx0) / img.W)) : T.seamBlocks;
  const placed = placements ? placements.filter((p) => !p.retake && !p.reshot) : null;
  for (let ti = 1; ti < tiles.length; ti++) {
    const B = tiles[ti].drawY ?? tiles[ti].y;
    if (B <= 0 || B >= img.H) continue;
    if (B < 32 || B > img.H - 32) continue;
    if (region && (B < region.y0 || B >= region.y1)) continue;
    // Best evidence: the two shots of the rows above the seam. A break the
    // later shot shows itself, over rows both shots agree on, is an edge in
    // the page (a section starting there), not a seam. A seam is a jump the
    // capture shows and the later shot doesn't, where the shots disagree.
    if (tiles[ti].ov) {
      const hits = [];
      for (let k = 0; k < nb; k++) {
        const x0 = rx0 + Math.floor((rx1 - rx0) * k / nb), x1 = rx0 + Math.floor((rx1 - rx0) * (k + 1) / nb);
        const e = seamEvidence(tiles[ti], x0, x1, img.W);
        const step = e.cap - e.own;
        if (e.cap >= T.seamJump) worst = Math.max(worst, step);
        if (e.dis >= T.ovDisagree && e.cap >= T.seamJump && step >= T.ovStep) hits.push({ k, jump: Math.round(e.cap), own: Math.round(e.own), dis: Math.round(e.dis) });
      }
      if (hits.length >= T.ovMinBlocks) {
        const h = hits.reduce((m, x) => (x.jump > m.jump ? x : m));
        flags.push({ y0: B - 8, y1: B + 8, note: `break at ${B}px in ${hits.length}/${nb} column blocks where the two shots disagree (jump ${h.jump}; the later shot alone ${h.own}; shots differ by ${h.dis})` });
      }
      continue;
    }
    // Without it, the extension's own overlap match: a seam where it found
    // the overlap matching is an edge in the page.
    if (placed && placementAgrees(placed[ti]) === true) { cleared++; continue; }
    const hits = [];
    for (let k = 0; k < nb; k++) {
      const x0 = rx0 + Math.floor((rx1 - rx0) * k / nb), x1 = rx0 + Math.floor((rx1 - rx0) * (k + 1) / nb);
      if (rowStdIn(img, B - 1, x0, x1) < T.seamNotFlat || rowStdIn(img, B, x0, x1) < T.seamNotFlat) continue;
      const J = (y) => rowDiff(img, y - 1, y, x0, x1);
      const jump = J(B);
      const next = Math.max(J(B - 1), J(B + 1));
      const around = [];
      for (let dy = 2; dy <= 30; dy++) around.push(J(B - dy), J(B + dy));
      const base = median(around);
      const score = Math.min(jump / (base + 1), jump / (next + 2));
      if (jump >= T.seamJump) worst = Math.max(worst, score);
      if (jump >= T.seamJump && jump >= T.seamRatio * (base + 1) && jump >= T.seamSharp * next + 4 &&
          coverage(img, B, x0, x1) >= T.seamCoverage) {
        hits.push({ k, jump: Math.round(jump), base: +base.toFixed(1), next: +next.toFixed(1) });
      }
    }
    if (hits.length >= minBlocks) {
      const h = hits.reduce((m, x) => (x.jump > m.jump ? x : m));
      flags.push({ y0: B - 8, y1: B + 8, note: `one-row break at ${B}px in ${hits.length}/${nb} column blocks (jump ${h.jump} vs ${h.base} typical, ${h.next} next row)` });
    }
  }
  return { pass: flags.length === 0, value: +worst.toFixed(1), detail: `${flags.length} seam(s); strongest boundary score ${worst.toFixed(1)}${cleared ? `; ${cleared} boundary break(s) cleared by the extension's overlap match` : ''}`, flags };
}

// (c2) A cut at a seam the extension warned about: where it said two tiles
// still disagreed where they overlap (`tiles-disagree`), an element whose
// edges start dead on the seam row, with the page's background right above
// them, in the columns where the two shots differ. That is what an element
// caught by two shots in two states leaves (www.clunegc.com: an outlined
// button revealing itself, only its lower curve below the seam; folk.app:
// an icon that inverts, half in each state). Looked for at full resolution
// with a lower bar than `seams`, which needs two of eight column blocks to
// break: the seam is already known to be suspect, and a small element is
// all there is. Strokes, not edges: a stroke at most 12 CSS px wide that
// starts there; a wider start is the top of a box or a picture, which pages
// put on a seam row by chance. Two strokes are needed, the two sides of
// one shape at least.
// Blind spots: a cut element over a busy background (nothing reads as
// background above it); a cut only of strokes wider than 12 px; seams the
// extension didn't warn about; records from before the warnings.
export async function seamCuts(img, cap, tiles) {
  const warned = (cap.warnings || []).filter((w) => w.kind === 'tiles-disagree');
  const flags = [];
  let looked = 0, most = 0;
  const d = img.dpr, DW = img.devWidth;
  for (const w of warned) {
    const t = tiles.find((x) => x.drawY === w.y1 && x.ov);
    if (!t) continue;
    const B = t.drawY;
    const yb = Math.round(B * d);
    if (yb < 4 * d || yb + 2 * d > img.devHeight) continue;
    looked++;
    // How much the two shots differ over the 6 rows above the seam, per
    // evidence column.
    const { n } = t.ov;
    const prev = Buffer.from(t.ov.prev, 'base64'), own = Buffer.from(t.ov.own, 'base64');
    const dis = [];
    for (let c = 0; c < OV_COLS; c++) {
      let s = 0;
      for (let r = n - 6; r < n; r++) s += Math.abs(prev[r * OV_COLS + c] - own[r * OV_COLS + c]);
      dis.push(s / 6);
    }
    const differs = (x) => {
      const c = Math.floor(x * OV_COLS / DW);
      return Math.max(dis[c] || 0, dis[c - 1] || 0, dis[c + 1] || 0) >= T.cutDisagree;
    };
    const top = yb - 4 * d, rows = 6 * d;
    const g = await sharp(img.png, { limitInputPixels: false }).extract({ left: 0, top, width: DW, height: rows })
      .removeAlpha().greyscale().raw().toBuffer();
    const L = (x, y) => g[(y - top) * DW + x];
    // The page's background: the commonest grey in the 4 CSS rows above,
    // over the columns that differ.
    const hist = new Array(256).fill(0);
    for (let y = top; y < yb; y++) for (let x = 0; x < DW; x++) if (differs(x)) hist[L(x, y)]++;
    if (!hist.some(Boolean)) continue;
    const bg = hist.indexOf(Math.max(...hist));
    const strokes = [];
    let run = null;
    for (let x = 2; x < DW - 2; x++) {
      let hit = differs(x);
      for (let y = yb - 2 * d; hit && y < yb; y++) for (const xx of [x - 2, x, x + 2]) if (Math.abs(L(xx, y) - bg) > T.cutBg) hit = false;
      for (let y = yb; hit && y < yb + d; y++) if (Math.abs(L(x, y) - bg) < T.cutInk) hit = false;
      if (!hit) { run = null; continue; }
      if (run) run.x1 = x + 1; else strokes.push(run = { x0: x, x1: x + 1 });
    }
    const narrow = strokes.filter((s) => (s.x1 - s.x0) / d <= T.cutMaxW);
    most = Math.max(most, narrow.length);
    if (narrow.length >= T.cutMinStrokes) {
      flags.push({ y0: B - 8, y1: B + 8, note: `${narrow.length} stroke(s) start dead at the seam at ${B}px with background above, where the shots disagree (x ${narrow.slice(0, 6).map((s) => Math.round(s.x0 / d)).join(', ')})` });
    }
  }
  return { pass: flags.length === 0, value: most, detail: `${looked} warned seam(s) looked at; most strokes cut at one: ${most}`, flags };
}

// (c3) Copies of a pinned panel: where the extension shows a panel that
// stays on screen as the page scrolls once per stage, down its column
// (`pinned-stages`), each copy should show a different stage. Two marks of
// copies gone wrong (newmanroofing.com: a sticky column drawn four times
// over, alike, its text cut off at the left edge of the capture):
// - the copies are the same picture: at the stage height (the range over
//   the number of copies, give or take a quarter), 3 neighbouring column
//   blocks repeat from one copy to the next (in most of their rows: the
//   range runs past the copies). Each row's own level is taken
//   out first, so a background gradient behind the copies doesn't hide it.
//   A panel that really changes breaks the run where it changes (a picture
//   swapped, a phone screen between its frame's sides);
// - content touches the capture's left or right edge inside the range (at
//   least 10% of its rows, three times as often as over the rest of the
//   capture): copies placed off the side of the page.
// Blind spots: copies that differ only in a part narrower than a column
// block; copies with no texture; records from before the warnings.
export function stagedCopies(img, cap) {
  const warned = (cap.warnings || []).filter((w) => w.kind === 'pinned-stages');
  const flags = [];
  const L = (x, y) => img.luma[y * img.W + x];
  const NB = T.copyBlocks;
  const edgeShare = (y0, y1, x) => {
    let n = 0;
    for (let y = y0; y < y1; y++) {
      let lo = 255, hi = 0;
      for (let dy = -2; dy <= 2; dy++) { const v = L(x, Math.min(img.H - 1, Math.max(0, y + dy))); lo = Math.min(lo, v); hi = Math.max(hi, v); }
      if (hi - lo > 80) n++;
    }
    return y1 > y0 ? n / (y1 - y0) : 0;
  };
  // Median over textured rows of the mean |Δ| between rows y and y + P over
  // block k, each row less its own mean there (the range runs past the
  // copies, so some rows never repeat); null where the block has too few
  // textured rows.
  const blockDiff = (k, P, y0, y1) => {
    const x0 = Math.floor(img.W * k / NB), x1 = Math.floor(img.W * (k + 1) / NB);
    const ds = [];
    for (let y = y0; y + P < y1; y += 2) {
      // Each row textured on its own: two flat rows of different colours
      // are alike once their levels are taken out.
      let ma = 0, mb = 0, loA = 255, hiA = 0, loB = 255, hiB = 0;
      for (let x = x0; x < x1; x++) {
        const a = L(x, y), b = L(x, y + P);
        ma += a; mb += b;
        loA = Math.min(loA, a); hiA = Math.max(hiA, a); loB = Math.min(loB, b); hiB = Math.max(hiB, b);
      }
      if (hiA - loA < 40 || hiB - loB < 40) continue;
      ma /= x1 - x0; mb /= x1 - x0;
      let d = 0;
      for (let x = x0; x < x1; x++) d += Math.abs((L(x, y) - ma) - (L(x, y + P) - mb));
      ds.push(d / (x1 - x0));
    }
    return ds.length >= 20 ? median(ds) : null;
  };
  let best = 0;
  for (const w of warned) {
    const m = w.note && w.note.match(/as (\d+) /);
    const n = m ? +m[1] : 0;
    const y0 = Math.max(0, w.y0), y1 = Math.min(img.H, w.y1);
    if (n < 2 || y1 - y0 < 200) continue;
    const step = (y1 - y0) / n;
    // A panel copied down its column is alike when its own columns
    // repeat, whatever is beside it. A full-width section shown as screens
    // is the same picture only when most of what has texture repeats: its
    // stages often share a backdrop (www.clunegc.com's zooms out of one
    // photograph behind text that changes), and a third of the width alike
    // doesn't make them one stage shown again.
    const panel = /copies down its column/.test(w.note || '');
    let run = 0, at = 0, share = 0;
    for (let P = Math.round(step * 0.75); P <= Math.round(step * 1.25) && y0 + P < y1; P++) {
      let r = 0, longest = 0, textured = 0, alike = 0;
      for (let k = 0; k < NB; k++) {
        const d = blockDiff(k, P, y0, y1);
        if (d != null) textured++;
        if (d != null && d < T.copyMatch) alike++;
        r = d != null && d < T.copyMatch ? r + 1 : 0;
        longest = Math.max(longest, r);
      }
      const sh = textured ? alike / textured : 0;
      if (longest > run || (longest === run && sh > share)) { run = longest; at = P; share = sh; }
    }
    best = Math.max(best, run);
    if (run >= T.copyRun && (panel || share >= T.copyShare)) flags.push({ y0, y1, note: `the ${n} copies of a pinned panel are alike: ${run} neighbouring column blocks repeat every ${at}px${panel ? '' : ` (${Math.round(share * 100)}% of the textured width)`}` });
    for (const [side, x] of [['left', 0], ['right', img.W - 1]]) {
      const inside = edgeShare(y0, y1, x);
      const outside = (edgeShare(0, y0, x) * y0 + edgeShare(y1, img.H, x) * (img.H - y1)) / Math.max(1, img.H - (y1 - y0));
      if (inside >= T.edgeInk && inside >= T.edgeRatio * outside) {
        flags.push({ y0, y1, note: `content runs into the ${side} edge of the capture in ${Math.round(inside * 100)}% of the staged rows (${Math.round(outside * 100)}% elsewhere): copies placed off the page's side` });
      }
    }
  }
  return { pass: flags.length === 0, value: best, detail: `${warned.length} staged range(s); longest run of repeating column blocks ${best}`, flags };
}

// (d) Truncation: the capture is much shorter than the page's real
// scrollable height (measured before the capture, including an inner
// scrolling container when the document itself doesn't scroll).
export function truncation(img, cap, { slack = T.truncSlack } = {}) {
  // Every height the page had while it was captured: before, after, and at
  // each tile. A page that shrank during the capture (pin spacers removed,
  // a section collapsed) is held to its smallest height.
  const hs = [cap.factsBefore && cap.factsBefore.scrollable, cap.factsAfter && cap.factsAfter.scrollable, ...(cap.tiles || []).map((t) => t.pageHeight)]
    .filter((h) => h > 0);
  const real = cap.factsBefore.scrollable;
  // The extension's height cap (background.js): 100000 CSS px, or less where
  // the image would pass 2^31 bytes of RGBA (about 96,700 px at 2776 px
  // wide). Commits before the bands capped at 60000.
  const capPx = Math.min(100000, Math.floor((2 ** 31 - 1) / 4 / img.devWidth / img.dpr));
  const least = Math.min(capPx, ...hs);
  // A film leaves out a screen that shows nothing the one before it didn't
  // (a section the page held with nothing left to play): the capture is
  // shorter than the page by those screens, by design.
  const vh = cap.prepare ? cap.prepare.viewportHeight : 868;
  const out = (cap.warnings || []).some((w) => w.kind === 'film') ? (cap.placements || []).filter((p) => p.twin).reduce((n, p) => n + (p.adds ?? vh), 0) : 0;
  const short = least - img.H - out;
  const pass = short <= slack;
  return {
    pass, value: short,
    detail: `capture ${img.H}px${out ? ` and ${out}px of screens a film left out as showing nothing new` : ''}; page ${real}px scrollable, never under ${least}px during the capture (${short > 0 ? `${short}px short` : 'not short'}; fail beyond ${slack}px)`,
    flags: pass ? [] : [{ y0: Math.max(0, img.H - 4), y1: img.H, note: `capture ends at ${img.H}px; page was never shorter than ${least}px` }]
  };
}

// (e) Unpainted rows: rows of the capture that are fully transparent, so no
// tile was ever drawn there. A screenshot is always opaque, so any such row
// is a hole, including a run at the very bottom.
export function unpaintedRows(img) {
  const flags = [];
  let start = -1;
  for (let y = 0; y <= img.H; y++) {
    const hole = y < img.H && img.unpainted[y];
    if (hole && start < 0) start = y;
    if (!hole && start >= 0) { flags.push({ y0: start, y1: y, note: `${y - start}px never painted` }); start = -1; }
  }
  const total = flags.reduce((s, f) => s + (f.y1 - f.y0), 0);
  return { pass: total === 0, value: total, detail: `${total} transparent row(s) in ${flags.length} run(s)`, flags };
}

export async function runGeneric(img, cap) {
  const tiles = tileRects(cap);
  const vh = cap.prepare ? cap.prepare.viewportHeight : 868;
  const dom = cap.dom && !cap.dom.error ? cap.dom : null;
  // Everything the page had fixed to the window, before and after.
  const fixedBoxes = dom ? [...(dom.fixed || []), ...((cap.gate && cap.gate.fixed) || [])].map((f) => f.box) : null;
  const out = {
    'blank-band': blankBands(img, { vh, dom }),
    'repeated-overlay': repeatedOverlays(img, tiles, { fixedBoxes, vh }),
    'seam': seams(img, tiles, { placements: cap.placements }),
    'seam-cut': await seamCuts(img, cap, tiles),
    'staged-copies': stagedCopies(img, cap),
    'truncation': truncation(img, cap),
    'unpainted-rows': unpaintedRows(img),
    'text-same-colour': await textSameColour(img, cap)
  };
  // A film (a page that plays by the scroll, shot a screen at a time as it
  // shows itself): where the page held a section on screen, the shots are
  // its stages, laid one under another. What the stages share repeats at
  // the screen's height and one stage ends where the next begins, by
  // design: not an overlay stamped into every tile, nor a seam.
  // (A page moved by the wheel alone is all stages.)
  const held = (cap.warnings || []).filter((w) => (w.kind === 'pinned-stages' && w.film) || (w.kind === 'film' && w.how === 'wheel'));
  if (held.length) {
    for (const k of ['repeated-overlay', 'seam']) {
      const c = out[k];
      const keep = c.flags.filter((f) => !held.some((h) => f.y0 >= h.y0 && f.y1 <= h.y1));
      if (keep.length === c.flags.length) continue;
      c.detail += `; ${c.flags.length - keep.length} cleared: between the stages of a section the page held while it was filmed`;
      c.flags = keep;
      c.pass = keep.length === 0;
    }
  }
  // Copies of a panel laid down its column, one for each stage: what the
  // panel keeps from stage to stage (a field at its foot, its frame)
  // repeats from copy to copy, by design. Whether the copies are all the
  // same picture is `staged-copies`' to say.
  const panels = (cap.warnings || []).filter((w) => w.kind === 'pinned-stages' && !w.film && /copies down its column/.test(w.note || ''));
  if (panels.length) {
    const c = out['repeated-overlay'];
    const keep = c.flags.filter((f) => !panels.some((h) => f.y0 >= h.y0 && f.y1 <= h.y1));
    if (keep.length !== c.flags.length) {
      c.detail += `; ${c.flags.length - keep.length} cleared: shared by the copies of a panel shown at each of its stages`;
      c.flags = keep;
      c.pass = keep.length === 0;
    }
  }
  return out;
}
