// PNG Squeeze v2 — make.fun png-squeeze-01-run-20261127.
//
// One program, Node 22 builtins only. It rewrites each 1280x720 RGBA
// screenshot as the smallest lossless PNG it can, in one run over the set.
//
// How it wins, in the judge's own terms (RULES.txt: points per instance are
// 1000 * (floor - bytes) / (floor - target), so every byte counts, and the
// reference compressor — an optimal-parsing deflate in the manner of zopfli —
// earns about 760-790 while the house fixed-paeth baseline earns 420):
//   1. Colour-type reduction: palette (<=256 colours, three index orderings),
//      grey, grey+alpha, RGB or RGBA, with a tRNS key when one transparent
//      colour covers every transparent pixel. Fewer bytes per pixel before
//      any filtering or compression.
//   2. Filter choice by measured size, per form: a brute-force per-row
//      filter (each row's five filters weighed by zlib level 4 with the
//      previous 32 KiB as dictionary), a fast sum-of-abs filter, and fixed
//      filter 0. The three are ranked cheaply with zlib level 9 and the
//      optimal parser runs only on the winner — the brute-force row choice
//      can lose to a fixed filter globally, because it optimises each row
//      locally but breaks the long raw runs LZ77 loves.
//   3. Optimal-parsing DEFLATE: a shortest-path parse over the filtered
//      bytes with real bit costs, iterated three times (fixed Huffman
//      costs, then dynamic codes rebuilt from the previous parse, with an
//      unseen symbol priced at its fixed length so the parse can discover
//      it), split into 128 KiB blocks that each pick fixed or dynamic
//      Huffman by exact emitted size, with zlib level 9 kept as a fallback
//      when smaller. Match finding uses hash chains with a seed carried
//      from the previous position (including a separate distance-1 seed, the
//      cheapest distance), and the chain is always walked — depth adapts to
//      the seed — so a longer match at another distance is never missed.
//      The DP tries the end of each length-symbol range (plus the match's
//      exact max length): within one range every length costs the same
//      bits, so the longest dominates. Huffman code lengths are repaired
//      to satisfy Kraft exactly, so no dynamic block is ever undecodable.
// Deterministic: every choice is by measured byte size with fixed work
// budgets; the program never reads the wall clock.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const W = 1280, H = 720;
const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf, from, to) {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG I/O
function pngBytes(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  const v = new DataView(out.buffer);
  let at = 8;
  for (const [type, d] of chunks) {
    v.setUint32(at, d.length);
    out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
    out.set(d, at + 8);
    v.setUint32(at + 8 + d.length, crc32(out, at + 4, at + 8 + d.length));
    at += 12 + d.length;
  }
  return out;
}
function ihdr(w, h, ct) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, w); v.setUint32(4, h);
  d[8] = 8; d[9] = ct; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}
function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
// Decode any bit-depth-8 PNG (colour types 0, 2, 3, 4, 6) to RGBA.
function decodePng(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, w = 0, h = 0, ct = 0;
  let plte = null, trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = v.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') { w = v.getUint32(at + 8); h = v.getUint32(at + 12); ct = data[9]; }
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  let rawLen = 0;
  for (const d of idat) rawLen += d.length;
  const z = new Uint8Array(rawLen);
  let o = 0;
  for (const d of idat) { z.set(d, o); o += d.length; }
  const raw = inflateSync(z);
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  const stride = w * ch;
  const rgba = new Uint8Array(w * h * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0;
      const b = prev[i], c = i >= ch ? prev[i - ch] : 0;
      let x = row[i];
      if (f === 1) x = (x + a) & 0xff;
      else if (f === 2) x = (x + b) & 0xff;
      else if (f === 3) x = (x + ((a + b) >> 1)) & 0xff;
      else if (f === 4) x = (x + paeth(a, b, c)) & 0xff;
      cur[i] = x;
    }
    prev.set(cur);
    const dst = y * w * 4;
    if (ct === 6) rgba.set(cur, dst);
    else if (ct === 2) {
      for (let i = 0, s = 0; i < w; i++, s += 3) {
        rgba[dst + i * 4] = cur[s]; rgba[dst + i * 4 + 1] = cur[s + 1];
        rgba[dst + i * 4 + 2] = cur[s + 2]; rgba[dst + i * 4 + 3] = 255;
      }
    } else if (ct === 0) {
      for (let i = 0; i < w; i++) {
        const g = cur[i];
        rgba[dst + i * 4] = g; rgba[dst + i * 4 + 1] = g;
        rgba[dst + i * 4 + 2] = g; rgba[dst + i * 4 + 3] = 255;
      }
    } else if (ct === 4) {
      for (let i = 0, s = 0; i < w; i++, s += 2) {
        const g = cur[s];
        rgba[dst + i * 4] = g; rgba[dst + i * 4 + 1] = g;
        rgba[dst + i * 4 + 2] = g; rgba[dst + i * 4 + 3] = cur[s + 1];
      }
    } else if (ct === 3) {
      for (let i = 0; i < w; i++) {
        const p = cur[i] * 3;
        rgba[dst + i * 4] = plte[p]; rgba[dst + i * 4 + 1] = plte[p + 1];
        rgba[dst + i * 4 + 2] = plte[p + 2];
        rgba[dst + i * 4 + 3] = trns && i < trns.length ? trns[cur[i]] : 255;
      }
    }
  }
  return { w, h, rgba };
}

