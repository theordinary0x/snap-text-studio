import { renderDocument } from "./canvas.js?v=a598ad7aa698";
import { getPrimarySelectedLayer } from "./state.js?v=a598ad7aa698";

// Both views use the same source rectangle, even when the new text is shorter.
function region({ box, angleDeg }, state) {
  const angle = (angleDeg || 0) * Math.PI / 180;
  const c = Math.abs(Math.cos(angle)), s = Math.abs(Math.sin(angle));
  const w = Math.min(state.imageWidth, 1536, Math.ceil((box.w * c + box.h * s) * 1.32 + 6));
  const h = Math.min(state.imageHeight, 384, Math.ceil((box.h * c + box.w * s) * 1.3 + 4));
  const start = (middle, size, edge) => Math.max(0, Math.min(edge - size, Math.round(middle - size / 2)));
  return {
    x: start(box.x + box.w / 2, w, state.imageWidth),
    y: start(box.y + box.h / 2, h, state.imageHeight),
    w, h,
  };
}

export function bindDetailComparison(state, stage) {
  const panel = document.getElementById("detail-compare");
  const before = document.getElementById("detail-before");
  const after = document.getElementById("detail-after");
  let visible = true, timer, selected, source;

  function schedule() {
    clearTimeout(timer);
    const layer = getPrimarySelectedLayer(state);
    if (selected !== layer || source !== state.imageEl) {
      selected = layer;
      source = state.imageEl;
      panel.removeAttribute("data-ready");
    }
    if (!visible || !panel.open || !layer || !source) return;
    // Reuse cached glyphs after a burst of input. Never rescale the viewport
    // or include the selection handles in this comparison.
    if (panel.dataset.ready === "true") panel.dataset.ready = "false";
    timer = setTimeout(draw, 95);
  }

  function draw() {
    if (!panel.open || !panel.getClientRects().length || !source ||
        selected !== getPrimarySelectedLayer(state) || source !== state.imageEl) return;
    const { x, y, w, h } = region(selected, state);
    panel.classList.toggle("is-wide", w > 4 * h && w > 125);
    for (const tile of [before, after]) {
      if (tile.width !== w) tile.width = w;
      if (tile.height !== h) tile.height = h;
      tile.dataset.x = x;
      tile.dataset.y = y;
      const ctx = tile.getContext("2d");
      ctx.setTransform(1, 0, 0, 1, -x, -y);
      ctx.clearRect(x, y, w, h);
      if (tile === before) ctx.drawImage(source, 0, 0);
      else renderDocument(ctx, state, {
        onPatchReady: () => { stage.requestRender(); schedule(); },
      });
    }
    panel.dataset.ready = "true";
  }

  const props = document.getElementById("inspector-body");
  for (const type of ["input", "change", "click"]) props.addEventListener(type, schedule);
  panel.addEventListener("toggle", schedule);
  if (typeof IntersectionObserver === "function") {
    new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      schedule();
    }).observe(panel);
  }
  return schedule;
}
