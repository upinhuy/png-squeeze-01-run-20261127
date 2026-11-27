// PNG Squeeze — make.fun png-squeeze-01-run-20261127.
// One program, Node 22 builtins only: decodes each 1280x720 RGBA screenshot,
// reduces its colour type (palette / grey / grey+alpha / RGB / RGBA, with a
// tRNS key when a single transparent colour exists), picks each row's PNG
// filter by brute force (each row's five filters weighed by zlib level 4
// with the previous 32 KiB as dictionary), and compresses with a custom lazy
// LZ77 + dynamic-Huffman DEFLATE (falling back to zlib level 9 when smaller).
// Deterministic: every choice is by measured byte size, never by the clock.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const W = 1280, H = 720;
const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC-32 (PNG) ----
const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(b, s, e) {
  let c = -1;
  for (let i = s; i < e; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- PNG writer: only IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8 ----
function pngOf(chunks) {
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
function ihdrOf(w, h, ct) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, w); v.setUint32(4, h);
  d[8] = 8; d[9] = ct; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}

// ---- PNG decoder (input: stored RGBA PNG; other colour types supported too) ----
function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function decodePng(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, w = 0, h = 0, ct = 0, bd = 0;
  let plte = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = v.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      w = v.getUint32(at + 8); h = v.getUint32(at + 12);
      bd = data[8]; ct = data[9];
      if (bd !== 8) throw new Error('bit depth ' + bd);
    } else if (type === 'PLTE') plte = data;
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
    // Expand samples to RGBA.
    const dst = y * w * 4;
    if (ct === 6) rgba.set(cur, dst);
    else if (ct === 2) { for (let i = 0, s = 0; i < w; i++, s += 3) { rgba[dst + i * 4] = cur[s]; rgba[dst + i * 4 + 1] = cur[s + 1]; rgba[dst + i * 4 + 2] = cur[s + 2]; rgba[dst + i * 4 + 3] = 255; } }
    else if (ct === 0) { for (let i = 0; i < w; i++) { const g = cur[i]; rgba[dst + i * 4] = g; rgba[dst + i * 4 + 1] = g; rgba[dst + i * 4 + 2] = g; rgba[dst + i * 4 + 3] = 255; } }
    else if (ct === 4) { for (let i = 0, s = 0; i < w; i++, s += 2) { const g = cur[s]; rgba[dst + i * 4] = g; rgba[dst + i * 4 + 1] = g; rgba[dst + i * 4 + 2] = g; rgba[dst + i * 4 + 3] = cur[s + 1]; } }
    else if (ct === 3) { for (let i = 0; i < w; i++) { const p = cur[i] * 3; rgba[dst + i * 4] = plte[p]; rgba[dst + i * 4 + 1] = plte[p + 1]; rgba[dst + i * 4 + 2] = plte[p + 2]; rgba[dst + i * 4 + 3] = 255; } }
  }
  return { w, h, rgba };
}

// ---- PNG filters (forward) ----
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
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev ? prev[i] : 0, c = i >= bpp && prev ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paeth(a, b, c)) & 0xff;
    }
  }
}

