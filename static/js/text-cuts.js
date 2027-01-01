// Repainting an entire line for a single digit change replaces the original
// compression and antialiasing of every other digit. Keep only verified cuts.
import { getCssFontStack } from "./state.js?v=a598ad7aa698";

const digits = /^[0-9:.,/%+-]+$/;
const han = /^[\u3400-\u9fff]+$/;
let meter;

function measure(style, stack) {
  meter ??= (typeof document === "undefined"
    ? new OffscreenCanvas(1, 1) : document.createElement("canvas")).getContext("2d");
  if (!meter) return;
  meter.font = style.fontWeight + " " + style.fontSize + "px " + stack;
  meter.letterSpacing = style.letterSpacing + "px";
  return meter;
}

export function sourceCuts(ref, fit, spec, text) {
  if (text.length < 2 || !digits.test(text) && !han.test(text) || fit.score < 0.84 ||
      spec.nativeItalic || spec.slantDeg || spec.blurPx || spec.letterSpacing < 0) return;
  const ctx = measure(spec, spec.stack);
  if (!ctx) return;
  const peaks = new Uint8Array(ref.w);
  for (let i = 0; i < ref.w * ref.h; i++) {
    const x = i % ref.w;
    peaks[x] = Math.max(peaks[x], ref.data[4*i+3]);
  }
  const cuts = [];
  for (let i = 1; i < text.length; i++) {
    const width = ctx.measureText(text.slice(0, i)).width;
    const x = fit.x + spec.scaleX * (width - spec.letterSpacing / 2) - ref.x;
    let best = Infinity, split = null;
    for (let k = Math.floor(x); k <= Math.ceil(x); k++) {
      if (k <= 0 || k >= ref.w) continue;
      const a = peaks[k-1], b = peaks[k];
      if (Math.min(a,b) > 100 || a + b > 310) continue;
      const cost = Math.abs(k - x) * 80 + a + b;
      if (cost < best) {
        // A wider glyph can reach one column past the measured gap. Only
        // include that column if it contains at most a faint fringe.
        best = cost;
        const edge = k + ref.x;
        const exact = fit.score > .9998;
        split = {
          left: edge - (a <= 64 || (exact && k > x && a <= 100) ? 1 : 0),
          right: edge + (b <= 64 || (exact && k < x && b <= 100) ? 1 : 0),
        };
      }
    }
    // On a shrunken Han line two crowded columns can peak at different
    // heights. Keep the natural cell boundary only when the shared ink
    // across all rows adds up to at most one fully covered pixel.
    if (!split && spec.sampleScale > 1 && fit.score >= .93 && han.test(text) &&
        spec.fontSize >= 12 && spec.fontWeight <= 500 && Math.abs(spec.scaleX - 1) < .035) {
      const k = Math.round(x);
      if (k > 0 && k < ref.w && Math.max(peaks[k-1], peaks[k]) < 210) {
        let shared = 0;
        for (let y = 0; y < ref.h && shared <= 255; y++) {
          const p = 4 * (y * ref.w + k) + 3;
          shared += Math.min(ref.data[p], ref.data[p-4]);
        }
        if (shared <= 255) split = { left: k + ref.x, right: k + ref.x };
      }
    }
    cuts.push(split);
  }
  if (cuts.some(Boolean)) return { text, cuts };
}

// A user may style or move a label, restore the source, then type again.
// A fresh typing flag alone cannot prove the original cuts still apply.
export function cutSignature({ box, angleDeg, style: s, erase }) {
  return JSON.stringify([
    box.x, box.y, box.w, box.h, angleDeg, s.fontId, s.fontSize, s.fontWeight, s.nativeItalic,
    s.scaleX, s.letterSpacing, s.slantDeg, s.blurPx, s.stemPx, s.strokeWidth, s.strokeColor,
    s.align, s.verticalAlign, s.vertical, s.lineHeight, s.inkOffsetX, s.inkOffsetY,
    s.baselineOffset, s.color, s.opacity, s.noiseAmount, s.jpegBlend, erase?.bgColor,
  ]);
}

export function typingAtSource(layer) {
  const { enabledByTyping, box, angleDeg, erase, style } = layer;
  return !angleDeg && !erase?.clipRegions && !style.hints?.localFace &&
    enabledByTyping === [layer.id, box.x, box.y, box.w, box.h, angleDeg].join("/");
}

export function changedSpan(state, layer) {
  const { enabledByTyping, originalText, text, style } = layer;
  const source = style.hints?.sourceCuts;
  if (!enabledByTyping || !source || source.text !== originalText || text === originalText ||
      text.length !== originalText.length || !typingAtSource(layer) ||
      (source.signature && source.signature !== cutSignature(layer))) return;
  const numeric = digits.test(originalText);
  if (!(numeric ? digits : han).test(text)) return;
  let left = 0, right = state.imageWidth;
  for (let i = 0; i < text.length && text[i] === originalText[i]; i++) {
    const edge = source.cuts[i]?.left;
    if (Number.isFinite(edge)) left = edge;
  }
  if (text.at(-1) === originalText.at(-1)) {
    // Even digits can be proportional. A suffix is reusable only at the
    // exact same origin, otherwise it must move with the changed text.
    const ctx = measure(style, getCssFontStack(state, style.fontId));
    if (!ctx) return;
    const delta = ctx.measureText(text).width - ctx.measureText(originalText).width;
    if (Math.abs(delta * style.scaleX) < 0.15) {
      for (let i = text.length - 1; i >= 0 && text[i] === originalText[i]; i--) {
        const edge = source.cuts[i-1]?.right;
        if (Number.isFinite(edge)) right = edge;
      }
    }
  }
  if (right > left && (left > 0 || right < state.imageWidth)) return { left, right };
}