// ---------------------------------------------------------------- Filters
function filterRow(t, cur, prev, bpp, out) {
  const n = cur.length;
  if (t === 0) { out.set(cur); return; }
  if (t === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (t === 2) {
    if (!prev) { out.set(cur); return; }
    for (let i = 0; i < n; i++) out[i] = (cur[i] - prev[i]) & 0xff;
  } else if (t === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev ? prev[i] : 0;
      out[i] = (cur[i] - ((a + b) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev ? prev[i] : 0;
      const c = i >= bpp && prev ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paeth(a, b, c)) & 0xff;
    }
  }
}
function filteredFixed(samples, w, h, bpp, choice) {
  const stride = w * bpp;
  const raw = new Uint8Array(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = choice;
    filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}
// Fast filter choice: per row, the filter with the smallest sum of absolute
// signed residuals. Used only to screen candidate colour forms.
function filteredFast(samples, w, h, bpp) {
  const stride = w * bpp;
  const raw = new Uint8Array(h * (stride + 1));
  const trial = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let best = 0, bestScore = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial);
      let s = 0;
      for (let i = 0; i < stride; i++) {
        const v = trial[i];
        s += v < 128 ? v : 256 - v;
      }
      if (s < bestScore) { bestScore = s; best = t; }
    }
    raw[at] = best;
    filterRow(best, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}
// Brute-force filter choice: per row, the filter whose zlib level-4 size
// (with the previous 32 KiB of chosen output as dictionary) is smallest.
function filteredBrute(samples, w, h, bpp) {
  const stride = w * bpp;
  const raw = new Uint8Array(h * (stride + 1));
  const trial = new Uint8Array(stride + 1);
  const rows = [];
  for (let t = 0; t < 5; t++) rows.push(new Uint8Array(stride));
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    const opt = before.length === 0
      ? { level: 4, memLevel: 9 }
      : { level: 4, memLevel: 9, dictionary: before };
    let best = 0, bestLen = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, rows[t]);
      trial[0] = t;
      trial.set(rows[t], 1);
      const len = deflateSync(trial, opt).length;
      if (len < bestLen) { bestLen = len; best = t; }
    }
    raw[at] = best;
    raw.set(rows[best], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- Analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (!many) {
      const k = (r << 24) | (g << 16) | (b << 8) | a;
      const c = counts.get(k);
      if (c === undefined) { if (counts.size === 256) many = true; else counts.set(k, 1); }
      else counts.set(k, c + 1);
    }
  }
  return { opaque, grey, counts: many ? null : counts };
}
// The one fully transparent value (grey or RGB) a tRNS key can stand for,
// or null when no such single key exists.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
// Palette form. `order` picks the index assignment: by frequency, by
// luminance, or a nearest-neighbour walk through RGB space (transparent
// entries first), so neighbouring indices hold similar colours and the
// filters stay small.
function paletteForm(rgba, counts, order) {
  const cols = [...counts.entries()].map(([k, count]) => ({
    r: (k >>> 24) & 0xff, g: (k >>> 16) & 0xff, b: (k >>> 8) & 0xff,
    a: k & 0xff, word: k, count,
  }));
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  if (order === 'greedy') {
    const tr = cols.filter((c) => c.a !== 255).sort((x, y) => x.a - y.a || x.word - y.word);
    const op = cols.filter((c) => c.a === 255);
    const used = new Uint8Array(op.length);
    let cur = 0;
    for (let i = 1; i < op.length; i++) if (op[i].count > op[cur].count) cur = i;
    const walk = [];
    let remaining = op.length;
    while (remaining > 0) {
      walk.push(op[cur]);
      used[cur] = 1;
      remaining--;
      if (remaining === 0) break;
      let bestD = Infinity, bestI = -1;
      for (let i = 0; i < op.length; i++) {
        if (used[i]) continue;
        const dr = op[i].r - op[cur].r, dg = op[i].g - op[cur].g, db = op[i].b - op[cur].b;
        const dd = dr * dr + dg * dg + db * db;
        if (dd < bestD) { bestD = dd; bestI = i; }
      }
      cur = bestI;
    }
    cols.length = 0;
    cols.push(...tr, ...walk);
  } else {
    cols.sort((x, y) => {
      const ta = x.a === 255 ? 1 : 0, tb = y.a === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && x.a !== y.a) return x.a - y.a;
      if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
      return y.count - x.count || x.word - y.word;
    });
  }
  const index = new Map(cols.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(cols.length * 3);
  let lastTr = -1;
  cols.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastTr = i;
  });
  const trns = lastTr < 0 ? null : Uint8Array.from(cols.slice(0, lastTr + 1), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function formsOf(rgba) {
  const { opaque, grey, counts } = analyse(rgba);
  const forms = [];
  if (counts !== null) {
    forms.push(paletteForm(rgba, counts, 'count'));
    forms.push(paletteForm(rgba, counts, 'luminance'));
    forms.push(paletteForm(rgba, counts, 'greedy'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}
function pngOfForm(w, h, form, idat) {
  const chunks = [['IHDR', ihdr(w, h, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngBytes(chunks);
}

// ---------------------------------------------------------------- DEFLATE
// Length / distance symbol tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Uint16Array(259);
for (let s = 0; s < 29; s++) {
  const lo = LEN_BASE[s], hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  for (let l = lo; l <= hi; l++) LEN_SYM[l] = 257 + s;
}
const DIST_SYM = new Uint16Array(32769);
for (let s = 0; s < 30; s++) {
  const lo = DIST_BASE[s], hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = lo; d <= hi; d++) DIST_SYM[d] = s;
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
// Lengths the DP tries for a match: the END of each length-symbol range
// (plus the match's exact max length, tried separately). Within one range
// every length costs the same bits (same symbol, same extra-bit count), so
// the longest length in the range dominates: it reproduces more bytes for
// free and the DP can still land at any earlier position another way.
// Trying range STARTS instead (the old code) systematically undershoots:
// a match that truly runs 50 bytes could only be taken as 43 (leaving 7
// bytes to cover separately) or as 51 in the next, pricier range.
const LEN_BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];
// Fixed Huffman code lengths (RFC 1951 section 3.2.6).
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Length-limited Huffman code lengths from symbol frequencies.
// Builds a Huffman tree by joining the two smallest frequencies, then
// repairs any code longer than maxBits with the standard redistribution
// (shorten the longest codes, lengthen the next ones), and assigns the
// shortest lengths to the most frequent symbols.
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) { lens[syms[0]] = 1; return lens; }
  const m = syms.length;
  const treeFreq = new Float64Array(2 * m);
  const parent = new Int32Array(2 * m).fill(-1);
  const alive = new Uint8Array(2 * m);
  for (let i = 0; i < m; i++) { treeFreq[i] = freq[syms[i]]; alive[i] = 1; }
  let next = m;
  for (let k = 0; k < m - 1; k++) {
    let a = -1, b = -1;
    for (let i = 0; i < next; i++) {
      if (!alive[i]) continue;
      if (a < 0 || treeFreq[i] < treeFreq[a]) { b = a; a = i; }
      else if (b < 0 || treeFreq[i] < treeFreq[b]) b = i;
    }
    treeFreq[next] = treeFreq[a] + treeFreq[b];
    parent[a] = next; parent[b] = next;
    alive[a] = 0; alive[b] = 0; alive[next] = 1;
    next++;
  }
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < m; i++) {
    let d = 0, x = i;
    while (parent[x] !== -1) { d++; x = parent[x]; }
    if (d > maxBits) d = maxBits;
    blCount[d]++;
  }
  // Repair the Kraft sum. Capping long codes at maxBits over-subscribes the
  // code (sum 2^-len > 1), which makes the stream undecodable ("invalid
  // code lengths set"). Each repair step moves one code down a level
  // (Kraft-neutral) and drops one code at maxBits, reducing the sum by
  // exactly one unit of 2^-maxBits; loop on the exact integer Kraft sum
  // until it is exactly 1. (Looping on the count of overlong codes, as the
  // old code did, under-corrects when a depth exceeds maxBits+1, because
  // that code's excess is larger than one unit.)
  let kraftUnits = 0;
  for (let l = 1; l <= maxBits; l++) kraftUnits += blCount[l] * (1 << (maxBits - l));
  const targetUnits = 1 << maxBits;
  while (kraftUnits > targetUnits) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0) break;
    blCount[bits]--; blCount[bits + 1] += 2; blCount[maxBits]--;
    kraftUnits -= 1;
  }
  const order = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let l = 1; l <= maxBits; l++) {
    for (let k = 0; k < blCount[l]; k++) lens[order[idx++]] = l;
  }
  return lens;
}
function canonicalCodes(lens) {
  let max = 0;
  for (const l of lens) if (l > max) max = l;
  const count = new Int32Array(max + 1);
  for (const l of lens) if (l) count[l]++;
  const nextCode = new Int32Array(max + 1);
  let code = 0;
  for (let b = 1; b <= max; b++) { code = (code + count[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(lens.length);
  for (let i = 0; i < lens.length; i++) if (lens[i]) codes[i] = nextCode[lens[i]]++;
  return { codes, max };
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}
class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(cap);
    this.pos = 0; this.bitBuf = 0; this.bitCnt = 0;
  }
  put(b) {
    if (this.pos >= this.buf.length) {
      const nb = new Uint8Array(this.buf.length * 2);
      nb.set(this.buf); this.buf = nb;
    }
    this.buf[this.pos++] = b;
  }
  write(bits, len) {
    this.bitBuf |= (bits & ((1 << len) - 1)) << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.put(this.bitBuf & 0xff);
      this.bitBuf >>>= 8; this.bitCnt -= 8;
    }
  }
  writeCode(code, len) { this.write(reverseBits(code, len), len); }
  align() {
    if (this.bitCnt > 0) { this.put(this.bitBuf & 0xff); this.bitBuf = 0; this.bitCnt = 0; }
  }
  // Append another writer's bits (its whole bytes, then its pending bits).
  append(o) {
    for (let i = 0; i < o.pos; i++) this.write(o.buf[i], 8);
    if (o.bitCnt > 0) this.write(o.bitBuf, o.bitCnt);
  }
  bytes() { return this.buf.subarray(0, this.pos); }
}

