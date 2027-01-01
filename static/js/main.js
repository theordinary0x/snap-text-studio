import { request as fetch } from "./web/api.js?v=a598ad7aa698";
/**
 * Application bootstrap, API integration, keyboard shortcuts, and editing workflows.
 */

import "./feedback.js?v=a598ad7aa698";
import { calibrateLayers } from "./calibration.js?v=a598ad7aa698";
import { finishFontJobs } from "./font-jobs.js?v=a598ad7aa698";
import { bindSourceDialog } from "./source-dialog.js?v=a598ad7aa698";
import { bindDetailComparison } from "./detail-compare.js?v=a598ad7aa698";
import { CanvasStageController, computeFitOriginalScaleX } from "./canvas.js?v=a598ad7aa698";
import {
  applyHistoryStep,
  charVisualWeight,
  computeSplitSegments,
  createInitialState,
  deepClone,
  fixedWeight,
  getPrimarySelectedLayer,
  prunePatchCache,
  pushHistory,
  setFonts,
  sourceSegments,
} from "./state.js?v=a598ad7aa698";
import {
  renderFontManagerList,
  renderFontPickerList,
  renderInspector,
  renderLayerList,
  showToast,
  syncAllSliderTracks,
  syncLayerGeometry,
  syncLayerSelection,
  syncLayerText,
  syncLayerType,
  syncSliderTrack,
  syncToastHost,
  updateToolbar,
  updateViewStatus,
} from "./ui.js?v=a598ad7aa698";

const state = createInitialState();
let stage;
let updateDetail;
const inpaintTimers = new Map(); // layerId -> timerId
const inpaintJobs = new Map(); // layerId -> { controller, promise }
const loadedFontFaces = new Map(); // fontKey -> FontFace
const loadedFontPromises = new Map(); // fontKey -> Promise<void>
const MAX_FONT_LOAD_CONCURRENCY = 6;
let customFontGeneration = 0;
let fontLoadActive = 0;
let fontLoadEpochDirty = false;
let fontLoadSinceFlush = 0;
const fontLoadQueue = [];
let fontsCatalogPromise = null;
let imageLoadSeq = 0;
let imageLoadAbort = null;
let textDirtyCommitTimer = 0;
let textIsDirty = false;
let busyActive = false;

function _isImageFile(file) {
  if (!file) return false;
  if (file.type && file.type.startsWith("image/")) return true;
  return /\.(png|jpe?g|webp|bmp)$/i.test(file.name || "");
}

async function fetchJson(url, options = {}) {
  const resp = await fetch(url, options);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.detail || `请求失败 (${resp.status})`);
  }
  return data;
}

function setBusy(visible, message = "正在处理…") {
  busyActive = Boolean(visible);
  const el = document.getElementById("busy-overlay");
  document.getElementById("busy-message").textContent = message;
  el.hidden = !busyActive;
  el.querySelector(".scan-preview").replaceChildren();
  document.getElementById("busy-detail").textContent = "";
  document.getElementById("busy-progress").hidden = true;
  const shell = document.querySelector(".app-shell");
  if (shell) shell.inert = busyActive;
}

function _commitDirtyTextIfAny() {
  if (textDirtyCommitTimer) {
    clearTimeout(textDirtyCommitTimer);
    textDirtyCommitTimer = 0;
  }
  if (textIsDirty) {
    textIsDirty = false;
    pushHistory(state);
    updateToolbar(state);
  }
}

function _cancelAllInpaintJobs() {
  for (const timer of inpaintTimers.values()) clearTimeout(timer);
  inpaintTimers.clear();
  for (const job of inpaintJobs.values()) job.controller.abort();
  inpaintJobs.clear();
}

async function waitForInpaint(layers) {
  // Flush the slider debounce and join any running requests before reading pixels.
  const results = await Promise.all(layers.map((layer) => {
    if (inpaintTimers.has(layer.id)) {
      return requestInpaintForLayer(layer, { silent: true, pushUndo: true });
    }
    const job = inpaintJobs.get(layer.id);
    if (job) return job.promise;
    if (layer.erase?.needsUpdate) {
      return requestInpaintForLayer(layer, { silent: true, pushUndo: true });
    }
    return true;
  }));
  if (results.includes(false)) throw new Error("背景修复未完成，请重新擦除后再试");
}

function _enableLayer(layer, { refreshLayers = true } = {}) {
  delete layer.enabledByTyping;
  const wasEnabled = Boolean(layer.enabled);
  layer.enabled = true;
  if (!wasEnabled) {
    const chk = document.getElementById("prop-enabled");
    if (chk) chk.checked = true;
    refreshUI({ layers: refreshLayers, inspector: false });
  }
  return wasEnabled;
}

function updateTextActivation(layer) {
  const { x, y, w, h } = layer.box;
  const placement = [layer.id, x, y, w, h, layer.angleDeg].join("/");
  if (layer.text !== layer.originalText && !layer.enabled) {
    _enableLayer(layer, { refreshLayers: false });
    if (!layer.isManual && layer.originalText) layer.enabledByTyping = placement;
    return true;
  }
  // Re-typing an OCR string should restore the source pixels. Keep an
  // explicit replacement if the user also styled, moved or enabled it.
  if (layer.text === layer.originalText && layer.enabledByTyping === placement) {
    delete layer.enabledByTyping;
    layer.enabled = false;
    document.getElementById("prop-enabled").checked = false;
    stage.requestRender();
    return true;
  }
  return false;
}

function _setActiveTool(tool) {
  state.cleanPreview = false;
  state.compareOriginal = false;
  if (narrow.matches && tool !== "select") showPane("canvas");
  state.activeTool = tool;
  if (tool === "eyedropper" && !state.eyedropperTarget) {
    state.eyedropperTarget = "color";
  }
  updateToolbar(state);
  stage?.requestRender();
}

function _closeFontPicker() {
  const panel = document.getElementById("font-picker-panel");
  const btn = document.getElementById("prop-font-button");
  if (!panel.hidden) {
    panel.hidden = true;
    btn.setAttribute("aria-expanded", "false");
  }
}

const workspace = document.querySelector(".workspace");
const narrow = matchMedia("(max-width: 940px)");
const paneButtons = document.querySelectorAll("[data-pane]");

function showPane(name) {
  workspace.dataset.active = name;
  if (name === "props") updateDetail?.();
  for (const button of paneButtons) {
    const attr = button.dataset.pane === "canvas" ? "aria-pressed" : "aria-expanded";
    button.setAttribute(attr, String(button.dataset.pane === name));
  }
  revealAboveInspector();
}

function revealAboveInspector() {
  if (workspace.dataset.active !== "props" || !narrow.matches) return;
  const panel = document.getElementById("prop-panel");
  const bottom = matchMedia("(max-width: 560px)").matches;
  stage?.revealLayer(getPrimarySelectedLayer(state),
    bottom ? panel.offsetHeight : 0, bottom ? 0 : panel.offsetWidth);
}

for (const button of paneButtons) {
  button.addEventListener("click", () => {
    const pane = button.dataset.pane;
    showPane(workspace.dataset.active === pane ? "canvas" : pane);
  });
}
narrow.addEventListener("change", () => showPane("canvas"));

function focusReplacement() {
  if (narrow.matches) showPane("props");
  const field = document.getElementById("prop-text");
  field.focus();
  field.select();
}

function refreshUI({ layers = true, inspector = true, fontPicker = false } = {}) {
  updateToolbar(state);
  if (layers) {
    renderLayerList(state, {
      onSelectLayer: (id, multi) => {
        selectLayer(id, multi);
        if (!multi) stage.revealLayer(getPrimarySelectedLayer(state));
      },
      onToggleEnabled: (id, enabled) => toggleLayerEnabled(id, enabled),
      onToggleVisible: (id) => toggleLayerVisible(id),
      onFocusText: (id) => {
        selectLayer(id, false);
        focusReplacement();
      },
    });
  }
  if (inspector) renderInspector(state);
  updateDetail?.();
  if (fontPicker && !document.getElementById("font-picker-panel").hidden) {
    renderFontPickerList(state, onPickFont, ensureFontsLoadedBatch);
  }
  stage?.requestRender();
}

