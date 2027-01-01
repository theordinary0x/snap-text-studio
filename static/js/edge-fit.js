/** Learn residual contrast from the original glyphs, including JPEG sampling. */
import { mixEdges, projectInk, readContext } from "./raster-fit.js?v=8acc14bd690a";

const channels = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const block = n => 16 * Math.ceil((n + 45) / 16);

// Edge spread shifts tone between adjacent pixels. The second coefficient
// adjusts partial coverage without turning solid interiors translucent.
const trials = [
  {},
  ...[-0.075, -0.045, -0.025, -0.012, 0.012, 0.025, 0.045, 0.075].map(edge => ({ edge })),
  ...[-0.04, -0.02, 0.02, 0.04, 0.065, 0.09].flatMap(edge =>
    [1.8, 3.5].map(k => ({ edge, tone: edge * k }))),
  ...[0.07, 0.11, 0.15, 0.19, 0.24, 0.28].flatMap(tone => [{ tone: -tone }, { tone }]),
];

export function adjustEdges(data, w, h, { edge, tone }, rgb, original) {
  if (edge) mixEdges(data, w, h, edge, rgb, original);
  if (tone) {
    for (let i = 3; i < data.length; i += 4) {
      const a = data[i] / 255;
      if (a > 0 && a < 1) data[i] = 255 * (a + tone * a * (1 - a));
    }
  }
}

// Compare mass and total variation on the same contour. Very faint ringing
// otherwise contributes many edges while adding almost no visible ink.
function measure(alpha, width, target) {
  let ink = 0, perimeter = 0, error = 0;
  for (let i = 0; i < alpha.length; i++) {
    const a = alpha[i];
    if (target) error += (a - target[i]) ** 2;
    if (a <= 25) continue;
    ink += a;
    perimeter += 4 * a;
    if (i % width && alpha[i-1] > 25) perimeter -= 2 * Math.min(a, alpha[i-1]);
    if (i >= width && alpha[i-width] > 25) perimeter -= 2 * Math.min(a, alpha[i-width]);
  }
  return { ink, stem: 2 * ink / perimeter, error };
}

async function compress(ctx, quality) {
  if (typeof createImageBitmap !== "function") return false;
  const blob = ctx.canvas.convertToBlob
    ? await ctx.canvas.convertToBlob({ type: "image/jpeg", quality: quality / 100 })
    : await new Promise(done => ctx.canvas.toBlob(done, "image/jpeg", quality / 100));
  if (blob?.type !== "image/jpeg") return false;
  const bitmap = await createImageBitmap(blob);
  try { ctx.drawImage(bitmap, 0, 0); }
  finally { bitmap.close(); }
  return true;
}

