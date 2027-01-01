/**
 * Single-pipeline Canvas 2D renderer for both live interactive preview and full-res export.
 * Uses cached 1:1 scratch canvases for blurred, noisy, or translucent-stroked layers so
 * live preview matches export pixel-for-pixel without per-frame GPU readback stalls.
 */

import { TouchView, ViewMotion, wheelFactor } from "./view-motion.js?v=a598ad7aa698";
import { canBlendJpeg, jpegStamp } from "./jpeg-blend.js?v=a598ad7aa698";
import { lineRaster, previewStyle, waitForLineRasters } from "./local-type.js?v=a598ad7aa698";
import { applyStrokeProfile, sampleScale, strokeProfile } from "./stroke-fit.js?v=a598ad7aa698";
import { paintSampled } from "./raster-fit.js?v=a598ad7aa698";
import { changedSpan } from "./text-cuts.js?v=a598ad7aa698";
import { digitPlan, paintDigits } from "./digit-samples.js?v=a598ad7aa698";
import { ensurePatchImage, getCssFontStack, waitForPatchImage } from "./state.js?v=a598ad7aa698";

const HANDLE_SCREEN_RADIUS = 4;
const ROTATE_HANDLE_OFFSET_PX = 24;
const MAX_LAYER_CACHE_ENTRIES = 512;
const MAX_CACHE_PIXELS = 12_000_000;

let _measureCanvas = null;
let _measureCtx = null;

function _getMeasureCtx() {
  if (!_measureCtx) {
    _measureCanvas = document.createElement("canvas");
    _measureCtx = _measureCanvas.getContext("2d");
  }
  return _measureCtx;
}

function _hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function _mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function _measureLineWidth(ctx, text, letterSpacing) {
  if (!text) return 0;
  if ("letterSpacing" in ctx) {
    ctx.letterSpacing = `${letterSpacing}px`;
    return ctx.measureText(text).width;
  }
  const chars = Array.from(text);
  let width = 0;
  for (let i = 0; i < chars.length; i += 1) {
    width += ctx.measureText(chars[i]).width;
    if (i < chars.length - 1) width += letterSpacing;
  }
  return width;
}

function _drawTextLine(ctx, text, x, y, align, letterSpacing, mode) {
  if ("letterSpacing" in ctx) {
    ctx.textAlign = align;
    ctx.letterSpacing = `${letterSpacing}px`;
    if (mode === "stroke") ctx.strokeText(text, x, y);
    else ctx.fillText(text, x, y);
    return;
  }
  const chars = Array.from(text);
  const totalW = _measureLineWidth(ctx, text, letterSpacing);
  let cursorX = x;
  if (align === "center") cursorX -= totalW / 2;
  else if (align === "right") cursorX -= totalW;
  ctx.textAlign = "left";
  for (const ch of chars) {
    if (mode === "stroke") ctx.strokeText(ch, cursorX, y);
    else ctx.fillText(ch, cursorX, y);
    cursorX += ctx.measureText(ch).width + letterSpacing;
  }
}

function _applyTextNoise(scratchCtx, w, h, noiseAmount, seed) {
  if (noiseAmount <= 0 || w <= 0 || h <= 0) return;
  const imgData = scratchCtx.getImageData(0, 0, w, h);
  const d = imgData.data;
  const rng = _mulberry32(seed);
  const amp = noiseAmount * 36;
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3];
    if (a < 8) continue;
    const delta = (rng() + rng() - 1) * amp;
    d[i] = Math.max(0, Math.min(255, d[i] + delta));
    d[i + 1] = Math.max(0, Math.min(255, d[i + 1] + delta));
    d[i + 2] = Math.max(0, Math.min(255, d[i + 2] + delta));
  }
  scratchCtx.putImageData(imgData, 0, 0);
}

function _paintLines(targetCtx, ox, oy, spec) {
  const {
    lines,
    angleRad,
    anchorX,
    firstCenterY,
    fontSize,
    lineHeight,
    scaleX,
    slantRad,
    fontDecl,
    letterSpacing,
    blurPx,
    strokeWidth,
    strokeColor,
    fillColor,
    align,
    vertical,
    boxW,
    boxH,
    valign,
  } = spec;

  targetCtx.save();
  targetCtx.translate(ox, oy);
  targetCtx.rotate(angleRad);
  targetCtx.font = fontDecl;
  targetCtx.textBaseline = spec.calibrated ? "alphabetic" : "middle";
  targetCtx.lineJoin = "round";
  targetCtx.miterLimit = 2;

  if (blurPx > 0 && "filter" in targetCtx) {
    targetCtx.filter = `blur(${blurPx}px)`;
  }

  if (spec.raster) {
    const { canvas, left, top } = spec.raster;
    targetCtx.drawImage(canvas, spec.anchorX + left, spec.baselineOffset + top);
    targetCtx.restore();
    return;
  }

  const shearX = -Math.tan(slantRad);
  if (vertical) {
    const colCount = lines.length;
    const colStep = fontSize * 1.15;
    const rowStep = Math.max(4, Math.max(fontSize * 0.72, lineHeight * 0.92) + letterSpacing);
    const totalW = colCount * colStep;
    let startColX = totalW / 2 - colStep / 2;
    if (align === "left") startColX = -boxW / 2 + totalW - colStep / 2;
    else if (align === "right") startColX = boxW / 2 - colStep / 2;

    for (let c = 0; c < colCount; c += 1) {
      const chars = Array.from(lines[c]);
      const colH = chars.length * rowStep;
      const cxCol = startColX - c * colStep;
      let startY = -colH / 2 + rowStep / 2;
      if (valign === "top") startY = -boxH / 2 + rowStep / 2;
      else if (valign === "bottom") startY = boxH / 2 - colH + rowStep / 2;

      for (let r = 0; r < chars.length; r += 1) {
        targetCtx.save();
        targetCtx.translate(cxCol, startY + r * rowStep);
        targetCtx.transform(scaleX, 0, shearX, 1, 0, 0);
        targetCtx.textAlign = "center";
        if (strokeWidth > 0) {
          targetCtx.strokeStyle = strokeColor;
          targetCtx.lineWidth = strokeWidth * 2;
          targetCtx.strokeText(chars[r], 0, 0);
        }
        targetCtx.fillStyle = fillColor;
        targetCtx.fillText(chars[r], 0, 0);
        targetCtx.restore();
      }
    }
    targetCtx.restore();
    return;
  }

  targetCtx.translate(anchorX, firstCenterY);
  // Apply scaleX + slant PER LINE and align single-line glyphs to original ink center/baseline.
  for (let i = 0; i < lines.length; i += 1) {
    let ly = i * lineHeight;
    if (spec.calibrated) {
      ly += spec.baselineOffset;
    } else if (!vertical && lines.length === 1 && spec.alignBaseline && valign === "middle") {
      // Measure original text when available so adding/removing descenders never jumps the baseline.
      const sample = spec.baselineSampleText || lines[i] || "0";
      const m = targetCtx.measureText(sample);
      const asc = m.actualBoundingBoxAscent;
      const desc = m.actualBoundingBoxDescent;
      let metricShift = 0;
      if (Number.isFinite(asc) && Number.isFinite(desc)) {
        metricShift = Math.max(-fontSize * 0.4, Math.min(fontSize * 0.4, (asc - desc) / 2));
      }
      ly += (spec.inkOffsetY || 0) + metricShift;
    }
    targetCtx.save();
    targetCtx.translate(0, ly);
    targetCtx.transform(scaleX, 0, shearX, 1, 0, 0);
    if (strokeWidth > 0) {
      targetCtx.strokeStyle = strokeColor;
      targetCtx.lineWidth = strokeWidth * 2;
      _drawTextLine(targetCtx, lines[i], 0, 0, align, letterSpacing, "stroke");
    }
    targetCtx.fillStyle = fillColor;
    _drawTextLine(targetCtx, lines[i], 0, 0, align, letterSpacing, "fill");
    targetCtx.restore();
  }
  targetCtx.restore();
}