// ---- Filtering: one fixed filter, or per-row brute force (each row's five
// filters weighed by zlib level 4 with the previous 32 KiB as dictionary) ----
function filtered(samples, w, h, bpp, choice) {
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
// The one fully transparent value (grey or RGB) a tRNS key can stand for.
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

// ---- Colour-type forms ----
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
function paletteForm(rgba, counts, order) {
  const cols = [...counts.entries()].map(([k, count]) => ({
    r: (k >>> 24) & 0xff, g: (k >>> 16) & 0xff, b: (k >>> 8) & 0xff, a: k & 0xff, word: k, count,
  }));
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  if (order === 'greedy') {
    // Transparent entries first (by alpha), then a nearest-neighbour walk
    // through RGB space starting at the most frequent opaque colour, so
    // neighbouring indices hold similar colours and filters stay small.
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
  } else cols.sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0, tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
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

// ---- PNG assembly from a form + filtered data + zlib stream ----
function pngOfForm(w, h, form, idat) {
  const chunks = [['IHDR', ihdrOf(w, h, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---- Custom DEFLATE: lazy LZ77 with hash chains + dynamic Huffman, split
// into blocks so the code adapts locally. ----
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

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Length-limited Huffman code lengths from symbol frequencies (maxBits).
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) { lens[syms[0]] = 1; return lens; }
  const m = syms.length;
  const nodeFreq = new Float64Array(2 * m);
  const parent = new Int32Array(2 * m).fill(-1);
  const active = new Uint8Array(2 * m);
  for (let i = 0; i < m; i++) { nodeFreq[i] = freq[syms[i]]; active[i] = 1; }
  let next = m;
  for (let k = 0; k < m - 1; k++) {
    let a = -1, b = -1;
    for (let i = 0; i < next; i++) {
      if (!active[i]) continue;
      if (a === -1 || nodeFreq[i] < nodeFreq[a]) { b = a; a = i; }
      else if (b === -1 || nodeFreq[i] < nodeFreq[b]) b = i;
    }
    nodeFreq[next] = nodeFreq[a] + nodeFreq[b];
    parent[a] = next; parent[b] = next;
    active[a] = 0; active[b] = 0; active[next] = 1;
    next++;
  }
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  for (let i = 0; i < m; i++) {
    let d = 0, x = i;
    while (parent[x] !== -1) { d++; x = parent[x]; }
    if (d > maxBits) { overflow++; d = maxBits; }
    blCount[d]++;
  }
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (blCount[bits] === 0) bits--;
    blCount[bits]--; blCount[bits + 1] += 2; blCount[maxBits]--; overflow -= 2;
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
    if (this.bitCnt > 0) {
      this.put(this.bitBuf & 0xff);
      this.bitBuf = 0; this.bitCnt = 0;
    }
  }
}

// Lazy LZ77 tokeniser. Tokens: sym (literal 0-255 or length symbol 257-285),
// dist (0 = literal), len (match length, 0 = literal), pos (input offset).
function tokenize(data) {
  const n = data.length;
  const HASH_SIZE = 32768, HASH_MASK = HASH_SIZE - 1;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const sym = new Uint16Array(n + 1);
  const dist = new Uint16Array(n + 1);
  const mlen = new Uint16Array(n + 1);
  const pos = new Uint32Array(n + 1);
  let m = 0;
  const hash3 = (p) => (Math.imul(((data[p] << 16) ^ (data[p + 1] << 8) ^ data[p + 2]), 2654435761) >>> 17) & HASH_MASK;
  const insert = (p) => {
    if (p + 2 < n) {
      const h = hash3(p);
      prev[p] = head[h]; head[h] = p;
    }
  };
  const findMatch = (p, maxChain) => {
    if (p + 2 >= n) return [0, 0];
    const h = hash3(p);
    let c = head[h];
    if (c === p) c = prev[c];
    const maxLen = Math.min(258, n - p);
    let bestLen = 2, bestDist = 0, chain = 0;
    while (c !== -1 && chain++ < maxChain && p - c <= 32768) {
      if (bestLen < maxLen && data[c + bestLen] !== data[p + bestLen]) { c = prev[c]; continue; }
      let l = 0;
      while (l < maxLen && data[p + l] === data[c + l]) l++;
      if (l > bestLen) {
        bestLen = l; bestDist = p - c;
        if (l >= maxLen) break;
        if (l >= 32) maxChain = Math.min(maxChain, 1024);
      }
      c = prev[c];
    }
    return [bestLen, bestDist];
  };
  if (n === 0) return { sym, dist, mlen, pos, count: 0 };
  insert(0);
  let [len, d] = findMatch(0, 4096);
  let p = 0;
  while (p < n) {
    if (len < 3) {
      sym[m] = data[p]; dist[m] = 0; mlen[m] = 0; pos[m] = p; m++;
      p++;
      if (p >= n) break;
      insert(p);
      [len, d] = findMatch(p, 4096);
      continue;
    }
    const [len2, d2] = findMatch(p + 1, 4096);
    if (len2 > len) {
      sym[m] = data[p]; dist[m] = 0; mlen[m] = 0; pos[m] = p; m++;
      p++;
      insert(p);
      len = len2; d = d2;
      continue;
    }
    sym[m] = LEN_SYM[len]; dist[m] = d; mlen[m] = len; pos[m] = p; m++;
    const end = p + len;
    for (let q = p + 1; q < end; q++) insert(q);
    p = end;
    if (p >= n) break;
    insert(p);
    [len, d] = findMatch(p, 4096);
  }
  return { sym, dist, mlen, pos, count: m };
}

// One dynamic-Huffman block for tokens [start, end) of `tk`.
function encodeBlock(bw, tk, start, end, isFinal) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  for (let i = start; i < end; i++) {
    litFreq[tk.sym[i]]++;
    if (tk.dist[i] > 0) distFreq[DIST_SYM[tk.dist[i]]]++;
  }
  litFreq[256]++;
  // A Huffman code needs at least two symbols: add a dummy when needed.
  let nz = 0; for (let i = 0; i < 286; i++) if (litFreq[i] > 0) nz++;
  if (nz < 2) litFreq[0] = 1;
  nz = 0; for (let i = 0; i < 30; i++) if (distFreq[i] > 0) nz++;
  if (nz === 0) distFreq[0] = 1;
  else if (nz === 1) distFreq[distFreq[0] > 0 ? 1 : 0] = 1;
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // RLE of the lit+dist code lengths into the code-length code.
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
  nz = 0; for (let s = 0; s < 19; s++) if (clFreq[s] > 0) nz++;
  if (nz === 1) clFreq[clFreq[0] > 0 ? 1 : 0] = 1;
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const { codes: litCode } = canonicalCodes(litLen);
  const { codes: distCode } = canonicalCodes(distLen);
  const { codes: clCode } = canonicalCodes(clLen);
  bw.write(isFinal ? 1 : 0, 1);
  bw.write(2, 2); // BTYPE = dynamic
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
  for (let k = start; k < end; k++) {
    const s = tk.sym[k];
    bw.writeCode(litCode[s], litLen[s]);
    if (tk.dist[k] > 0) {
      const l = tk.mlen[k];
      const ls = LEN_SYM[l];
      const lb = LEN_BASE[ls - 257];
      if (LEN_EXT[ls - 257] > 0) bw.write(l - lb, LEN_EXT[ls - 257]);
      const ds = DIST_SYM[tk.dist[k]];
      bw.writeCode(distCode[ds], distLen[ds]);
      if (DIST_EXT[ds] > 0) bw.write(tk.dist[k] - DIST_BASE[ds], DIST_EXT[ds]);
    }
  }
  bw.writeCode(litCode[256], litLen[256]);
}

// The custom DEFLATE as a zlib stream: one tokenisation, blocks of 262144
// input bytes, each with its own dynamic Huffman code.
function deflateCustom(data) {
  const tk = tokenize(data);
  const bw = new BitWriter(data.length + (data.length >> 3) + 65536);
  let start = 0, boundary = 262144;
  for (let i = 0; i <= tk.count; i++) {
    const p = i < tk.count ? tk.pos[i] : data.length;
    if (i === tk.count || p >= boundary) {
      encodeBlock(bw, tk, start, i, i === tk.count);
      start = i;
      boundary += 262144;
      if (i === tk.count) break;
    }
  }
  bw.align();
  const out = new Uint8Array(2 + bw.pos + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(bw.buf.subarray(0, bw.pos), 2);
  const ad = adler32(data);
  out[2 + bw.pos] = (ad >>> 24) & 0xff;
  out[3 + bw.pos] = (ad >>> 16) & 0xff;
  out[4 + bw.pos] = (ad >>> 8) & 0xff;
  out[5 + bw.pos] = ad & 0xff;
  return out;
}

// ---- Compressor: the custom DEFLATE, or zlib level 9 when smaller ----
function compress(data) {
  const a = deflateCustom(data);
  const b = deflateSync(data, { level: 9 });
  return a.length <= b.length ? a : b;
}

// ---- Driver ----
for (const id of readdirSync(IN).sort()) {
  const { w, h, rgba } = decodePng(new Uint8Array(readFileSync(join(IN, id, 'image.png'))));
  // Screen every candidate with the better of the custom DEFLATE and zlib
  // level 9; the winner's stream is kept, so it is not compressed twice.
  const overhead = (form) => 25 + 12 + (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
  let bestForm = null, bestStream = null, bestLen = Infinity;
  const consider = (form, data) => {
    const stream = compress(data);
    const len = stream.length + overhead(form);
    if (len < bestLen) { bestLen = len; bestForm = form; bestStream = stream; }
  };
  for (const form of formsOf(rgba)) {
    consider(form, filteredBrute(form.samples, w, h, form.bpp));
    consider(form, filtered(form.samples, w, h, form.bpp, 0));
  }
  const png = pngOfForm(w, h, bestForm, bestStream);
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, 'image.png'), png);
}
