// png-squeeze: lossless PNG re-encoder for 1280x720 RGBA screenshots.
// v2: decode the stored PNG, reduce the colour type (palette / grey /
// grey+alpha / RGB / RGBA, with a tRNS key when one transparent value
// covers every non-opaque pixel), pick filters per row (fixed, minimum
// signed-sum, fewest distinct pairs, brute force by real zlib cost on
// the best-screened form), and compress with a custom optimal-parsing
// DEFLATE encoder in pure JavaScript (hash-chain LZ77 with lazy
// matching, dynamic Huffman codes with block splitting), falling back
// to zlib level 9 whenever the custom stream is not smaller.
// Node built-ins only. Deterministic: no clock, no randomness.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG writing ----------
const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrData(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function buildPng(width, height, colourType, plte, trns, idat) {
  const parts = [PNG_SIG, chunkBytes('IHDR', ihdrData(width, height, colourType))];
  if (plte !== null) parts.push(chunkBytes('PLTE', plte));
  if (trns !== null) parts.push(chunkBytes('tRNS', trns));
  parts.push(chunkBytes('IDAT', idat));
  parts.push(chunkBytes('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------- PNG decoding (input is a stored RGBA PNG, but decode generally) ----------
function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('file too short for a PNG');
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idatParts = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8) throw new Error('unsupported bit depth ' + data[8]);
      colourType = data[9];
      if (data[12] !== 0) throw new Error('interlaced PNG not supported');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  const bpp = CHANNELS[colourType];
  if (bpp === undefined) throw new Error('unsupported colour type ' + colourType);
  const stride = width * bpp;
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts));
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size mismatch');
  // Unfilter into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredict(a, b, c);
      }
    } else {
      throw new Error('bad filter type ' + ft);
    }
  }
  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- Image analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (!many) {
      const key = (r * 16777216 + (g << 16) + (b << 8) + a) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [key, count] of counts) {
      colours.push({
        r: (key >>> 24) & 0xff,
        g: (key >>> 16) & 0xff,
        b: (key >>> 8) & 0xff,
        a: key & 0xff,
        key,
        count,
      });
    }
  }
  return { opaque, grey, colours };
}

// One fully transparent value (grey sample or RGB triple) that every
// non-opaque pixel shares at alpha 0, used by no opaque pixel; else null.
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
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------- Palette forms ----------
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map();
  entries.forEach((c, i) => index.set(c.key, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = (rgba[d] * 16777216 + (rgba[d + 1] << 16) + (rgba[d + 2] << 8) + rgba[d + 3]) >>> 0;
    indices[i] = index.get(key);
  }
  return { plte, trns, indices };
}

// ---------- Forms ----------
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        order,
        filters: ['fixed0', 'minsum'],
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    order: null,
    filters: ['fixed0', 'fixed1', 'fixed2', 'fixed3', 'fixed4', 'minsum', 'pairs'],
  });
  return forms;
}

const chunkOverhead = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------- Filtering ----------
// Filter one row of `cur` (stride samples) against `prev` (or null) by
// `type` into `out`. All arithmetic is mod 256 (Uint8Array assignment).
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Filter every row of `samples` once, producing the requested filter
// choices in a single pass: the fixed filters named in `want`, the
// per-row minimum signed-sum choice ('minsum') and the per-row
// fewest-distinct-pairs choice ('pairs') when asked for. Returns a
// map from choice name to its filtered byte stream (each row behind
// its filter byte).
function filterAll(samples, width, height, bpp, want) {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const size = height * rowLen;
  const wantFixed = [0, 1, 2, 3, 4].filter((t) => want.includes('fixed' + t));
  const wantMinsum = want.includes('minsum');
  const wantPairs = want.includes('pairs');
  const out = {};
  const fixedBufs = new Map();
  for (const t of wantFixed) {
    const buf = new Uint8Array(size);
    for (let y = 0; y < height; y++) buf[y * rowLen] = t;
    fixedBufs.set(t, buf);
    out['fixed' + t] = buf;
  }
  const minsum = wantMinsum ? new Uint8Array(size) : null;
  const pairs = wantPairs ? new Uint8Array(size) : null;
  if (minsum !== null) out.minsum = minsum;
  if (pairs !== null) out.pairs = pairs;
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(rowLen);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    let bestSum = Infinity;
    let bestPairs = Infinity;
    let sumType = 0;
    let pairsType = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const fb = fixedBufs.get(t);
      if (fb !== undefined) fb.set(trial[t].subarray(1), at + 1);
      if (wantMinsum) {
        const s = signedSum(trial[t].subarray(1));
        if (s < bestSum) {
          bestSum = s;
          sumType = t;
        }
      }
      if (wantPairs) {
        const p = pairsOf(trial[t].subarray(1), seen, ++stamp);
        if (p < bestPairs) {
          bestPairs = p;
          pairsType = t;
        }
      }
    }
    if (minsum !== null) minsum.set(trial[sumType], at);
    if (pairs !== null) pairs.set(trial[pairsType], at);
  }
  return out;
}