function reserve(plan, pixels) {
  if (plan.slots < 1 || pixels > plan.pixels) return false;
  plan.slots--;
  plan.pixels -= pixels;
  return true;
}

function _getOrBuildCachedLayerCanvas(state, layer, spec, cx, cy, noiseAmount, plan) {
  const key = [
    layer.id,
    state.fontLoadEpoch,
    spec.text,
    spec.fontDecl,
    spec.scaleX,
    spec.slantRad.toFixed(4),
    spec.letterSpacing,
    spec.lineHeight.toFixed(2),
    spec.align,
    spec.valign,
    spec.vertical ? 1 : 0,
    spec.calibrated ? 1 : 0,
    spec.raster ? layer.style.hints.localFace.faceId : "",
    spec.profile?.kind, spec.profile?.amount, spec.profile?.mix, spec.profile?.edge, spec.profile?.tone, spec.profile?.jpegEdge,
    spec.sampleScale, spec.stemPx,
    spec.alignBaseline ? 1 : 0,
    spec.baselineSampleText || "",
    spec.anchorX, spec.baselineOffset, cx - Math.floor(cx), cy - Math.floor(cy),
    (spec.inkOffsetY || 0).toFixed(1),
    spec.fillColor,
    spec.strokeColor,
    spec.strokeWidth,
    spec.blurPx,
    noiseAmount.toFixed(3),
    layer.box.w,
    layer.box.h,
    spec.angleRad.toFixed(4),
  ].join("\u0001");

  const cached = state.layerCanvasCache.get(key);
  if (cached) {
    if (!reserve(plan, cached.pixels)) {
      // Reuse the bitmap without promoting this overflow layer or starting an encode.
      return { canvas: cached.canvas, originX: cached.originX, originY: cached.originY };
    }
    state.layerCanvasCache.delete(key);
    state.layerCanvasCache.set(key, cached);
    return cached;
  }

  // Measure actual rendered line width across all lines so replacement text is never clipped.
  const mctx = _getMeasureCtx();
  mctx.font = spec.fontDecl;
  let maxLineW = 0;
  for (const line of spec.lines) {
    maxLineW = Math.max(maxLineW, _measureLineWidth(mctx, line, spec.letterSpacing));
  }
  const scaledTextW = Math.max(maxLineW * spec.scaleX,
    spec.raster ? spec.raster.canvas.width + spec.raster.left : 0);
  const slantExtraX = Math.abs(Math.tan(spec.slantRad)) * spec.fontSize * 1.4;
  const pad = Math.ceil(Math.max(spec.fontSize * 0.9, spec.strokeWidth * 2 + 12, spec.blurPx * 4 + 10));

  // Local bounding span relative to box center (cx, cy).
  let minLocalX = -layer.box.w / 2;
  let maxLocalX = layer.box.w / 2;
  let minLocalY = -layer.box.h / 2;
  let maxLocalY = layer.box.h / 2;
  if (spec.vertical) {
    const colCount = spec.lines.length;
    const colStep = spec.fontSize * 1.15;
    const rowStep = Math.max(
      4,
      Math.max(spec.fontSize * 0.72, spec.lineHeight * 0.92) + spec.letterSpacing,
    );
    const maxChars = Math.max(1, ...spec.lines.map((ln) => Array.from(ln).length));
    const totalW = colCount * colStep;
    const colH = maxChars * rowStep;
    let startColX = totalW / 2 - colStep / 2;
    if (spec.align === "left") startColX = -layer.box.w / 2 + totalW - colStep / 2;
    else if (spec.align === "right") startColX = layer.box.w / 2 - colStep / 2;
    let startY = -colH / 2 + rowStep / 2;
    if (spec.valign === "top") startY = -layer.box.h / 2 + rowStep / 2;
    else if (spec.valign === "bottom") startY = layer.box.h / 2 - colH + rowStep / 2;

    const halfGlyphW = (spec.fontSize * 0.75 * Math.max(1, spec.scaleX));
    const leftEdge = startColX - (colCount - 1) * colStep - halfGlyphW - slantExtraX;
    const rightEdge = startColX + halfGlyphW + slantExtraX;
    const topEdge = startY - rowStep * 0.65 - spec.fontSize * 0.4;
    const botEdge = startY + (maxChars - 1) * rowStep + rowStep * 0.65 + spec.fontSize * 0.4;
    minLocalX = Math.min(minLocalX, leftEdge);
    maxLocalX = Math.max(maxLocalX, rightEdge);
    minLocalY = Math.min(minLocalY, topEdge);
    maxLocalY = Math.max(maxLocalY, botEdge);
  } else {
    if (spec.align === "left") {
      maxLocalX = Math.max(maxLocalX, spec.anchorX + scaledTextW);
      minLocalX = Math.min(minLocalX, spec.anchorX - slantExtraX);
    } else if (spec.align === "right") {
      minLocalX = Math.min(minLocalX, spec.anchorX - scaledTextW);
      maxLocalX = Math.max(maxLocalX, spec.anchorX + slantExtraX);
    } else {
      minLocalX = Math.min(minLocalX, -scaledTextW / 2 - slantExtraX);
      maxLocalX = Math.max(maxLocalX, scaledTextW / 2 + slantExtraX);
    }
    minLocalY = Math.min(minLocalY, spec.firstCenterY - spec.lineHeight * 0.8);
    maxLocalY = Math.max(
      maxLocalY,
      spec.firstCenterY + (spec.lines.length - 0.2) * spec.lineHeight,
    );
  }

  // Account for rotation around (0, 0) in box-center space.
  const cos = Math.cos(spec.angleRad);
  const sin = Math.sin(spec.angleRad);
  const corners = [
    [minLocalX - slantExtraX, minLocalY],
    [maxLocalX + slantExtraX, minLocalY],
    [minLocalX - slantExtraX, maxLocalY],
    [maxLocalX + slantExtraX, maxLocalY],
  ];
  const xs = corners.map(([x,y]) => x*cos - y*sin);
  const ys = corners.map(([x,y]) => x*sin + y*cos);
  // A short label may be replaced with a much longer one. Keep the actual
  // asymmetric extent. If it cannot fit, draw directly instead of cropping.
  const originX = pad - Math.floor(Math.min(...xs));
  const originY = pad - Math.floor(Math.min(...ys));
  const sw = originX + pad + Math.ceil(Math.max(...xs)) + 1;
  const sh = originY + pad + Math.ceil(Math.max(...ys)) + 1;
  const pixels = sw * sh * (state.jpegQuality ? 2 : 1);
  if (sw > 8192 || sh > 8192 || sw * sh > 2_000_000) return null;
  const retain = reserve(plan, pixels);
  const scratch = retain ? document.createElement("canvas")
    : (plan.overflow ??= document.createElement("canvas"));
  // The probe is software-backed. GPU downsampling can produce appreciably
  // thinner strokes at 3x, even on the same browser and the same glyphs.
  const read = !retain || spec.sampleScale > 1 || !!spec.profile;
  const sctx = scratch.getContext("2d", { willReadFrequently: read });
  if (!sctx) return null;

  function rasterize() {
    // Shrink before growing so a tall label followed by a wide one never
    // allocates the product of their largest dimensions.
    if (scratch.height > sh) scratch.height = sh;
    if (scratch.width !== sw) scratch.width = sw;
    if (scratch.height < sh) scratch.height = sh;
    if (!retain) sctx.clearRect(0, 0, sw, sh);
    // Keep the subpixel phase of the document. A fractional bitmap origin
    // would interpolate the glyph edges for a second time.
    const ox = originX + cx - Math.floor(cx), oy = originY + cy - Math.floor(cy);
    const paint = ctx => _paintLines(ctx, ox, oy, spec);
    if (spec.sampleScale === 1 || !paintSampled(sctx, spec.sampleScale, paint, {},
      ox + spec.anchorX, oy + spec.firstCenterY + spec.baselineOffset)) paint(sctx);
    if (spec.profile) applyStrokeProfile(sctx, sw, sh, spec.profile, spec.fillColor);
    if (spec.stemPx) {
      applyStrokeProfile(sctx, sw, sh, { kind: "edge", amount: spec.stemPx },
        spec.strokeWidth ? spec.strokeColor : spec.fillColor);
    }
    if (noiseAmount >= 0.02) {
      _applyTextNoise(sctx, sw, sh, noiseAmount, _hashSeed(`${layer.id}:${spec.text}`));
    }
    return scratch;
  }

  // The tail shares one surface per render. Paint at draw time so deferred
  // JPEG export jobs never read another layer's pixels from that surface.
  if (!retain) return { rasterize, originX, originY };
  const entry = { canvas: rasterize(), originX, originY, key, pixels,
    jpegEdge: spec.profile?.jpegEdge, edgeColor: spec.fillColor };
  // Replace older cached entries for the same layer id to keep RAM bounded.
  const prefix = `${layer.id}\u0001`;
  let total = pixels;
  for (const [existingKey, item] of state.layerCanvasCache) {
    if (existingKey.startsWith(prefix)) state.layerCanvasCache.delete(existingKey);
    else total += item.pixels;
  }
  state.layerCanvasCache.set(key, entry);
  while (state.layerCanvasCache.size > MAX_LAYER_CACHE_ENTRIES || total > MAX_CACHE_PIXELS) {
    const oldest = state.layerCanvasCache.keys().next().value;
    if (!oldest) break;
    total -= state.layerCanvasCache.get(oldest).pixels;
    state.layerCanvasCache.delete(oldest);
  }
  return entry;
}

