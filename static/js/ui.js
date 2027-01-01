/**
 * DOM rendering helpers for layers list, inspector, font picker, and font manager.
 * Always constructs elements safely with textContent (no unescaped HTML injection).
 */

import { canRedo, canUndo, fixedWeight, getCssFontStack, getPrimarySelectedLayer } from "./state.js?v=8acc14bd690a";
import { canBlendJpeg } from "./jpeg-blend.js?v=8acc14bd690a";

export function syncSliderTrack(input) {
  if (!input || input.type !== "range") return;
  const min = input.min || "0";
  const max = input.max || "100";
  if (input.dataset.boundMin !== min) {
    input.dataset.boundMin = min;
    input.style.setProperty("--attr-min", min);
  }
  if (input.dataset.boundMax !== max) {
    input.dataset.boundMax = max;
    input.style.setProperty("--attr-max", max);
  }
  input.style.setProperty("--control-value", input.value);
}

export function syncAllSliderTracks(root = document) {
  root.querySelectorAll('input[type="range"]').forEach(syncSliderTrack);
}

function _makeToastIcon(kind) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (kind === "ok") {
    const c = document.createElementNS(ns, "circle");
    c.setAttribute("cx", "12");
    c.setAttribute("cy", "12");
    c.setAttribute("r", "9");
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", "m9 12 2 2 4-4");
    svg.append(c, p);
  } else if (kind === "error") {
    const c = document.createElementNS(ns, "circle");
    c.setAttribute("cx", "12");
    c.setAttribute("cy", "12");
    c.setAttribute("r", "9");
    const l1 = document.createElementNS(ns, "line");
    l1.setAttribute("x1", "12");
    l1.setAttribute("x2", "12");
    l1.setAttribute("y1", "8");
    l1.setAttribute("y2", "12");
    const l2 = document.createElementNS(ns, "line");
    l2.setAttribute("x1", "12");
    l2.setAttribute("x2", "12.01");
    l2.setAttribute("y1", "16");
    l2.setAttribute("y2", "16");
    svg.append(c, l1, l2);
  } else {
    const c = document.createElementNS(ns, "circle");
    c.setAttribute("cx", "12");
    c.setAttribute("cy", "12");
    c.setAttribute("r", "9");
    const l1 = document.createElementNS(ns, "line");
    l1.setAttribute("x1", "12");
    l1.setAttribute("x2", "12");
    l1.setAttribute("y1", "16");
    l1.setAttribute("y2", "12");
    const l2 = document.createElementNS(ns, "line");
    l2.setAttribute("x1", "12");
    l2.setAttribute("x2", "12.01");
    l2.setAttribute("y1", "8");
    l2.setAttribute("y2", "8");
    svg.append(c, l1, l2);
  }
  return svg;
}

export function syncToastHost() {
  const region = document.getElementById("toast-region");
  const announcer = document.getElementById("toast-announcer");
  if (!region || !announcer) return;
  const openDialog = document.querySelector("dialog[open]");
  const desiredParent = openDialog || document.body;
  const hadOpen = region.children.length > 0;
  if (region.parentElement !== desiredParent || announcer.parentElement !== desiredParent) {
    desiredParent.append(announcer, region);
    if (hadOpen && typeof region.showPopover === "function") {
      try {
        if (!region.matches(":popover-open")) region.showPopover();
      } catch {
        // Ignore if popover API unavailable or transitioning.
      }
    }
  }
}