function selectLayer(id, multi = false) {
  _commitDirtyTextIfAny();
  if (id) state.cleanPreview = false;
  if (!id) {
    state.selectedIds = [];
  } else if (multi) {
    if (state.selectedIds.includes(id)) {
      state.selectedIds = state.selectedIds.filter((x) => x !== id);
    } else {
      state.selectedIds = [...state.selectedIds, id];
    }
  } else {
    state.selectedIds = [id];
  }
  const synced = syncLayerSelection(state);
  refreshUI({ layers: !synced, inspector: true, fontPicker: true });
  if (id && state.selectedIds.includes(id)) {
    const row = document.querySelector(`#layer-list [data-layer-id="${CSS.escape(id)}"]`);
    row?.scrollIntoView({
      block: "nearest",
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
  }
}

function toggleLayerEnabled(id, enabled) {
  _commitDirtyTextIfAny();
  const layer = state.layers.find((l) => l.id === id);
  if (!layer) return;
  delete layer.enabledByTyping;
  layer.enabled = enabled;
  pushHistory(state);
  refreshUI({ layers: true, inspector: true });
}

function toggleLayerVisible(id) {
  _commitDirtyTextIfAny();
  const layer = state.layers.find((l) => l.id === id);
  if (!layer) return;
  layer.visible = !layer.visible;
  pushHistory(state);
  refreshUI({ layers: true, inspector: true });
}

function _removeCustomFontFaces() {
  customFontGeneration += 1;
  for (let i = fontLoadQueue.length - 1; i >= 0; i -= 1) {
    if (fontLoadQueue[i].key.startsWith("custom|")) {
      const [stale] = fontLoadQueue.splice(i, 1);
      stale.resolve();
    }
  }
  for (const [key, ff] of [...loadedFontFaces.entries()]) {
    if (key.startsWith("custom|")) {
      try {
        document.fonts.delete(ff);
      } catch {
        // Ignore browsers without delete support.
      }
      loadedFontFaces.delete(key);
      loadedFontPromises.delete(key);
    }
  }
  state.fontLoadEpoch += 1;
  state.layerCanvasCache.clear();
}

function _pumpFontLoadQueue() {
  while (fontLoadActive < MAX_FONT_LOAD_CONCURRENCY && fontLoadQueue.length) {
    const item = fontLoadQueue.shift();
    fontLoadActive += 1;
    item
      .run()
      .then((ok) => {
        if (ok) {
          fontLoadEpochDirty = true;
          fontLoadSinceFlush += 1;
        }
      })
      .finally(() => {
        fontLoadActive -= 1;
        item.resolve();
        if (fontLoadQueue.length) {
          _pumpFontLoadQueue();
        }
        if ((fontLoadActive === 0 && fontLoadEpochDirty) || fontLoadSinceFlush >= MAX_FONT_LOAD_CONCURRENCY) {
          fontLoadEpochDirty = false;
          fontLoadSinceFlush = 0;
          state.fontLoadEpoch += 1;
          stage?.requestRender();
        }
      });
  }
}

function _registerFontFacesForFamily(fam, priorityOnly = false, { highPriority = false } = {}) {
  if (fam.serveMode !== "url" || !fam.faces?.length) return [];
  if (priorityOnly && (fam.source === "system" || fam.source === "extra")) return [];
  const tasks = [];
  for (const face of fam.faces) {
    if (!face.url) continue;
    const key = `${fam.source}|${fam.cssFamily}|${face.url}|${face.style}|${face.weightMin}-${face.weightMax}`;
    if (loadedFontFaces.has(key)) {
      if (highPriority) {
        const qIdx = fontLoadQueue.findIndex((j) => j.key === key);
        if (qIdx > 0) {
          const [job] = fontLoadQueue.splice(qIdx, 1);
          fontLoadQueue.unshift(job);
        }
      }
      const existingPromise = loadedFontPromises.get(key);
      if (existingPromise) tasks.push(existingPromise);
      continue;
    }

    const desc = {
      style: face.style === "italic" ? "italic" : "normal",
      weight:
        face.weightMin === face.weightMax
          ? String(face.weightMin)
          : `${face.weightMin} ${face.weightMax}`,
    };
    if (face.hasWdthAxis && face.widthMin !== face.widthMax) {
      desc.stretch = `${face.widthMin}% ${face.widthMax}%`;
    }
    const ff = new FontFace(fam.cssFamily, `url("${face.url}")`, desc);
    const myCustomGen = fam.source === "custom" ? customFontGeneration : -1;
    loadedFontFaces.set(key, ff);

    const p = new Promise((resolve) => {
      const job = {
        key,
        resolve,
        run: async () => {
          if (myCustomGen !== -1 && myCustomGen !== customFontGeneration) {
            return false;
          }
          try {
            const loaded = await ff.load();
            if (myCustomGen !== -1 && myCustomGen !== customFontGeneration) {
              return false;
            }
            document.fonts.add(loaded);
            return true;
          } catch {
            if (loadedFontFaces.get(key) === ff) {
              loadedFontFaces.delete(key);
              loadedFontPromises.delete(key);
            }
            return false;
          }
        },
      };
      if (highPriority) fontLoadQueue.unshift(job);
      else fontLoadQueue.push(job);
    });
    loadedFontPromises.set(key, p);
    tasks.push(p);
  }
  _pumpFontLoadQueue();
  return tasks;
}

async function ensureFontLoaded(fontId) {
  const fam = fontId ? state.fontById.get(fontId) : null;
  if (!fam) return;
  const tasks = _registerFontFacesForFamily(fam, false, { highPriority: true });
  if (tasks.length) {
    await Promise.allSettled(tasks);
    if (fontLoadEpochDirty) {
      fontLoadEpochDirty = false;
      fontLoadSinceFlush = 0;
      state.fontLoadEpoch += 1;
      stage?.requestRender();
    }
  }
}

function ensureFontsLoadedBatch(fontIds) {
  for (const id of fontIds) {
    const fam = state.fontById.get(id);
    if (fam) _registerFontFacesForFamily(fam, false);
  }
}

function _updateStatusFontInfo() {
  const cjkCnt = state.fonts.filter((f) => f.supportsCjk).length;
  const bundledCnt = state.fonts.filter((f) => f.source === "bundled").length;
  const extraCnt = state.fonts.filter((f) => f.source === "extra").length;
  document.getElementById("status-font-info").textContent =
    `可用字体 ${state.fonts.length} 族（中文 ${cjkCnt} · 内置 ${bundledCnt} · 应用 ${extraCnt}）`;
}

async function loadFontsCatalog() {
  try {
    const data = await fetchJson("/api/fonts");
    setFonts(state, data.families || []);
    _updateStatusFontInfo();

    const preload = [];
    for (const fam of state.fonts) {
      preload.push(..._registerFontFacesForFamily(fam, true));
    }
    Promise.allSettled(preload).then(() => stage?.requestRender());
    if (state.layers.length > 0) {
      refreshUI({ layers: false, inspector: true, fontPicker: true });
    }
    if (document.getElementById("fonts-dialog").open) {
      renderFontManagerList(state, handleDeleteCustomFont, ensureFontsLoadedBatch);
    }
  } catch (err) {
    document.getElementById("status-font-info").textContent = "字体扫描失败";
    showToast(`字体库加载失败：${err.message}`, "error");
  }
}

async function _readFileAsImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function _reuploadSessionSilent(signal = undefined) {
  const fileAtStart = state.imageFile;
  if (!fileAtStart) return null;
  const fd = new FormData();
  fd.append("file", fileAtStart);
  const res = await fetchJson("/api/analyze?run_ocr=false", {
    method: "POST",
    body: fd,
    signal,
  });
  if (state.imageFile === fileAtStart) {
    state.sessionId = res.sessionId;
  }
  return state.sessionId;
}

async function loadImageFile(file, { runOcr = null } = {}) {
  if (!_isImageFile(file)) {
    showToast("请选择 PNG / JPG / WebP / BMP 格式的图片。", "error");
    return;
  }
  const mySeq = ++imageLoadSeq;
  if (imageLoadAbort) {
    imageLoadAbort.abort();
    imageLoadAbort = null;
  }
  const rerun = file === state.imageFile;
  _commitDirtyTextIfAny();
  const controller = new AbortController();
  imageLoadAbort = controller;

  const shouldOcr = runOcr !== null ? runOcr : document.getElementById("chk-auto-ocr").checked;
  setBusy(true, "正在读取图片…");
  try {
    const imgEl = await _readFileAsImage(file);
    if (mySeq !== imageLoadSeq) return;
    document.querySelector(".scan-preview").replaceChildren(imgEl);
    const message = document.getElementById("busy-message");
    message.textContent = shouldOcr ? "正在识别文字与字形…" : "正在加载图片…";
    document.getElementById("busy-detail").textContent =
      `${imgEl.naturalWidth} × ${imgEl.naturalHeight} px · 浏览器内处理`;

    const fd = new FormData();
    fd.append("file", file);
    const qs = new URLSearchParams({
      run_ocr: String(shouldOcr),
      min_confidence: String(state.ocrConfidence),
      split_mixed: String(state.splitMixed),
    });
    const res = await fetchJson(`/api/analyze?${qs}`, {
      method: "POST",
      body: fd,
      signal: controller.signal,
    });
    if (mySeq !== imageLoadSeq) return;

    _cancelAllInpaintJobs();
    if (rerun && state.historyIndex >= 0) {
      // Capture even a still-debouncing edit. Its stale patch will be refreshed on export.
      state.history[state.historyIndex] = {
        layers: deepClone(state.layers),
        selectedIds: [...state.selectedIds],
      };
    } else {
      state.history = [];
      state.historyIndex = -1;
      state.nextManualIndex = 1;
    }
    state.sessionId = res.sessionId;
    state.imageFile = file;
    state.imageName = (file.name || "edited-screenshot").replace(/\.[^.]+$/, "");
    state.originalFormat = res.originalFormat || "PNG";
    state.jpegQuality = res.jpegQuality ?? null;
    state.imageWidth = res.width;
    state.imageHeight = res.height;
    state.imageEl = imgEl;
    state.layers = res.layers || [];
    for (const layer of state.layers) {
      layer.erase.sourceRegion = { box: { ...layer.box }, angleDeg: layer.angleDeg };
    }
    state.selectedIds = [];
    state.compareOriginal = false;
    state.cleanPreview = false;
    state.splitView = false;
    state.activeTool = "select";
    state.patchImageCache.clear();
    state.layerCanvasCache.clear();

    stage.setBaseImage(imgEl);
    if (!rerun) {
      document.getElementById("empty-state").hidden = true;
      showPane("canvas");
      stage.fitToViewport();
    }
    if (shouldOcr) message.textContent = `已识别 ${state.layers.length} 个文字框，正在加载字体…`;
    if (fontsCatalogPromise) {
      await fontsCatalogPromise;
      if (mySeq !== imageLoadSeq) return;
    }

    const fontLoads = new Set();
    for (const l of state.layers) {
      if (l.style?.fontId) fontLoads.add(l.style.fontId);
    }
    await Promise.allSettled([...fontLoads].map((fid) => ensureFontLoaded(fid)));
    if (mySeq !== imageLoadSeq) return;

    if (state.layers.length) {
      message.textContent = "正在校准字形和位置…";
      const progress = document.getElementById("busy-progress");
      let lastReport = -Infinity;
      const onProgress = (done, total) => {
        const now = performance.now();
        if (mySeq !== imageLoadSeq || total < 4 || (done < total && now - lastReport < 100)) return;
        lastReport = now;
        progress.max = total;
        progress.value = done;
        progress.hidden = false;
        message.textContent = `正在校准字形和位置  ${done} / ${total}`;
      };
      await calibrateLayers(state, stage.sourcePixels, state.layers, ensureFontLoaded,
        controller.signal, { checkTilt: true, onProgress });
      if (mySeq !== imageLoadSeq) return;
      for (const layer of state.layers) delete layer.style.hints?.probes;
    }
    pushHistory(state);
    refreshUI({ layers: true, inspector: true, fontPicker: false });
    if (!rerun && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const canvas = document.getElementById("editor-canvas");
      canvas.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 230, easing: "ease-out" });
    }
    showToast(
      res.warning || (rerun
        ? `重新识别完成，共 ${state.layers.length} 个文字框。可撤销恢复原编辑`
        : shouldOcr
        ? `识别完成，共找到 ${state.layers.length} 个文字框`
        : "图片已加载，可切换「框选」添加文字区"),
      res.warning ? "error" : "ok",
    );
  } catch (err) {
    if (err.name === "AbortError") return;
    showToast(`加载失败：${err.message}`, "error");
  } finally {
    finishFontJobs(controller.signal);
    if (mySeq === imageLoadSeq) {
      imageLoadAbort = null;
      setBusy(false);
    }
  }
}

async function runOcrOnCurrentImage() {
  if (!state.imageFile) return;
  await loadImageFile(state.imageFile, { runOcr: true });
}

async function requestInpaintForLayer(layer, options = {}) {
  if (!state.sessionId || !layer || !state.layers.includes(layer)) return false;
  const pendingTimer = inpaintTimers.get(layer.id);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    inpaintTimers.delete(layer.id);
  }
  inpaintJobs.get(layer.id)?.controller.abort();
  const controller = new AbortController();
  layer.erase.needsUpdate = true;
  const promise = performInpaint(layer, controller, options);
  inpaintJobs.set(layer.id, { controller, promise });
  try {
    return await promise;
  } finally {
    if (inpaintJobs.get(layer.id)?.controller === controller) inpaintJobs.delete(layer.id);
  }
}

