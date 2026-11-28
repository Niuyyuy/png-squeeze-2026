// PNG squeeze: losslessly re-encode 1280x720 RGBA screenshots as the smallest
// PNG possible. Own code throughout: own decoder, own colour-type reduction
// (palette / grey / grey+alpha / RGB / RGBA, with a tRNS key where exact),
// own per-row filter search (minimum-sum heuristic, then a brute-force pass
// that weighs each of the five filters by actually deflating the row), and
// Node zlib at level 9 under several strategies, keeping the smallest.
// Deterministic: fixed work only, no clock, no randomness, no environment.
//
// Usage (harness): node main.ts, reading /input/<id>/image.png and writing
// /output/<id>/image.png. Env overrides MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR
// exist only for local grading on the kit's practice set.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, createDeflate, constants as zlibConsts } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;

// ---- CRC-32 (PNG's, ISO 3309 polynomial, built once at load) ----

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, from, to) {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- PNG chunk assembly ----

const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function assemblePng(chunks) {
  let total = PNG_SIG.length;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  out.set(PNG_SIG, 0);
  let at = PNG_SIG.length;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function ihdrChunk(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = colourType;
  data[10] = 0; // compression
  data[11] = 0; // filter method
  data[12] = 0; // no interlace
  return chunkBytes('IHDR', data);
}

// ---- PNG decoding (to RGBA, 8-bit, non-interlaced) ----

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Undo one row's filter in place: `dst` holds the row's samples, `up` the
// row above (or null), `src` the filtered bytes just read.
function unfilterRow(kind, dst, up, src, bpp) {
  const n = dst.length;
  if (kind === 0) {
    dst.set(src);
  } else if (kind === 1) {
    for (let i = 0; i < n; i++) dst[i] = src[i] + (i >= bpp ? dst[i - bpp] : 0);
  } else if (kind === 2) {
    for (let i = 0; i < n; i++) dst[i] = src[i] + (up === null ? 0 : up[i]);
  } else if (kind === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? dst[i - bpp] : 0;
      const above = up === null ? 0 : up[i];
      dst[i] = src[i] + ((left + above) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? dst[i - bpp] : 0;
      const b = up === null ? 0 : up[i];
      const c = up !== null && i >= bpp ? up[i - bpp] : 0;
      dst[i] = src[i] + paethPredict(a, b, c);
    }
  }
}

function decodePng(bytes) {
  if (bytes.length < 8 || !PNG_SIG.every((b, i) => bytes[i] === b)) {
    throw new Error('not a PNG (bad signature)');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let seenIend = false;
  while (at < bytes.length) {
    if (seenIend) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk header');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(type + ' chunk fails CRC');
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (len !== 13) throw new Error('bad IHDR length');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      colourType = data[9];
      if (!Object.hasOwn(CHANNELS, colourType)) throw new Error('unsupported colour type ' + colourType);
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('unsupported compression/filter/interlace');
    } else if (type === 'PLTE') {
      if (colourType !== 3 || len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE');
      palette = data;
    } else if (type === 'tRNS') {
      if (colourType === 3) {
        if (palette === null || len > palette.length / 3) throw new Error('bad tRNS for palette');
      } else if (colourType === 0) {
        if (len !== 2) throw new Error('bad tRNS for grey');
      } else if (colourType === 2) {
        if (len !== 6) throw new Error('bad tRNS for RGB');
      } else {
        throw new Error('tRNS with colour type ' + colourType);
      }
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('non-empty IEND');
      seenIend = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!seenIend) throw new Error('no IEND');
  if (idatParts.length === 0) throw new Error('no IDAT');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error('IDAT inflates to ' + raw.length + ', expected ' + expected);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('row ' + y + ' has filter ' + ft);
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const up = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    unfilterRow(ft, row, up, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), bpp);
  }
  // Expand the samples to RGBA.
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
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---- Image analysis ----

// One pass over the pixels: is every pixel grey, is every pixel opaque,
// and the distinct colours (up to 257 — one past the palette limit, so the
// caller knows when a palette is impossible). Colours are keyed by their
// four bytes packed into one number.
function analyseImage(rgba) {
  const n = rgba.length >>> 2;
  let grey = true;
  let opaque = true;
  const counts = new Map();
  let tooMany = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (r !== g || r !== b) grey = false;
    if (a !== 255) opaque = false;
    if (!tooMany) {
      const key = ((r * 256 + g) * 256 + b) * 256 + a;
      const prev = counts.get(key);
      if (prev === undefined) {
        if (counts.size === 256) tooMany = true;
        else counts.set(key, 1);
      } else counts.set(key, prev + 1);
    }
  }
  const colours = tooMany
    ? null
    : [...counts.entries()].map(([key, count]) => ({
        r: (key >>> 24) & 0xff,
        g: (key >>> 16) & 0xff,
        b: (key >>> 8) & 0xff,
        a: key & 0xff,
        count,
      }));
  return { grey, opaque, colours };
}

// The one fully-transparent value the image may name with a tRNS key
// instead of carrying an alpha channel: every non-opaque pixel is exactly
// that value at alpha 0, and no opaque pixel shares the value. Returns the
// value (grey sample, or 0xRRGGBB) or null.
function transparentKeyOf(rgba, grey) {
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

// ---- Colour-type reduction: candidate forms ----

// A form: { colourType, bpp, samples, plte, trns }. `samples` is the image
// re-expressed in that colour type; `plte`/`trns` are the chunk payloads
// (or null). Every form decodes back to the exact same RGBA.
function paletteForm(rgba, colours, byLuminance) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty; // transparent entries first: short tRNS
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (byLuminance) return lum(x) - lum(y) || x.r - y.r || x.g - y.g || x.b - y.b;
    return y.count - x.count || x.r - y.r || x.g - y.g || x.b - y.b;
  });
  const index = new Map();
  const plte = new Uint8Array(entries.length * 3);
  let lastTransparent = -1;
  entries.forEach((c, i) => {
    index.set(((c.r * 256 + c.g) * 256 + c.b) * 256 + c.a, i);
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastTransparent = i;
  });
  const trns = lastTransparent < 0 ? null : Uint8Array.from(entries.slice(0, lastTransparent + 1), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(((rgba[d] * 256 + rgba[d + 1]) * 256 + rgba[d + 2]) * 256 + rgba[d + 3]);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelForm(rgba, colourType, trns) {
  const n = rgba.length >>> 2;
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else if (colourType === 2) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
      out[s + 3] = rgba[d + 3];
    }
  }
  return { colourType, bpp: ch, samples: out, plte: null, trns };
}