// Brute-force filter choice: each row's five filters weighed by a real
// level-4 deflate of the row after the preceding 32 KiB of this choice.
function filterBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const raw = new Uint8Array(height * rowLen);
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(rowLen);
    row[0] = t;
    trial.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const cost = deflateSync(
        trial[t],
        before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before },
      ).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- Custom DEFLATE encoder (lazy LZ77 + dynamic Huffman) ----------
// DEFLATE length / distance tables.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE = new Uint16Array(259);
for (let i = 0; i < 29; i++) {
  const lo = LEN_BASE[i];
  const hi = i === 28 ? 258 : LEN_BASE[i + 1] - 1;
  for (let l = lo; l <= hi; l++) LEN_CODE[l] = 257 + i;
}
const DIST_CODE = new Uint8Array(32769);
for (let i = 0; i < 30; i++) {
  const lo = DIST_BASE[i];
  const hi = i === 29 ? 32768 : DIST_BASE[i + 1] - 1;
  for (let d = lo; d <= hi; d++) DIST_CODE[d] = i;
}
const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LITLEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LITLEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LITLEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LITLEN[i] = 8;
const FIXED_DIST = new Uint8Array(30).fill(5);

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Length-limited Huffman code lengths from symbol frequencies.
// Builds a Huffman tree, then applies the standard overflow fix when
// any length exceeds maxBits and reassigns lengths by frequency order.
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return new Uint8Array(n);
  if (syms.length === 1) {
    let dummy = -1;
    for (let i = 0; i < n; i++) if (freq[i] === 0) { dummy = i; break; }
    if (dummy >= 0) {
      freq = freq.slice();
      freq[dummy] = 1;
      syms.push(dummy);
    } else {
      const only = new Uint8Array(n);
      only[syms[0]] = 1;
      return only;
    }
  }
  const maxNodes = n + syms.length + 2;
  const nodeFreq = new Float64Array(maxNodes);
  const nodeLeft = new Int32Array(maxNodes);
  const nodeRight = new Int32Array(maxNodes);
  const depth = new Int32Array(maxNodes);
  for (const s of syms) nodeFreq[s] = freq[s];
  const heap = syms.slice();
  const heapLess = (a, b) => nodeFreq[a] < nodeFreq[b] || (nodeFreq[a] === nodeFreq[b] && a < b);
  const siftDown = (p) => {
    for (;;) {
      const l = p * 2 + 1;
      const r = l + 1;
      let m = p;
      if (l < heap.length && heapLess(heap[l], heap[m])) m = l;
      if (r < heap.length && heapLess(heap[r], heap[m])) m = r;
      if (m === p) break;
      const t = heap[p];
      heap[p] = heap[m];
      heap[m] = t;
      p = m;
    }
  };
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) siftDown(i);
  const heapPop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      siftDown(0);
    }
    return top;
  };
  const heapPush = (v) => {
    heap.push(v);
    let p = heap.length - 1;
    while (p > 0) {
      const par = (p - 1) >> 1;
      if (!heapLess(heap[p], heap[par])) break;
      const t = heap[p];
      heap[p] = heap[par];
      heap[par] = t;
      p = par;
    }
  };
  let next = n;
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    nodeLeft[next] = a;
    nodeRight[next] = b;
    nodeFreq[next] = nodeFreq[a] + nodeFreq[b];
    heapPush(next);
    next++;
  }
  const root = heap[0];
  const stack = [root];
  depth[root] = 0;
  const lens = new Uint8Array(n);
  while (stack.length > 0) {
    const v = stack.pop();
    if (v < n) {
      lens[v] = depth[v];
      continue;
    }
    depth[nodeLeft[v]] = depth[v] + 1;
    depth[nodeRight[v]] = depth[v] + 1;
    stack.push(nodeLeft[v], nodeRight[v]);
  }
  let maxLen = 0;
  for (const s of syms) if (lens[s] > maxLen) maxLen = lens[s];
  if (maxLen > maxBits) {
    const blCount = new Int32Array(maxBits + 1);
    let overflow = 0;
    for (const s of syms) {
      if (lens[s] > maxBits) {
        overflow++;
        blCount[maxBits]++;
      } else blCount[lens[s]]++;
    }
    while (overflow > 0) {
      let m = maxBits - 1;
      while (blCount[m] === 0) m--;
      blCount[m]--;
      blCount[m + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    }
    const order = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    let k = 0;
    for (let len = 1; len <= maxBits; len++) {
      for (let j = 0; j < blCount[len]; j++) lens[order[k++]] = len;
    }
    for (; k < order.length; k++) lens[order[k]] = 0;
  }
  return lens;
}

