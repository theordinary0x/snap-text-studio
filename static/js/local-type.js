import { request as fetch } from "./web/api.js?v=08759346a813";
// Per-layer masks live outside undo snapshots. A recently requested mask is
// valid only for this exact face, size and text, never for a later edit.
const jobs = new WeakMap();
const documents = new WeakMap();
const MAX_MASKS = 32;
const MAX_MASK_PIXELS = 1_000_000;

// Only retain the browser's draw parameters in undo history. Candidate lists,
// source text and image data would make each snapshot unnecessarily large.
function browserPreview(calibration) {
  if (!calibration) return null;
  const { fontId, fontSize, fontWeight, nativeItalic, scaleX, letterSpacing,
    slantDeg, blurPx, inkOffsetX, baselineOffset, color, hints } = calibration;
  const { referenceSize, strokeFit, sampleFit } = hints;
  return { fontId, fontSize, fontWeight, nativeItalic, scaleX, letterSpacing,
    slantDeg, blurPx, inkOffsetX, baselineOffset, color,
    hints: { referenceSize, strokeFit, sampleFit } };
}

export function previewStyle(layer, raster) {
  const s = layer.style;
  const face = s.hints?.localFace;
  if (raster || !face?.preview || !matchesFace(layer) || s.blurPx ||
      s.inkOffsetX !== face.inkOffsetX || s.baselineOffset !== face.baselineOffset) return s;
  const color = s.color === face.color ? face.preview.color : s.color;
  return { ...s, ...face.preview, color };
}

export function chooseRaster(state, style, calibration) {
  const p = style.hints?.typeProbe;
  delete style.hints?.typeProbe;
  if (calibration) {
    delete calibration.hints.typeProbe;
    Object.assign(style, calibration);
  }
  const score = calibration?.hints.rasterScore || 0;
  if (!p || !state.fontById.has(p.fontId) || p.score < Math.max(0.989, score + 0.002)) return;
  const { faceId, score: nativeScore, ...params } = p;
  const preview = browserPreview(calibration);
  style.hints = { ...style.hints };
  delete style.hints.strokeFit;
  delete style.hints.sampleFit;
  Object.assign(style, params, { scaleX: 1, letterSpacing: 0, slantDeg: 0, blurPx: 0 });
  style.suggestedFontIds = [...new Set([p.fontId, ...(style.suggestedFontIds || [])])].slice(0, 24);
  Object.assign(style.hints, {
    rasterScore: nativeScore,
    referenceSize: p.fontSize,
    localFace: {
      faceId, familyId: p.fontId, fontWeight: p.fontWeight, nativeItalic: p.nativeItalic,
      color: p.color, inkOffsetX: p.inkOffsetX, baselineOffset: p.baselineOffset, preview,
    },
  });
}

function matchesFace(layer) {
  const s = layer.style;
  const face = s.hints?.localFace;
  const text = layer.text || "";
  return face && layer.visible && layer.enabled && text.trim() && text.length <= 128 &&
    !/[\n\r\0]/.test(text) && s.fontId === face.familyId && s.fontWeight === face.fontWeight &&
    s.nativeItalic === face.nativeItalic && !s.vertical && !s.slantDeg && !s.letterSpacing &&
    s.scaleX === 1 && !s.strokeWidth && s.align === "left" && s.verticalAlign === "middle" &&
    s.fontSize === s.hints.referenceSize && Number.isFinite(s.baselineOffset);
}

function query(layer) {
  if (!matchesFace(layer)) return null;
  const { text, style: s } = layer;
  const face = s.hints.localFace;
  return JSON.stringify({
    text, faceId: face.faceId, fontWeight: face.fontWeight, fontSize: s.fontSize,
  });
}

