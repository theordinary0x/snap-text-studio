/** Estimate edge rendering on the original glyphs, then reuse it on replacement text. */
import { mixEdges, projectInk } from "./raster-fit.js?v=a598ad7aa698";
import { adjustEdges, matchEdges } from "./edge-fit.js?v=a598ad7aa698";

// A font's discrete faces do not cover every intermediate stem width. Move its
// existing boundary by a fraction of a pixel without fading stroke interiors.
function contrast(data, k, stride, sign) {
  const n = sign > 0
    ? Math.max(data[k-4], data[k+4], data[k-stride], data[k+stride])
    : Math.min(data[k-4], data[k+4], data[k-stride], data[k+stride]);
  return Math.max(0, (n - data[k]) * sign);
}

function shift(a, edge, distance, sign) {
  const room = sign > 0 ? 255 - a : a;
  const advance = Math.max(0, Math.min(room, edge + 255 * distance - room));
  return a + sign * (0.8 * advance + 0.2 * distance * edge);
}

function signature(s) {
  return [s.fontId, s.fontWeight, s.fontSize, +!!s.nativeItalic, s.slantDeg || 0,
    s.scaleX || 1, s.blurPx || 0].join("/");
}

export function strokeProfile(style) {
  const fit = style.hints?.strokeFit;
  if (!fit || style.vertical || style.strokeWidth || style.hints.localFace) return null;
  return fit.face === signature(style) ? fit : null;
}

export function sampleProfile(spec) {
  return spec.sampleScale ? { scale: spec.sampleScale, face: signature(spec) } : null;
}

export function sampleScale(style) {
  const sample = style.hints?.sampleFit;
  return sample && !style.hints.localFace && sample.face === signature(style) ? sample.scale : 1;
}

// If an edge tone curve alone explains the pixels, introducing a new
// sampling scale can blur the solid parts of the replacement glyphs.
export function matchesToneCurve(ref, { fit, spec }) {
  if (fit.score < 0.92 || fit.score > 0.9998) return false;
  const curve = fitCoverage(ref, fit, spec, ref.color, false);
  if (curve?.kind !== "gamma") return false;
  const { probe, dx, dy } = fit;
  let dot = 0, energy = ref.energy;
  for (let y = 0; y < probe.h; y++) {
    for (let x = 0; x < probe.w; x++) {
      const a = probe.data[4 * (y * probe.w + x) + 3];
      if (!a) continue;
      const v = 255 * (a / 255) ** curve.amount;
      energy += v * v;
      if (x+dx >= 0 && x+dx < ref.w && y+dy >= 0 && y+dy < ref.h) {
        dot += v * ref.data[4 * ((y+dy) * ref.w + x+dx) + 3];
      }
    }
  }
  return 2 * dot / energy > 0.999;
}

export function fitStrokes(ref, fit, spec, color, jpeg) {
  const correction = fitCoverage(ref, fit, spec, color, jpeg);
  if (!spec.edgeMix) return correction;
  return { face: signature(spec), ...correction, mix: spec.edgeMix };
}

