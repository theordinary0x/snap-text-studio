// Where a missing font has proportional figures, two strings can fit the
// same substitute very differently. Keep only measured glyph coordinates
// from clean numeric columns, outside the document and its undo history.
import { cutSignature, typingAtSource } from "./text-cuts.js?v=a598ad7aa698";

const columns = new WeakMap();
const channels = s => [1, 3, 5].map(i => parseInt(s.slice(i, i+2), 16));
const edges = ["left", "center", "right"];
const pattern = text => text.replace(/\d/g, "#");

function median(values) {
  const m = values.length >> 1;
  values.sort((a,b) => a-b);
  return (values[m] + values[values.length-m-1]) / 2;
}

export function digitSource(layer, ref, quick = false) {
  const { originalText: text, erase } = layer;
  if (!ref || ref.raw || ref.height < 11 || ref.height > 45 ||
      !/^[0-9.,:]{4,12}$/.test(text) || !/\d/.test(text) ||
      layer.angleDeg || layer.isManual || layer.confidence < 0.9 ||
      erase.effectiveMode !== "solid" || !erase.bgColor || erase.bgStd > 7) return;
  const { w, h, data, x, y, top, height } = ref;
  if (top < 1 || top + height >= h) return;
  const peaks = new Uint8Array(w);
  for (let i = 0; i < w*h; i++) peaks[i%w] = Math.max(peaks[i%w], data[i*4+3]);

  // Each sample needs a clear margin on both sides. Joined or broken
  // characters cannot be separated by column projection alone.
  const runs = [], gaps = [];
  for (let i = 0; i < w; i++) {
    if (peaks[i] < 64) continue;
    const start = i;
    while (i < w && peaks[i] >= 64) ++i;
    if (!start || i === w) return;
    const width = i - start;
    if (/\d/.test(text[runs.length]) && (width < 0.2*height || width > 1.25*height)) return;
    const prev = runs.at(-1);
    if (prev) {
      const gap = x + start - prev.x - prev.w;
      if (gap < 2 || gap > height * 0.55) return;
      gaps.push(gap);
    }
    runs.push({ x: x + start, w: width });
  }
  if (runs.length !== text.length) return;
  const left = runs[0].x, right = runs.at(-1).x + runs.at(-1).w;
  const colors = [...channels(erase.bgColor), ...channels(ref.color)];
  return {
    text, runs, gaps, left, right, center: (left + right) / 2, y: y + top, height,
    colors, stem: ref.stem, format: pattern(text),
    clearReading: quick && layer.confidence >= 0.97,
  };
}

function sameColumn(a, b) {
  return b.score >= (b.clearReading ? 0.7 : 0.82) &&
    a.format === b.format && Math.abs(b.y - a.y) >= a.height &&
    Math.abs(b.height - a.height) <= 1 && Math.abs(b.stem / a.stem - 1) <= 0.15 &&
    b.colors.every((v, i) => Math.abs(v - a.colors[i]) <= (i < 3 ? 3 : 18)) &&
    edges.some(k => Math.abs(a[k] - b[k]) <= 3);
}

export function rememberColumns(state, samples) {
  if (!state.imageEl || samples.length < 5) return;
  const rows = samples.filter(Boolean);
  for (const [layer, row] of rows) row.score = layer.style.hints?.rasterScore || 0;
  const byLayer = new Map();
  for (const [layer, row] of rows) {
    if (row.score < (row.clearReading ? 0.7 : 0.84) || row.score >= 0.96 ||
        layer.style.hints.localFace) continue;
    const seen = new Set([row.text]);
    const peers = [];
    for (const [, other] of rows) {
      if (seen.has(other.text) || !sameColumn(row, other)) continue;
      seen.add(other.text);
      peers.push(other);
    }
    if (peers.length >= 4) byLayer.set(layer.id, { row, peers, signature: cutSignature(layer) });
  }
  columns.set(state.imageEl, byLayer);
}

function chooseDigit(rows, digit, i) {
  const row = rows[0];
  if (digit === row.text[i]) return { ...row.runs[i], y: row.y };
  const options = [];
  for (const source of rows) {
    for (let j = 0; j < source.text.length; j++) {
      if (source.text[j] === digit) options.push({ source, j, w: source.runs[j].w });
    }
  }
  // A single weak OCR label must never introduce the wrong digit.
  if (!options.some(o => o.source === row || o.source.score >= 0.9 ||
        o.source.clearReading) &&
      new Set(options.map(o => o.source)).size < 2) return;
  const typical = median(options.map(o => o.w));
  const cost = ({ source, j, w }) => 3 * Math.abs(source.height - row.height) +
    Math.abs(w - typical) + (i === j ? 0 : 1.4) + Math.abs(source.stem - row.stem);
  const best = options.sort((a,b) => cost(a) - cost(b))[0];
  return { ...best.source.runs[best.j], y: best.source.y };
}

