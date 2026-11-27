// png-squeeze-01 entry: lossless PNG re-encoder.
// Decodes each screenshot, picks the smallest lossless form (palette / grey /
// grey+alpha / RGB / RGBA, with a tRNS key where one exists), chooses a PNG
// filter per scanline (fixed / minimum-sum / distinct-pairs / deflate-brute),
// and writes the smallest zlib level-9 stream it finds. Standard library only,
// fully deterministic: no clock, no randomness, no environment reads.
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { join } from 'node:path';

const INPUT = process.argv[2] ?? process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.argv[3] ?? process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const DEBUG = process.env.MAKEFUN_DEBUG === '1';
const dbg = (...a) => { if (DEBUG) console.error(...a); };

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
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- decode
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType) || header.interlace !== 0) {
        throw new Error('unsupported IHDR');
      }
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`chunk ${type}`);
  }
  if (!ended || idat.length === 0) throw new Error('no IEND/IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflate length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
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
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analyse
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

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

// ---------------------------------------------------------------- palette
const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];

// Greedy nearest-neighbour order over the opaque colours (weighted RGB
// distance, deterministic ties by word), transparent entries first by alpha.
function nnOrder(colours) {
  const trans = colours.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || x.word - y.word);
  const rest = colours.filter((c) => c.rgba[3] === 255).sort((x, y) => y.count - x.count || x.word - y.word);
  const out = [...trans];
  const remaining = [...rest];
  let cur = null;
  while (remaining.length > 0) {
    if (cur === null) {
      cur = remaining.shift();
      out.push(cur);
      continue;
    }
    let bestI = 0;
    let bestD = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const c = remaining[i];
      const dr = c.rgba[0] - cur.rgba[0];
      const dg = c.rgba[1] - cur.rgba[1];
      const db = c.rgba[2] - cur.rgba[2];
      const d = 299 * dr * dr + 587 * dg * dg + 114 * db * db;
      if (d < bestD || (d === bestD && c.word < remaining[bestI].word)) {
        bestD = d;
        bestI = i;
      }
    }
    cur = remaining.splice(bestI, 1)[0];
    out.push(cur);
  }
  // 2-opt refinement: swap any adjacent-in-order pair whose reversal shortens
  // the tour (deterministic, bounded passes).
  const dist = (a, b) => {
    const dr = a.rgba[0] - b.rgba[0];
    const dg = a.rgba[1] - b.rgba[1];
    const db = a.rgba[2] - b.rgba[2];
    return 299 * dr * dr + 587 * dg * dg + 114 * db * db;
  };
  const opaque = out.filter((c) => c.rgba[3] === 255);
  const head = out.filter((c) => c.rgba[3] !== 255);
  for (let pass = 0; pass < 4; pass++) {
    let improved = false;
    for (let i = 0; i + 1 < opaque.length; i++) {
      for (let j = i + 1; j < opaque.length; j++) {
        const a = opaque[i - 1] ?? null;
        const b = opaque[i];
        const c = opaque[j];
        const d = opaque[j + 1] ?? null;
        // Reversal keeps the segment's internal edges; only the two boundary
        // edges change, so compare those alone.
        const before = (a ? dist(a, b) : 0) + (d ? dist(c, d) : 0);
        const after = (a ? dist(a, c) : 0) + (d ? dist(b, d) : 0);
        if (after < before) {
          // Reverse the segment [i, j].
          for (let x = i, y = j; x < y; x++, y--) {
            const tmp = opaque[x];
            opaque[x] = opaque[y];
            opaque[y] = tmp;
          }
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
  return [...head, ...opaque];
}

function paletteForm(rgba, colours, order) {
  let entries;
  if (order === 'count') {
    entries = [...colours].sort((x, y) => {
      const ta = x.rgba[3] === 255 ? 1 : 0;
      const tb = y.rgba[3] === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
      return y.count - x.count || x.word - y.word;
    });
  } else if (order === 'luminance') {
    entries = [...colours].sort((x, y) => {
      const ta = x.rgba[3] === 255 ? 1 : 0;
      const tb = y.rgba[3] === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
      return lum(x) - lum(y) || x.word - y.word;
    });
  } else {
    entries = nnOrder(colours);
  }
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, order };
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

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'nn']) {
      forms.push({ ...paletteForm(rgba, colours, order), filters: order === 'count' ? [0, 'minsum'] : [0, 'minsum', 'brute'] });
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, order: null, filters: [0, 1, 2, 4, 'minsum', 'brute'] });
  return forms;
}