async function performInpaint(layer, controller, {
  includeStyleMatch = false, pushUndo = false, silent = false,
  sourceText = null, readSelection = false,
}) {
  // Moving replacement text must not move the part of the original we erase.
  const reference = layer.erase.sourceRegion || { box: { ...layer.box }, angleDeg: layer.angleDeg };
  const { box, angleDeg } = reference;
  const makeBody = () => JSON.stringify({
    sessionId: state.sessionId,
    box: {
      x: Number(box.x),
      y: Number(box.y),
      w: Math.max(4, Number(box.w)),
      h: Math.max(4, Number(box.h)),
    },
    text: String(sourceText ?? (layer.originalText || layer.text || "")),
    readSelection,
    angleDeg: Math.max(-180, Math.min(180, Number(angleDeg) || 0)),
    mode: layer.erase.mode || "auto",
    eraseScope: layer.erase.eraseScope || "ink",
    maskDilate: Number(layer.erase.maskDilate ?? 2),
    pad: Number(layer.erase.pad ?? 6),
    feather: Number(layer.erase.feather ?? 1),
    thresholdBias: Number(layer.erase.thresholdBias ?? 0),
    bgColorOverride: layer.erase.bgColorOverride || null,
    addNoise: layer.erase.addNoise !== false,
    includeStyleMatch,
  });

  try {
    let resp = await fetch("/api/inpaint", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: makeBody(),
      signal: controller.signal,
    });
    if (resp.status === 404 && state.imageFile && state.layers.includes(layer)) {
      await _reuploadSessionSilent(controller.signal);
      if (!state.layers.includes(layer)) return false;
      resp = await fetch("/api/inpaint", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: makeBody(),
        signal: controller.signal,
      });
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.detail || "背景擦除失败");
    if (controller.signal.aborted || !state.layers.includes(layer)) return false;

    layer.erase = {
      ...layer.erase,
      ...data.erase,
      sourceRegion: reference,
    };
    delete layer.erase.needsUpdate;
    if (includeStyleMatch && data.style) {
      const original = sourceText || data.recognized?.text;
      if (original) {
        if (layer.text === layer.originalText || layer.isPlaceholder) {
          layer.text = original;
          layer.enabled = false;
        }
        delete layer.isPlaceholder;
        layer.originalText = original;
        if (sourceText) layer.corrected = true;
        if (data.recognized) layer.confidence = data.recognized.confidence;
      }
      layer.style = {
        ...data.style,
        nativeItalic: Boolean(data.style.nativeItalic),
      };
      if (layer.style.fontId) {
        await ensureFontLoaded(layer.style.fontId);
        if (layer.originalText) {
          await calibrateLayers(state, stage.sourcePixels, [layer], ensureFontLoaded, controller.signal);
        }
      }
      delete layer.style.hints?.probes;
    }
    if (controller.signal.aborted || !state.layers.includes(layer)) return false;
    if (pushUndo) pushHistory(state);
    refreshUI({ layers: true, inspector: true, fontPicker: includeStyleMatch });
    if (!silent) showToast("背景补全已更新", "ok");
    return true;
  } catch (err) {
    if (err.name === "AbortError") return false;
    showToast(`擦除失败：${err.message}`, "error");
    return false;
  }
}

function scheduleInpaint(layer) {
  if (!layer) return;
  inpaintJobs.get(layer.id)?.controller.abort();
  layer.erase.needsUpdate = true;
  const prev = inpaintTimers.get(layer.id);
  if (prev) clearTimeout(prev);
  const tid = setTimeout(() => {
    inpaintTimers.delete(layer.id);
    requestInpaintForLayer(layer, { silent: true, pushUndo: true });
  }, 160);
  inpaintTimers.set(layer.id, tid);
}

async function createManualLayer(box) {
  _commitDirtyTextIfAny();
  const readSelection = document.getElementById("chk-auto-ocr").checked;
  const id = `manual_${Date.now().toString(36)}_${state.nextManualIndex++}`;
  const layer = {
    id,
    text: "新文字",
    isPlaceholder: true,
    originalText: "",
    confidence: 1.0,
    isManual: true,
    quad: [
      [box.x, box.y],
      [box.x + box.w, box.y],
      [box.x + box.w, box.y + box.h],
      [box.x, box.y + box.h],
    ],
    box: { ...box },
    angleDeg: 0,
    enabled: !readSelection,
    visible: true,
    erase: {
      mode: "auto",
      eraseScope: "ink",
      maskDilate: 2,
      pad: 6,
      feather: 1.0,
      thresholdBias: 0.0,
      bgColorOverride: null,
      addNoise: true,
    },
    style: {
      fontId: state.fonts[0]?.id || null,
      suggestedFontIds: [],
      fontSize: Math.max(12, Math.round(box.h * 0.72)),
      fontWeight: 500,
      slantDeg: 0,
      letterSpacing: 0,
      scaleX: 1,
      lineHeight: 1.15,
      color: "#111111",
      bgColor: "#ffffff",
      opacity: 1,
      strokeColor: "#ffffff",
      strokeWidth: 0,
      blurPx: 0,
      noiseAmount: 0,
      align: "left",
      verticalAlign: "middle",
      nativeItalic: false,
    },
  };
  state.layers.push(layer);
  state.selectedIds = [id];
  state.activeTool = "select";
  // Do not expose a placeholder layer to editing while OCR can still overwrite it.
  const shell = document.querySelector(".app-shell");
  shell.inert = busyActive = true;
  const delayed = setTimeout(() => setBusy(true,
    readSelection ? "正在识别框内文字…" : "正在分析选区背景…"), 180);
  let ok;
  try {
    ok = await requestInpaintForLayer(layer, {
      includeStyleMatch: true, readSelection, silent: true,
    });
  } finally {
    clearTimeout(delayed);
    setBusy(false);
  }
  if (!state.layers.includes(layer)) return;
  if (!layer.originalText) layer.enabled = true;
  pushHistory(state);
  refreshUI({ layers: true, inspector: true, fontPicker: ok });
  if (layer.originalText) showToast("已识别框内文字，可直接替换", "ok");
  else showToast(ok ? "已创建手动文字框，可直接修改文字与样式" : "已创建框（背景自动擦除未成功，可手动重试）");
}

async function splitSelectedLayer() {
  _commitDirtyTextIfAny();
  const layer = getPrimarySelectedLayer(state);
  if (!layer) return;
  const segments = computeSplitSegments(layer.text);
  if (!segments) {
    showToast("当前文字不包含空格或中英/数字边界，无法自动拆分。", "error");
    return;
  }

  const backupLayers = deepClone(state.layers);
  const backupSel = [...state.selectedIds];
  const fileAtStart = state.imageFile;

  const originals = sourceSegments(layer.originalText, segments);
  const weights = segments.map((s, i) =>
    [...(originals[i] || s.text)].reduce((acc, ch) => acc + charVisualWeight(ch), 0),
  );
  const totalW = weights.reduce((a, b) => a + b, 0) || 1;
  const idx = state.layers.findIndex((l) => l.id === layer.id);
  const angleDeg = Number(layer.angleDeg) || 0;
  const isVertical = layer.box.h > layer.box.w * 1.4 && Math.abs(angleDeg) < 25;
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const origCx = layer.box.x + layer.box.w / 2;
  const origCy = layer.box.y + layer.box.h / 2;

  const newLayers = [];
  let cursor = 0;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const child = deepClone(layer);
    child.id = `${layer.id}_s${i + 1}_${Date.now().toString(36).slice(-3)}`;
    child.text = seg.text;
    child.originalText = originals[i];
    delete child.isPlaceholder;
    delete child.erase.clipRegions;
    child.erase.patchDataUrl = null;

    if (isVertical) {
      const segH =
        i === segments.length - 1
          ? Math.max(8, layer.box.h - cursor)
          : Math.max(8, Math.round((layer.box.h * weights[i]) / totalW));
      const localY = -layer.box.h / 2 + cursor + segH / 2;
      const ccx = origCx - localY * sin;
      const ccy = origCy + localY * cos;
      child.box = {
        x: Math.round(ccx - layer.box.w / 2),
        y: Math.round(ccy - segH / 2),
        w: Math.round(layer.box.w),
        h: Math.round(segH),
      };
      cursor += segH;
    } else {
      const segW =
        i === segments.length - 1
          ? Math.max(8, layer.box.w - cursor)
          : Math.max(8, Math.round((layer.box.w * weights[i]) / totalW));
      const localX = -layer.box.w / 2 + cursor + segW / 2;
      const ccx = origCx + localX * cos;
      const ccy = origCy + localX * sin;
      child.box = {
        x: Math.round(ccx - segW / 2),
        y: Math.round(ccy - layer.box.h / 2),
        w: Math.round(segW),
        h: Math.round(layer.box.h),
      };
      cursor += segW;
    }
    const origin = layer.erase.sourceRegion?.box || layer.box;
    child.erase.sourceRegion = {
      box: {
        ...child.box,
        x: child.box.x + origin.x - layer.box.x,
        y: child.box.y + origin.y - layer.box.y,
      },
      angleDeg: layer.erase.sourceRegion?.angleDeg ?? layer.angleDeg,
    };
    newLayers.push(child);
  }

  state.layers.splice(idx, 1, ...newLayers);
  state.selectedIds = [newLayers[0].id];
  setBusy(true, "正在为拆分后的文字重新匹配字体与背景…");
  try {
    let allOk = true;
    for (const child of newLayers) {
      const ok = await requestInpaintForLayer(child, {
        includeStyleMatch: true,
        pushUndo: false,
        silent: true,
      });
      if (!ok) allOk = false;
    }
    if (!allOk) {
      if (state.imageFile === fileAtStart) {
        state.layers = backupLayers;
        state.selectedIds = backupSel;
        refreshUI({ layers: true, inspector: true, fontPicker: true });
      }
      return;
    }
    pushHistory(state);
    refreshUI({ layers: true, inspector: true, fontPicker: true });
    showToast(`已拆分为 ${newLayers.length} 个独立图层`, "ok");
  } finally {
    setBusy(false);
  }
}