// ---- Match finding: one pass over the data. For every position, the
// longest match (length, distance) and, when that distance is expensive,
// the longest match within distance 1024. A match found at the previous
// position seeds the next one: a match of length L at distance d starting
// at p-1 guarantees a match of length L-1 at distance d starting at p, so
// in long runs each position costs about one byte comparison. The hash
// chains are only walked while the seeded match is short.
const HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS, HASH_MASK = HASH_SIZE - 1;
const CHAIN_DEPTH = 256, CHEAP_DIST = 1024;
function precomputeMatches(data) {
  const n = data.length;
  const mlen = new Uint16Array(n), mdist = new Uint16Array(n);
  const mlen2 = new Uint16Array(n), mdist2 = new Uint16Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (p) => (Math.imul(((data[p] << 16) ^ (data[p + 1] << 8) ^ data[p + 2]), 2654435761) >>> 17) & HASH_MASK;
  let prevLen = 0, prevDist = 0, prevD1 = 0;
  for (let p = 0; p + 2 < n; p++) {
    const maxL = Math.min(258, n - p);
    // --- Distance-1 candidate (zero extra bits), seeded from p-1. ---
    // A dist-1 match of length L at p-1 guarantees one of length L-1 at p,
    // so in a run each position costs about one byte comparison. Without
    // this, a run's first match (often at the row stride, e.g. 1281, with
    // 9-10 extra bits) is seeded forward through the whole run and the
    // far cheaper dist-1 match is never considered.
    let d1Len = 0;
    if (prevD1 >= 4) {
      d1Len = prevD1 - 1;
      while (d1Len < maxL && data[p + d1Len] === data[p - 1 + d1Len]) d1Len++;
    } else if (data[p] === data[p - 1] && data[p + 1] === data[p] && data[p + 2] === data[p + 1]) {
      d1Len = 3;
      while (d1Len < maxL && data[p + d1Len] === data[p - 1 + d1Len]) d1Len++;
    }
    let bestLen = 0, bestDist = 0, best2Len = 0, best2Dist = 0;
    if (prevLen >= 4) {
      let L = prevLen - 1;
      const d = prevDist;
      while (L < maxL && data[p + L] === data[p - d + L]) L++;
      bestLen = L; bestDist = d;
    }
    if (d1Len >= 3) { best2Len = d1Len; best2Dist = 1; }
    // Chain search: always run unless the seed already hit the max length.
    // The old code skipped the chain whenever the seed reached 48, which
    // locked in a stale distance and missed a longer match elsewhere (a
    // repeated element at another distance) - the main reason the parser
    // lost to zlib on raw RGB data. Depth adapts to the seed (zlib-style):
    // a long seed means a good match is already in hand, so only a shallow
    // check for something longer is worth it; a short seed gets the deep
    // search.
    let chainDepth = CHAIN_DEPTH;
    if (bestLen >= 128) chainDepth = 4;
    else if (bestLen >= 32) chainDepth = 16;
    if (bestLen < maxL) {
      const h = hashAt(p);
      let c = head[h];
      let chain = 0;
      while (c !== -1 && chain < chainDepth && p - c <= 32768) {
        chain++;
        const d = p - c;
        if (bestLen < maxL && data[c + bestLen] === data[p + bestLen]) {
          let L = 0;
          while (L < maxL && data[p + L] === data[c + L]) L++;
          if (L > bestLen) {
            if (bestLen >= 3 && bestDist <= CHEAP_DIST) { best2Len = bestLen; best2Dist = bestDist; }
            bestLen = L; bestDist = d;
            if (L >= maxL) break;
          } else if (d <= CHEAP_DIST && L > best2Len && L >= 3) {
            best2Len = L; best2Dist = d;
          }
        } else if (d <= CHEAP_DIST && bestLen === 0) {
          // Hash collision or a match shorter than 3: check cheaply.
          let L = 0;
          while (L < maxL && data[p + L] === data[c + L]) L++;
          if (L > best2Len && L >= 3) { best2Len = L; best2Dist = d; }
        }
        c = prev[c];
      }
    }
    if (bestLen >= 3) { mlen[p] = bestLen; mdist[p] = bestDist; }
    if (best2Len >= 3 && best2Dist !== bestDist) { mlen2[p] = best2Len; mdist2[p] = best2Dist; }
    if (d1Len > bestLen) { mlen[p] = d1Len; mdist[p] = 1; mlen2[p] = 0; mdist2[p] = 0; }
    prevLen = mlen[p]; prevDist = mdist[p]; prevD1 = d1Len;
    const h = hashAt(p);
    prev[p] = head[h]; head[h] = p;
  }
  return { mlen, mdist, mlen2, mdist2 };
}