function clipSpan(ctx, span, height) {
  ctx.beginPath();
  ctx.rect(span.left, 0, span.right - span.left, height);
  ctx.clip();
}

function _drawSingleTextLayer(ctx, state, layer, onReady, pending, plan, span) {
  const text = String(layer.text ?? "");
  if (!text) return;

  const { box } = layer;
  const raster = lineRaster(layer, onReady, state);
  const style = previewStyle(layer, raster);
  const angleRad = ((Number(layer.angleDeg) || 0) * Math.PI) / 180;
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;

  const fontSize = Math.max(6, Number(style.fontSize) || 20);
  const fontWeight = Math.max(100, Math.min(900, Math.round(Number(style.fontWeight) || 400)));
  const scaleX = Math.max(0.3, Math.min(2.5, Number(style.scaleX) || 1));
  const slantDeg = Math.max(-35, Math.min(35, Number(style.slantDeg) || 0));
  const slantRad = (slantDeg * Math.PI) / 180;
  const letterSpacing = Number(style.letterSpacing) || 0;
  const lineHeight = fontSize * Math.max(0.6, Math.min(3.5, Number(style.lineHeight) || 1.15));
  const opacity = Math.max(0.05, Math.min(1, Number(style.opacity) || 1));
  const strokeWidth = Math.max(0, Number(style.strokeWidth) || 0);
  const blurPx = Math.max(0, Number(style.blurPx) || 0);
  const noiseAmount = Math.max(0, Math.min(1, Number(style.noiseAmount) || 0));
  const align = style.align || "left";
  const valign = style.verticalAlign || "middle";
  const fontStyleKw = style.nativeItalic ? "italic" : "normal";
  // Reuse a font stack within a frame. A font import invalidates it naturally.
  let cssFamily = plan.stacks.get(style.fontId);
  if (cssFamily === undefined) {
    cssFamily = getCssFontStack(state, style.fontId);
    plan.stacks.set(style.fontId, cssFamily);
  }
  const fontDecl = `${fontStyleKw} ${fontWeight} ${fontSize}px ${cssFamily}`;

  const lines = text.split("\n");
  const totalTextH = lines.length * lineHeight;

  let anchorX = -box.w / 2;
  if (align === "center") anchorX = 0;
  else if (align === "right") anchorX = box.w / 2;

  let firstCenterY = -totalTextH / 2 + lineHeight / 2;
  if (valign === "top") firstCenterY = -box.h / 2 + lineHeight / 2;
  else if (valign === "bottom") firstCenterY = box.h / 2 - totalTextH + lineHeight / 2;

  const calibrated = !style.vertical && valign === "middle" && Number.isFinite(style.baselineOffset);
  if (!style.vertical && align === "left") anchorX += Number(style.inkOffsetX) || 0;
  const spec = {
    calibrated,
    raster,
    profile: strokeProfile(style),
    sampleScale: sampleScale(style),
    stemPx: Number(style.stemPx) || 0,
    baselineOffset: calibrated ? style.baselineOffset * fontSize / (style.hints?.referenceSize || fontSize) : 0,
    text,
    lines,
    angleRad,
    anchorX,
    firstCenterY,
    fontSize,
    lineHeight,
    scaleX,
    slantRad,
    fontDecl,
    letterSpacing,
    blurPx,
    strokeWidth,
    strokeColor: style.strokeColor || "#ffffff",
    fillColor: style.color || "#111111",
    align,
    valign,
    vertical: Boolean(style.vertical ?? style.hints?.isVertical),
    alignBaseline: !layer.isManual && style.inkOffsetY !== undefined && valign === "middle",
    baselineSampleText:
      layer.originalText && !String(layer.originalText).includes("\n")
        ? String(layer.originalText)
        : "",
    inkOffsetY: Number(style.inkOffsetY) || 0,
    boxW: box.w,
    boxH: box.h,
  };

  // Scale the same source-resolution glyphs as the original screenshot.
  // Direct fillText at zoom × DPR would hint even plain labels at a different size.
  const entry = _getOrBuildCachedLayerCanvas(state, layer, spec, cx, cy, noiseAmount, plan);
  const x = entry && Math.floor(cx) - entry.originX;
  const y = entry && Math.floor(cy) - entry.originY;
  const texture = entry?.key && canBlendJpeg(state, layer) &&
    jpegStamp(entry, state, layer, x, y, onReady);
  function draw() {
    ctx.save();
    if (span) clipSpan(ctx, span, state.imageHeight);
    ctx.globalAlpha = opacity;
    if (entry) ctx.drawImage(texture?.canvas || entry.canvas || entry.rasterize(), x, y);
    else _paintLines(ctx, cx, cy, spec);
    ctx.restore();
  }
  if (pending) pending.push({ draw, ready: texture?.ready });
  else draw();
}

/**
 * Draw the document at exact image coordinates (0..imageWidth, 0..imageHeight).
 * Reused identically for live viewport rendering and final image export.
 */