async function mergeSelectedLayers() {
  _commitDirtyTextIfAny();
  if (state.selectedIds.length < 2) return;
  const selected = state.layers.filter((l) => state.selectedIds.includes(l.id))
    .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  if (selected.length < 2) return;
  // A taller numeral and its smaller unit can share a baseline but not a top edge.
  const commonTop = Math.max(...selected.map(l => l.box.y));
  const commonBottom = Math.min(...selected.map(l => l.box.y + l.box.h));
  if (commonBottom > commonTop) selected.sort((a, b) => a.box.x - b.box.x);

  const backupLayers = deepClone(state.layers);
  const backupSel = [...state.selectedIds];
  const fileAtStart = state.imageFile;

  const x0 = Math.min(...selected.map((l) => l.box.x));
  const y0 = Math.min(...selected.map((l) => l.box.y));
  const x1 = Math.max(...selected.map((l) => l.box.x + l.box.w));
  const y1 = Math.max(...selected.map((l) => l.box.y + l.box.h));

  const merged = deepClone(selected.find(l => l.enabled && l.visible) || selected[0]);
  merged.id = `merged_${Date.now().toString(36)}`;
  merged.enabled = selected.some(l => l.enabled && l.visible);
  merged.visible = selected.some(l => l.visible);
  merged.text = selected.map(l => l.enabled && l.visible ? l.text : l.originalText ?? l.text).join(" ");
  merged.originalText = selected.map((l) => l.originalText || l.text).join(" ");
  merged.box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  merged.angleDeg = 0;
  merged.erase.patchDataUrl = null;
  const regions = selected.map(l => l.erase.sourceRegion?.box || l.box);
  const x = Math.min(...regions.map(b => b.x)), y = Math.min(...regions.map(b => b.y));
  merged.erase.sourceRegion = {
    box: {
      x, y, w: Math.max(...regions.map(b => b.x + b.w)) - x,
      h: Math.max(...regions.map(b => b.y + b.h)) - y,
    },
    angleDeg: 0,
  };
  // A merged envelope can contain unrelated labels. Only repair the union
  // of the selected source boxes, even on later background adjustments.
  merged.erase.clipRegions = selected.flatMap(l => l.erase.clipRegions ||
    [l.erase.sourceRegion || { box: { ...l.box }, angleDeg: l.angleDeg }]);
  delete merged.isPlaceholder;
  delete merged.splitFrom;
  delete merged.splitGroupId;

  const selIds = new Set(selected.map((l) => l.id));
  const firstIdx = state.layers.findIndex((l) => selIds.has(l.id));
  state.layers = state.layers.filter((l) => !selIds.has(l.id));
  state.layers.splice(Math.max(0, firstIdx), 0, merged);
  state.selectedIds = [merged.id];

  setBusy(true, "正在合并图层并重新分析背景…");
  try {
    const ok = await requestInpaintForLayer(merged, {
      includeStyleMatch: true,
      pushUndo: false,
      silent: true,
    });
    if (!ok) {
      if (state.imageFile === fileAtStart) {
        state.layers = backupLayers;
        state.selectedIds = backupSel;
        refreshUI({ layers: true, inspector: true });
      }
      return;
    }
    pushHistory(state);
    refreshUI({ layers: true, inspector: true, fontPicker: true });
    showToast("已合并选中图层", "ok");
  } finally {
    setBusy(false);
  }
}

function deleteSelectedLayers() {
  _commitDirtyTextIfAny();
  if (!state.selectedIds.length) return;
  _cancelAllInpaintJobs();
  const delSet = new Set(state.selectedIds);
  state.layers = state.layers.filter((l) => !delSet.has(l.id));
  state.selectedIds = [];
  pushHistory(state);
  prunePatchCache(state);
  refreshUI({ layers: true, inspector: true });
  showToast("已删除图层");
}

function clearRegistration(style) {
  delete style.inkOffsetX;
  delete style.baselineOffset;
  if (style.hints) {
    delete style.hints.rasterScore;
    delete style.hints.referenceSize;
    delete style.hints.localFace;
    delete style.hints.strokeFit;
    delete style.hints.sourceCuts;
    delete style.hints.sampleFit;
    delete style.hints.matchIou;
  }
}

function copySelectedStyle() {
  const layer = getPrimarySelectedLayer(state);
  if (!layer) return;
  const clip = deepClone(layer.style);
  delete clip.inkOffsetY;
  delete clip.inkOffsetX;
  delete clip.baselineOffset;
  delete clip.hints;
  delete clip.suggestedFontIds;
  delete clip.bgColor;
  state.styleClipboard = clip;
  updateToolbar(state);
  showToast("已复制当前图层样式（Ctrl+Alt+V 粘贴）", "ok");
}

async function pasteStyleToSelected() {
  if (!state.styleClipboard || !state.selectedIds.length) return;
  _commitDirtyTextIfAny();
  const targets = state.layers.filter((l) => state.selectedIds.includes(l.id));
  for (const l of targets) {
    const patch = deepClone(state.styleClipboard);
    delete patch.inkOffsetY;
    delete patch.hints;
    delete patch.suggestedFontIds;
    delete patch.bgColor;
    clearRegistration(l.style);
    l.style = {
      ...l.style,
      ...patch,
    };
    delete l.enabledByTyping;
    l.enabled = true;
  }
  pushHistory(state);
  if (state.styleClipboard.fontId) {
    await ensureFontLoaded(state.styleClipboard.fontId);
  }
  refreshUI({ layers: true, inspector: true, fontPicker: false });
  showToast(`已将样式粘贴到 ${targets.length} 个图层`, "ok");
}

function duplicateSelectedLayer() {
  const layer = getPrimarySelectedLayer(state);
  if (!layer) return;
  _commitDirtyTextIfAny();
  const copy = deepClone(layer);
  copy.id = `dup_${Date.now().toString(36)}_${state.nextManualIndex++}`;
  copy.isManual = true;
  copy.box.x = Math.min(Math.max(0, state.imageWidth - copy.box.w), copy.box.x + 14);
  copy.box.y = Math.min(Math.max(0, state.imageHeight - copy.box.h), copy.box.y + 14);
  copy.enabled = true;
  // Reset patch telemetry so the duplicate doesn't claim the source layer's erase patch or inkBbox.
  copy.erase = {
    mode: copy.erase?.mode || "auto",
    eraseScope: copy.erase?.eraseScope || "ink",
    maskDilate: copy.erase?.maskDilate ?? 2,
    pad: copy.erase?.pad ?? 6,
    feather: copy.erase?.feather ?? 1.0,
    thresholdBias: copy.erase?.thresholdBias ?? 0.0,
    bgColorOverride: copy.erase?.bgColorOverride ?? null,
    addNoise: copy.erase?.addNoise !== false,
  };
  state.layers.push(copy);
  state.selectedIds = [copy.id];
  pushHistory(state);
  refreshUI({ layers: true, inspector: true });
  showToast("已克隆图层（移动位置后可编辑独立文字）");
}

function applyStylePreset(presetKey) {
  _commitDirtyTextIfAny();
  const l = getPrimarySelectedLayer(state);
  if (!l) return;
  if (presetKey !== "mapHalo") clearRegistration(l.style);
  const findFont = (predicate) => state.fonts.find(predicate)?.id;
  if (presetKey === "condensed") {
    l.style.fontId =
      findFont((f) => f.family.toLowerCase().includes("barlow condensed")) ||
      findFont((f) => f.category === "condensed") ||
      l.style.fontId;
    l.style.fontWeight = 700;
    l.style.slantDeg = 0;
    l.style.nativeItalic = false;
    l.style.scaleX = 1.0;
    l.style.strokeWidth = 0;
  } else if (presetKey === "sans") {
    l.style.fontId =
      findFont((f) => f.supportsCjk && f.family.toLowerCase().includes("noto sans sc")) ||
      findFont((f) => f.supportsCjk && f.category === "sans") ||
      l.style.fontId;
    l.style.fontWeight = 600;
    l.style.slantDeg = 0;
    l.style.nativeItalic = false;
    l.style.scaleX = 1.0;
  } else if (presetKey === "serif") {
    l.style.fontId =
      findFont((f) => f.supportsCjk && f.family.toLowerCase().includes("noto serif sc")) ||
      findFont((f) => f.supportsCjk && f.category === "serif") ||
      l.style.fontId;
    l.style.fontWeight = 700;
    l.style.slantDeg = 0;
    l.style.nativeItalic = false;
    l.style.scaleX = 1.0;
  } else if (presetKey === "italicGray") {
    const activeFam = l.style.fontId ? state.fontById.get(l.style.fontId) : null;
    if (activeFam?.italicOnly) {
      l.style.nativeItalic = false;
      l.style.slantDeg = 0;
    } else if (activeFam?.hasItalic) {
      l.style.nativeItalic = true;
      l.style.slantDeg = 0;
    } else {
      l.style.nativeItalic = false;
      l.style.slantDeg = 10;
    }
    l.style.color = "#7c7c7c";
    l.style.fontWeight = 500;
  } else if (presetKey === "mapHalo") {
    l.style.strokeColor = "#ffffff";
    l.style.strokeWidth = 2.2;
  }
  l.style.fontWeight = fixedWeight(state.fontById.get(l.style.fontId)) ?? l.style.fontWeight;
  _enableLayer(l, { refreshLayers: true });
  ensureFontLoaded(l.style.fontId);
  pushHistory(state);
  refreshUI({ layers: true, inspector: true, fontPicker: false });
}

async function loadDemoSampleCard() {
  if (busyActive) return;
  const seqAtStart = imageLoadSeq;
  const c = document.createElement("canvas");
  c.width = 560;
  c.height = 760;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#e2f5ed";
  ctx.fillRect(0, 0, 560, 270);
  ctx.fillStyle = "#f4f6f9";
  ctx.fillRect(0, 250, 560, 510);
  ctx.strokeStyle = "#f4ba71";
  ctx.lineWidth = 20;
  ctx.beginPath();
  ctx.moveTo(0, 92);
  ctx.lineTo(560, 118);
  ctx.stroke();
  ctx.strokeStyle = "#82cff0";
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.arc(280, 195, 76, 0, Math.PI * 2);
  ctx.stroke();
  ctx.font = 'bold 20px "Microsoft YaHei", sans-serif';
  ctx.lineWidth = 5;
  ctx.strokeStyle = "#ffffff";
  ctx.strokeText("西湖大道", 190, 108);
  ctx.fillStyle = "#48505b";
  ctx.fillText("西湖大道", 190, 108);
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.roundRect(24, 214, 512, 412, 24);
  ctx.fill();
  ctx.fillStyle = "#6e6e6e";
  ctx.font = 'bold 22px "Microsoft YaHei", sans-serif';
  ctx.fillText("户外跑步", 56, 272);
  ctx.fillStyle = "#111111";
  ctx.font = 'bold 68px "Barlow Condensed", "Arial Narrow", Arial, sans-serif';
  ctx.fillText("4.02", 56, 362);
  ctx.fillStyle = "#222222";
  ctx.font = 'bold 25px "Microsoft YaHei", sans-serif';
  ctx.fillText("公里", 184, 360);
  ctx.fillStyle = "#a8a8a8";
  ctx.font = "18px Arial, sans-serif";
  ctx.fillText("2026-10-13 21:20", 336, 360);
  ctx.fillStyle = "#222222";
  ctx.font = 'bold 42px "Barlow Condensed", "Arial Narrow", Arial, sans-serif';
  ctx.fillText("00:24:11", 56, 466);
  ctx.fillText("157", 336, 466);
  ctx.fillStyle = "#7e7e7e";
  ctx.font = 'italic 18px "Microsoft YaHei", sans-serif';
  ctx.fillText("时长", 56, 502);
  ctx.fillText("平均步频", 336, 502);
  ctx.fillStyle = "#222222";
  ctx.font = 'bold 42px "Barlow Condensed", "Arial Narrow", Arial, sans-serif';
  ctx.fillText("241", 56, 568);
  ctx.fillStyle = "#222222";
  ctx.font = 'bold 22px "Microsoft YaHei", sans-serif';
  ctx.fillText("千卡", 122, 566);
  const grad = ctx.createLinearGradient(24, 646, 536, 728);
  grad.addColorStop(0, "#fcebef");
  grad.addColorStop(1, "#eaf3ff");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.roundRect(24, 646, 512, 82, 18);
  ctx.fill();
  ctx.fillStyle = "#0b63ee";
  ctx.font = 'bold 20px "Microsoft YaHei", sans-serif';
  ctx.fillText("直接查看深度运动分析", 178, 694);
  const blob = await new Promise((resolve) => c.toBlob(resolve, "image/png"));
  if (blob && !busyActive && imageLoadSeq === seqAtStart) {
    await loadImageFile(new File([blob], "demo-running-card.png", { type: "image/png" }), {
      runOcr: true,
    });
  }
}