// Reuse a completed alpha mask after undo without sharing its text or pixels
// with another document. A font refresh invalidates outstanding jobs as well.
function documentCache(state) {
  if (!state?.imageEl) return null;
  const { imageEl, sessionId, fontLoadEpoch } = state;
  let cache = documents.get(imageEl);
  if (!cache || cache.sessionId !== sessionId || cache.epoch !== fontLoadEpoch) {
    cache = { sessionId, epoch: fontLoadEpoch, token: Symbol(), masks: new Map(), pixels: 0 };
    documents.set(imageEl, cache);
  }
  return cache;
}

function remember(cache, body, mask) {
  if (!cache || !mask || cache.masks.has(body)) return;
  const pixels = mask.image.naturalWidth * mask.image.naturalHeight;
  if (pixels > MAX_MASK_PIXELS) return;
  cache.masks.set(body, mask);
  cache.pixels += pixels;
  while (cache.masks.size > MAX_MASKS || cache.pixels > MAX_MASK_PIXELS) {
    const [key, { image }] = cache.masks.entries().next().value;
    cache.pixels -= image.naturalWidth * image.naturalHeight;
    cache.masks.delete(key);
  }
}

async function fetchMask(body, signal) {
  const r = await fetch("/api/fonts/raster", {
    method: "POST", signal, body, headers: { "Content-Type": "application/json" },
  });
  if (!r.ok) throw new Error("字形请求失败 (" + r.status + ")");
  const { alpha, left, top } = await r.json();
  if (!alpha) return null; // a missing glyph requires the browser's fallback stack
  const image = new Image();
  image.src = alpha;
  await image.decode();
  return { image, left, top };
}

function getJob(layer, onReady, state) {
  const body = query(layer);
  const old = jobs.get(layer);
  if (!body) {
    old?.controller.abort();
    jobs.delete(layer);
    return null;
  }
  const cache = documentCache(state);
  if (body === old?.body && old.scope === cache?.token) {
    if (onReady && !old.settled) old.onReady = onReady;
    return old;
  }
  old?.controller.abort();
  const controller = new AbortController();
  // A hidden layer must not retain an entire obsolete font generation.
  const job = { controller, body, onReady, scope: cache?.token };
  jobs.set(layer, job);
  const cached = cache?.masks.get(body);
  if (cached) {
    cache.masks.delete(body);
    cache.masks.set(body, cached);
    job.mask = cached;
    job.settled = true;
    job.onReady = null;
    return job;
  }
  function current() {
    return !controller.signal.aborted && jobs.get(layer) === job && query(layer) === body &&
      (!cache || (documents.get(state.imageEl) === cache &&
        cache.epoch === state.fontLoadEpoch && cache.sessionId === state.sessionId));
  }
  job.ready = (async () => {
    try {
      if (onReady) await new Promise(resolve => setTimeout(resolve, 50));
      if (!current()) return;
      const mask = await fetchMask(body, controller.signal);
      if (!current()) return;
      job.mask = mask;
      remember(cache, body, mask);
    } catch (error) {
      if (!controller.signal.aborted) console.warn("已回退到浏览器文字渲染。", error);
    } finally {
      job.settled = true;
      if (job.mask && jobs.get(layer) === job) job.onReady?.();
      else if (jobs.get(layer) === job && !current()) jobs.delete(layer);
      job.onReady = null;
    }
  })();
  return job;
}

export function lineRaster(layer, onReady, state) {
  if (!layer.style.hints?.localFace) return null;
  const job = getJob(layer, onReady, state);
  if (!job?.mask) return null;
  const { image, left, top } = job.mask;
  const color = layer.style.color;
  if (job.tinted?.color === color) return job.tinted;
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  ctx.globalCompositeOperation = "source-in";
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  job.tinted = { canvas, left, top, color };
  return job.tinted;
}

export async function waitForLineRasters(layers, state) {
  const work = layers.filter(l => l.style.hints?.localFace && l.enabled && l.visible);
  for (let i = 0; i < work.length; i += 6) {
    await Promise.all(work.slice(i, i+6).map(l => getJob(l, null, state)?.ready));
  }
}