export function showToast(message, kind = "info") {
  const region = document.getElementById("toast-region");
  if (!region) return;
  // Mount toast region & live announcer inside active modal <dialog> so they are never inert.
  syncToastHost();
  const announcer = document.getElementById("toast-announcer");
  if (announcer) {
    announcer.textContent = "";
    requestAnimationFrame(() => {
      announcer.textContent = message;
    });
  }

  const el = document.createElement("div");
  el.className = "toast";
  if (kind === "error") el.classList.add("is-error");
  if (kind === "ok") el.classList.add("is-ok");

  const iconWrap = document.createElement("span");
  iconWrap.className = "toast-icon";
  iconWrap.appendChild(_makeToastIcon(kind));

  const textEl = document.createElement("span");
  textEl.className = "toast-text";
  textEl.textContent = message;

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "toast-close";
  closeBtn.setAttribute("aria-label", "关闭通知");
  const ns = "http://www.w3.org/2000/svg";
  const xSvg = document.createElementNS(ns, "svg");
  xSvg.setAttribute("viewBox", "0 0 24 24");
  xSvg.setAttribute("width", "12");
  xSvg.setAttribute("height", "12");
  xSvg.setAttribute("fill", "none");
  xSvg.setAttribute("stroke", "currentColor");
  xSvg.setAttribute("stroke-width", "1.8");
  xSvg.setAttribute("stroke-linecap", "round");
  xSvg.setAttribute("aria-hidden", "true");
  const xp1 = document.createElementNS(ns, "path");
  xp1.setAttribute("d", "M18 6 6 18");
  const xp2 = document.createElementNS(ns, "path");
  xp2.setAttribute("d", "m6 6 12 12");
  xSvg.append(xp1, xp2);
  closeBtn.appendChild(xSvg);

  let timer = 0;
  let closing = false;
  const duration = kind === "error" ? 4600 : 2800;

  const dismiss = () => {
    if (closing) return;
    closing = true;
    if (timer) clearTimeout(timer);
    const wasFocused = el.contains(document.activeElement);
    const remaining = [...region.querySelectorAll(".toast:not([data-closing])")].filter(
      (n) => n !== el,
    );
    const nextSibling = remaining[0] || null;
    const finalize = () => {
      if (!el.isConnected) return;
      el.remove();
      if (wasFocused) {
        const nextBtn = nextSibling?.querySelector?.(".toast-close");
        if (nextBtn) nextBtn.focus();
      }
      if (!region.children.length && typeof region.hidePopover === "function") {
        try {
          if (region.matches(":popover-open")) region.hidePopover();
        } catch {
          // Ignore.
        }
      }
    };
    el.setAttribute("data-closing", "");
    const anims = typeof el.getAnimations === "function" ? el.getAnimations() : [];
    if (!anims.length) {
      finalize();
      return;
    }
    let fallbackTimer = 0;
    const done = Promise.allSettled(anims.map((a) => a.finished));
    const timeout = new Promise((resolve) => {
      fallbackTimer = setTimeout(resolve, 260);
    });
    Promise.race([done, timeout]).then(() => {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      finalize();
    });
  };

  const scheduleDismiss = () => {
    if (timer) clearTimeout(timer);
    if (el.matches(":hover") || el.contains(document.activeElement)) return;
    timer = setTimeout(dismiss, duration);
  };

  closeBtn.addEventListener("click", dismiss);
  el.addEventListener("pointerenter", () => {
    if (timer) clearTimeout(timer);
  });
  el.addEventListener("pointerleave", scheduleDismiss);
  el.addEventListener("focusin", () => {
    if (timer) clearTimeout(timer);
  });
  el.addEventListener("focusout", scheduleDismiss);

  el.append(iconWrap, textEl, closeBtn);
  region.appendChild(el);
  if (typeof region.showPopover === "function") {
    try {
      if (!region.matches(":popover-open")) {
        region.showPopover();
      }
    } catch {
      // Ignore if popover API unavailable or already transitioning.
    }
  }
  scheduleDismiss();
}

export function updateViewStatus(state) {
  const zoomBtn = document.getElementById("btn-zoom-reset");
  if (zoomBtn) {
    const value = `${Math.round(state.zoom * 100)}%`;
    if (zoomBtn.textContent !== value) zoomBtn.textContent = value;
  }
  const imgInfo = document.getElementById("status-image-info");
  if (imgInfo) {
    const label = state.imageEl
      ? `${state.imageWidth} × ${state.imageHeight} · ${state.originalFormat} · ${Math.round(state.zoom * 100)}%`
      : "未加载图片";
    if (imgInfo.textContent !== label) imgInfo.textContent = label;
  }
}