export function renderDocument(ctx, state, {
  showOriginalOnly = false, onPatchReady = null, pending = null,
} = {}) {
  if (!state.imageEl) return;
  ctx.drawImage(state.imageEl, 0, 0, state.imageWidth, state.imageHeight);
  if (showOriginalOnly) return;

  const spans = new Map(), digits = new Map();
  for (const layer of state.layers) {
    if (!layer.visible || !layer.enabled) continue;
    const erase = layer.erase;
    if (!erase?.patchDataUrl) continue;
    const patchImg = ensurePatchImage(state, erase.patchDataUrl, onPatchReady);
    if (patchImg) {
      const sample = digitPlan(state, layer);
      if (sample) digits.set(layer, sample);
      const span = !sample && changedSpan(state, layer);
      if (span) {
        spans.set(layer, span);
        ctx.save();
        clipSpan(ctx, span, state.imageHeight);
      }
      if (erase.clipRegions) {
        ctx.save();
        ctx.beginPath();
        for (const { box, angleDeg } of erase.clipRegions) {
          ctx.save();
          ctx.translate(box.x + box.w / 2, box.y + box.h / 2);
          ctx.rotate((angleDeg || 0) * Math.PI / 180);
          ctx.rect(-box.w/2 - 1, -box.h/2 - 1, box.w + 2, box.h + 2);
          ctx.restore();
        }
        ctx.clip();
      }
      ctx.drawImage(patchImg, erase.patchX, erase.patchY, erase.patchW, erase.patchH);
      if (erase.clipRegions || span) ctx.restore();
    }
  }

  // Reserve in document order every frame. An over-budget tail must not evict
  // the head and thereby schedule another round of asynchronous JPEG renders.
  const plan = { slots: MAX_LAYER_CACHE_ENTRIES, pixels: MAX_CACHE_PIXELS, stacks: new Map() };
  for (const layer of state.layers) {
    if (!layer.visible || !layer.enabled) continue;
    const sample = digits.get(layer);
    if (sample) {
      const draw = () => paintDigits(ctx, state, sample);
      if (pending) pending.push({ draw });
      else draw();
      continue;
    }
    _drawSingleTextLayer(ctx, state, layer, onPatchReady, pending, plan, spans.get(layer));
  }
}

function handleRadius(box, zoom) {
  return Math.min(HANDLE_SCREEN_RADIUS / zoom, Math.max(2.3 / zoom, box.h * 0.18));
}

export function getHandlePositions(box, zoom = 1) {
  const hw = box.w / 2;
  const hh = box.h / 2;
  const minSide = handleRadius(box, zoom) * 5;
  return {
    nw: [-hw, -hh],
    ne: [hw, -hh],
    se: [hw, hh],
    sw: [-hw, hh],
    ...(box.w >= minSide && { n: [0, -hh], s: [0, hh] }),
    ...(box.h >= minSide && { e: [hw, 0], w: [-hw, 0] }),
  };
}

function _toLocal(px, py, layer) {
  const cx = layer.box.x + layer.box.w / 2;
  const cy = layer.box.y + layer.box.h / 2;
  const rad = -((Number(layer.angleDeg) || 0) * Math.PI) / 180;
  const dx = px - cx;
  const dy = py - cy;
  return [
    dx * Math.cos(rad) - dy * Math.sin(rad),
    dx * Math.sin(rad) + dy * Math.cos(rad),
  ];
}

export function hitTestHandle(px, py, layer, zoom) {
  const tol = (HANDLE_SCREEN_RADIUS + 3) / zoom;
  const [lx, ly] = _toLocal(px, py, layer);
  const rotY = -layer.box.h / 2 - ROTATE_HANDLE_OFFSET_PX / zoom;
  if (Math.hypot(lx, ly - rotY) <= tol) {
    return "rotate";
  }
  // Thin lines need a draggable interior even when the top and bottom hit zones overlap.
  if (Math.abs(lx) < layer.box.w * 0.32 && Math.abs(ly) < layer.box.h * 0.32) return null;
  const handles = getHandlePositions(layer.box, zoom);
  let closest = null, best = tol;
  for (const [name, [hx, hy]] of Object.entries(handles)) {
    const distance = Math.hypot(lx - hx, ly - hy);
    if (distance <= best) { best = distance; closest = name; }
  }
  return closest;
}

export function hitTestLayer(px, py, state) {
  const ordered = [
    ...state.layers.filter((l) => state.selectedIds.includes(l.id)).reverse(),
    ...state.layers.filter((l) => !state.selectedIds.includes(l.id)).reverse(),
  ];
  for (const layer of ordered) {
    if (!layer.visible) continue;
    const [lx, ly] = _toLocal(px, py, layer);
    const pad = 4 / Math.max(0.25, state.zoom);
    if (
      Math.abs(lx) <= layer.box.w / 2 + pad &&
      Math.abs(ly) <= layer.box.h / 2 + pad
    ) {
      return layer;
    }
  }
  return null;
}

/**
 * Compute scaleX factor so `layer.originalText` rendered with the layer's current
 * font/size/weight/letterSpacing matches the original ink footprint width.
 */
export function computeFitOriginalScaleX(state, layer) {
  const refText = String(layer.originalText || layer.text || "").trim();
  if (!refText) return null;
  const st = layer.style || {};
  const isVertical = Boolean(st.vertical ?? st.hints?.isVertical);
  if (isVertical) return null;
  const targetW = Number(layer.erase?.inkBbox?.w) || Number(layer.box?.w) || 0;
  if (targetW < 6) return null;

  const fontSize = Math.max(6, Number(st.fontSize) || 20);
  const fontWeight = Math.max(100, Math.min(900, Math.round(Number(st.fontWeight) || 400)));
  const fontStyleKw = st.nativeItalic ? "italic" : "normal";
  const letterSpacing = Number(st.letterSpacing) || 0;
  const mctx = _getMeasureCtx();
  mctx.font = `${fontStyleKw} ${fontWeight} ${fontSize}px ${getCssFontStack(state, st.fontId)}`;
  const measuredW = _measureLineWidth(mctx, refText, letterSpacing);
  if (measuredW < 4) return null;
  return Math.max(0.5, Math.min(1.6, Math.round((targetW / measuredW) * 100) / 100));
}

export class CanvasStageController {
  constructor(canvas, stageEl, state, callbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.stageEl = stageEl;
    this.state = state;
    this.callbacks = callbacks;
    this.motion = new ViewMotion(state);
    this.hoveredLayerId = null;
    this.draftBox = null;
    this._drag = null;
    this._raf = 0;
    this._cursorRaf = 0;
    this._pendingCursor = null;
    this._cursorInBounds = false;
    this._lastCursorPx = -1;
    this._lastCursorPy = -1;
    this._hoverPos = null;
    this._origSampleCanvas = null;
    this._origSampleCtx = null;
    this._canvasRect = null;
    this._splitHandleEl = null;

    const initRect = this.stageEl.getBoundingClientRect();
    this._stageW = Math.max(1, Math.floor(initRect.width || this.stageEl.clientWidth || 1));
    this._stageH = Math.max(1, Math.floor(initRect.height || this.stageEl.clientHeight || 1));

    this._onWindowResize = () => {
      this._canvasRect = null;
    };
    this._onWindowScroll = () => {
      this._canvasRect = null;
    };

    this._bindEvents();
    window.addEventListener("resize", this._onWindowResize);
    window.addEventListener("scroll", this._onWindowScroll, { capture: true, passive: true });
    this._resizeObserver = new ResizeObserver((entries) => {
      const oldWidth = this._stageW;
      const oldHeight = this._stageH;
      const entry = entries?.[0];
      if (entry?.contentRect) {
        this._stageW = Math.max(1, Math.floor(entry.contentRect.width));
        this._stageH = Math.max(1, Math.floor(entry.contentRect.height));
      } else {
        const rect = this.stageEl.getBoundingClientRect();
        this._stageW = Math.max(1, Math.floor(rect.width || this.stageEl.clientWidth || 1));
        this._stageH = Math.max(1, Math.floor(rect.height || this.stageEl.clientHeight || 1));
      }
      this._canvasRect = null;
      if (this.state.imageEl && (oldWidth !== this._stageW || oldHeight !== this._stageH)) {
        const { zoom, panX, panY } = this.state;
        const fit = this._lastFit;
        const fitting = this.motion.target === fit;
        this.motion.target = null;
        if (fit && (fitting || (zoom === fit.zoom && panX === fit.panX && panY === fit.panY))) {
          this.fitToViewport();
          this.callbacks.onViewportResize?.();
          return;
        }
        // Preserve the point under the viewport center after a manual zoom or pan.
        this.state.panX += (this._stageW - oldWidth) / 2;
        this.state.panY += (this._stageH - oldHeight) / 2;
        this.callbacks.onViewportResize?.();
      }
      this.render();
    });
    this._resizeObserver.observe(this.stageEl);
  }