async function onPickFont(fontId) {
  _commitDirtyTextIfAny();
  const layer = getPrimarySelectedLayer(state);
  if (!layer) return;
  if (layer.style.fontId !== fontId) clearRegistration(layer.style);
  layer.style.fontId = fontId;
  layer.style.fontWeight = fixedWeight(state.fontById.get(fontId)) ?? layer.style.fontWeight;
  delete layer.enabledByTyping;
  layer.enabled = true;
  _closeFontPicker();
  await ensureFontLoaded(fontId);
  pushHistory(state);
  refreshUI({ layers: true, inspector: true, fontPicker: false });
}

async function handleFontUploadFiles(fileList) {
  if (!fileList?.length) return;
  let ok = 0;
  let latestFamilies = null;
  for (const file of fileList) {
    const fd = new FormData();
    fd.append("file", file);
    try {
      const res = await fetchJson("/api/fonts/upload", { method: "POST", body: fd });
      latestFamilies = res.families || [];
      ok += 1;
    } catch (err) {
      showToast(`导入 ${file.name} 失败：${err.message}`, "error");
    }
  }
  if (ok > 0 && latestFamilies) {
    _removeCustomFontFaces();
    setFonts(state, latestFamilies);
    const loads = [];
    for (const fam of state.fonts) {
      if (fam.source === "custom") {
        loads.push(..._registerFontFacesForFamily(fam, true, { highPriority: true }));
      }
    }
    await Promise.allSettled(loads);
    _updateStatusFontInfo();
    if (document.getElementById("fonts-dialog").open) {
      renderFontManagerList(state, handleDeleteCustomFont, ensureFontsLoadedBatch);
    }
    if (!document.getElementById("font-picker-panel").hidden) {
      renderFontPickerList(state, onPickFont, ensureFontsLoadedBatch);
    }
    stage?.requestRender();
    showToast(`已导入 ${ok} 个自定义字体`, "ok");
  }
}

async function handleDeleteCustomFont(familyId, displayName) {
  try {
    const res = await fetchJson(`/api/fonts/${encodeURIComponent(familyId)}`, { method: "DELETE" });
    _removeCustomFontFaces();
    setFonts(state, res.families || []);
    const reloads = [];
    for (const fam of state.fonts) {
      if (fam.source === "custom") {
        reloads.push(..._registerFontFacesForFamily(fam, true, { highPriority: true }));
      }
    }
    await Promise.allSettled(reloads);
    _updateStatusFontInfo();
    if (document.getElementById("fonts-dialog").open) {
      renderFontManagerList(state, handleDeleteCustomFont, ensureFontsLoadedBatch);
    }
    refreshUI({ layers: false, inspector: true, fontPicker: true });
    showToast(`已删除字体：${displayName}`);
  } catch (err) {
    showToast(`删除失败：${err.message}`, "error");
  }
}

let _supportsDisplayTransition;
function _canTransitionDisplay() {
  if (_supportsDisplayTransition !== undefined) return _supportsDisplayTransition;
  if (!window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  _supportsDisplayTransition = getComputedStyle(probe).display === "block";
  probe.remove();
  return _supportsDisplayTransition;
}

function _supportsTopLayerExit() {
  return window.CSS?.supports?.("overlay", "auto") && _canTransitionDisplay();
}

function openModalDialog(dialog) {
  if (!dialog) return;
  if (!dialog.open) dialog.showModal();
  syncToastHost();
}

async function closeTopLayer(element) {
  if (!element || !element.open || element.hasAttribute("data-closing")) return;
  if (!_supportsTopLayerExit()) {
    element.setAttribute("data-closing", "");
    const animations = element.getAnimations({ subtree: true });
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 400)),
      ]);
    }
    if (!element.hasAttribute("data-closing")) return;
    element.removeAttribute("data-closing");
  }
  element.close();
}

function setupSpotlightCards() {
  const reducedMotionMql = window.matchMedia("(prefers-reduced-motion: reduce)");
  const noHoverMql = window.matchMedia("(hover: none)");
  let rectCache = new WeakMap();
  let pendingRaf = 0;
  let pendingCard = null;
  let pendingX = 0;
  let pendingY = 0;

  const invalidateAll = () => {
    rectCache = new WeakMap();
  };

  const cancelPending = (clearCard = null) => {
    if (pendingRaf) {
      cancelAnimationFrame(pendingRaf);
      pendingRaf = 0;
    }
    pendingCard = null;
    if (clearCard) {
      clearCard.style.removeProperty("--mx");
      clearCard.style.removeProperty("--my");
    }
  };

  const getCardRect = (card) => {
    let rect = rectCache.get(card);
    if (!rect) {
      rect = card.getBoundingClientRect();
      rectCache.set(card, rect);
    }
    return rect;
  };

  const flushSpotlight = () => {
    pendingRaf = 0;
    const card = pendingCard;
    pendingCard = null;
    if (!card || !card.isConnected) return;
    if (reducedMotionMql.matches || noHoverMql.matches) {
      card.style.removeProperty("--mx");
      card.style.removeProperty("--my");
      return;
    }
    const rect = getCardRect(card);
    if (card.classList.contains("drop-card") && rect.width && rect.height) {
      const x = (pendingX - rect.left) / rect.width - 0.5;
      const y = (pendingY - rect.top) / rect.height - 0.5;
      card.style.setProperty("--depth-x", (x * 14).toFixed(2) + "px");
      card.style.setProperty("--depth-y", (y * 10).toFixed(2) + "px");
    }
    card.style.setProperty("--mx", `${(pendingX - rect.left).toFixed(1)}px`);
    card.style.setProperty("--my", `${(pendingY - rect.top).toFixed(1)}px`);
  };

  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        rectCache.delete(entry.target);
      }
    });
    document.querySelectorAll(".spotlight-card").forEach((el) => ro.observe(el));
  }

  window.addEventListener("resize", invalidateAll, { passive: true });
  window.addEventListener("scroll", invalidateAll, { capture: true, passive: true });

  if (typeof reducedMotionMql.addEventListener === "function") {
    reducedMotionMql.addEventListener("change", () => {
      if (reducedMotionMql.matches) {
        cancelPending();
        document.querySelectorAll(".spotlight-card").forEach((el) => {
          el.style.removeProperty("--mx");
          el.style.removeProperty("--my");
        });
      }
    });
  }

  document.addEventListener(
    "pointerenter",
    (e) => {
      if (reducedMotionMql.matches || noHoverMql.matches || e.pointerType === "touch") return;
      const target = e.target;
      if (!(target instanceof Element) || !target.classList.contains("spotlight-card")) return;
      rectCache.set(target, target.getBoundingClientRect());
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    "pointermove",
    (e) => {
      if (reducedMotionMql.matches || noHoverMql.matches || e.pointerType === "touch") return;
      const card = e.target?.closest?.(".spotlight-card");
      if (!card) return;
      pendingCard = card;
      pendingX = e.clientX;
      pendingY = e.clientY;
      if (!pendingRaf) {
        pendingRaf = requestAnimationFrame(flushSpotlight);
      }
    },
    { passive: true },
  );

  document.addEventListener(
    "pointerleave",
    (e) => {
      const target = e.target;
      if (!(target instanceof Element) || !target.classList.contains("spotlight-card")) return;
      if (pendingCard === target) {
        cancelPending(target);
      } else {
        target.style.removeProperty("--mx");
        target.style.removeProperty("--my");
      }
    },
    { capture: true, passive: true },
  );
}

function setupDialogFallbacks() {
  setupSpotlightCards();
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = outside(e, dialog);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && outside(e, dialog)) closeTopLayer(dialog);
      });
    }
  }
  for (const dialog of document.querySelectorAll("dialog")) {
    dialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      closeTopLayer(dialog);
    });
    dialog.addEventListener("close", () => {
      dialog.removeAttribute("data-closing");
      dialog.returnValue = "";
      syncToastHost();
    });
  }
  document.querySelectorAll("[data-close-dialog]").forEach((btn) => {
    btn.addEventListener("click", () => {
      closeTopLayer(document.getElementById(btn.dataset.closeDialog));
    });
  });
}

function bindSliderAndNumber(rangeId, numId, applyFn) {
  const range = document.getElementById(rangeId);
  const num = numId ? document.getElementById(numId) : null;
  let dirty = false;

  range.addEventListener("input", () => {
    const v = Number(range.value);
    if (num) num.value = range.value;
    syncSliderTrack(range);
    dirty = true;
    applyFn(v, false);
  });
  range.addEventListener("change", () => {
    if (dirty) {
      dirty = false;
      applyFn(Number(range.value), true);
    }
  });
  if (num) {
    num.addEventListener("input", () => {
      if (num.value.trim() === "") return;
      const v = Number(num.value);
      if (!Number.isFinite(v)) return;
      range.value = String(v);
      syncSliderTrack(range);
      applyFn(v, false);
    });
    num.addEventListener("change", () => {
      if (num.value.trim() === "") {
        num.value = range.value;
        return;
      }
      const v = Number(num.value);
      if (!Number.isFinite(v)) {
        num.value = range.value;
        return;
      }
      applyFn(v, true);
    });
  }
}