// Every exact form worth trying for this image, cheapest first guess last:
// palette forms when the colour count allows, then the channel form.
function formsOf(rgba) {
  const { grey, opaque, colours } = analyseImage(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, false)); // by count
    forms.push(paletteForm(rgba, colours, true)); // by luminance
    if (grey) {
      // A grey palette image is still grey: the channel form may win.
    } else {
      return forms;
    }
  }
  const key = opaque ? null : transparentKeyOf(rgba, grey);
  let colourType;
  let trns = null;
  if (grey) {
    colourType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  forms.push(channelForm(rgba, colourType, trns));
  return forms;
}

// Bytes a form's PLTE/tRNS chunks add to the file (12 bytes of framing each).
function extraChunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---- Row filtering ----

// Write row `cur` filtered by `type` (0 None, 1 Sub, 2 Up, 3 Average,
// 4 Paeth) into `out`, using `prev` (the row above, or null) as reference.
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

// PNG spec section 12.8's heuristic cost: sum of the filtered bytes read
// as signed values, absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter every row of `samples` by the minimum-sum heuristic.
function filterMinSum(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestType = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      const cost = signedSum(trials[t]);
      if (cost < bestCost) {
        bestCost = cost;
        bestType = t;
      }
    }
    const at = y * (stride + 1);
    raw[at] = bestType;
    raw.set(trials[bestType], at + 1);
  }
  return raw;
}