  destroy() {
    this._resizeObserver.disconnect();
    window.removeEventListener("resize", this._onWindowResize);
    window.removeEventListener("scroll", this._onWindowScroll, { capture: true });
    if (this._raf) {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
    }
    if (this._cursorRaf) {
      cancelAnimationFrame(this._cursorRaf);
      this._cursorRaf = 0;
    }
    this._pendingCursor = null;
    this._canvasRect = null;
  }

  _getCanvasRect() {
    if (this._canvasRect === null) {
      this._canvasRect = this.canvas.getBoundingClientRect();
    }
    return this._canvasRect;
  }

  setBaseImage(imgEl) {
    this.motion.target = null;
    this.touch = new TouchView(this.state);
    this._drag = this.draftBox = null;
    this.hoveredLayerId = null;
    this._origSampleCanvas = document.createElement("canvas");
    this._origSampleCanvas.width = imgEl.naturalWidth;
    this._origSampleCanvas.height = imgEl.naturalHeight;
    this._origSampleCtx = this._origSampleCanvas.getContext("2d", { willReadFrequently: true });
    this._origSampleCtx.drawImage(imgEl, 0, 0);
    this._lastCursorPx = -1;
    this._lastCursorPy = -1;
  }

  get sourcePixels() {
    return this._origSampleCtx;
  }

  samplePixelHex(imgX, imgY) {
    if (!this._origSampleCtx || !this.state.imageEl) return null;
    const x = Math.max(0, Math.min(this.state.imageWidth - 1, Math.floor(imgX)));
    const y = Math.max(0, Math.min(this.state.imageHeight - 1, Math.floor(imgY)));
    const data = this._origSampleCtx.getImageData(x, y, 1, 1).data;
    const hex = (v) => v.toString(16).padStart(2, "0");
    return `#${hex(data[0])}${hex(data[1])}${hex(data[2])}`;
  }

  _scheduleCursorInfo(inBounds, ix = 0, iy = 0) {
    if (inBounds) {
      this._pendingCursor = { inBounds: true, ix, iy };
    } else {
      if (!this._cursorInBounds && !this._pendingCursor?.inBounds) return;
      this._pendingCursor = { inBounds: false, ix: 0, iy: 0 };
    }
    if (this._cursorRaf) return;
    this._cursorRaf = requestAnimationFrame(() => {
      this._cursorRaf = 0;
      const pending = this._pendingCursor;
      this._pendingCursor = null;
      if (!pending || !this.state.imageEl) return;
      if (pending.inBounds) {
        const px = Math.max(0, Math.min(this.state.imageWidth - 1, Math.floor(pending.ix)));
        const py = Math.max(0, Math.min(this.state.imageHeight - 1, Math.floor(pending.iy)));
        if (this._cursorInBounds && px === this._lastCursorPx && py === this._lastCursorPy) {
          return;
        }
        this._cursorInBounds = true;
        this._lastCursorPx = px;
        this._lastCursorPy = py;
        const hex = this.samplePixelHex(px, py);
        this.callbacks.onCursorInfo?.(px, py, hex);
      } else {
        this._cursorInBounds = false;
        this._lastCursorPx = -1;
        this._lastCursorPy = -1;
        this.callbacks.onCursorInfo?.(null, null, null);
      }
    });
  }

  _refreshHoverFromScreen() {
    if (!this._hoverPos || !this.state.imageEl) return;
    const { sx, sy } = this._hoverPos;
    const ix = (sx - this.state.panX) / this.state.zoom;
    const iy = (sy - this.state.panY) / this.state.zoom;
    if (ix >= 0 && iy >= 0 && ix < this.state.imageWidth && iy < this.state.imageHeight) {
      this._hoverPos = { sx, sy, ix, iy };
      this._scheduleCursorInfo(true, ix, iy);
    } else {
      this._hoverPos = null;
      this._scheduleCursorInfo(false);
    }
  }

  fitToViewport(animate = false) {
    if (!this.state.imageEl) return;
    const rect = this.stageEl.getBoundingClientRect();
    this._stageW = Math.max(1, Math.floor(rect.width || this.stageEl.clientWidth || 1));
    this._stageH = Math.max(1, Math.floor(rect.height || this.stageEl.clientHeight || 1));
    const availW = Math.max(120, this._stageW - 48);
    const availH = Math.max(120, this._stageH - 64);
    const zoom = Math.min(availW / this.state.imageWidth, availH / this.state.imageHeight, 2.5);
    this._lastFit = {
      zoom,
      panX: (this._stageW - this.state.imageWidth * zoom) / 2,
      panY: (this._stageH - 28 - this.state.imageHeight * zoom) / 2,
    };
    this.motion.move(this._lastFit, animate ? 225 : 0);
    this._viewChanged();
    this.requestRender();
  }

  _viewChanged() {
    this._refreshHoverFromScreen();
    this.callbacks.onViewChange?.();
  }

  zoomAt(screenX, screenY, amount, absolute = false, duration = 175) {
    if (!this.state.imageEl || this._drag) return;
    const min = Math.min(0.08, this._lastFit?.zoom ?? 0.08);
    this.motion.zoomAt(screenX, screenY, amount, min, absolute, duration);
    if (!this.motion.target) this._viewChanged();
    this.requestRender();
  }

  zoomCenter(amount, absolute = false) {
    this.zoomAt(this._stageW / 2, (this._stageH - 28) / 2, amount, absolute);
  }

  revealLayer(layer, bottom = 0, right = 0) {
    if (!layer?.visible || this._drag) return;
    this.motion.reveal(layer.box, this._stageW - right, this._stageH - 28 - bottom);
    if (!this.motion.target) this._viewChanged();
    this.requestRender();
  }

  screenToImage(clientX, clientY) {
    const rect = this._getCanvasRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    return {
      sx,
      sy,
      ix: (sx - this.state.panX) / this.state.zoom,
      iy: (sy - this.state.panY) / this.state.zoom,
    };
  }

  requestRender() {
    if (this._raf) return;
    this._raf = requestAnimationFrame((time) => {
      this._raf = 0;
      if (this.motion.tick(time)) this._viewChanged();
      this.render();
      if (this.motion.target || this.motion.selectionProgress < 1) this.requestRender();
    });
  }