// ---- Optimal parse of one block [s, e) under a bit-cost model.
// litBits[0..285]: cost of each literal/length symbol; distBits[0..29]:
// cost of each distance symbol. Returns tokens as parallel arrays.
function parseBlock(data, s, e, m, litBits, distBits) {
  const n = e - s;
  const costs = new Float64Array(n + 1).fill(Infinity);
  const prevIdx = new Int32Array(n + 1).fill(-1);
  const tokLen = new Uint16Array(n + 1);
  const tokDist = new Uint16Array(n + 1);
  costs[0] = 0;
  for (let i = s; i < e; i++) {
    const base = i - s;
    const ci = costs[base];
    if (!Number.isFinite(ci)) continue;
    const lc = ci + litBits[data[i]];
    if (lc < costs[base + 1]) {
      costs[base + 1] = lc; prevIdx[base + 1] = base; tokLen[base + 1] = 0;
    }
    for (let k = 0; k < 2; k++) {
      const L0 = k === 0 ? m.mlen[i] : m.mlen2[i];
      const D = k === 0 ? m.mdist[i] : m.mdist2[i];
      if (L0 < 3 || D === 0) continue;
      const ds = DIST_SYM[D];
      const dc = distBits[ds] + DIST_EXT[ds];
      const maxL = Math.min(L0, e - i);
      for (let b = 0; b < LEN_BOUNDS.length; b++) {
        const L = LEN_BOUNDS[b];
        if (L > maxL) break;
        const ls = LEN_SYM[L];
        const c = ci + litBits[ls] + LEN_EXT[ls - 257] + dc;
        if (c < costs[base + L]) {
          costs[base + L] = c; prevIdx[base + L] = base;
          tokLen[base + L] = L; tokDist[base + L] = D;
        }
      }
      if (maxL > 3 && LEN_BOUNDS.indexOf(maxL) === -1) {
        const ls = LEN_SYM[maxL];
        const c = ci + litBits[ls] + LEN_EXT[ls - 257] + dc;
        if (c < costs[base + maxL]) {
          costs[base + maxL] = c; prevIdx[base + maxL] = base;
          tokLen[base + maxL] = maxL; tokDist[base + maxL] = D;
        }
      }
    }
  }
  // Backtrack from the block end.
  const sym = [], dist = [], len = [];
  let j = n;
  while (j > 0) {
    const st = prevIdx[j];
    const L = tokLen[j];
    if (L === 0) {
      sym.push(data[s + st]); dist.push(0); len.push(0);
    } else {
      sym.push(LEN_SYM[L]); dist.push(tokDist[j]); len.push(L);
    }
    j = st;
  }
  sym.reverse(); dist.reverse(); len.reverse();
  return { sym, dist, len, count: sym.length };
}
function tokenFrequencies(tk) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  for (let i = 0; i < tk.count; i++) {
    litFreq[tk.sym[i]]++;
    if (tk.dist[i] > 0) distFreq[DIST_SYM[tk.dist[i]]]++;
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}
// Bit costs from code lengths. A symbol the model never saw is priced at
// its FIXED Huffman length, not at the maximum: the fixed code is always
// available as an emission fallback, so pricing an unseen symbol at 15
// would forbid the parse from ever discovering it (it would rather take a
// bad match than emit a literal the model has not used yet). The fixed
// length is the honest prior for a new symbol's marginal cost.
function costArray(lens, freq, fixedLens) {
  const out = new Float64Array(lens.length);
  for (let i = 0; i < lens.length; i++) out[i] = freq[i] > 0 ? lens[i] : fixedLens[i];
  return out;
}