// Filter every row by the fewest-distinct-pairs heuristic: the filter whose
// row holds the fewest distinct neighbouring byte pairs wins the row.
function filterPairs(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestType = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      stamp++;
      let distinct = 0;
      const row = trials[t];
      for (let i = 1; i < row.length; i++) {
        const pair = (row[i - 1] << 8) | row[i];
        if (seen[pair] !== stamp) {
          seen[pair] = stamp;
          distinct++;
        }
      }
      if (distinct < bestCost) {
        bestCost = distinct;
        bestType = t;
      }
    }
    const at = y * (stride + 1);
    raw[at] = bestType;
    raw.set(trials[bestType], at + 1);
  }
  return raw;
}

// Filter every row by brute force: each of the five filters is actually
// deflated (level 4, with the 32 KiB written before it as dictionary) and
// the smallest stream wins the row. Fixed work per row — never the clock.
function filterBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => {
    const row = new Uint8Array(stride + 1);
    return row;
  });
  const CONTEXT = 32768;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - CONTEXT), at);
    let bestType = 0;
    let bestLen = Infinity;
    for (let t = 0; t < 5; t++) {
      trials[t][0] = t;
      filterRow(t, cur, prev, bpp, trials[t].subarray(1));
      const opts = { level: 4, memLevel: 9 };
      if (before.length > 0) opts.dictionary = before;
      const len = deflateSync(trials[t], opts).length;
      if (len < bestLen) {
        bestLen = len;
        bestType = t;
      }
    }
    raw[at] = bestType;
    raw.set(trials[bestType].subarray(1), at + 1);
  }
  return raw;
}

// Filter every row with one fixed filter type.
function filterFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// ---- Banded compression: one zlib stream, a strategy per band ----

// Compress `raw` as a single zlib stream, but in bands: before each band the
// best of four strategies is picked by actually deflating the band (with the
// 32 KiB before it as dictionary, matching the decoder's window at that
// point), then the stream is flushed at a block boundary so the next band
// starts fresh. All fixed work; the output is one ordinary zlib stream.
const BAND_STRATEGIES = [
  zlibConsts.Z_DEFAULT_STRATEGY,
  zlibConsts.Z_FILTERED,
  zlibConsts.Z_RLE,
  zlibConsts.Z_HUFFMAN_ONLY,
];

async function bandedDeflate(raw, bandSize) {
  const chunks = [];
  const deflater = createDeflate({ level: 9, memLevel: 9, strategy: zlibConsts.Z_DEFAULT_STRATEGY });
  deflater.on('data', (c) => chunks.push(c));
  const finished = new Promise((resolve, reject) => {
    deflater.on('error', reject);
    deflater.on('end', () => resolve(Buffer.concat(chunks)));
  });
  let at = 0;
  while (at < raw.length) {
    const start = at;
    const band = raw.subarray(start, Math.min(raw.length, start + bandSize));
    let bestStrategy = zlibConsts.Z_DEFAULT_STRATEGY;
    let bestLen = Infinity;
    for (const st of BAND_STRATEGIES) {
      const opts = { level: 9, memLevel: 9, strategy: st };
      if (start > 0) opts.dictionary = raw.subarray(Math.max(0, start - 32768), start);
      const len = deflateSync(band, opts).length;
      if (len < bestLen) {
        bestLen = len;
        bestStrategy = st;
      }
    }
    at += band.length;
    await new Promise((resolve, reject) => {
      deflater.params(9, bestStrategy, (err) => {
        if (err) {
          reject(err);
          return;
        }
        deflater.write(band, () => deflater.flush(zlibConsts.Z_BLOCK, () => resolve()));
      });
    });
  }
  deflater.end();
  return finished;
}