export function updateToolbar(state) {
  const hasImg = Boolean(state.imageEl);
  document.getElementById("btn-rerun-ocr").disabled = !hasImg;
  const preview = document.getElementById("btn-preview");
  preview.disabled = !hasImg;
  preview.setAttribute("aria-pressed", String(state.cleanPreview));
  document.getElementById("preview-label").hidden = !state.cleanPreview || state.spaceCompare;
  document.getElementById("btn-compare").disabled = !hasImg;
  document.getElementById("btn-split-view").disabled = !hasImg;
  document.getElementById("btn-zoom-out").disabled = !hasImg;
  document.getElementById("btn-zoom-reset").disabled = !hasImg;
  document.getElementById("btn-zoom-in").disabled = !hasImg;
  document.getElementById("btn-open-export").disabled = !hasImg;
  document.getElementById("btn-add-box-mode").disabled = !hasImg;
  document.getElementById("btn-reset-all").disabled = !hasImg || !state.layers.some((l) => l.enabled);

  document.getElementById("btn-undo").disabled = !canUndo(state);
  document.getElementById("btn-redo").disabled = !canRedo(state);

  document.getElementById("btn-compare").setAttribute("aria-pressed", String(state.compareOriginal));
  document.getElementById("btn-split-view").setAttribute("aria-pressed", String(state.splitView));

  document.querySelectorAll('input[name="canvas-tool"]').forEach((radio) => {
    radio.checked = radio.value === state.activeTool;
  });

  const original = document.getElementById("compare-pill");
  original.hidden = !(state.compareOriginal || state.spaceCompare);
  original.textContent = state.compareOriginal ? "原图 · 再次点击对比返回" : "原图 · 松开空格返回";
  const eyePill = document.getElementById("eyedropper-pill");
  eyePill.hidden = state.activeTool !== "eyedropper" || !original.hidden || state.cleanPreview;
  const labelMap = {
    color: "文字颜色",
    strokeColor: "描边颜色",
    bgColorOverride: "覆盖底色",
  };
  document.getElementById("eyedropper-target-label").textContent =
    labelMap[state.eyedropperTarget] || "文字颜色";

  document.getElementById("btn-split-layer").disabled = state.selectedIds.length !== 1;
  document.getElementById("btn-merge-layers").disabled = state.selectedIds.length < 2;
  const pasteBtn = document.getElementById("btn-paste-style");
  if (pasteBtn) pasteBtn.disabled = !state.styleClipboard || state.selectedIds.length < 1;

  const emptyState = document.getElementById("empty-state");
  emptyState.hidden = hasImg;

  updateViewStatus(state);
}

function _makeEyeSvg(visible) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "15");
  svg.setAttribute("height", "15");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (visible) {
    const p1 = document.createElementNS(ns, "path");
    p1.setAttribute("d", "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z");
    const c = document.createElementNS(ns, "circle");
    c.setAttribute("cx", "12");
    c.setAttribute("cy", "12");
    c.setAttribute("r", "3");
    svg.append(p1, c);
  } else {
    const p1 = document.createElementNS(ns, "path");
    p1.setAttribute("d", "m2 2 20 20");
    const p2 = document.createElementNS(ns, "path");
    p2.setAttribute("d", "M6.7 6.7A10.7 10.7 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.3-1.7");
    const p3 = document.createElementNS(ns, "path");
    p3.setAttribute("d", "M10.7 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a16.8 16.8 0 0 1-2.2 3.1");
    svg.append(p1, p2, p3);
  }
  return svg;
}