function bindEvents() {
  bindSourceDialog(state, openModalDialog, closeTopLayer, async (layer, sourceText) => {
    _commitDirtyTextIfAny();
    setBusy(true, "正在按原文重新匹配…");
    try {
      const ok = await requestInpaintForLayer(layer, {
        includeStyleMatch: true, sourceText, silent: true, pushUndo: true,
      });
      if (ok) showToast("已按原文重新匹配", "ok");
    } finally {
      setBusy(false);
    }
  });
  const imgInput = document.getElementById("image-file-input");
  document.getElementById("btn-upload-image").addEventListener("click", () => imgInput.click());
  document.getElementById("btn-drop-upload").addEventListener("click", () => imgInput.click());
  document.getElementById("btn-load-demo").addEventListener("click", loadDemoSampleCard);
  imgInput.addEventListener("change", () => {
    const file = imgInput.files?.[0];
    if (file) loadImageFile(file);
    imgInput.value = "";
  });

  document.getElementById("btn-rerun-ocr").addEventListener("click", runOcrOnCurrentImage);

  let dragDepth = 0;
  const dragOverlay = document.getElementById("drag-overlay");
  window.addEventListener("dragenter", (e) => {
    if (e.dataTransfer?.types?.includes("Files")) {
      dragDepth += 1;
      dragOverlay.hidden = false;
    }
  });
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dragOverlay.hidden = true;
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    dragOverlay.hidden = true;
    if (busyActive) return;
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    const fontFiles = files.filter((f) => /\.(ttf|otf|woff2)$/i.test(f.name));
    if (fontFiles.length) {
      handleFontUploadFiles(fontFiles);
      return;
    }
    const imgFile = files.find(_isImageFile);
    if (imgFile) loadImageFile(imgFile);
  });

  window.addEventListener("paste", (e) => {
    if (busyActive) return;
    if (document.querySelector("dialog[open]")) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    const items = [...(e.clipboardData?.items || [])];
    const imgItem = items.find((it) => it.type.startsWith("image/"));
    if (imgItem) {
      const file = imgItem.getAsFile();
      if (file) {
        e.preventDefault();
        loadImageFile(file);
      }
    }
  });

  document.querySelectorAll('input[name="canvas-tool"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      if (radio.checked) _setActiveTool(radio.value);
    });
  });

  document.getElementById("btn-undo").addEventListener("click", () => {
    if (busyActive) return;
    _commitDirtyTextIfAny();
    _cancelAllInpaintJobs();
    if (applyHistoryStep(state, -1)) refreshUI({ layers: true, inspector: true, fontPicker: true });
  });
  document.getElementById("btn-redo").addEventListener("click", () => {
    if (busyActive) return;
    _commitDirtyTextIfAny();
    _cancelAllInpaintJobs();
    if (applyHistoryStep(state, 1)) refreshUI({ layers: true, inspector: true, fontPicker: true });
  });

  function togglePreview() {
    state.cleanPreview = !state.cleanPreview;
    state.compareOriginal = false;
    state.activeTool = "select";
    refreshUI({ layers: false, inspector: false });
  }
  document.getElementById("btn-preview").addEventListener("click", togglePreview);
  document.getElementById("btn-compare").addEventListener("click", () => {
    state.cleanPreview = false;
    state.compareOriginal = !state.compareOriginal;
    state.splitView = false;
    refreshUI({ layers: false, inspector: false });
  });

  document.getElementById("btn-split-view").addEventListener("click", () => {
    state.splitView = !state.splitView;
    state.compareOriginal = false;
    refreshUI({ layers: false, inspector: false });
  });

  const splitHandle = document.getElementById("split-handle");
  let draggingSplit = false;
  splitHandle.addEventListener("pointerdown", (e) => {
    stage.motion.target = null;
    draggingSplit = true;
    splitHandle.setPointerCapture(e.pointerId);
  });
  splitHandle.addEventListener("pointermove", (e) => {
    if (!draggingSplit || !state.imageEl) return;
    const { ix } = stage.screenToImage(e.clientX, e.clientY);
    state.splitRatio = Math.max(0.02, Math.min(0.98, ix / state.imageWidth));
    stage.requestRender();
  });
  const endSplitDrag = (e) => {
    draggingSplit = false;
    if (splitHandle.hasPointerCapture(e.pointerId)) splitHandle.releasePointerCapture(e.pointerId);
  };
  splitHandle.addEventListener("pointerup", endSplitDrag);
  splitHandle.addEventListener("pointercancel", endSplitDrag);
  splitHandle.addEventListener("keydown", (e) => {
    const positions = {
      ArrowLeft: state.splitRatio - 0.03, ArrowRight: state.splitRatio + 0.03,
      PageDown: state.splitRatio - 0.1, PageUp: state.splitRatio + 0.1,
      Home: 0.02, End: 0.98,
    };
    if (!Object.hasOwn(positions, e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    state.splitRatio = Math.max(0.02, Math.min(0.98, positions[e.key]));
    stage.requestRender();
  });

  document.getElementById("btn-zoom-in").addEventListener("click", () => {
    stage.zoomCenter(1.2);
  });
  document.getElementById("btn-zoom-out").addEventListener("click", () => {
    stage.zoomCenter(1 / 1.2);
  });
  const zoomMenu = document.getElementById("zoom-menu");
  const zoomBtn = document.getElementById("btn-zoom-reset");
  zoomMenu.addEventListener("beforetoggle", (e) => {
    if (e.newState === "open") {
      const rect = zoomBtn.getBoundingClientRect();
      const stageRect = document.getElementById("canvas-stage").getBoundingClientRect();
      const menuW = 178;
      const desired = Math.round(rect.left + rect.width / 2 - menuW / 2);
      const maxLeft = Math.max(8, Math.round(stageRect.right - menuW - 8));
      const left = Math.max(8, Math.min(maxLeft, desired));
      zoomMenu.style.inset = `${Math.round(rect.bottom + 6)}px auto auto ${left}px`;
    }
  });
  zoomMenu.querySelectorAll("[data-zoom-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const act = btn.dataset.zoomAction;
      if (act === "fit") {
        stage.fitToViewport(true);
      } else {
        const target = Number(act);
        stage.zoomCenter(target, true);
      }
      if (typeof zoomMenu.hidePopover === "function") zoomMenu.hidePopover();
    });
  });

  document.getElementById("layer-filter-form").addEventListener("submit", (e) => e.preventDefault());
  document.getElementById("layer-search-input").addEventListener("input", (e) => {
    state.layerSearch = e.target.value;
    refreshUI({ layers: true, inspector: false });
  });
  document.querySelectorAll("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.layerFilter = btn.dataset.filter;
      document.querySelectorAll("[data-filter]").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      refreshUI({ layers: true, inspector: false });
    });
  });

  document.getElementById("btn-add-box-mode").addEventListener("click", () => {
    _setActiveTool("box");
    showToast("在画布上按住左键拖拽以框选文字区域");
  });
  document.getElementById("btn-split-layer").addEventListener("click", splitSelectedLayer);
  document.getElementById("btn-split-layer-right").addEventListener("click", splitSelectedLayer);
  document.getElementById("btn-merge-layers").addEventListener("click", mergeSelectedLayers);
  document.getElementById("btn-reset-all").addEventListener("click", () => {
    _commitDirtyTextIfAny();
    for (const l of state.layers) {
      delete l.enabledByTyping;
      l.enabled = false;
    }
    pushHistory(state);
    refreshUI({ layers: true, inspector: true });
    showToast("已还原为原图显示");
  });

  const ocrSlider = document.getElementById("ocr-confidence-range");
  ocrSlider.addEventListener("input", () => {
    state.ocrConfidence = Number(ocrSlider.value);
    document.getElementById("ocr-confidence-out").textContent = state.ocrConfidence.toFixed(2);
    syncSliderTrack(ocrSlider);
  });

  const chkSplit1 = document.getElementById("chk-split-mixed");
  const chkSplit2 = document.getElementById("chk-split-mixed-inspector");
  const syncSplitMixed = (val) => {
    state.splitMixed = Boolean(val);
    if (chkSplit1) chkSplit1.checked = state.splitMixed;
    if (chkSplit2) chkSplit2.checked = state.splitMixed;
  };
  chkSplit1?.addEventListener("change", () => syncSplitMixed(chkSplit1.checked));
  chkSplit2?.addEventListener("change", () => syncSplitMixed(chkSplit2.checked));

  document.getElementById("prop-enabled").addEventListener("change", (e) => {
    _commitDirtyTextIfAny();
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    delete l.enabledByTyping;
    l.enabled = e.target.checked;
    pushHistory(state);
    refreshUI({ layers: true, inspector: false });
  });
  document.getElementById("btn-revert-layer").addEventListener("click", () => {
    _commitDirtyTextIfAny();
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.text = l.originalText || "";
    delete l.enabledByTyping;
    l.enabled = false;
    pushHistory(state);
    refreshUI({ layers: true, inspector: true });
  });
  document.getElementById("btn-delete-layer").addEventListener("click", deleteSelectedLayers);
  document.getElementById("btn-copy-style").addEventListener("click", copySelectedStyle);
  document.getElementById("btn-paste-style").addEventListener("click", pasteStyleToSelected);
  document.getElementById("btn-duplicate-layer").addEventListener("click", duplicateSelectedLayer);
  document.getElementById("btn-fit-orig-width").addEventListener("click", () => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    const ratio = computeFitOriginalScaleX(state, l);
    if (!ratio) {
      showToast("竖排或空文字不支持自动适配原宽。");
      return;
    }
    l.style.scaleX = ratio;
    _enableLayer(l, { refreshLayers: true });
    pushHistory(state);
    refreshUI({ layers: false, inspector: true });
    showToast(`已匹配原字宽度比例：${Math.round(ratio * 100)}%`, "ok");
  });
  document.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => applyStylePreset(btn.dataset.preset));
  });

  const propText = document.getElementById("prop-text");
  propText.addEventListener("input", () => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    delete l.isPlaceholder;
    l.text = propText.value;
    const enabledChanged = updateTextActivation(l);
    textIsDirty = true;
    if (textDirtyCommitTimer) clearTimeout(textDirtyCommitTimer);
    textDirtyCommitTimer = setTimeout(() => {
      _commitDirtyTextIfAny();
    }, 450);
    const synced = syncLayerText(state, l, enabledChanged);
    refreshUI({ layers: !synced, inspector: false, fontPicker: false });
  });
  propText.addEventListener("change", () => {
    _commitDirtyTextIfAny();
  });

  // Font picker dropdown with outside-click and Escape close.
  const fontBtn = document.getElementById("prop-font-button");
  const fontPanel = document.getElementById("font-picker-panel");
  const fontWrap = fontBtn.closest(".font-picker-wrap");
  fontBtn.addEventListener("click", () => {
    const opening = fontPanel.hidden;
    fontPanel.hidden = !opening;
    fontBtn.setAttribute("aria-expanded", String(opening));
    if (opening) {
      renderFontPickerList(state, onPickFont, ensureFontsLoadedBatch);
      document.getElementById("prop-font-search").focus();
    }
  });
  document.addEventListener("pointerdown", (e) => {
    if (!fontPanel.hidden && fontWrap && !fontWrap.contains(e.target)) {
      _closeFontPicker();
    }
  });
  document.getElementById("prop-font-search").addEventListener("input", (e) => {
    state.fontSearch = e.target.value;
    renderFontPickerList(state, onPickFont, ensureFontsLoadedBatch);
  });
  document.querySelectorAll("#font-cat-pills [data-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.fontCategory = btn.dataset.cat;
      document.querySelectorAll("#font-cat-pills [data-cat]").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      renderFontPickerList(state, onPickFont, ensureFontsLoadedBatch);
    });
  });
  document.querySelectorAll("#font-script-pills [data-script]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.fontScript = btn.dataset.script;
      document.querySelectorAll("#font-script-pills [data-script]").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      renderFontPickerList(state, onPickFont, ensureFontsLoadedBatch);
    });
  });

  // Style sliders: pass layers:false so dragging never rebuilds layer list DOM.
  bindSliderAndNumber("prop-font-size", "prop-font-size-num", (v, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.fontSize = Math.max(6, Math.min(400, v));
    syncLayerType(state, l);
    _enableLayer(l, { refreshLayers: true });
    if (commit) pushHistory(state);
    stage.requestRender();
  });
  bindSliderAndNumber("prop-font-weight", "prop-font-weight-num", (v, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.fontWeight = Math.max(100, Math.min(900, Math.round(v)));
    _enableLayer(l, { refreshLayers: true });
    if (commit) pushHistory(state);
    stage.requestRender();
  });
  const resetStem = document.getElementById("btn-reset-stem");
  function setStem(value, commit) {
    const layer = getPrimarySelectedLayer(state);
    if (!layer) return;
    const pixels = Math.max(-0.6, Math.min(0.6, Math.round(value * 20) / 20));
    layer.style.stemPx = pixels;
    resetStem.disabled = !pixels;
    _enableLayer(layer, { refreshLayers: true });
    if (commit) {
      const range = document.getElementById("prop-stem");
      range.value = String(pixels);
      document.getElementById("prop-stem-num").value = range.value;
      syncSliderTrack(range);
      pushHistory(state);
    }
    stage.requestRender();
  }
  bindSliderAndNumber("prop-stem", "prop-stem-num", setStem);
  resetStem.addEventListener("click", () => setStem(0, true));
  bindSliderAndNumber("prop-scale-x", "prop-scale-x-num", (v, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.scaleX = Math.max(0.4, Math.min(2.0, v / 100));
    _enableLayer(l, { refreshLayers: true });
    if (commit) pushHistory(state);
    stage.requestRender();
  });
  bindSliderAndNumber("prop-slant", "prop-slant-num", (v, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.slantDeg = Math.max(-30, Math.min(30, v));
    _enableLayer(l, { refreshLayers: true });
    if (commit) pushHistory(state);
    stage.requestRender();
  });
  bindSliderAndNumber("prop-letter-spacing", "prop-letter-spacing-num", (v, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.letterSpacing = Math.max(-20, Math.min(50, v));
    _enableLayer(l, { refreshLayers: true });
    if (commit) pushHistory(state);
    stage.requestRender();
  });

  document.getElementById("prop-line-height").addEventListener("change", (e) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.lineHeight = Math.max(0.7, Math.min(3.0, Number(e.target.value) || 1.15));
    _enableLayer(l, { refreshLayers: true });
    pushHistory(state);
    stage.requestRender();
  });
  document.getElementById("prop-angle").addEventListener("input", (e) => {
    if (e.target.value.trim() === "") return;
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    const raw = Number(e.target.value);
    l.angleDeg = Number.isFinite(raw) ? Math.max(-180, Math.min(180, raw)) : 0;
    stage.requestRender();
  });
  document.getElementById("prop-angle").addEventListener("change", (e) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    e.target.value = String(l.angleDeg);
    pushHistory(state);
  });

  document.getElementById("prop-native-italic").addEventListener("change", (e) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.nativeItalic = e.target.checked;
    _enableLayer(l, { refreshLayers: true });
    pushHistory(state);
    stage.requestRender();
  });
  document.getElementById("prop-vertical").addEventListener("change", (e) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.vertical = e.target.checked;
    _enableLayer(l, { refreshLayers: true });
    pushHistory(state);
    stage.requestRender();
  });

  document.querySelectorAll("[data-align]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const l = getPrimarySelectedLayer(state);
      if (!l) return;
      l.style.align = btn.dataset.align;
      _enableLayer(l, { refreshLayers: true });
      pushHistory(state);
      refreshUI({ layers: false, inspector: true });
    });
  });
  document.querySelectorAll("[data-valign]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const l = getPrimarySelectedLayer(state);
      if (!l) return;
      l.style.verticalAlign = btn.dataset.valign;
      _enableLayer(l, { refreshLayers: true });
      pushHistory(state);
      refreshUI({ layers: false, inspector: true });
    });
  });

  document.getElementById("prop-jpeg-blend").addEventListener("change", (e) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.jpegBlend = e.target.checked;
    _enableLayer(l);
    pushHistory(state);
    stage.requestRender();
  });

  const bindColor = (pickerId, hexId, setter) => {
    const picker = document.getElementById(pickerId);
    const hexInput = document.getElementById(hexId);
    picker.addEventListener("input", () => {
      hexInput.value = picker.value;
      setter(picker.value, false);
    });
    picker.addEventListener("change", () => setter(picker.value, true));
    hexInput.addEventListener("input", () => {
      if (/^#[0-9a-f]{6}$/i.test(hexInput.value.trim())) {
        picker.value = hexInput.value.trim();
        setter(picker.value, false);
      }
    });
    hexInput.addEventListener("change", () => {
      const v = hexInput.value.trim();
      if (/^#[0-9a-f]{6}$/i.test(v)) setter(v, true);
    });
  };
  bindColor("prop-color-picker", "prop-color-hex", (hex, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.color = hex;
    syncLayerType(state, l);
    const wasEnabled = _enableLayer(l, { refreshLayers: true });
    if (commit) {
      pushHistory(state);
      if (wasEnabled) refreshUI({ layers: true, inspector: false });
    }
    stage.requestRender();
  });
  bindColor("prop-stroke-picker", "prop-stroke-hex", (hex, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.strokeColor = hex;
    _enableLayer(l, { refreshLayers: true });
    if (commit) pushHistory(state);
    stage.requestRender();
  });
  bindColor("prop-bg-override-picker", "prop-bg-override-hex", (hex, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.erase.bgColorOverride = hex;
    _enableLayer(l, { refreshLayers: true });
    if (commit) requestInpaintForLayer(l, { pushUndo: true, silent: true });
    else scheduleInpaint(l);
  });
  document.getElementById("btn-clear-bg-override").addEventListener("click", () => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.erase.bgColorOverride = null;
    document.getElementById("prop-bg-override-hex").value = "";
    requestInpaintForLayer(l, { pushUndo: true, silent: true });
  });

  document.querySelectorAll(".eyedrop-trigger").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.eyedropperTarget = btn.dataset.eyedropTarget;
      _setActiveTool("eyedropper");
    });
  });

  bindSliderAndNumber("prop-stroke-width", null, (v, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.strokeWidth = v;
    document.getElementById("prop-stroke-width-out").textContent = v.toFixed(1);
    _enableLayer(l, { refreshLayers: true });
    if (commit) pushHistory(state);
    stage.requestRender();
  });
  bindSliderAndNumber("prop-opacity", null, (v, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.opacity = v;
    document.getElementById("prop-opacity-out").textContent = `${Math.round(v * 100)}%`;
    _enableLayer(l, { refreshLayers: true });
    if (commit) pushHistory(state);
    stage.requestRender();
  });
  bindSliderAndNumber("prop-blur", null, (v, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.blurPx = v;
    document.getElementById("prop-blur-out").textContent = v.toFixed(2);
    _enableLayer(l, { refreshLayers: true });
    if (commit) pushHistory(state);
    stage.requestRender();
  });
  bindSliderAndNumber("prop-noise", null, (v, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.style.noiseAmount = v;
    document.getElementById("prop-noise-out").textContent = `${Math.round(v * 100)}%`;
    _enableLayer(l, { refreshLayers: true });
    if (commit) pushHistory(state);
    stage.requestRender();
  });

  document.getElementById("btn-rerun-inpaint").addEventListener("click", () => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    _enableLayer(l, { refreshLayers: true });
    requestInpaintForLayer(l, { pushUndo: true });
  });
  document.getElementById("prop-erase-mode").addEventListener("change", (e) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.erase.mode = e.target.value;
    _enableLayer(l, { refreshLayers: true });
    requestInpaintForLayer(l, { pushUndo: true, silent: true });
  });
  document.getElementById("prop-erase-scope").addEventListener("change", (e) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.erase.eraseScope = e.target.value;
    _enableLayer(l, { refreshLayers: true });
    requestInpaintForLayer(l, { pushUndo: true, silent: true });
  });
  document.getElementById("prop-bg-noise").addEventListener("change", (e) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.erase.addNoise = e.target.checked;
    _enableLayer(l, { refreshLayers: true });
    requestInpaintForLayer(l, { pushUndo: true, silent: true });
  });
  bindSliderAndNumber("prop-mask-dilate", null, (v, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.erase.maskDilate = Math.round(v);
    document.getElementById("prop-mask-dilate-out").textContent = String(Math.round(v));
    if (commit) {
      _enableLayer(l, { refreshLayers: true });
      requestInpaintForLayer(l, { pushUndo: true, silent: true });
    }
  });
  bindSliderAndNumber("prop-feather", null, (v, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.erase.feather = v;
    document.getElementById("prop-feather-out").textContent = v.toFixed(1);
    if (commit) {
      _enableLayer(l, { refreshLayers: true });
      requestInpaintForLayer(l, { pushUndo: true, silent: true });
    }
  });
  bindSliderAndNumber("prop-threshold-bias", null, (v, commit) => {
    const l = getPrimarySelectedLayer(state);
    if (!l) return;
    l.erase.thresholdBias = Math.round(v);
    document.getElementById("prop-threshold-bias-out").textContent = String(Math.round(v));
    if (commit) {
      _enableLayer(l, { refreshLayers: true });
      requestInpaintForLayer(l, { pushUndo: true, silent: true });
    }
  });

  ["x", "y", "w", "h"].forEach((key) => {
    document.getElementById(`prop-box-${key}`).addEventListener("change", (e) => {
      const l = getPrimarySelectedLayer(state);
      if (!l) return;
      if (e.target.value.trim() === "") {
        e.target.value = String(Math.round(l.box[key]));
        return;
      }
      const val = Number(e.target.value);
      if (!Number.isFinite(val)) return;
      l.box[key] = key === "w" || key === "h" ? Math.max(4, val) : val;
      if (key === "w" || key === "h") {
        delete l.erase.sourceRegion;
        delete l.erase.clipRegions;
        clearRegistration(l.style);
        l.style.inkOffsetY = 0;
        requestInpaintForLayer(l, { pushUndo: true, silent: true });
      } else {
        pushHistory(state);
        stage.requestRender();
      }
    });
  });

  // Font manager & upload.
  const fontFileInput = document.getElementById("font-file-input");
  const openFontUpload = () => fontFileInput.click();
  document.getElementById("btn-quick-upload-font").addEventListener("click", openFontUpload);
  document.getElementById("btn-upload-font-modal").addEventListener("click", openFontUpload);
  fontFileInput.addEventListener("change", () => {
    handleFontUploadFiles(fontFileInput.files);
    fontFileInput.value = "";
  });
  document.getElementById("btn-open-fonts").addEventListener("click", () => {
    renderFontManagerList(state, handleDeleteCustomFont, ensureFontsLoadedBatch);
    openModalDialog(document.getElementById("fonts-dialog"));
  });
  document.getElementById("btn-rescan-fonts").addEventListener("click", async () => {
    try {
      const res = await fetchJson("/api/fonts/rescan", { method: "POST" });
      _removeCustomFontFaces();
      setFonts(state, res.families || []);
      const preload = [];
      for (const fam of state.fonts) {
        preload.push(
          ..._registerFontFacesForFamily(fam, true, { highPriority: fam.source === "custom" }),
        );
      }
      await Promise.allSettled(preload);
      _updateStatusFontInfo();
      renderFontManagerList(state, handleDeleteCustomFont, ensureFontsLoadedBatch);
      refreshUI({ layers: false, inspector: true, fontPicker: true });
      showToast(`已重新扫描 ${res.count} 族字体`, "ok");
    } catch (err) {
      showToast(`扫描失败：${err.message}`, "error");
    }
  });
  document.getElementById("fonts-dialog-search").addEventListener("input", (e) => {
    state.fontDialogSearch = e.target.value;
    renderFontManagerList(state, handleDeleteCustomFont, ensureFontsLoadedBatch);
  });
  document.querySelectorAll("#fonts-dialog-source-pills [data-source]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.fontDialogSource = btn.dataset.source;
      document.querySelectorAll("#fonts-dialog-source-pills [data-source]").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      renderFontManagerList(state, handleDeleteCustomFont, ensureFontsLoadedBatch);
    });
  });
  document.querySelectorAll("#fonts-dialog-script-pills [data-mgr-script]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.fontDialogScript = btn.dataset.mgrScript;
      document.querySelectorAll("#fonts-dialog-script-pills [data-mgr-script]").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      renderFontManagerList(state, handleDeleteCustomFont, ensureFontsLoadedBatch);
    });
  });

  document.getElementById("btn-open-help").addEventListener("click", () => {
    openModalDialog(document.getElementById("help-dialog"));
  });

  // Export dialog.
  const exportDialog = document.getElementById("export-dialog");
  const exportQuality = document.getElementById("export-quality");
  const exportQualityGroup = document.getElementById("export-quality-group");
  const exportForm = document.getElementById("export-form");
  let exportSession = 0;
  const updateExportMeta = () => {
    const fmt = document.querySelector('input[name="export-format"]:checked')?.value || "image/png";
    exportQualityGroup.hidden = fmt === "image/png";
    syncSliderTrack(exportQuality);
    document.getElementById("export-quality-out").textContent =
      `${Math.round(Number(exportQuality.value) * 100)}%`;
    document.getElementById("export-meta").textContent =
      `原图尺寸 ${state.imageWidth} × ${state.imageHeight} px · 不含辅助框线`;
  };
  document.getElementById("btn-open-export").addEventListener("click", () => {
    exportSession++;
    exportForm.inert = false;
    _commitDirtyTextIfAny();
    document.getElementById("export-filename").value = `${state.imageName}-edited`;
    updateExportMeta();
    openModalDialog(exportDialog);
  });
  document.querySelectorAll('input[name="export-format"]').forEach((r) => {
    r.addEventListener("change", updateExportMeta);
  });
  exportQuality.addEventListener("input", updateExportMeta);

  const ensureExportReady = async () => {
    await waitForInpaint(state.layers.filter((l) => l.visible && l.enabled));
    const fids = [
      ...new Set(
        state.layers
          .filter((l) => l.visible && l.enabled && l.style?.fontId)
          .map((l) => l.style.fontId),
      ),
    ];
    if (fids.length) {
      await Promise.all(fids.map((fid) => ensureFontLoaded(fid)));
    }
  };

  async function prepareBlob(fmt, quality) {
    const session = exportSession;
    const current = () => session === exportSession && exportDialog.open && !exportDialog.hasAttribute("data-closing");
    if (exportForm.inert || !current()) return null;
    exportForm.inert = true;
    document.getElementById("export-meta").textContent = "正在准备背景、字体和图片…";
    try {
      await ensureExportReady();
      if (!current()) return null;
      const blob = await stage.exportBlob(fmt, quality);
      return current() ? blob : null;
    } finally {
      if (session === exportSession) {
        exportForm.inert = false;
        updateExportMeta();
      }
    }
  }

  exportForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fmt = document.querySelector('input[name="export-format"]:checked')?.value || "image/png";
    const ext = fmt === "image/jpeg" ? "jpg" : fmt === "image/webp" ? "webp" : "png";
    const baseName = (document.getElementById("export-filename").value.trim() || "edited-screenshot")
      .replace(/[<>:"/\\|?*]+/g, "_");
    try {
      const blob = await prepareBlob(fmt, Number(exportQuality.value));
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${baseName}.${ext}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      await closeTopLayer(exportDialog);
      showToast(`已导出 ${baseName}.${ext} (${Math.round(blob.size / 1024)} KB)`, "ok");
    } catch (err) {
      showToast(`导出失败：${err.message}`, "error");
    }
  });

  document.getElementById("btn-export-copy").addEventListener("click", async () => {
    try {
      const blob = await prepareBlob("image/png", 1.0);
      if (!blob) return;
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      await closeTopLayer(exportDialog);
      showToast("已复制到剪贴板 (PNG)", "ok");
    } catch (err) {
      showToast(`复制失败：${err.message}`, "error");
    }
  });

  // Global keyboard shortcuts (IME-safe, input-safe, busy-safe).
  window.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (document.querySelector("dialog[open]")) return;

    if (e.key === "Escape") {
      if (!fontPanel.hidden) {
        const restoreFocus = fontPanel.contains(document.activeElement);
        _closeFontPicker();
        if (restoreFocus) document.getElementById("prop-font-button")?.focus();
        return;
      }
      if (narrow.matches && document.querySelector(".panel-nav [aria-expanded=true]")) {
        showPane("canvas");
        document.querySelector("[data-pane=canvas]").focus();
        return;
      }
      if (state.cleanPreview) {
        togglePreview();
        return;
      }
      if (state.activeTool !== "select") {
        _setActiveTool("select");
      }
      return;
    }

    const target = e.target;
    const toolRadio = target.matches?.('input[name="canvas-tool"]');
    if (toolRadio && (e.key.startsWith("Arrow") || e.code === "Space")) return;
    const isEditingField =
      (target instanceof HTMLInputElement && !toolRadio) ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      if (state.imageEl && !busyActive) {
        e.preventDefault();
        document.getElementById("btn-open-export").click();
      }
      return;
    }

    if (isEditingField || busyActive) return;
    if (e.code === "Space" && target.closest?.(".panel-nav, summary")) return;

    if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === "h" && state.imageEl) {
      if (!e.repeat) togglePreview();
      return;
    }
    const previewOnly = state.compareOriginal || state.spaceCompare || state.cleanPreview;

    if ((e.ctrlKey || e.metaKey) && e.altKey && e.key.toLowerCase() === "c") {
      e.preventDefault();
      copySelectedStyle();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.altKey && e.key.toLowerCase() === "v") {
      e.preventDefault();
      if (!previewOnly) pasteStyleToSelected();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
      if (state.selectedIds.length === 1) {
        e.preventDefault();
        if (!previewOnly) duplicateSelectedLayer();
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === "0" && state.imageEl) {
      e.preventDefault();
      stage.fitToViewport(true);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === "1" && state.imageEl) {
      e.preventDefault();
      stage.zoomCenter(1, true);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === "=" || e.key === "+") && state.imageEl) {
      e.preventDefault();
      stage.zoomCenter(1.2);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === "-" && state.imageEl) {
      e.preventDefault();
      stage.zoomCenter(1 / 1.2);
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      _commitDirtyTextIfAny();
      _cancelAllInpaintJobs();
      if (applyHistoryStep(state, e.shiftKey ? 1 : -1)) {
        refreshUI({ layers: true, inspector: true, fontPicker: true });
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
      e.preventDefault();
      _commitDirtyTextIfAny();
      _cancelAllInpaintJobs();
      if (applyHistoryStep(state, 1)) {
        refreshUI({ layers: true, inspector: true, fontPicker: true });
      }
      return;
    }

    if (e.code === "Space" && state.imageEl) {
      e.preventDefault();
      if (!state.spaceCompare) {
        state.spaceCompare = true;
        refreshUI({ layers: false, inspector: false });
      }
      return;
    }

    if (e.key.toLowerCase() === "v") {
      _setActiveTool("select");
      return;
    }
    if (e.key.toLowerCase() === "r" && state.imageEl) {
      _setActiveTool("box");
      return;
    }
    if (e.key.toLowerCase() === "i" && state.imageEl) {
      _setActiveTool("eyedropper");
      return;
    }

    if (previewOnly) return;
    if (e.key === "Delete" || e.key === "Backspace") {
      if (state.selectedIds.length) {
        e.preventDefault();
        deleteSelectedLayers();
      }
      return;
    }

    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
      const layers = stage.selectedMovableLayers();
      if (!layers.length || layers.every((l) => stage.isOriginalAt(l.box.x + l.box.w))) return;
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      for (const l of layers) {
        if (e.key === "ArrowLeft") l.box.x -= step;
        if (e.key === "ArrowRight") l.box.x += step;
        if (e.key === "ArrowUp") l.box.y -= step;
        if (e.key === "ArrowDown") l.box.y += step;
      }
      pushHistory(state);
      refreshUI({ layers: false, inspector: true });
    }
  });

  window.addEventListener("keyup", (e) => {
    if (e.code === "Space" && state.spaceCompare) {
      state.spaceCompare = false;
      refreshUI({ layers: false, inspector: false });
    }
  });
  window.addEventListener("blur", () => {
    if (state.spaceCompare) {
      state.spaceCompare = false;
      refreshUI({ layers: false, inspector: false });
    }
  });
}