// ---- Block emission ----
// Validate a Huffman length set: returns '' if valid, else a description.
// A DEFLATE code must satisfy Kraft: sum 2^-len == 1 for two or more
// symbols (a single symbol alone gets length 1 and is allowed).
function validateLens(lens, name) {
  let nz = 0, sum = 0;
  for (let i = 0; i < lens.length; i++) {
    if (lens[i] > 0) { nz++; sum += 1 / (1 << lens[i]); }
  }
  if (nz === 0) return name + ': no symbols';
  if (nz === 1) {
    for (let i = 0; i < lens.length; i++) if (lens[i] > 0 && lens[i] !== 1) return name + ': single symbol len ' + lens[i];
    return '';
  }
  if (Math.abs(sum - 1) > 1e-9) return name + ': Kraft sum=' + sum.toFixed(6) + ' nz=' + nz;
  return '';
}
function emitTokens(bw, tk, litLen, distLen, useDynamic, isFinal) {
  const { codes: litCode } = canonicalCodes(litLen);
  const { codes: distCode } = canonicalCodes(distLen);
  if (!useDynamic) {
    bw.write(isFinal ? 1 : 0, 1);
    bw.write(1, 2); // BTYPE = fixed Huffman
  } else {
    let hlit = 286;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    const all = new Uint8Array(hlit + hdist);
    all.set(litLen.subarray(0, hlit), 0);
    all.set(distLen.subarray(0, hdist), hlit);
    const clSym = [], clExtra = [];
    let i = 0;
    while (i < all.length) {
      const v = all[i];
      let run = 1;
      while (i + run < all.length && all[i + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) { const t = Math.min(r, 138); clSym.push(18); clExtra.push(t); r -= t; }
        if (r >= 3) { clSym.push(17); clExtra.push(r); r = 0; }
        for (; r > 0; r--) { clSym.push(0); clExtra.push(0); }
      } else {
        clSym.push(v); clExtra.push(0);
        let r = run - 1;
        while (r >= 3) { const t = Math.min(r, 6); clSym.push(16); clExtra.push(t); r -= t; }
        for (; r > 0; r--) { clSym.push(v); clExtra.push(0); }
      }
      i += run;
    }
    const clFreq = new Int32Array(19);
    for (const s of clSym) clFreq[s]++;
    let nz = 0;
    for (let s = 0; s < 19; s++) if (clFreq[s] > 0) nz++;
    if (nz === 1) clFreq[clFreq[0] > 0 ? 1 : 0] = 1;
    const clLen = huffmanLengths(clFreq, 7);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    const { codes: clCode } = canonicalCodes(clLen);
    bw.write(isFinal ? 1 : 0, 1);
    bw.write(2, 2); // BTYPE = dynamic Huffman
    bw.write(hlit - 257, 5);
    bw.write(hdist - 1, 5);
    bw.write(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) bw.write(clLen[CL_ORDER[k]], 3);
    for (let k = 0; k < clSym.length; k++) {
      const s = clSym[k];
      bw.writeCode(clCode[s], clLen[s]);
      if (s === 16) bw.write(clExtra[k] - 3, 2);
      else if (s === 17) bw.write(clExtra[k] - 3, 3);
      else if (s === 18) bw.write(clExtra[k] - 11, 7);
    }
  }
  for (let k = 0; k < tk.count; k++) {
    const s = tk.sym[k];
    bw.writeCode(litCode[s], litLen[s]);
    if (tk.dist[k] > 0) {
      const l = tk.len[k];
      const ls = LEN_SYM[l];
      if (LEN_EXT[ls - 257] > 0) bw.write(l - LEN_BASE[ls - 257], LEN_EXT[ls - 257]);
      const ds = DIST_SYM[tk.dist[k]];
      bw.writeCode(distCode[ds], distLen[ds]);
      if (DIST_EXT[ds] > 0) bw.write(tk.dist[k] - DIST_BASE[ds], DIST_EXT[ds]);
    }
  }
  bw.writeCode(litCode[256], litLen[256]);
}