// One small contact sheet amortizes the JPEG round trip across all candidates.
// Each occupies the same position in a 4:2:0 block as the source label. No
// replacement text is measured or constrained to the original word's mass.
export async function matchEdges(ref, { probe, dx, dy, score }, mask, color, bg, quality, gradient) {
  const { w, h } = probe;
  const rgb = channels(color), paper = channels(bg);
  const [r, g, b] = rgb.map((a, i) => a - paper[i]);
  const norm = r*r + g*g + b*b;
  if (norm < 1800) return;
  const project = (d, i) => 255 * ((d[i] - paper[0])*r + (d[i+1] - paper[1])*g +
    (d[i+2] - paper[2])*b) / norm;
  const local = gradient && (color === ref.color ? ref.data : projectInk(ref.data.slice(), ref.under, color));
  const target = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y++) {
    const sy = y + dy;
    if (sy < 0 || sy >= ref.h) continue;
    for (let x = 0; x < w; x++) {
      const sx = x + dx;
      if (sx < 0 || sx >= ref.w) continue;
      const k = 4 * (sy * ref.w + sx);
      if (local) {
        target[y*w+x] = local[k+3];
        continue;
      }
      const a = project(ref.data, k);
      // Strong pixels outside the erasure mask can belong to a nearby word.
      if (ref.under[k+3] || a < 46) target[y*w+x] = a;
    }
  }
  const desired = measure(target, w);
  if (!desired.stem || desired.ink < 18 * 255) return;
  // Lossless images need just one reusable tile. Keep the encoded sheet
  // within smaller browsers' canvas dimensions by packing in three columns.
  const dw = quality ? block(w) : w, dh = quality ? block(h) : h;
  const columns = quality ? 3 : 1;
  const width = columns * dw, height = quality ? dh * Math.ceil(trials.length / columns) : h;
  if (height > 4096 || width > 4096 || width * height > 4_000_000) return;
  const left = quality ? 16 + ((ref.x + dx) & 15) : 0;
  const top = quality ? 16 + ((ref.y + dy) & 15) : 0;
  const tile = readContext(w, h), sheet = readContext(width, height);
  if (!tile || !sheet) return;
  const pixels = tile.createImageData(w, h);
  sheet.fillStyle = bg;
  function place(trial, x, y) {
    pixels.data.set(mask);
    adjustEdges(pixels.data, w, h, trial, rgb, mask);
    tile.putImageData(pixels, 0, 0);
    sheet.drawImage(tile.canvas, x, y);
  }
  const x = i => left + (i % columns) * dw;
  const y = i => top + Math.floor(i / columns) * dh;
  try {
    let result;
    if (quality) {
      sheet.fillRect(0, 0, width, height);
      for (const [i, trial] of trials.entries()) place(trial, x(i), y(i));
      if (!await compress(sheet, quality)) return;
      result = sheet.getImageData(0, 0, width, height).data;
    }
    const alpha = new Uint8ClampedArray(w * h);
    function sample(i, trial) {
      if (!quality) {
        sheet.fillRect(0, 0, w, h);
        place(trial, 0, 0);
        result = sheet.getImageData(0, 0, w, h).data;
      }
      const start = quality ? y(i) * width + x(i) : 0;
      for (let row = 0; row < h; row++) {
        const offset = start + row * width;
        for (let col = 0; col < w; col++) alpha[row*w+col] = project(result, 4 * (offset + col));
      }
      return measure(alpha, w, target);
    }
    return choose(sample, desired, gradient ? null : quality, ref.height, score);
  } finally {
    tile.canvas.width = sheet.canvas.width = 0;
  }
}

function choose(sample, desired, quality, height, score) {
  let excess = 0;
  let best = Infinity, baseline = 0, chosen;
  for (const [i, trial] of trials.entries()) {
    const s = sample(i, trial);
    if (!i) baseline = s.error;
    if (s.error > baseline * 1.08 || !s.stem) continue;
    const stem = Math.abs(Math.log(s.stem / desired.stem));
    const ink = Math.abs(Math.log(s.ink / desired.ink));
    const cost = stem + 0.40 * ink + 0.32 * Math.max(0, ink - 0.026)
      + 0.07 * Math.abs(trial.edge || 0) + 0.015 * Math.abs(trial.tone || 0)
      + 0.06 * (s.error / Math.max(1, baseline) - 1);
    if (cost < best) {
      chosen = i ? trial : null;
      excess = s.stem / desired.stem - 1;
      best = cost - (i ? 0 : 0.003);
    }
  }
  // Low-quality JPEG quantization can still widen fine strokes after
  // pre-encoding adjustments. Only compensate a measured residual.
  // A tone-only adjustment is weaker evidence than a narrower contour.
  // Require a reliable face and twice as much residual in that case.
  const toneOnly = !chosen?.edge && chosen?.tone < 0 && score >= 0.93 && excess > 0.04;
  if (quality && quality < 85 && height <= 16 && desired.stem < 1.25 &&
      (chosen?.edge < 0 || toneOnly) && excess > 0.02) {
    const fine = Math.min(1, 4 * (1.25 - desired.stem));
    const lossy = Math.min(1, (85 - quality) / 15);
    const jpegEdge = Math.min(0.085, excess - 0.02) * fine * lossy;
    if (jpegEdge >= 0.003) return { ...chosen, jpegEdge };
  }
  return chosen;
}