function init() {
  setupDialogFallbacks();
  stage = new CanvasStageController(
    document.getElementById("editor-canvas"),
    document.getElementById("canvas-stage"),
    state,
    {
      onSelectLayer: (id) => selectLayer(id, false),
      onToggleSelectLayer: (id) => selectLayer(id, true),
      onDoubleClickLayer: (id) => {
        selectLayer(id, false);
        focusReplacement();
      },
      onBoxDrawn: (box) => createManualLayer(box),
      onEyedropPick: (hex) => {
        const l = getPrimarySelectedLayer(state);
        _setActiveTool("select");
        if (!l) {
          showToast(`已取色 ${hex}（请先选中图层再应用）`);
          return;
        }
        if (state.eyedropperTarget === "bgColorOverride") {
          l.erase.bgColorOverride = hex;
          _enableLayer(l, { refreshLayers: true });
          requestInpaintForLayer(l, { pushUndo: true, silent: true });
          showToast(`已设置覆盖底色 ${hex}`);
        } else if (state.eyedropperTarget === "strokeColor") {
          l.style.strokeColor = hex;
          _enableLayer(l, { refreshLayers: true });
          pushHistory(state);
          refreshUI({ layers: true, inspector: true });
          showToast(`已设置描边色 ${hex}`);
        } else {
          l.style.color = hex;
          _enableLayer(l, { refreshLayers: true });
          pushHistory(state);
          refreshUI({ layers: true, inspector: true });
          showToast(`已设置文字色 ${hex}`);
        }
      },
      onGeometryChange: (layer, commit, didResize) => {
        // A pointer sample should not update the entire toolbar and all sliders.
        if (!commit) {
          syncLayerGeometry(getPrimarySelectedLayer(state));
          return;
        }
        if (didResize) {
          delete layer.erase.sourceRegion;
          delete layer.erase.clipRegions;
          clearRegistration(layer.style);
          layer.style.inkOffsetY = 0;
          requestInpaintForLayer(layer, { pushUndo: true, silent: true });
        } else {
          pushHistory(state);
        }
        refreshUI({ layers: false, inspector: true });
      },
      onViewChange: () => updateViewStatus(state),
      onViewportResize: revealAboveInspector,
      onLayerReady: () => updateDetail?.(),
      onCursorInfo: (ix, iy, hex) => {
        const el = document.getElementById("status-cursor-info");
        el.textContent = ix !== null ? `(${ix}, ${iy}) ${hex || ""}` : "";
      },
    },
  );
  updateDetail = bindDetailComparison(state, stage);
  bindEvents();
  syncAllSliderTracks();
  updateToolbar(state);
  fontsCatalogPromise = loadFontsCatalog();
}

init();