// Emit one block in its cheapest form (three parses x fixed/dynamic);
// a stored block wins only if it is smaller.
function emitBlock(data, s, e, m, isFinal) {
  const fixedLit = new Float64Array(288);
  for (let i = 0; i < 288; i++) fixedLit[i] = FIXED_LIT_LEN[i];
  const fixedDist = new Float64Array(30).fill(5);
  // Iterate the parse: round 1 under fixed costs, then each round under the
  // dynamic costs of the previous round's tokens. More rounds let the cost
  // model converge (the parse and the codes agree), which matters most on
  // raw (unfiltered) data where the literal alphabet is wide.
  const rounds = [];
  let lit = fixedLit, dist = fixedDist;
  for (let r = 0; r < 3; r++) {
    const tk = parseBlock(data, s, e, m, lit, dist);
    const f = tokenFrequencies(tk);
    const ll = huffmanLengths(f.litFreq, 15);
    const dl = huffmanLengths(f.distFreq, 15);
    rounds.push([tk, ll, dl]);
    lit = costArray(ll, f.litFreq, FIXED_LIT_LEN);
    dist = costArray(dl, f.distFreq, FIXED_DIST_LEN);
  }
  let best = null;
  const variants = [];
  for (const [tk, ll, dl] of rounds) {
    variants.push([tk, ll, dl, true]);
    variants.push([tk, FIXED_LIT_LEN, FIXED_DIST_LEN, false]);
  }
  for (const [tk, ll, dl, dyn] of variants) {
    // Never emit a dynamic block whose code lengths fail Kraft validation:
    // such a block is undecodable ("invalid code lengths set"). The fixed
    // variant of the same parse is always valid and stays available, so
    // skipping a bad dynamic variant can only fall back to a valid stream.
    if (dyn && (validateLens(ll, 'lit') !== '' || validateLens(dl, 'dist') !== '')) continue;
    const bw = new BitWriter((e - s) + 4096);
    emitTokens(bw, tk, ll, dl, dyn, isFinal);
    const bits = bw.pos * 8 + bw.bitCnt;
    if (best === null || bits < best.bits) best = { bw, bits };
  }
  // Stored blocks, for data nothing compresses.
  const rawBits = (e - s) * 8 + 3 + 7 + 32 * Math.ceil((e - s) / 65535);
  if (rawBits < best.bits) {
    const bw = new BitWriter(e - s + 64);
    bw.write(isFinal ? 1 : 0, 1);
    bw.write(0, 2);
    bw.align();
    let at = s;
    while (at < e) {
      const chunk = Math.min(65535, e - at);
      bw.put(chunk & 0xff); bw.put((chunk >> 8) & 0xff);
      bw.put((~chunk) & 0xff); bw.put(((~chunk) >> 8) & 0xff);
      for (let i = 0; i < chunk; i++) bw.put(data[at + i]);
      at += chunk;
    }
    best = { bw, bits: bw.pos * 8 + bw.bitCnt };
  }
  return best.bw;
}