// ---------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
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

const BRUTE_CONTEXT = 32768;

function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'entropy') {
        // Shannon entropy of the filtered row's byte histogram, in bits.
        const hist = new Uint32Array(256);
        const row = trial[t];
        for (let i = 0; i < row.length; i++) hist[row[i]]++;
        let e = 0;
        for (let v = 0; v < 256; v++) {
          const h = hist[v];
          if (h) e -= h * Math.log2(h / row.length);
        }
        cost = e;
      } else if (choice === 'pairs') {
        let n = 0;
        const row = trial[t];
        const st = ++stamp;
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== st) {
            seen[pair] = st;
            n++;
          }
        }
        cost = n;
      } else {
        // brute: the deflate length of this row after the 32 KiB before it.
        const rowWithByte = new Uint8Array(stride + 1);
        rowWithByte[0] = t;
        rowWithByte.set(trial[t], 1);
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        cost = deflateSync(rowWithByte, before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- optimal-parse deflate
// A small optimal-parse LZ77 + dynamic-Huffman deflate (zopfli-style, one
// pass). It beats zlib's greedy parse on these screenshots by pricing every
// literal with the data's own byte-frequency Huffman lengths and choosing
// each literal/match by bit cost. Deterministic: fixed work, no clock.
// Returns the zlib stream, or null when it cannot beat a plain parse (the
// caller falls back to zlib) or when its own self-check fails.
const LEN_TAB = [];
const DIST_TAB = [];
{
  const lb = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const le = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  for (let s = 0; s < 29; s++) {
    const next = s === 28 ? 259 : lb[s + 1];
    for (let l = lb[s]; l < next; l++) LEN_TAB[l] = [257 + s, le[s], lb[s]];
  }
  const db = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  const de = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  for (let s = 0; s < 30; s++) {
    const next = s === 29 ? 32769 : db[s + 1];
    for (let d = db[s]; d < next; d++) DIST_TAB[d] = [s, de[s], db[s]];
  }
}
// Lengths at which the length code changes (plus 258): the only lengths a
// DP transition needs to consider.
const LEN_BOUNDARIES = [];
{
  let last = -1;
  for (let l = 3; l <= 258; l++) {
    const key = LEN_TAB[l][0] * 16 + LEN_TAB[l][1];
    if (key !== last) {
      LEN_BOUNDARIES.push(l);
      last = key;
    }
  }
  LEN_BOUNDARIES.push(258);
}

const fixedLitLen = (s) => (s <= 143 ? 8 : s <= 255 ? 9 : s <= 279 ? 7 : 8);

// Plain Huffman code lengths for `freq`, capped at maxLen by scaling the
// frequencies down and rebuilding (always a valid prefix code).
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  if (syms.length === 0) return lens;
  if (syms.length === 1) {
    lens[syms[0]] = 1;
    return lens;
  }
  let f = Uint32Array.from(freq);
  for (;;) {
    const pq = syms.map((s) => ({ s, f: f[s] }));
    while (pq.length > 1) {
      pq.sort((a, b) => a.f - b.f);
      const a = pq.shift();
      const b = pq.shift();
      pq.push({ f: a.f + b.f, left: a, right: b });
    }
    const walk = (node, d) => {
      if (node.s !== undefined) {
        lens[node.s] = d;
        return;
      }
      walk(node.left, d + 1);
      walk(node.right, d + 1);
    };
    walk(pq[0], 0);
    let maxD = 0;
    for (const s of syms) if (lens[s] > maxD) maxD = lens[s];
    if (maxD <= maxLen) return lens;
    const g = new Uint32Array(n);
    for (const s of syms) g[s] = Math.max(1, Math.ceil(f[s] / 2));
    f = g;
  }
}

function canonCodes(lens) {
  let maxBits = 0;
  for (const l of lens) if (l > maxBits) maxBits = l;
  const blCount = new Uint32Array(maxBits + 1);
  for (const l of lens) if (l) blCount[l]++;
  const nextCode = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(lens.length);
  for (let s = 0; s < lens.length; s++) {
    if (lens[s]) codes[s] = nextCode[lens[s]]++;
  }
  return codes;
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(val, n) {
    this.acc |= (val & ((1 << n) - 1)) << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeRev(code, n) {
    for (let i = n - 1; i >= 0; i--) this.write((code >> i) & 1, 1);
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function optimalParse(data, litCost, lenSymCost, distSymCost) {
  const N = data.length;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const [sym, extra] = LEN_TAB[l];
    lenCost[l] = lenSymCost[sym] + extra;
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = distSymCost[DIST_TAB[d][0]] + DIST_TAB[d][1];
  const HASH_BITS = 15;
  const HASH_SIZE = 1 << HASH_BITS;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(N).fill(-1);
  const hashAt = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) * 2654435761) >>> (32 - HASH_BITS);
  const MAX_CHAIN = 64;
  const MAX_DIST = 32768;
  const cost = new Float64Array(N + 1).fill(Infinity);
  const chLen = new Int32Array(N + 1);
  const chDist = new Int32Array(N + 1);
  cost[0] = 0;
  const candDists = new Int32Array(3);
  const candLens = new Int32Array(3);
  for (let i = 0; i < N; i++) {
    const ci = cost[i];
    if (!Number.isFinite(ci)) continue;
    const lc = ci + litCost[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      chLen[i + 1] = 0;
    }
    if (i + 3 > N) continue;
    const h = hashAt(i);
    let cur = head[h];
    let nc = 0;
    candDists.fill(0);
    candLens.fill(0);
    let bestLen = 0;
    let tried = 0;
    const maxLen = Math.min(258, N - i);
    while (cur !== -1 && tried < MAX_CHAIN) {
      tried++;
      const dist = i - cur;
      if (dist > MAX_DIST) break;
      let l = 0;
      while (l < maxLen && data[cur + l] === data[i + l]) l++;
      if (l >= 3) {
        // Keep the 3 longest distinct-distance matches.
        let slot = -1;
        for (let k = 0; k < nc; k++) if (candDists[k] === dist) { slot = k; break; }
        if (slot === -1) {
          if (nc < 3) slot = nc++;
          else {
            let worst = 0;
            for (let k = 1; k < nc; k++) if (candLens[k] < candLens[worst]) worst = k;
            if (l > candLens[worst]) slot = worst;
          }
        }
        if (slot !== -1 && l > candLens[slot]) {
          candDists[slot] = dist;
          candLens[slot] = l;
        }
        if (l > bestLen) bestLen = l;
        if (l >= maxLen || bestLen >= 64) break;
      }
      cur = prev[cur];
    }
    prev[i] = head[h];
    head[h] = i;
    for (let k = 0; k < nc; k++) {
      const dist = candDists[k];
      const ml = candLens[k];
      const dc = distCost[dist];
      for (let bi = 0; bi < LEN_BOUNDARIES.length; bi++) {
        const l = LEN_BOUNDARIES[bi];
        if (l > ml) break;
        const c = ci + lenCost[l] + dc;
        if (c < cost[i + l]) {
          cost[i + l] = c;
          chLen[i + l] = l;
          chDist[i + l] = dist;
        }
      }
      if (ml > 3 && LEN_BOUNDARIES.indexOf(ml) === -1) {
        const c = ci + lenCost[ml] + dc;
        if (c < cost[i + ml]) {
          cost[i + ml] = c;
          chLen[i + ml] = ml;
          chDist[i + ml] = dist;
        }
      }
    }
  }
  const ops = [];
  let i = N;
  while (i > 0) {
    const l = chLen[i];
    if (l === 0) {
      ops.push(0);
      i -= 1;
    } else {
      ops.push(l * 32768 + chDist[i]);
      i -= l;
    }
  }
  ops.reverse();
  return ops;
}

// The zlib stream for a parse (ops: 0 = literal data[p], else len*32768+dist),
// with a dynamic Huffman block. Returns {stream, litLens, distLens}, or null
// when the parse fails its own replay self-check.
function optimalEmit(data, ops) {
  const N = data.length;
  {
    let p = 0;
    for (let oi = 0; oi < ops.length; oi++) {
      const op = ops[oi];
      if (op === 0) {
        p++;
        continue;
      }
      const len = Math.floor(op / 32768);
      const dist = op % 32768;
      for (let k = 0; k < len; k++) {
        if (data[p + k] !== data[p - dist + k]) return null;
      }
      p += len;
    }
    if (p !== N) return null;
  }
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  {
    let p = 0;
    for (let oi = 0; oi < ops.length; oi++) {
      const op = ops[oi];
      if (op === 0) {
        litFreq[data[p]]++;
        p++;
      } else {
        const len = Math.floor(op / 32768);
        const dist = op % 32768;
        litFreq[LEN_TAB[len][0]]++;
        distFreq[DIST_TAB[dist][0]]++;
        p += len;
      }
    }
  }
  litFreq[256]++;
  const litLens = huffmanLengths(litFreq, 15);
  const distLens = huffmanLengths(distFreq, 15);
  const bw = new BitWriter();
  bw.write(1, 1); // BFINAL
  bw.write(2, 2); // BTYPE=10 dynamic
  let hlit = 286;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(litLens.subarray(0, hlit), 0);
  allLens.set(distLens.subarray(0, hdist), hlit);
  const seq = [];
  for (let i = 0; i < allLens.length;) {
    const v = allLens[i];
    let run = 1;
    while (i + run < allLens.length && allLens[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        seq.push([18, take]);
        left -= take;
      }
      while (left >= 3) {
        const take = Math.min(left, 10);
        seq.push([17, take]);
        left -= take;
      }
      while (left > 0) {
        seq.push([0, 1]);
        left--;
      }
    } else {
      seq.push([v, 1]);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        seq.push([16, take]);
        left -= take;
      }
      while (left > 0) {
        seq.push([v, 1]);
        left--;
      }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLens = huffmanLengths(clFreq, 7);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLens[ORDER[hclen - 1]] === 0) hclen--;
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.write(clLens[ORDER[k]], 3);
  const clC = canonCodes(clLens);
  for (const [s, rep] of seq) {
    bw.writeRev(clC[s], clLens[s]);
    if (s === 16) bw.write(rep - 3, 2);
    else if (s === 17) bw.write(rep - 3, 3);
    else if (s === 18) bw.write(rep - 11, 7);
  }
  const litC = canonCodes(litLens);
  const distC = canonCodes(distLens);
  {
    let p = 0;
    for (let oi = 0; oi < ops.length; oi++) {
      const op = ops[oi];
      if (op === 0) {
        bw.writeRev(litC[data[p]], litLens[data[p]]);
        p++;
      } else {
        const len = Math.floor(op / 32768);
        const dist = op % 32768;
        const [sym, extra, base] = LEN_TAB[len];
        bw.writeRev(litC[sym], litLens[sym]);
        if (extra) bw.write(len - base, extra);
        const [dsym, dextra, dbase] = DIST_TAB[dist];
        bw.writeRev(distC[dsym], distLens[dsym]);
        if (dextra) bw.write(dist - dbase, dextra);
        p += len;
      }
    }
  }
  bw.writeRev(litC[256], litLens[256]);
  const payload = bw.finish();
  const out = new Uint8Array(2 + payload.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(payload, 2);
  new DataView(out.buffer).setUint32(2 + payload.length, adler32(data));
  return { stream: out, litLens, distLens };
}

// Optimal-parse deflate of `data`, or null when it does not beat
// `beatBytes` (the best zlib stream's length). One parse priced by the
// data's byte-frequency Huffman lengths; a second parse priced by the first
// parse's own Huffman lengths when the first already beats zlib by >= 2%.
function optimalDeflate(data, beatBytes) {
  const N = data.length;
  if (N < 4096) return null;
  const byteFreq = new Uint32Array(256);
  for (let i = 0; i < N; i++) byteFreq[data[i]]++;
  const byteLens = huffmanLengths(byteFreq, 15);
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = byteLens[b] || 8;
  const lenCost = new Float64Array(286);
  const distCost = new Float64Array(30);
  for (let s = 0; s < 286; s++) lenCost[s] = fixedLitLen(s);
  for (let s = 0; s < 30; s++) distCost[s] = 5;
  const ops1 = optimalParse(data, litCost, lenCost, distCost);
  const em1 = optimalEmit(data, ops1);
  if (em1 === null || em1.stream.length >= beatBytes) return null;
  let best = em1.stream;
  if (best.length < beatBytes * 0.98) {
    const litCost2 = new Float64Array(256);
    for (let b = 0; b < 256; b++) litCost2[b] = em1.litLens[b] || 8;
    const lenCost2 = new Float64Array(286);
    for (let s = 0; s < 286; s++) lenCost2[s] = em1.litLens[s] || 8;
    const distCost2 = new Float64Array(30);
    for (let s = 0; s < 30; s++) distCost2[s] = em1.distLens[s] || 5;
    const ops2 = optimalParse(data, litCost2, lenCost2, distCost2);
    const em2 = optimalEmit(data, ops2);
    if (em2 !== null && em2.stream.length < best.length) best = em2.stream;
  }
  return best;
}

// ---------------------------------------------------------------- encode
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_OPTS = [
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
];

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function encode(rgba, width, height) {
  // Screen every (form, filter) at level 6, keep the best two candidates.
  const cands = [];
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      cands.push({ form, data, bytes, choice });
    }
  }
  cands.sort((a, b) => a.bytes - b.bytes);
  if (DEBUG) {
    for (const c of cands.slice(0, 4)) console.error(`    cand ct=${c.form.colourType} order=${c.form.order} filter=${String(c.choice)} l6=${c.bytes}`);
  }
  const top = cands.slice(0, 2);
  let best = null;
  for (const cand of top) {
    for (const opts of FINAL_OPTS) {
      const z = deflateSync(cand.data, opts);
      const bytes = z.length + chunkBytes(cand.form);
      if (best === null || bytes < best.bytes) best = { form: cand.form, zlib: z, bytes, choice: cand.choice, how: 'zlib' };
    }
  }
  // Optimal-parse deflate on the best candidate, but only when the data was
  // actually filtered (filter 0 leaves raw samples, where zlib's own parse
  // wins); keep it when smaller.
  if (top[0].choice !== 0) {
    const opt = optimalDeflate(top[0].data, best.zlib.length);
    if (opt !== null) {
      const bytes = opt.length + chunkBytes(top[0].form);
      dbg(`    optimal: ${opt.length} vs zlib best ${best.zlib.length}`);
      if (bytes < best.bytes) best = { form: top[0].form, zlib: opt, bytes, choice: top[0].choice, how: 'optimal' };
    }
  }
  dbg(`  ct=${best.form.colourType} order=${best.form.order} filter=${String(best.choice)} ${best.how} bytes=${best.bytes}`);
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', best.zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- main
for (const id of readdirSync(INPUT).sort()) {
  const dir = join(INPUT, id);
  let st;
  try { st = statSync(dir); } catch { continue; }
  if (!st.isDirectory()) continue;
  let file;
  try { file = readFileSync(join(dir, 'image.png')); } catch { continue; }
  const { width, height, rgba } = decodePng(new Uint8Array(file));
  dbg(`${id}:`);
  const out = encode(rgba, width, height);
  const od = join(OUTPUT, id);
  mkdirSync(od, { recursive: true });
  const op = join(od, 'image.png');
  writeFileSync(op, out, { mode: 0o644 });
  chmodSync(op, 0o644);
}