function _getFilteredLayers(state) {
  const q = state.layerSearch.trim().toLowerCase();
  return state.layers.filter((l) => {
    if (state.layerFilter === "enabled" && !l.enabled) return false;
    if (state.layerFilter === "manual" && !l.isManual) return false;
    if (q) {
      const hay = `${l.text || ""} ${l.originalText || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function describeType(state, layer) {
  const family = state.fontById.get(layer.style.fontId);
  const name = family?.displayName?.split(" (")[0] || family?.family || "系统默认";
  return `${name} · ${layer.style.fontSize} px`;
}

export function syncLayerType(state, layer) {
  const item = document.querySelector(`#layer-list [data-layer-id="${CSS.escape(layer.id)}"]`);
  const font = item?.querySelector(".layer-type");
  if (font) font.textContent = describeType(state, layer);
  const swatch = item?.querySelector(".layer-color-swatch");
  if (swatch) {
    swatch.style.backgroundColor = layer.style.color;
    swatch.title = "文字颜色 " + layer.style.color;
  }
}

function updateLayerCount(state) {
  const badge = document.getElementById("layer-count-badge");
  const enabled = state.layers.filter(l => l.enabled).length;
  badge.textContent = enabled ? `${enabled}/${state.layers.length}` : String(state.layers.length);
}

function layerDot(enabled) {
  const dot = document.createElement("span");
  dot.className = enabled ? "dot-modified" : "dot-manual";
  dot.title = enabled ? "已启用替换" : "手动框选";
  return dot;
}

export function renderLayerList(state, handlers) {
  const list = document.getElementById("layer-list");
  const emptyHint = document.getElementById("layer-empty-hint");
  list.innerHTML = "";

  const filtered = _getFilteredLayers(state);
  list.dataset.renderedIds = filtered.length ? filtered.map((l) => l.id).join("\u0001") : "";

  updateLayerCount(state);

  if (!filtered.length) {
    emptyHint.hidden = false;
    emptyHint.textContent = state.imageEl
      ? state.layers.length
        ? "当前筛选条件下没有匹配的图层。"
        : "未识别到文字，可点击「＋ 新建框」手动框选。"
      : "打开图片后，自动识别的文字框会列在这里。";
    return;
  }
  emptyHint.hidden = true;

  const selSet = new Set(state.selectedIds);
  for (const layer of filtered) {
    const li = document.createElement("li");
    li.className = "layer-item";
    li.dataset.layerId = layer.id;
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", String(selSet.has(layer.id)));
    if (selSet.has(layer.id)) li.classList.add("is-selected");
    if (!layer.enabled) li.classList.add("is-disabled");

    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = Boolean(layer.enabled);
    chk.setAttribute("aria-label", `启用图层 ${layer.text || layer.id}`);
    chk.addEventListener("click", (e) => e.stopPropagation());
    chk.addEventListener("change", () => handlers.onToggleEnabled(layer.id, chk.checked));

    const main = document.createElement("div");
    main.className = "layer-item-main";
    const textEl = document.createElement("div");
    textEl.className = "layer-item-text";
    textEl.textContent = layer.text || "(空文字)";

    const meta = document.createElement("div");
    meta.className = "layer-item-meta";
    if (layer.style?.color && /^#[0-9a-f]{6}$/i.test(layer.style.color)) {
      const sw = document.createElement("span");
      sw.className = "layer-color-swatch";
      sw.style.backgroundColor = layer.style.color;
      sw.title = `文字颜色 ${layer.style.color}`;
      meta.appendChild(sw);
    }
    if (layer.enabled || layer.isManual) meta.appendChild(layerDot(layer.enabled));
    const font = document.createElement("span");
    font.className = "layer-type";
    font.textContent = describeType(state, layer);
    meta.appendChild(font);
    if (!layer.isManual && !layer.corrected) {
      const confidence = Math.round(layer.confidence * 100);
      meta.title = `文字识别置信度 ${confidence}%`;
      if (confidence < 85) {
        const warning = document.createElement("span");
        warning.className = "layer-confidence";
        warning.textContent = confidence + "%";
        warning.title = meta.title + "，请核对原文";
        meta.appendChild(warning);
      }
    }
    main.append(textEl, meta);

    const visBtn = document.createElement("button");
    visBtn.type = "button";
    visBtn.className = "layer-vis-btn";
    visBtn.setAttribute("aria-label", layer.visible ? "隐藏图层" : "显示图层");
    visBtn.title = layer.visible ? "隐藏" : "显示";
    visBtn.appendChild(_makeEyeSvg(layer.visible));
    visBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      handlers.onToggleVisible(layer.id);
    });

    li.append(chk, main, visBtn);
    li.addEventListener("click", (e) => handlers.onSelectLayer(layer.id, e.shiftKey));
    li.addEventListener("dblclick", (e) => {
      if (!e.target.closest("button, input")) handlers.onFocusText(layer.id);
    });
    li.tabIndex = 0;
    li.addEventListener("keydown", (e) => {
      if (e.target !== li || e.isComposing) return;
      if (e.key !== "Enter" && e.code !== "Space") return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Enter") handlers.onFocusText(layer.id);
      else handlers.onSelectLayer(layer.id, e.shiftKey);
    });
    list.appendChild(li);
  }
}

export function syncLayerSelection(state) {
  const list = document.getElementById("layer-list");
  if (!list) return false;
  const filtered = _getFilteredLayers(state);
  const sig = filtered.length ? filtered.map((l) => l.id).join("\u0001") : "";
  if (list.dataset.renderedIds !== sig || list.children.length !== filtered.length) {
    return false;
  }
  const selSet = new Set(state.selectedIds);
  for (const li of list.children) {
    const id = li.dataset?.layerId;
    if (!id) return false;
    const selected = selSet.has(id);
    li.classList.toggle("is-selected", selected);
    li.setAttribute("aria-selected", String(selected));
  }
  return true;
}

export function syncLayerText(state, layer, enabledChanged = false) {
  if (!layer) return false;
  const list = document.getElementById("layer-list");
  if (!list) return false;
  const filtered = _getFilteredLayers(state);
  const sig = filtered.length ? filtered.map((l) => l.id).join("\u0001") : "";
  if (list.dataset.renderedIds !== sig || list.children.length !== filtered.length) {
    return false;
  }
  for (const li of list.children) {
    if (li.dataset?.layerId !== layer.id) continue;
    const textEl = li.querySelector(".layer-item-text");
    if (!textEl) return false;
    textEl.textContent = layer.text || "(空文字)";
    const chk = li.querySelector('input[type="checkbox"]');
    if (enabledChanged) {
      const font = li.querySelector(".layer-type");
      if (!chk || !font) return false;
      li.classList.toggle("is-disabled", !layer.enabled);
      chk.checked = layer.enabled;
      li.querySelector(".dot-modified, .dot-manual")?.remove();
      if (layer.enabled || layer.isManual) font.before(layerDot(layer.enabled));
      updateLayerCount(state);
    }
    if (chk) chk.setAttribute("aria-label", `启用图层 ${layer.text || layer.id}`);
    return true;
  }
  return false;
}

export function syncLayerGeometry(layer) {
  if (!layer) return;
  function write(id, value) {
    const el = document.getElementById(id);
    if (el !== document.activeElement && el.value !== String(value)) el.value = value;
  }
  write("prop-angle", layer.angleDeg ?? 0);
  for (const key of ["x", "y", "w", "h"]) write("prop-box-" + key, Math.round(layer.box[key]));
}

export function renderInspector(state) {
  const empty = document.getElementById("inspector-empty");
  const body = document.getElementById("inspector-body");
  const tag = document.getElementById("inspector-layer-tag");

  const layer = getPrimarySelectedLayer(state);
  if (!layer) {
    empty.hidden = false;
    body.hidden = true;
    tag.textContent = state.selectedIds.length > 1 ? `已选 ${state.selectedIds.length}` : "未选中";
    syncAllSliderTracks(empty);
    return;
  }

  empty.hidden = true;
  body.hidden = false;
  tag.textContent = state.selectedIds.length > 1
    ? `多选 ${state.selectedIds.length} 项`
    : layer.isManual
      ? "手动框"
      : "OCR 框";

  const activeEl = document.activeElement;
  const setValIfUnfocused = (id, value) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (el !== activeEl) el.value = value;
  };

  document.getElementById("prop-enabled").checked = Boolean(layer.enabled);
  setValIfUnfocused("prop-text", layer.text ?? "");
  const origHint = document.getElementById("prop-original-text");
  if (layer.corrected) {
    origHint.textContent = `校正原文：${layer.originalText}`;
  } else if (layer.splitFrom) {
    const kindLabel = layer.scriptKind === "cjk" ? "中文" : "数字/英文";
    origHint.textContent = `原图识别：${layer.originalText}（自动拆自「${layer.splitFrom}」· ${kindLabel}）`;
  } else {
    origHint.textContent = layer.originalText ? `原图识别：${layer.originalText}` : "手动创建的文字区域";
  }

  const st = layer.style;
  const fam = st.fontId ? state.fontById.get(st.fontId) : null;
  document.getElementById("prop-font-current-name").textContent = fam
    ? fam.displayName
    : "系统默认字体";

  const hintParts = [];
  const locked = fixedWeight(fam);
  if (locked) hintParts.push("字重固定，可用笔画微调");
  if (st.hints?.rasterScore) hintParts.push("已按原字形校准");
  else if (st.hints?.matchIou) hintParts.push("近似字体");
  if (st.hints?.preferCondensed) hintParts.push("窄体数字");
  if (st.hints?.isVertical) hintParts.push("竖排文字");
  if (st.hints?.hasCjk) hintParts.push("含中文");
  if (st.hints?.isSerif) hintParts.push("偏衬线/宋体");
  if (st.strokeWidth > 0) hintParts.push("检测到外描边光晕");
  if (st.blurPx >= 0.15) hintParts.push(`边缘柔化 ${Number(st.blurPx).toFixed(2)}px`);
  document.getElementById("prop-style-hint").textContent = hintParts.length
    ? hintParts.join(" · ")
    : "";

  setValIfUnfocused("prop-font-size", st.fontSize);
  setValIfUnfocused("prop-font-size-num", st.fontSize);
  for (const id of ["prop-font-weight", "prop-font-weight-num"]) {
    document.getElementById(id).disabled = Boolean(locked);
    setValIfUnfocused(id, locked ?? st.fontWeight);
  }
  setValIfUnfocused("prop-stem", st.stemPx ?? 0);
  setValIfUnfocused("prop-stem-num", st.stemPx ?? 0);
  document.getElementById("btn-reset-stem").disabled = !st.stemPx;
  const scalePct = Math.round((st.scaleX ?? 1) * 100);
  setValIfUnfocused("prop-scale-x", scalePct);
  setValIfUnfocused("prop-scale-x-num", scalePct);
  setValIfUnfocused("prop-slant", st.slantDeg ?? 0);
  setValIfUnfocused("prop-slant-num", st.slantDeg ?? 0);
  setValIfUnfocused("prop-letter-spacing", st.letterSpacing ?? 0);
  setValIfUnfocused("prop-letter-spacing-num", st.letterSpacing ?? 0);
  setValIfUnfocused("prop-line-height", st.lineHeight ?? 1.15);
  syncLayerGeometry(layer);
  document.getElementById("prop-native-italic").checked = Boolean(st.nativeItalic);
  document.getElementById("prop-vertical").checked = Boolean(st.vertical ?? st.hints?.isVertical);

  document.querySelectorAll("[data-align]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.align === (st.align || "left")));
  });
  document.querySelectorAll("[data-valign]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.valign === (st.verticalAlign || "middle")));
  });

  const fgHex = /^#[0-9a-f]{6}$/i.test(st.color || "") ? st.color : "#111111";
  document.getElementById("prop-color-picker").value = fgHex;
  setValIfUnfocused("prop-color-hex", fgHex);

  const strokeHex = /^#[0-9a-f]{6}$/i.test(st.strokeColor || "") ? st.strokeColor : "#ffffff";
  document.getElementById("prop-stroke-picker").value = strokeHex;
  setValIfUnfocused("prop-stroke-hex", strokeHex);
  setValIfUnfocused("prop-stroke-width", st.strokeWidth ?? 0);
  document.getElementById("prop-stroke-width-out").textContent = Number(st.strokeWidth ?? 0).toFixed(1);

  setValIfUnfocused("prop-opacity", st.opacity ?? 1);
  document.getElementById("prop-opacity-out").textContent = `${Math.round((st.opacity ?? 1) * 100)}%`;

  setValIfUnfocused("prop-blur", st.blurPx ?? 0);
  document.getElementById("prop-blur-out").textContent = Number(st.blurPx ?? 0).toFixed(2);

  setValIfUnfocused("prop-noise", st.noiseAmount ?? 0);
  document.getElementById("prop-noise-out").textContent = `${Math.round((st.noiseAmount ?? 0) * 100)}%`;

  const er = layer.erase || {};
  document.getElementById("jpeg-blend-row").hidden = !canBlendJpeg(state, layer);
  document.getElementById("prop-jpeg-blend").checked = st.jpegBlend !== false;
  document.getElementById("prop-erase-mode").value = er.mode || "auto";
  document.getElementById("prop-erase-scope").value = er.eraseScope || "ink";
  const bgOv = er.bgColorOverride || "";
  document.getElementById("prop-bg-override-picker").value = /^#[0-9a-f]{6}$/i.test(bgOv)
    ? bgOv
    : /^#[0-9a-f]{6}$/i.test(er.bgColor || "")
      ? er.bgColor
      : "#ffffff";
  setValIfUnfocused("prop-bg-override-hex", bgOv);

  setValIfUnfocused("prop-mask-dilate", er.maskDilate ?? 2);
  document.getElementById("prop-mask-dilate-out").textContent = String(er.maskDilate ?? 2);
  setValIfUnfocused("prop-feather", er.feather ?? 1);
  document.getElementById("prop-feather-out").textContent = Number(er.feather ?? 1).toFixed(1);
  setValIfUnfocused("prop-threshold-bias", er.thresholdBias ?? 0);
  document.getElementById("prop-threshold-bias-out").textContent = String(er.thresholdBias ?? 0);
  document.getElementById("prop-bg-noise").checked = er.addNoise !== false;

  const modeLabel = {
    solid: "纯色",
    gradient: "渐变",
    telea: "Telea",
    ns: "NS",
  };
  const method = er.backgroundModel === "structured" ? "结构重建" : modeLabel[er.effectiveMode];
  document.getElementById("prop-erase-diag").textContent = er.effectiveMode
    ? `当前策略：${method || er.effectiveMode} · 背景 ${er.bgColor || "?"} · 噪点 ${er.noiseSigma ?? 0}`
    : "尚未生成擦除补丁";

  syncAllSliderTracks(body);
}