// ---- Final compression: zlib level 9 under several strategies ----

const ZLIB_TRIES = [
  { level: 9, memLevel: 9, strategy: zlibConsts.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: zlibConsts.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: zlibConsts.Z_RLE },
  { level: 9, memLevel: 8, strategy: zlibConsts.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: zlibConsts.Z_HUFFMAN_ONLY },
];

function bestDeflate(raw) {
  let best = null;
  for (const opts of ZLIB_TRIES) {
    const out = deflateSync(raw, opts);
    if (best === null || out.length < best.length) best = out;
  }
  return best;
}

// ---- One image: pick the best form, filter it, write the PNG ----

async function squeezePng(rgba, width, height) {
  const forms = formsOf(rgba);
  const level9 = { level: 9, memLevel: 9, strategy: zlibConsts.Z_DEFAULT_STRATEGY };
  // Screen forms cheaply: fixed filter 0, minimum-sum and fewest-pairs,
  // one level-9 deflate each. The screen only ranks forms; the winner's
  // filters are chosen properly below.
  let bestForm = null;
  let bestBytes = Infinity;
  for (const form of forms) {
    const extra = extraChunkBytes(form);
    for (const raw of [
      filterFixed(form.samples, width, height, form.bpp, 0),
      filterMinSum(form.samples, width, height, form.bpp),
      filterPairs(form.samples, width, height, form.bpp),
    ]) {
      const bytes = deflateSync(raw, level9).length + extra;
      if (bytes < bestBytes) {
        bestBytes = bytes;
        bestForm = form;
      }
    }
  }
  // On the winning form, try every filter choice: the five fixed filters,
  // minimum-sum, fewest-pairs and brute force. Keep the filtered data that
  // deflates smallest at level 9, then squeeze that with every strategy.
  const candidates = [0, 1, 2, 3, 4].map((t) => filterFixed(bestForm.samples, width, height, bestForm.bpp, t));
  candidates.push(filterMinSum(bestForm.samples, width, height, bestForm.bpp));
  candidates.push(filterPairs(bestForm.samples, width, height, bestForm.bpp));
  candidates.push(filterBrute(bestForm.samples, width, height, bestForm.bpp));
  let bestRaw = null;
  let bestLen = Infinity;
  for (const raw of candidates) {
    const len = deflateSync(raw, level9).length;
    if (len < bestLen) {
      bestLen = len;
      bestRaw = raw;
    }
  }
  // Squeeze the winner two ways and keep the smaller stream: whole-stream
  // level 9 under every strategy, and banded with a strategy per band.
  const streams = [bestDeflate(bestRaw)];
  for (const bandSize of [65536, 262144]) streams.push(await bandedDeflate(bestRaw, bandSize));
  let idat = streams[0];
  for (const s of streams) if (s.length < idat.length) idat = s;
  const chunks = [ihdrChunk(width, height, bestForm.colourType)];
  if (bestForm.plte !== null) chunks.push(chunkBytes('PLTE', bestForm.plte));
  if (bestForm.trns !== null) chunks.push(chunkBytes('tRNS', bestForm.trns));
  chunks.push(chunkBytes('IDAT', new Uint8Array(idat.buffer, idat.byteOffset, idat.length)));
  chunks.push(chunkBytes('IEND', new Uint8Array(0)));
  return assemblePng(chunks);
}

// ---- Driver ----

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

async function main() {
  for (const id of readdirSync(INPUT_DIR).sort()) {
    const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
    if (image.width !== WIDTH || image.height !== HEIGHT) {
      throw new Error(id + ' is ' + image.width + 'x' + image.height + ', expected ' + WIDTH + 'x' + HEIGHT);
    }
    const png = await squeezePng(image.rgba, image.width, image.height);
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
  }
}

await main();