function canonicalCodes(lens) {
  const n = lens.length;
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lens[i] > maxLen) maxLen = lens[i];
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lens[i] > 0) blCount[lens[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const len = lens[i];
    if (len > 0) codes[i] = nextCode[len]++;
  }
  return { codes, maxLen };
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

class BitWriter {
  constructor(capacity) {
    this.out = new Uint8Array(capacity + 64);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  write(code, len) {
    this.bitBuf |= (code << this.bitCnt) >>> 0;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  align() {
    if (this.bitCnt > 0) {
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes() {
    return this.out.subarray(0, this.pos);
  }
}

// Hash-chain LZ77 matcher: 3-byte hash, 32 KiB window.
const HASH_SIZE = 32768;
const HASH_MASK = 32767;
const MATCH_CHAIN = 4096;

function hash3(data, i) {
  return Math.imul((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2], 2654435761) >>> 17 & HASH_MASK;
}

class Matcher {
  constructor(data) {
    this.data = data;
    this.n = data.length;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(data.length);
  }
  insert(pos) {
    const h = hash3(this.data, pos);
    this.prev[pos] = this.head[h];
    this.head[h] = pos;
  }
  find(pos) {
    const data = this.data;
    const n = this.n;
    const maxLen = Math.min(258, n - pos);
    if (maxLen < 3) return [0, 0];
    const h = hash3(data, pos);
    let cur = this.head[h];
    const limit = pos > 32768 ? pos - 32768 : 0;
    let bestLen = 0;
    let bestDist = 0;
    let chain = 0;
    while (cur >= limit && chain < MATCH_CHAIN) {
      if (bestLen === 0 || (data[cur + bestLen] === data[pos + bestLen] && data[cur] === data[pos])) {
        let len = 0;
        while (len < maxLen && data[pos + len] === data[cur + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = pos - cur;
          if (len === maxLen) break;
        }
      }
      cur = this.prev[cur];
      chain++;
    }
    return [bestLen, bestDist];
  }
}

// Token stream: tok < 256 is a literal byte, tok = 256 + length is a
// match whose distance is in dists[]; pos[] holds each token's input
// position (used to split the stream into blocks).
class TokenBuf {
  constructor() {
    this.toks = new Int32Array(65536);
    this.dists = new Int32Array(65536);
    this.pos = new Int32Array(65536);
    this.count = 0;
  }
  push(tok, dist, p) {
    if (this.count === this.toks.length) {
      const cap = this.toks.length * 2;
      const nt = new Int32Array(cap);
      nt.set(this.toks);
      this.toks = nt;
      const nd = new Int32Array(cap);
      nd.set(this.dists);
      this.dists = nd;
      const np = new Int32Array(cap);
      np.set(this.pos);
      this.pos = np;
    }
    this.toks[this.count] = tok;
    this.dists[this.count] = dist;
    this.pos[this.count] = p;
    this.count++;
  }
}

// Lazy matching parse: keep the previous position's match pending and
// emit it when the current position's match is no better; otherwise
// the pending position becomes a literal.
function parseLazy(data) {
  const n = data.length;
  const m = new Matcher(data);
  const tb = new TokenBuf();
  let prevLen = 0;
  let prevDist = 0;
  let prevPos = -1;
  let pos = 0;
  while (pos < n) {
    let len = 0;
    let dist = 0;
    if (pos + 3 <= n) {
      [len, dist] = m.find(pos);
      m.insert(pos);
    }
    if (prevLen >= 3 && len <= prevLen) {
      tb.push(256 + prevLen, prevDist, prevPos);
      for (let k = pos + 1; k < prevPos + prevLen; k++) m.insert(k);
      pos = prevPos + prevLen;
      prevLen = 0;
      prevPos = -1;
      continue;
    }
    if (prevPos >= 0) tb.push(data[prevPos], 0, prevPos);
    prevLen = len;
    prevDist = dist;
    prevPos = pos;
    pos++;
  }
  if (prevLen >= 3) tb.push(256 + prevLen, prevDist, prevPos);
  else if (prevPos >= 0) tb.push(data[prevPos], 0, prevPos);
  return tb;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// RLE-encode a code-length sequence the way a dynamic header does;
// returns the items [symbol, extra, extraBits].
function rleLengths(seq) {
  const items = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        items.push([18, take - 11, 7]);
        r -= take;
      }
      if (r >= 3) {
        items.push([17, r - 3, 3]);
        r = 0;
      }
      while (r > 0) {
        items.push([0, 0, 0]);
        r--;
      }
    } else {
      items.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        items.push([16, take - 3, 2]);
        r -= take;
      }
      while (r > 0) {
        items.push([v, 0, 0]);
        r--;
      }
    }
    i += run;
  }
  return items;
}

// Estimate one block's dynamic and fixed sizes in bits (no writing).
function estimateBlock(tb, start, end) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let t = start; t < end; t++) {
    const tok = tb.toks[t];
    if (tok < 256) litFreq[tok]++;
    else {
      litFreq[LEN_CODE[tok - 256]]++;
      distFreq[DIST_CODE[tb.dists[t]]]++;
    }
  }
  litFreq[256] = 1;
  const litLens = buildLengths(litFreq, 15);
  const distLens = buildLengths(distFreq, 15);
  let bits = 3;
  for (let t = start; t < end; t++) {
    const tok = tb.toks[t];
    if (tok < 256) bits += litLens[tok];
    else {
      const lc = LEN_CODE[tok - 256];
      bits += litLens[lc] + LEN_EXTRA[lc - 257];
      const dc = DIST_CODE[tb.dists[t]];
      bits += distLens[dc] + DIST_EXTRA[dc];
    }
  }
  bits += litLens[256];
  let hlit = 286;
  let hdist = 30;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const seq = new Uint8Array(hlit + hdist);
  for (let i = 0; i < hlit; i++) seq[i] = litLens[i];
  for (let i = 0; i < hdist; i++) seq[hlit + i] = distLens[i];
  const items = rleLengths(seq);
  const clFreq = new Int32Array(19);
  for (const [s] of items) clFreq[s]++;
  const clLens = buildLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 5 + 5 + 4 + hclen * 3;
  for (const [s, , ebits] of items) headerBits += clLens[s] + ebits;
  bits += headerBits;
  let fixedBits = 3;
  for (let t = start; t < end; t++) {
    const tok = tb.toks[t];
    if (tok < 256) fixedBits += FIXED_LITLEN[tok];
    else {
      const lc = LEN_CODE[tok - 256];
      fixedBits += FIXED_LITLEN[lc] + LEN_EXTRA[lc - 257];
      const dc = DIST_CODE[tb.dists[t]];
      fixedBits += FIXED_DIST[dc] + DIST_EXTRA[dc];
    }
  }
  fixedBits += FIXED_LITLEN[256];
  return { litLens, distLens, dynamicBits: bits, fixedBits };
}

function encodeBlockDynamic(bw, tb, start, end, litLens, distLens, litCodes, distCodes, isLast) {
  bw.write(isLast ? 1 : 0, 1);
  let hlit = 286;
  let hdist = 30;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const seq = new Uint8Array(hlit + hdist);
  for (let i = 0; i < hlit; i++) seq[i] = litLens[i];
  for (let i = 0; i < hdist; i++) seq[hlit + i] = distLens[i];
  const items = rleLengths(seq);
  const clFreq = new Int32Array(19);
  for (const [s] of items) clFreq[s]++;
  const clLens = buildLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.write(2, 2);
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  const { codes: clCodes } = canonicalCodes(clLens);
  for (let k = 0; k < hclen; k++) bw.write(clLens[CL_ORDER[k]], 3);
  for (const [s, extra, ebits] of items) {
    bw.write(reverseBits(clCodes[s], clLens[s]), clLens[s]);
    if (ebits > 0) bw.write(extra, ebits);
  }
  for (let t = start; t < end; t++) {
    const tok = tb.toks[t];
    if (tok < 256) {
      bw.write(reverseBits(litCodes[tok], litLens[tok]), litLens[tok]);
    } else {
      const len = tok - 256;
      const lc = LEN_CODE[len];
      bw.write(reverseBits(litCodes[lc], litLens[lc]), litLens[lc]);
      const eb = LEN_EXTRA[lc - 257];
      if (eb > 0) bw.write(len - LEN_BASE[lc - 257], eb);
      const d = tb.dists[t];
      const dc = DIST_CODE[d];
      bw.write(reverseBits(distCodes[dc], distLens[dc]), distLens[dc]);
      const deb = DIST_EXTRA[dc];
      if (deb > 0) bw.write(d - DIST_BASE[dc], deb);
    }
  }
  bw.write(reverseBits(litCodes[256], litLens[256]), litLens[256]);
}

function encodeBlockFixed(bw, tb, start, end, isLast) {
  const { codes: litCodes } = canonicalCodes(FIXED_LITLEN);
  const { codes: distCodes } = canonicalCodes(FIXED_DIST);
  bw.write(isLast ? 1 : 0, 1);
  bw.write(1, 2);
  for (let t = start; t < end; t++) {
    const tok = tb.toks[t];
    if (tok < 256) {
      bw.write(reverseBits(litCodes[tok], FIXED_LITLEN[tok]), FIXED_LITLEN[tok]);
    } else {
      const len = tok - 256;
      const lc = LEN_CODE[len];
      bw.write(reverseBits(litCodes[lc], FIXED_LITLEN[lc]), FIXED_LITLEN[lc]);
      const eb = LEN_EXTRA[lc - 257];
      if (eb > 0) bw.write(len - LEN_BASE[lc - 257], eb);
      const d = tb.dists[t];
      const dc = DIST_CODE[d];
      bw.write(reverseBits(distCodes[dc], FIXED_DIST[dc]), FIXED_DIST[dc]);
      const deb = DIST_EXTRA[dc];
      if (deb > 0) bw.write(d - DIST_BASE[dc], deb);
    }
  }
  bw.write(reverseBits(litCodes[256], FIXED_LITLEN[256]), FIXED_LITLEN[256]);
}

// The custom zlib stream of `data`: lazy LZ77 parse, 256 KiB blocks,
// dynamic Huffman when it beats fixed. Returns a Uint8Array.
function customDeflate(data) {
  const n = data.length;
  const tb = parseLazy(data);
  const BLOCK_BYTES = 262144;
  const blocks = [];
  let start = 0;
  let nextBoundary = BLOCK_BYTES;
  for (let t = 0; t < tb.count; t++) {
    const p = tb.pos[t];
    if (p >= nextBoundary && t > start) {
      blocks.push([start, t]);
      start = t;
      nextBoundary += BLOCK_BYTES;
      while (nextBoundary <= p) nextBoundary += BLOCK_BYTES;
    }
  }
  blocks.push([start, tb.count]);
  const bw = new BitWriter(n + 1024);
  for (let b = 0; b < blocks.length; b++) {
    const [s, e] = blocks[b];
    const isLast = b === blocks.length - 1;
    if (s === e) {
      encodeBlockFixed(bw, tb, s, e, isLast);
      continue;
    }
    const est = estimateBlock(tb, s, e);
    if (est.dynamicBits < est.fixedBits) {
      const { codes: litCodes } = canonicalCodes(est.litLens);
      const { codes: distCodes } = canonicalCodes(est.distLens);
      encodeBlockDynamic(bw, tb, s, e, est.litLens, est.distLens, litCodes, distCodes, isLast);
    } else {
      encodeBlockFixed(bw, tb, s, e, isLast);
    }
  }
  bw.align();
  const body = bw.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(data);
  out[2 + body.length] = (ad >>> 24) & 0xff;
  out[2 + body.length + 1] = (ad >>> 16) & 0xff;
  out[2 + body.length + 2] = (ad >>> 8) & 0xff;
  out[2 + body.length + 3] = ad & 0xff;
  return out;
}

// ---------- Per-image compression ----------
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function compressImage(rgba, width, height) {
  const forms = formsOf(rgba);
  // Screen every form x cheap filter choice with zlib level 6.
  const candidates = [];
  for (const form of forms) {
    const all = filterAll(form.samples, width, height, form.bpp, form.filters);
    for (const choice of form.filters) {
      const data = all[choice];
      const zlib = deflateSync(data, SCREEN);
      candidates.push({ form, data, bytes: zlib.length + chunkOverhead(form) });
    }
  }
  candidates.sort((a, b) => a.bytes - b.bytes);
  // Brute-force filter choice on the best-screened form only.
  const bestForm = candidates[0].form;
  const bruteData = filterBrute(bestForm.samples, width, height, bestForm.bpp);
  const bruteZlib = deflateSync(bruteData, SCREEN);
  const bruteBytes = bruteZlib.length + chunkOverhead(bestForm);
  if (bruteBytes < candidates[0].bytes) {
    candidates.unshift({ form: bestForm, data: bruteData, bytes: bruteBytes });
  }
  // Re-encode the three smallest candidates at level 9, both strategies.
  const tried = new Set();
  const finalists = [];
  let triedCount = 0;
  for (const cand of candidates) {
    if (tried.has(cand.data)) continue;
    tried.add(cand.data);
    triedCount++;
    if (triedCount > 3) break;
    let bestZlib = null;
    let bestTotal = Infinity;
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      const zlib = deflateSync(cand.data, { level: 9, memLevel: 8, strategy });
      const total = zlib.length + chunkOverhead(cand.form);
      if (total < bestTotal) {
        bestTotal = total;
        bestZlib = zlib;
      }
    }
    finalists.push({ form: cand.form, data: cand.data, zlib: bestZlib, total: bestTotal });
  }
  finalists.sort((a, b) => a.total - b.total);
  let best = finalists[0];
  // Custom DEFLATE on the best candidate; keep it when smaller.
  const custom = customDeflate(best.data);
  const customTotal = custom.length + chunkOverhead(best.form);
  if (customTotal < best.total) {
    best = { form: best.form, data: best.data, zlib: custom, total: customTotal };
  }
  return buildPng(width, height, best.form.colourType, best.form.plte, best.form.trns, best.zlib);
}

// ---------- Main ----------
for (const entry of readdirSync(INPUT_DIR, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
  if (!entry.isDirectory()) continue;
  const id = entry.name;
  const bytes = new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const { width, height, rgba } = decodePng(bytes);
  const png = compressImage(rgba, width, height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