let _pickerObserver = null;
let _mgrObserver = null;

function _attachLazyFontObserver(container, selector, existingObserver, onEnsureFonts) {
  if (existingObserver) existingObserver.disconnect();
  if (!onEnsureFonts || typeof IntersectionObserver === "undefined") return null;
  const pending = new Set();
  let timer = 0;
  const flush = () => {
    timer = 0;
    if (!pending.size) return;
    const batch = [...pending];
    pending.clear();
    onEnsureFonts(batch);
  };
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const fid = entry.target.dataset.fontId;
        if (fid) pending.add(fid);
        observer.unobserve(entry.target);
      }
      if (pending.size && !timer) {
        timer = setTimeout(flush, 40);
      }
    },
    { root: container, rootMargin: "160px 0px" },
  );
  container.querySelectorAll(selector).forEach((el) => observer.observe(el));
  return {
    disconnect() {
      if (timer) {
        clearTimeout(timer);
        timer = 0;
      }
      pending.clear();
      observer.disconnect();
    },
  };
}

export function renderFontPickerList(state, onSelectFont, onEnsureFonts = null) {
  const list = document.getElementById("font-picker-list");
  list.innerHTML = "";
  const layer = getPrimarySelectedLayer(state);
  const recommendedIds = new Set(layer?.style?.suggestedFontIds || []);
  const previewSample = (layer?.text || "4.02 公里 户外跑步").slice(0, 14);
  const q = state.fontSearch.trim().toLowerCase();
  const cat = state.fontCategory;
  const script = state.fontScript || "all";

  let items = state.fonts.filter((fam) => {
    if (script === "cjk" && !fam.supportsCjk) return false;
    if (script === "latin" && fam.supportsCjk) return false;
    if (q) {
      const hay = `${fam.displayName} ${fam.family} ${(fam.localNames || []).join(" ")}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (cat === "recommended") {
      return recommendedIds.has(fam.id) || fam.source === "custom" || fam.source === "bundled";
    }
    if (cat === "custom") return fam.source === "custom";
    if (cat === "all") return true;
    return fam.category === cat;
  });

  if (cat === "recommended") {
    const order = layer?.style?.suggestedFontIds || [];
    items.sort((a, b) => {
      const ia = order.indexOf(a.id);
      const ib = order.indexOf(b.id);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.displayName.localeCompare(b.displayName);
    });
  }

  // Update "全部" pill count dynamically so user sees full discovered catalog size.
  const allCatBtn = document.querySelector('#font-cat-pills [data-cat="all"]');
  if (allCatBtn) allCatBtn.textContent = `全部(${state.fonts.length})`;
  const cjkScriptBtn = document.querySelector('#font-script-pills [data-script="cjk"]');
  if (cjkScriptBtn) {
    const cjkCnt = state.fonts.filter((f) => f.supportsCjk).length;
    cjkScriptBtn.textContent = `含中文(${cjkCnt})`;
  }

  if (!items.length) {
    if (_pickerObserver) {
      _pickerObserver.disconnect();
      _pickerObserver = null;
    }
    const empty = document.createElement("li");
    empty.className = "muted-hint";
    empty.setAttribute("role", "presentation");
    empty.textContent = "没有匹配的字体。";
    list.appendChild(empty);
    return;
  }

  for (const fam of items) {
    const li = document.createElement("li");
    li.setAttribute("role", "presentation");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "font-option";
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", String(layer?.style?.fontId === fam.id));
    if (fam.serveMode === "url") btn.dataset.fontId = fam.id;
    if (layer?.style?.fontId === fam.id) btn.classList.add("is-active");

    const top = document.createElement("div");
    top.className = "font-option-top";
    const name = document.createElement("span");
    name.className = "font-option-name";
    name.textContent = fam.displayName;

    const tags = document.createElement("span");
    tags.className = "font-option-tags";
    if (recommendedIds.has(fam.id)) {
      const t = document.createElement("span");
      t.className = "mini-tag mini-tag-rec";
      t.textContent = "推荐";
      tags.appendChild(t);
    }
    if (fam.source === "custom") {
      const t = document.createElement("span");
      t.className = "mini-tag";
      t.textContent = "我的";
      tags.appendChild(t);
    } else if (fam.source === "bundled") {
      const t = document.createElement("span");
      t.className = "mini-tag";
      t.textContent = "内置";
      tags.appendChild(t);
    } else if (fam.source === "extra") {
      const t = document.createElement("span");
      t.className = "mini-tag";
      t.textContent = "应用";
      tags.appendChild(t);
    }
    if (fam.isVariable) {
      const t = document.createElement("span");
      t.className = "mini-tag";
      t.textContent = "可变";
      tags.appendChild(t);
    }

    top.append(name, tags);
    const preview = document.createElement("div");
    preview.className = "font-option-preview";
    preview.textContent = previewSample;
    preview.style.fontFamily = getCssFontStack(state, fam.id);
    if (fam.weightMax >= 700 && layer?.style?.fontWeight >= 600) {
      preview.style.fontWeight = "700";
    }

    btn.append(top, preview);
    btn.addEventListener("click", () => onSelectFont(fam.id));
    li.appendChild(btn);
    list.appendChild(li);
  }
  _pickerObserver = _attachLazyFontObserver(list, "[data-font-id]", _pickerObserver, onEnsureFonts);
}

export function renderFontManagerList(state, onDeleteFont, onEnsureFonts = null) {
  const list = document.getElementById("fonts-dialog-list");
  const summary = document.getElementById("fonts-summary");
  list.innerHTML = "";

  const customCount = state.fonts.filter((f) => f.source === "custom").length;
  const bundledCount = state.fonts.filter((f) => f.source === "bundled").length;
  const sysCount = state.fonts.filter((f) => f.source === "system").length;
  const extraCount = state.fonts.filter((f) => f.source === "extra").length;
  const cjkCount = state.fonts.filter((f) => f.supportsCjk).length;
  summary.textContent = `共 ${state.fonts.length} 族（中文 ${cjkCount} · 我的 ${customCount} · 内置 ${bundledCount} · 系统 ${sysCount} · 应用 ${extraCount}）`;

  const setBtnLabel = (sel, text) => {
    const el = document.querySelector(sel);
    if (el) el.textContent = text;
  };
  setBtnLabel('#fonts-dialog-source-pills [data-source="all"]', `全部 (${state.fonts.length})`);
  setBtnLabel('#fonts-dialog-source-pills [data-source="custom"]', `我的字体 (${customCount})`);
  setBtnLabel('#fonts-dialog-source-pills [data-source="bundled"]', `内置开源 (${bundledCount})`);
  setBtnLabel('#fonts-dialog-source-pills [data-source="system"]', `系统字体 (${sysCount})`);
  setBtnLabel('#fonts-dialog-source-pills [data-source="extra"]', `应用字体 (${extraCount})`);
  setBtnLabel('#fonts-dialog-script-pills [data-mgr-script="cjk"]', `含中文 (${cjkCount})`);

  const q = state.fontDialogSearch.trim().toLowerCase();
  const src = state.fontDialogSource;
  const script = state.fontDialogScript || "all";
  const items = state.fonts.filter((f) => {
    if (src !== "all" && f.source !== src) return false;
    if (script === "cjk" && !f.supportsCjk) return false;
    if (script === "latin" && f.supportsCjk) return false;
    if (q) {
      const hay = `${f.displayName} ${f.family} ${(f.localNames || []).join(" ")}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!items.length) {
    if (_mgrObserver) {
      _mgrObserver.disconnect();
      _mgrObserver = null;
    }
    const empty = document.createElement("li");
    empty.className = "muted-hint";
    empty.textContent = src === "custom" ? "尚未上传自定义字体。" : "未找到匹配的字体。";
    list.appendChild(empty);
    return;
  }

  for (const fam of items) {
    const li = document.createElement("li");
    li.className = "font-mgr-item";
    if (fam.serveMode === "url") li.dataset.fontId = fam.id;

    const info = document.createElement("div");
    info.className = "font-mgr-info";
    const title = document.createElement("div");
    title.className = "font-mgr-title";
    const name = document.createElement("span");
    name.textContent = fam.displayName;
    const tag = document.createElement("span");
    tag.className = "mini-tag";
    tag.textContent =
      fam.source === "custom"
        ? "自定义"
        : fam.source === "bundled"
          ? "内置开源"
          : fam.source === "extra"
            ? "应用字体"
            : fam.serveMode === "local"
              ? "系统直连"
              : "系统";
    title.append(name, tag);
    if (fam.supportsCjk) {
      const cjkTag = document.createElement("span");
      cjkTag.className = "mini-tag mini-tag-rec";
      cjkTag.textContent = "中文";
      title.appendChild(cjkTag);
    }

    const sample = document.createElement("div");
    sample.className = "font-mgr-sample";
    sample.textContent = fam.supportsCjk ? "0123456789 户外跑步 4.02 公里" : "0123456789 6'00\" 00:24:11";
    sample.style.fontFamily = getCssFontStack(state, fam.id);
    info.append(title, sample);

    li.appendChild(info);
    if (fam.source === "custom") {
      const del = document.createElement("button");
      del.type = "button";
      del.className = "btn btn-danger-ghost btn-sm";
      del.textContent = "删除";
      del.addEventListener("click", () => onDeleteFont(fam.id, fam.displayName));
      li.appendChild(del);
    }
    list.appendChild(li);
  }
  _mgrObserver = _attachLazyFontObserver(list, "[data-font-id]", _mgrObserver, onEnsureFonts);
}
