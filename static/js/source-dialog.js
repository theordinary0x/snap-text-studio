import { getPrimarySelectedLayer } from "./state.js?v=dacc4072e32e";

// This crop is always taken from the original image, including after the
// replacement layer has been moved elsewhere on the canvas.
function previewSource(canvas, image, { box, angleDeg }) {
  const w = Math.max(1, box.w), h = Math.max(1, box.h);
  const scale = Math.min(3, 1024 / w, 420 / h);
  canvas.width = Math.max(1, Math.ceil(w * scale));
  canvas.height = Math.max(1, Math.ceil(h * scale));
  const g = canvas.getContext("2d");
  g.translate(canvas.width / 2, canvas.height / 2);
  g.scale(scale, scale);
  g.rotate(-(angleDeg || 0) * Math.PI / 180);
  g.drawImage(image, -box.x - box.w / 2, -box.y - box.h / 2);
}

export function bindSourceDialog(state, openDialog, closeDialog, apply) {
  const dialog = document.getElementById("rematch-dialog");
  const field = document.getElementById("source-text");
  const form = document.getElementById("rematch-form");
  let layer;
  document.getElementById("btn-rematch").addEventListener("click", () => {
    layer = getPrimarySelectedLayer(state);
    if (!layer || !state.imageEl) return;
    const reference = layer.erase?.sourceRegion || layer;
    previewSource(document.getElementById("source-preview"), state.imageEl, reference);
    field.value = layer.originalText || "";
    field.setCustomValidity("");
    openDialog(dialog);
    field.select();
  });
  field.addEventListener("input", () => field.setCustomValidity(""));
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = field.value.trim();
    if (!text) {
      field.setCustomValidity("请填写图片里原有的文字。");
      field.reportValidity();
      return;
    }
    if (!layer) return;
    const target = layer;
    layer = null;
    await closeDialog(dialog);
    if (state.layers.includes(target)) await apply(target, text);
  });
  dialog.addEventListener("close", () => { layer = null; });
}