function spacing(rows, pair, i, adjacentWidth) {
  const row = rows[0];
  if (pair === row.text.slice(i-1, i+1)) return row.gaps[i-1];
  const exact = [], beside = [], other = [];
  for (const p of rows) {
    for (let j = 1; j < p.text.length; j++) {
      const side = p.text.slice(j-1, j+1);
      if (side === pair) {
        // Preserve the distance between glyph centers. Integer crops of
        // the same digit can differ by one pixel at a fractional origin.
        const widths = p.runs[j-1].w + p.runs[j].w;
        exact.push(p.gaps[j-1] + (widths - adjacentWidth) / 2);
      }
      if (j !== i) continue;
      if (side[0] === pair[0] || side[1] === pair[1]) beside.push(p.gaps[i-1]);
      other.push(p.gaps[i-1]);
    }
  }
  return Math.max(2, median(exact.length ? exact : beside.length ? beside : other));
}

// The fast font search on long pages can miss a face even when OCR is
// clear. Accept a weak match only if three other rows independently agree
// on two distinct digit widths in the same positions and on stroke weight.
function confirmedByColumn(row, rows) {
  if (!row.clearReading || row.score >= 0.84) return false;
  let confirmations = 0;
  for (const other of rows) {
    if (other.score < 0.84 || Math.abs(other.stem / row.stem - 1) > 0.09) continue;
    const matches = new Set();
    for (let i = 0; i < row.text.length; i++) {
      const digit = row.text[i];
      if (/\d/.test(digit) && digit === other.text[i] &&
          Math.abs(row.runs[i].w - other.runs[i].w) <= 1) matches.add(digit);
    }
    if (matches.size >= 2 && ++confirmations >= 3) return true;
  }
  return false;
}

function compose(row, peers, text) {
  // Never copy a matching line. Derive every advance independently of it.
  const eligible = [row, ...peers.filter(p => p.text !== text)];
  const rows = eligible.filter(p => !p.clearReading || p.score >= 0.84 ||
    confirmedByColumn(p, eligible));
  if (rows[0] !== row) return;
  if (rows.length < 5 || median(rows.map(p => p.score)) > 0.95) return;
  const widths = rows.map(p => p.right - p.left);
  if (Math.max(...widths) - Math.min(...widths) < row.height * 0.3) return;
  const deviation = k => rows.reduce((s,p) => s + Math.abs(p[k] - row[k]), 0) / rows.length;
  const align = [...edges].sort((a,b) => deviation(a) - deviation(b))[0];
  if (deviation(align) > 1.8) return;

  const pieces = [];
  let width = 0;
  for (let i = 0; i < text.length; i++) {
    const part = chooseDigit(rows, text[i], i);
    if (!part) return;
    if (i) width += spacing(rows, text.slice(i-1, i+1), i, pieces.at(-1).w + part.w);
    pieces.push({ ...part, dx: Math.round(width) });
    width += part.w;
  }
  width = Math.round(width);
  const left = align === "left" ? row.left :
    align === "right" ? row.right - width : Math.round(row.center - width / 2);
  if (left < Math.min(...rows.map(p => p.left)) - 2 ||
      left + width > Math.max(...rows.map(p => p.right)) + 2) return;
  return { pieces, left, y: row.y, h: row.height };
}

export function digitPlan(state, layer) {
  const { text, originalText } = layer;
  if (!layer.enabledByTyping || !text || text === originalText ||
      text.length !== originalText?.length) return;
  const info = columns.get(state.imageEl)?.get(layer.id);
  if (!info || info.row.text !== originalText || info.row.format !== pattern(text) ||
      !typingAtSource(layer) || info.signature !== cutSignature(layer)) return;
  if (info.text !== text) {
    info.plan = compose(info.row, info.peers, text);
    info.text = text;
  }
  return info.plan;
}

export function paintDigits(ctx, state, plan) {
  for (const p of plan.pieces) {
    ctx.drawImage(state.imageEl, p.x-1, p.y-1, p.w+2, plan.h+2,
      plan.left + p.dx-1, plan.y-1, p.w+2, plan.h+2);
  }
}