  render() {
    const cssW = Math.max(1, this._stageW || 1);
    const cssH = Math.max(1, this._stageH || 1);
    const dpr = window.devicePixelRatio || 1;
    if (
      this.canvas.width !== Math.floor(cssW * dpr) ||
      this.canvas.height !== Math.floor(cssH * dpr)
    ) {
      this.canvas.width = Math.floor(cssW * dpr);
      this.canvas.height = Math.floor(cssH * dpr);
    }

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    if (!this.state.imageEl) return;

    const { zoom, panX, panY, imageWidth, imageHeight } = this.state;
    const showOrig = this.state.compareOriginal || this.state.spaceCompare;

    ctx.save();
    ctx.translate(panX, panY);
    ctx.scale(zoom, zoom);

    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.55)";
    ctx.shadowBlur = 18 * dpr;
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, imageWidth, imageHeight);
    ctx.restore();

    renderDocument(ctx, this.state, {
      showOriginalOnly: showOrig,
      onPatchReady: () => {
        this.requestRender();
        this.callbacks.onLayerReady?.();
      },
    });

    if (this.state.splitView && !showOrig) {
      const splitX = Math.max(0, Math.min(imageWidth, imageWidth * this.state.splitRatio));
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, splitX, imageHeight);
      ctx.clip();
      ctx.drawImage(this.state.imageEl, 0, 0, imageWidth, imageHeight);
      ctx.restore();
    }

    if (!showOrig && !this.state.cleanPreview) {
      if (this.state.splitView) {
        const splitX = Math.max(0, Math.min(imageWidth, imageWidth * this.state.splitRatio));
        ctx.save();
        ctx.beginPath();
        ctx.rect(splitX, -40 / zoom, imageWidth - splitX + 40 / zoom, imageHeight + 80 / zoom);
        ctx.clip();
        this._drawOverlays(ctx);
        ctx.restore();
      } else {
        this._drawOverlays(ctx);
      }
    }

    ctx.restore();
    if (this.state.activeTool === "eyedropper" && this._hoverPos) {
      this._drawEyedropperLoupe(ctx, cssW, cssH);
    }
    this._syncSplitHandlePosition(cssW);
  }

  _drawEyedropperLoupe(ctx, cssW, cssH) {
    if (!this._origSampleCanvas || !this._hoverPos) return;
    const { sx, sy, ix, iy } = this._hoverPos;
    const px = Math.floor(ix);
    const py = Math.floor(iy);
    if (px < 0 || py < 0 || px >= this.state.imageWidth || py >= this.state.imageHeight) return;

    const hex = this.samplePixelHex(px, py) || "#000000";
    const grid = 9;
    const half = Math.floor(grid / 2);
    const radius = 50;
    const cell = (radius * 2) / grid;

    let lx = sx + radius + 22;
    let ly = sy - radius - 14;
    if (lx + radius + 8 > cssW) lx = sx - radius - 22;
    if (ly - radius - 8 < 0) ly = sy + radius + 22;
    if (ly + radius + 26 > cssH) ly = cssH - radius - 26;

    ctx.save();
    ctx.beginPath();
    ctx.arc(lx, ly, radius, 0, Math.PI * 2);
    ctx.fillStyle = "#0e1014";
    ctx.fill();
    ctx.save();
    ctx.clip();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(
      this._origSampleCanvas,
      px - half,
      py - half,
      grid,
      grid,
      lx - radius,
      ly - radius,
      radius * 2,
      radius * 2,
    );
    // Faint 9x9 pixel grid so cells remain distinct even on pure white or solid cards.
    ctx.strokeStyle = "rgba(15, 18, 24, 0.14)";
    ctx.lineWidth = 0.75;
    ctx.beginPath();
    for (let i = 1; i < grid; i += 1) {
      const gx = lx - radius + i * cell;
      const gy = ly - radius + i * cell;
      ctx.moveTo(gx, ly - radius);
      ctx.lineTo(gx, ly + radius);
      ctx.moveTo(lx - radius, gy);
      ctx.lineTo(lx + radius, gy);
    }
    ctx.stroke();
    // Highlight center pixel reticle.
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(lx - cell / 2, ly - cell / 2, cell, cell);
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = 1;
    ctx.strokeRect(lx - cell / 2 - 1, ly - cell / 2 - 1, cell + 2, cell + 2);
    ctx.restore();

    ctx.beginPath();
    ctx.arc(lx, ly, radius, 0, Math.PI * 2);
    ctx.lineWidth = 5;
    ctx.strokeStyle = hex;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(lx, ly, radius + 2.5, 0, Math.PI * 2);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "rgba(15, 18, 24, 0.78)";
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(lx, ly, radius - 2.5, 0, Math.PI * 2);
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(15, 18, 24, 0.3)";
    ctx.stroke();

    // Hex readout pill beneath loupe.
    const pillW = 68;
    const pillH = 20;
    const pyPill = ly + radius + 5;
    ctx.fillStyle = "rgba(12, 12, 16, 0.94)";
    ctx.beginPath();
    ctx.roundRect(lx - pillW / 2, pyPill, pillW, pillH, 999);
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.22)";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = "#f4f4f6";
    ctx.font = "600 10.5px ui-monospace, Consolas, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(hex.toUpperCase(), lx, pyPill + pillH / 2);
    ctx.restore();
  }

  _syncSplitHandlePosition(cssW) {
    const handle = this._splitHandleEl || (this._splitHandleEl = document.getElementById("split-handle"));
    if (!handle) return;
    if (
      !this.state.imageEl ||
      !this.state.splitView ||
      this.state.compareOriginal ||
      this.state.spaceCompare
    ) {
      handle.hidden = true;
      return;
    }
    const leftPx = this.state.panX + this.state.imageWidth * this.state.splitRatio * this.state.zoom;
    const clamped = Math.max(0, Math.min(cssW, leftPx));
    handle.style.transform = `translate3d(${clamped}px, 0, 0) translateX(-50%)`;
    handle.setAttribute("aria-valuenow", String(Math.round(this.state.splitRatio * 100)));
    handle.hidden = false;
  }

  _drawOverlays(ctx) {
    const inv = 1 / this.state.zoom;
    const selSet = new Set(this.state.selectedIds);

    for (const layer of this.state.layers) {
      if (!layer.visible) continue;
      const isSelected = selSet.has(layer.id);
      const isHovered = this.hoveredLayerId === layer.id;

      ctx.save();
      const cx = layer.box.x + layer.box.w / 2;
      const cy = layer.box.y + layer.box.h / 2;
      const radius = Math.hypot(layer.box.w, layer.box.h) * this.state.zoom / 2 + 34;
      const sx = cx * this.state.zoom + this.state.panX;
      const sy = cy * this.state.zoom + this.state.panY;
      if (sx < -radius || sy < -radius || sx > this._stageW + radius || sy > this._stageH + radius) {
        ctx.restore();
        continue;
      }
      ctx.translate(cx, cy);
      ctx.rotate(((Number(layer.angleDeg) || 0) * Math.PI) / 180);

      if (isSelected) {
        const settle = this._drag?.moved ? 1 : this.motion.selectionProgress;
        const inset = (1 - settle) * 5 * inv;
        ctx.globalAlpha = 0.64 + 0.36 * settle;
        ctx.scale(1 + inset / layer.box.w, 1 + inset / layer.box.h);
        // Dual stroke remains visible on both light and dark backgrounds.
        ctx.setLineDash([]);
        ctx.strokeStyle = "rgba(9, 9, 11, 0.62)";
        ctx.lineWidth = 2.8 * inv;
        ctx.strokeRect(-layer.box.w / 2, -layer.box.h / 2, layer.box.w, layer.box.h);
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.4 * inv;
        ctx.strokeRect(-layer.box.w / 2, -layer.box.h / 2, layer.box.w, layer.box.h);
      } else if (isHovered) {
        ctx.setLineDash([4 * inv, 3 * inv]);
        ctx.strokeStyle = "rgba(9, 9, 11, 0.45)";
        ctx.lineWidth = 2.4 * inv;
        ctx.strokeRect(-layer.box.w / 2, -layer.box.h / 2, layer.box.w, layer.box.h);
        ctx.strokeStyle = "#f4f4f5";
        ctx.lineWidth = 1.2 * inv;
        ctx.strokeRect(-layer.box.w / 2, -layer.box.h / 2, layer.box.w, layer.box.h);
      } else if (layer.enabled) {
        ctx.strokeStyle = "rgba(34, 197, 94, 0.85)";
        ctx.lineWidth = 1.25 * inv;
        ctx.setLineDash([]);
        ctx.strokeRect(-layer.box.w / 2, -layer.box.h / 2, layer.box.w, layer.box.h);
      } else {
        // Mid-zinc neutral dash stays softly visible on both light and dark screenshots.
        ctx.strokeStyle = "rgba(113, 113, 122, 0.36)";
        ctx.lineWidth = 1 * inv;
        ctx.setLineDash([3 * inv, 3 * inv]);
        ctx.strokeRect(-layer.box.w / 2, -layer.box.h / 2, layer.box.w, layer.box.h);
      }

      if (isSelected && this.state.selectedIds.length === 1) {
        ctx.setLineDash([]);
        const r = handleRadius(layer.box, this.state.zoom);
        const rotY = -layer.box.h / 2 - ROTATE_HANDLE_OFFSET_PX * inv;
        ctx.beginPath();
        ctx.moveTo(0, -layer.box.h / 2);
        ctx.lineTo(0, rotY);
        ctx.strokeStyle = "rgba(9, 9, 11, 0.55)";
        ctx.lineWidth = 2.2 * inv;
        ctx.stroke();
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.1 * inv;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(0, rotY, r * 0.9, 0, Math.PI * 2);
        ctx.fillStyle = "#ffffff";
        ctx.fill();
        ctx.strokeStyle = "#09090b";
        ctx.lineWidth = 1.3 * inv;
        ctx.stroke();

        const handles = getHandlePositions(layer.box, this.state.zoom);
        for (const [hx, hy] of Object.values(handles)) {
          ctx.beginPath();
          ctx.arc(hx, hy, r * 0.95, 0, Math.PI * 2);
          ctx.fillStyle = "#ffffff";
          ctx.fill();
          ctx.strokeStyle = "#09090b";
          ctx.lineWidth = 1.35 * inv;
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    if (this.draftBox) {
      ctx.save();
      ctx.strokeStyle = "#f0b44c";
      ctx.fillStyle = "rgba(240, 180, 76, 0.16)";
      ctx.lineWidth = 1.6 * inv;
      ctx.setLineDash([5 * inv, 4 * inv]);
      ctx.fillRect(this.draftBox.x, this.draftBox.y, this.draftBox.w, this.draftBox.h);
      ctx.strokeRect(this.draftBox.x, this.draftBox.y, this.draftBox.w, this.draftBox.h);
      ctx.restore();
    }
  }

  async exportBlob(mimeType = "image/png", quality = 0.92) {
    if (!this.state.imageEl) throw new Error("请先打开一张图片。");
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready;
    }

    // Explicitly decode every enabled layer patch before drawing so export never drops an erase patch.
    const patchUrls = [
      ...new Set(
        this.state.layers
          .filter((l) => l.visible && l.enabled && l.erase?.patchDataUrl)
          .map((l) => l.erase.patchDataUrl),
      ),
    ];
    await Promise.all([
      waitForLineRasters(this.state.layers, this.state),
      ...patchUrls.map((url) => waitForPatchImage(this.state, url)),
    ]);

    const out = document.createElement("canvas");
    out.width = this.state.imageWidth;
    out.height = this.state.imageHeight;
    const octx = out.getContext("2d");
    // Resolve local compression asynchronously but preserve the layer order.
    const pending = this.state.jpegQuality ? [] : null;
    renderDocument(octx, this.state, { pending });
    if (pending) {
      await Promise.all(pending.map(job => job.ready));
      for (const job of pending) job.draw();
    }

    return new Promise((resolve, reject) => {
      out.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(new Error("浏览器导出图片失败。"));
        },
        mimeType,
        mimeType === "image/png" ? undefined : quality,
      );
    });
  }

  isOriginalAt(ix) {
    const { compareOriginal, spaceCompare, splitView, imageWidth, splitRatio } = this.state;
    return this.state.cleanPreview || compareOriginal || spaceCompare || (splitView && ix < imageWidth * splitRatio);
  }

  selectedMovableLayers() {
    const ids = new Set(this.state.selectedIds);
    return this.state.layers.filter((l) => l.visible && ids.has(l.id));
  }

  _cancelDrag() {
    const drag = this._drag;
    this._drag = this.draftBox = null;
    if (drag?.moved) {
      const layer = this.state.layers.find((l) => l.id === drag.layerId);
      if (drag.type === "move") {
        for (const { layer, x, y } of drag.origins) Object.assign(layer.box, { x, y });
      } else if (layer && drag.origBox) {
        Object.assign(layer.box, drag.origBox);
        layer.angleDeg = drag.origAngle;
      }
      if (layer) this.callbacks.onGeometryChange?.(layer, false);
    }
    this.requestRender();
  }

  _bindEvents() {
    this.canvas.addEventListener("wheel", (e) => {
      if (!this.state.imageEl) return;
      e.preventDefault();
      const rect = this._getCanvasRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      if (e.deltaY) this.zoomAt(sx, sy, wheelFactor(e), false, 130);
    }, { passive: false });

    this.canvas.addEventListener("pointerdown", (e) => {
      this.motion.target = null;
      if (!this.state.imageEl) return;
      const { sx, sy, ix, iy } = this.screenToImage(e.clientX, e.clientY);

      if (e.pointerType === "touch") {
        this.canvas.setPointerCapture(e.pointerId);
        if (this.touch.start(e.pointerId, sx, sy)) {
          this._cancelDrag();
          return;
        }
      }

      if (e.button === 1 || (e.button === 0 && (e.altKey || this.isOriginalAt(ix)))) {
        this._drag = {
          type: "pan",
          startSX: sx,
          startSY: sy,
          origPanX: this.state.panX,
          origPanY: this.state.panY,
        };
        this.canvas.setPointerCapture(e.pointerId);
        return;
      }

      if (e.button !== 0) return;

      if (this.state.activeTool === "eyedropper") {
        const hex = this.samplePixelHex(ix, iy);
        if (hex) this.callbacks.onEyedropPick?.(hex);
        return;
      }

      if (this.state.activeTool === "box") {
        const cx = Math.max(0, Math.min(this.state.imageWidth, ix));
        const cy = Math.max(0, Math.min(this.state.imageHeight, iy));
        this.draftBox = { x: cx, y: cy, w: 0, h: 0 };
        this._drag = { type: "drawBox", startX: cx, startY: cy };
        this.canvas.setPointerCapture(e.pointerId);
        this.requestRender();
        return;
      }

      if (this.state.selectedIds.length === 1) {
        const sel = this.state.layers.find((l) => l.id === this.state.selectedIds[0]);
        if (sel && sel.visible) {
          const handle = hitTestHandle(ix, iy, sel, this.state.zoom);
          if (handle) {
            this._drag = {
              type: handle === "rotate" ? "rotate" : "resize",
              handle,
              layerId: sel.id,
              origBox: { ...sel.box },
              origAngle: Number(sel.angleDeg) || 0,
              startIX: ix,
              startIY: iy,
              moved: false,
            };
            this.canvas.setPointerCapture(e.pointerId);
            return;
          }
        }
      }

      const hit = hitTestLayer(ix, iy, this.state);
      if (hit) {
        if (e.shiftKey) {
          this.callbacks.onToggleSelectLayer?.(hit.id);
          if (!this.state.selectedIds.includes(hit.id)) return;
        } else if (!this.state.selectedIds.includes(hit.id)) {
          this.callbacks.onSelectLayer?.(hit.id);
        }
        this._drag = {
          type: "move",
          layerId: hit.id,
          origins: this.selectedMovableLayers().map((layer) => ({
            layer, x: layer.box.x, y: layer.box.y,
          })),
          startIX: ix,
          startIY: iy,
          moved: false,
        };
        this.canvas.setPointerCapture(e.pointerId);
        this.requestRender();
      } else {
        this.callbacks.onSelectLayer?.(null);
        this._drag = {
          type: "pan",
          startSX: sx,
          startSY: sy,
          origPanX: this.state.panX,
          origPanY: this.state.panY,
        };
        this.canvas.setPointerCapture(e.pointerId);
      }
    });

    this.canvas.addEventListener("pointermove", (e) => {
      if (!this.state.imageEl) return;
      const { sx, sy, ix, iy } = this.screenToImage(e.clientX, e.clientY);
      if (e.pointerType === "touch" &&
          this.touch.update(e.pointerId, sx, sy, Math.min(0.08, this._lastFit?.zoom ?? 0.08))) {
        this._hoverPos = this.hoveredLayerId = null;
        this._viewChanged();
        this.requestRender();
        return;
      }

      if (ix >= 0 && iy >= 0 && ix < this.state.imageWidth && iy < this.state.imageHeight) {
        this._hoverPos = { sx, sy, ix, iy };
        this._scheduleCursorInfo(true, ix, iy);
      } else {
        this._hoverPos = null;
        this._scheduleCursorInfo(false);
      }

      if (!this._drag) {
        if (this.isOriginalAt(ix)) {
          this.canvas.style.cursor = "grab";
          if (this.hoveredLayerId || this.state.activeTool === "eyedropper") this.requestRender();
          this.hoveredLayerId = null;
          return;
        }
        if (this.state.activeTool === "eyedropper" || this.state.activeTool === "box") {
          this.canvas.style.cursor = "crosshair";
          if (this.state.activeTool === "eyedropper") this.requestRender();
          return;
        }
        let cursor = "default";
        if (this.state.selectedIds.length === 1) {
          const sel = this.state.layers.find((l) => l.id === this.state.selectedIds[0]);
          const h = sel && sel.visible ? hitTestHandle(ix, iy, sel, this.state.zoom) : null;
          if (h === "rotate") cursor = "grab";
          else if (h === "n" || h === "s") cursor = "ns-resize";
          else if (h === "e" || h === "w") cursor = "ew-resize";
          else if (h === "nw" || h === "se") cursor = "nwse-resize";
          else if (h === "ne" || h === "sw") cursor = "nesw-resize";
        }
        const hovered = hitTestLayer(ix, iy, this.state);
        const nextHoverId = hovered ? hovered.id : null;
        if (cursor === "default" && hovered) cursor = "move";
        this.canvas.style.cursor = cursor;
        if (nextHoverId !== this.hoveredLayerId) {
          this.hoveredLayerId = nextHoverId;
          this.requestRender();
        }
        return;
      }

      const d = this._drag;
      if (d.type === "pan") {
        this.state.panX = d.origPanX + (sx - d.startSX);
        this.state.panY = d.origPanY + (sy - d.startSY);
        this.requestRender();
        return;
      }

      if (this.isOriginalAt(ix)) return;
      if (d.type === "drawBox") {
        const cx = Math.max(0, Math.min(this.state.imageWidth, ix));
        const cy = Math.max(0, Math.min(this.state.imageHeight, iy));
        this.draftBox = {
          x: Math.min(d.startX, cx),
          y: Math.min(d.startY, cy),
          w: Math.abs(cx - d.startX),
          h: Math.abs(cy - d.startY),
        };
        this.requestRender();
        return;
      }

      const layer = this.state.layers.find((l) => l.id === d.layerId);
      if (!layer) return;

      if (d.type === "move") {
        const dx = ix - d.startIX;
        const dy = iy - d.startIY;
        if (!d.moved && Math.hypot(dx, dy) < 1.5) return;
        d.moved = true;
        // Preserve each glyph's original fractional origin during a drag.
        const offsetX = Math.round(dx);
        const offsetY = Math.round(dy);
        for (const origin of d.origins) {
          origin.layer.box.x = origin.x + offsetX;
          origin.layer.box.y = origin.y + offsetY;
        }
        this.callbacks.onGeometryChange?.(layer, false);
        this.requestRender();
        return;
      }

      if (d.type === "rotate") {
        const cx = d.origBox.x + d.origBox.w / 2;
        const cy = d.origBox.y + d.origBox.h / 2;
        let deg = (Math.atan2(iy - cy, ix - cx) * 180) / Math.PI + 90;
        if (deg > 180) deg -= 360;
        if (e.shiftKey) deg = Math.round(deg / 15) * 15;
        else if (Math.abs(deg) < 2) deg = 0;
        layer.angleDeg = Math.round(deg * 2) / 2;
        d.moved = true;
        this.callbacks.onGeometryChange?.(layer, false);
        this.requestRender();
        return;
      }

      if (d.type === "resize") {
        // Resize in the layer's local unrotated frame so the opposite edge stays anchored.
        const b = d.origBox;
        const rad = (d.origAngle * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const wdx = ix - d.startIX;
        const wdy = iy - d.startIY;
        const ldx = wdx * cos + wdy * sin;
        const ldy = -wdx * sin + wdy * cos;

        let lx0 = -b.w / 2;
        let ly0 = -b.h / 2;
        let lx1 = b.w / 2;
        let ly1 = b.h / 2;
        if (d.handle.includes("w")) lx0 += ldx;
        if (d.handle.includes("e")) lx1 += ldx;
        if (d.handle.includes("n")) ly0 += ldy;
        if (d.handle.includes("s")) ly1 += ldy;

        if (lx1 - lx0 < 6) {
          if (d.handle.includes("w")) lx0 = lx1 - 6;
          else lx1 = lx0 + 6;
        }
        if (ly1 - ly0 < 6) {
          if (d.handle.includes("n")) ly0 = ly1 - 6;
          else ly1 = ly0 + 6;
        }

        const newW = lx1 - lx0;
        const newH = ly1 - ly0;
        const dlcx = (lx0 + lx1) / 2;
        const dlcy = (ly0 + ly1) / 2;
        const origCx = b.x + b.w / 2;
        const origCy = b.y + b.h / 2;
        const newCx = origCx + dlcx * cos - dlcy * sin;
        const newCy = origCy + dlcx * sin + dlcy * cos;

        layer.box.x = Math.round(newCx - newW / 2);
        layer.box.y = Math.round(newCy - newH / 2);
        layer.box.w = Math.round(newW);
        layer.box.h = Math.round(newH);
        d.moved = true;
        this.callbacks.onGeometryChange?.(layer, false);
        this.requestRender();
      }
    });

    const finishDrag = (e) => {
      if (e.pointerType === "touch" && this.touch?.end(e.pointerId)) return;
      if (!this._drag) return;
      if (e.type === "pointercancel") {
        this._cancelDrag();
        return;
      }
      const d = this._drag;
      this._drag = null;
      if (this.canvas.hasPointerCapture(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }

      if (d.type === "drawBox") {
        const box = this.draftBox;
        this.draftBox = null;
        this.requestRender();
        if (box && box.w >= 8 && box.h >= 8) {
          this.callbacks.onBoxDrawn?.({
            x: Math.round(box.x),
            y: Math.round(box.y),
            w: Math.round(box.w),
            h: Math.round(box.h),
          });
        }
        return;
      }

      if ((d.type === "move" || d.type === "resize" || d.type === "rotate") && d.moved) {
        const layer = this.state.layers.find((l) => l.id === d.layerId);
        if (layer) {
          this.callbacks.onGeometryChange?.(layer, true, d.type === "resize");
        }
      }
    };

    this.canvas.addEventListener("pointerup", finishDrag);
    this.canvas.addEventListener("pointercancel", finishDrag);
    this.canvas.addEventListener("pointerleave", () => {
      if (this._cursorRaf) {
        cancelAnimationFrame(this._cursorRaf);
        this._cursorRaf = 0;
      }
      this._pendingCursor = null;
      if (this.hoveredLayerId) {
        this.hoveredLayerId = null;
        this.requestRender();
      }
      this._cursorInBounds = false;
      this._lastCursorPx = -1;
      this._lastCursorPy = -1;
      if (this._hoverPos) {
        this._hoverPos = null;
        if (this.state.activeTool === "eyedropper") this.requestRender();
      }
      this.callbacks.onCursorInfo?.(null, null, null);
    });

    this.canvas.addEventListener("dblclick", (e) => {
      if (!this.state.imageEl || this.state.activeTool !== "select") return;
      const { ix, iy } = this.screenToImage(e.clientX, e.clientY);
      if (this.isOriginalAt(ix)) return;
      const hit = hitTestLayer(ix, iy, this.state);
      if (hit) {
        this.callbacks.onDoubleClickLayer?.(hit.id);
      }
    });
  }
}