function fitCoverage(ref, fit, spec, color, jpeg) {
  if (fit.score > 0.9998 || fit.score < 0.68 || fit.probe.ink < 12 * 255) return null;
  // Re-project against the final fill. Otherwise the color refinement would
  // compensate for the same difference a second time.
  const source = color === ref.color ? ref.data : projectInk(ref.data.slice(), ref.under, color);
  const { probe, dx, dy } = fit;
  const { data, w, h } = probe;
  let target = 0;
  // JPEG blending adds back part of the fringe. Keep faint antialiasing
  // but discard more low-amplitude ringing than on a lossless screenshot.
  const floor = jpeg ? 17 : 10;
  for (let i = 3; i < source.length; i += 4) {
    if (source[i] > floor) target += source[i];
  }
  const ratio = target / probe.ink;
  if (Math.abs(1 - ratio) < 0.018 || ratio < 0.36 || ratio > 2.4) return null;

  const sign = Math.sign(ratio - 1);
  const hist = new Uint32Array(256);
  const edges = [];
  let baseline = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1, k = 4 * (y * w + 1) + 3; x < w - 1; x++, k += 4) {
      const a = data[k], edge = contrast(data, k, w * 4, sign);
      if (!a && !edge) continue;
      hist[a]++;
      const sx = x + dx, sy = y + dy;
      const expected = sx >= 0 && sx < ref.w && sy >= 0 && sy < ref.h
        ? source[4 * (sy * ref.w + sx) + 3] : 0;
      edges.push(a, edge, expected);
      baseline += (a - expected) ** 2;
    }
  }
  // Test an antialiasing transfer curve as well as a geometric displacement.
  // Match the original line only. New words may legitimately use much more ink.
  let lo = 0.38, hi = 2.35;
  for (let step = 0; step < 11; step++) {
    const mid = (lo + hi) / 2;
    let sum = 0;
    for (let a = 1; a < 256; a++) {
      if (hist[a]) sum += hist[a] * 255 * (a / 255) ** mid;
    }
    if (sum > target) lo = mid;
    else hi = mid;
  }
  const gamma = (lo + hi) / 2;
  lo = 0;
  hi = fit.score < 0.8 ? 0.42 : 0.8;
  for (let step = 0; step < 10; step++) {
    const mid = (lo + hi) / 2;
    let sum = 0;
    for (let i = 0; i < edges.length; i += 3) {
      sum += shift(edges[i], edges[i+1], mid, sign);
    }
    if ((sum - target) * sign < 0) lo = mid;
    else hi = mid;
  }
  const distance = (lo + hi) / 2;
  let gammaError = 0, edgeError = 0, gammaInk = 0;
  for (let i = 0; i < edges.length; i += 3) {
    const a = edges[i], expected = edges[i+2];
    const b = 255 * (a / 255) ** gamma;
    gammaInk += b;
    gammaError += (b - expected) ** 2;
    edgeError += (shift(a, edges[i+1], distance, sign) - expected) ** 2;
  }
  // A mismatched glyph or neighbouring illustration can also change the mass.
  // Never accept a correction that makes local pixels materially less similar.
  const curve = Math.abs(gammaInk / target - 1) < 0.025 && gammaError < edgeError;
  if ((curve ? gammaError : edgeError) > baseline * 1.03) return null;
  return {
    face: signature(spec),
    kind: curve ? "gamma" : "edge",
    amount: Number((curve ? gamma : distance * sign).toFixed(4)),
  };
}

function correctCoverage(data, width, height, fit, rgb) {
  if (fit.mix) mixEdges(data, width, height, fit.mix, rgb);
  if (!fit.amount) return;
  const curve = fit.kind === "gamma";
  const mask = curve ? data : data.slice();
  const sign = Math.sign(fit.amount);
  const stride = width * 4;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1, k = y * stride + 7; x < width - 1; x++, k += 4) {
      const a = mask[k];
      if (curve ? (!a || a === 255) : (sign < 0 ? !a : a === 255)) continue;
      const b = curve ? 255 * (a / 255) ** fit.amount
        : shift(a, contrast(mask, k, stride, sign), Math.abs(fit.amount), sign);
      if (Math.abs(a - b) < 0.5) continue;
      data[k] = b;
      data[k-3] = rgb[0];
      data[k-2] = rgb[1];
      data[k-1] = rgb[2];
    }
  }
}

export async function verifyStrokes(ref, fit, spec, hints, color, bg, quality, gradient = false) {
  const { data, w, h } = fit.probe;
  if (!bg || fit.score < 0.72 || fit.score > 0.9995 || ref.height > 55 || w*h > 35000) return;
  const mask = data.slice();
  if (hints.strokeFit) {
    const rgb = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
    correctCoverage(mask, w, h, hints.strokeFit, rgb);
  }
  try {
    const next = await matchEdges(ref, fit, mask, color, bg, quality, gradient);
    if (next) hints.strokeFit = { face: signature(spec), ...hints.strokeFit, ...next };
  } catch (error) {
    // Rechecking is optional. A failed bitmap decode must not lose the
    // coverage already measured on this line or stop the rest of the page.
    if (!(error instanceof DOMException || error instanceof RangeError)) throw error;
    console.warn("无法复核边缘，已保留初次笔画匹配。", error);
  }
}

export function applyStrokeProfile(ctx, width, height, fit, color) {
  const pixels = ctx.getImageData(0, 0, width, height);
  const rgb = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
  correctCoverage(pixels.data, width, height, fit, rgb);
  adjustEdges(pixels.data, width, height, fit, rgb);
  ctx.putImageData(pixels, 0, 0);
}