// The optimal-parse DEFLATE as a zlib stream: blocks of 128 KiB, each
// parsed three times (fixed costs, then dynamic costs twice) and emitted in its
// cheapest form.
const BLOCK_BYTES = 131072;
function deflateOptimal(data) {
  const m = precomputeMatches(data);
  const bw = new BitWriter(data.length + 65536);
  let s = 0;
  while (s < data.length) {
    const e = Math.min(data.length, s + BLOCK_BYTES);
    bw.append(emitBlock(data, s, e, m, e === data.length));
    s = e;
  }
  bw.align();
  const out = new Uint8Array(2 + bw.pos + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(bw.bytes(), 2);
  const ad = adler32(data);
  out[2 + bw.pos] = (ad >>> 24) & 0xff;
  out[3 + bw.pos] = (ad >>> 16) & 0xff;
  out[4 + bw.pos] = (ad >>> 8) & 0xff;
  out[5 + bw.pos] = ad & 0xff;
  return out;
}
// The optimal parse wins only when it is byte-for-byte the same data back:
// verify by inflating it, and fall back to zlib level 9 otherwise, so the
// emitted stream is never corrupt even if the parser has an edge case.
function compress(data) {
  const a = deflateOptimal(data);
  const b = deflateSync(data, { level: 9 });
  let ok = false;
  try {
    const back = inflateSync(a);
    ok = back.length === data.length && back.every((v, i) => v === data[i]);
  } catch (e) { ok = false; }
  if (!ok) return b;
  return a.length <= b.length ? a : b;
}

// ---------------------------------------------------------------- Driver
function formOverhead(form) {
  return 25 + 12 + (form.plte === null ? 0 : 12 + form.plte.length)
    + (form.trns === null ? 0 : 12 + form.trns.length);
}
for (const id of readdirSync(IN).sort()) {
  const { w, h, rgba } = decodePng(new Uint8Array(readFileSync(join(IN, id, 'image.png'))));
  const forms = formsOf(rgba);
  // Screen every form cheaply (fast filters, zlib level 6) and keep the
  // best, plus any runner-up within 2% for the full treatment.
  const screened = forms.map((form) => {
    const fast = filteredFast(form.samples, w, h, form.bpp);
    const z = deflateSync(fast, { level: 6 });
    return { form, fast, total: z.length + formOverhead(form) };
  });
  screened.sort((a, b) => a.total - b.total);
  const contenders = [screened[0]];
  if (screened.length > 1 && screened[1].total <= screened[0].total * 1.02) {
    contenders.push(screened[1]);
  }
  let bestForm = null, bestStream = null, bestLen = Infinity;
  for (const c of contenders) {
    const brute = filteredBrute(c.form.samples, w, h, c.form.bpp);
    const fixed0 = filteredFixed(c.form.samples, w, h, c.form.bpp, 0);
    const zb = deflateSync(brute, { level: 9 });
    const zf = deflateSync(c.fast, { level: 9 });
    const z0 = deflateSync(fixed0, { level: 9 });
    // Rank the filter variants cheaply with zlib level 9, then run the
    // optimal parser only on the winning variant: the brute-force per-row
    // filter can lose to a fixed filter globally (it optimises each row's
    // zlib-4 size but breaks the long raw runs LZ77 loves), so the winner
    // is picked by measured size, never assumed.
    let bestData = brute, bestZ = zb;
    if (zf.length < bestZ.length) { bestData = c.fast; bestZ = zf; }
    if (z0.length < bestZ.length) { bestData = fixed0; bestZ = z0; }
    const opt = compress(bestData);
    const streams = [opt, zb, zf, z0];
    for (const stream of streams) {
      const len = stream.length + formOverhead(c.form);
      if (len < bestLen) { bestLen = len; bestForm = c.form; bestStream = stream; }
    }
  }
  const png = pngOfForm(w, h, bestForm, bestStream);
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, 'image.png'), png);
}
