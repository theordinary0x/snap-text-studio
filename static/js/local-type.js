import { request as fetch } from "./web/api.js";
// Per-layer masks live outside undo snapshots. A recently requested mask is
// valid only for this exact face, size and text, never for a later edit.
const jobs = new WeakMap();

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
  Object.assign(style, params, { scaleX: 1, letterSpacing: 0, slantDeg: 0, blurPx: 0 });
  style.suggestedFontIds = [...new Set([p.fontId, ...(style.suggestedFontIds || [])])].slice(0, 24);
  Object.assign(style.hints, {
    rasterScore: nativeScore,
    referenceSize: p.fontSize,
    localFace: {
      faceId, familyId: p.fontId, fontWeight: p.fontWeight, nativeItalic: p.nativeItalic,
    },
  });
}

function query(layer) {
  const s = layer.style;
  const face = s.hints?.localFace;
  const text = layer.text || "";
  if (!face || !layer.visible || !layer.enabled || !text.trim() || text.length > 128 ||
      /[\n\r\0]/.test(text) || s.fontId !== face.familyId || s.fontWeight !== face.fontWeight ||
      s.nativeItalic !== face.nativeItalic || s.vertical || s.slantDeg || s.letterSpacing ||
      s.scaleX !== 1 || s.strokeWidth || s.align !== "left" || s.verticalAlign !== "middle" ||
      s.fontSize !== s.hints.referenceSize || !Number.isFinite(s.baselineOffset)) return null;
  return JSON.stringify({
    text, faceId: face.faceId, fontWeight: face.fontWeight, fontSize: s.fontSize,
  });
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

function getJob(layer, onReady) {
  const body = query(layer);
  const old = jobs.get(layer);
  if (!body) {
    old?.controller.abort();
    jobs.delete(layer);
    return null;
  }
  if (body === old?.body) {
    if (onReady && !old.settled) old.onReady = onReady;
    return old;
  }
  old?.controller.abort();
  const controller = new AbortController();
  const job = { controller, body, onReady };
  jobs.set(layer, job);
  job.ready = (async () => {
    try {
      if (onReady) await new Promise(resolve => setTimeout(resolve, 50));
      if (controller.signal.aborted) return;
      job.mask = await fetchMask(body, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) console.warn("已回退到浏览器文字渲染。", error);
    } finally {
      job.settled = true;
      if (job.mask && jobs.get(layer) === job) job.onReady?.();
      job.onReady = null;
    }
  })();
  return job;
}

export function lineRaster(layer, onReady) {
  if (!layer.style.hints?.localFace) return null;
  const job = getJob(layer, onReady);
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

export async function waitForLineRasters(layers) {
  const work = layers.filter(l => l.style.hints?.localFace && l.enabled && l.visible);
  for (let i = 0; i < work.length; i += 6) {
    await Promise.all(work.slice(i, i+6).map(l => getJob(l)?.ready));
  }
}
