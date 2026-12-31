// Keep one readout outside scrolling inspector sections and inside the active modal.
const bubble = document.createElement("span");
bubble.className = "range-bubble";
bubble.setAttribute("aria-hidden", "true");
bubble.popover = "manual";
let active = null;

function dismiss() {
  active = null;
  if (bubble.hidePopover && bubble.matches(":popover-open")) bubble.hidePopover();
}

const percentFields = new Set(["prop-opacity", "prop-noise", "export-quality"]);
function display(input) {
  if (!bubble.showPopover) return;
  const rect = input.getBoundingClientRect();
  if (!rect.width) return dismiss();
  active = input;
  const host = input.closest("dialog") || document.body;
  if (bubble.parentElement !== host) host.append(bubble);
  const ratio = (input.valueAsNumber - Number(input.min)) / (Number(input.max) - Number(input.min));
  const size = parseFloat(getComputedStyle(input).getPropertyValue("--slider-thumb-size")) || 13;
  const center = rect.left + size / 2 + ratio * (rect.width - size);
  const unit = input.labels?.[0]?.textContent.match(/\((px|%|°)\)/)?.[1] ?? "";
  bubble.textContent = percentFields.has(input.id)
    ? Math.round(input.valueAsNumber * 100) + "%"
    : input.value + unit;
  if (!bubble.matches(":popover-open")) bubble.showPopover();
  const margin = bubble.offsetWidth / 2 + 6;
  bubble.style.left = Math.max(margin, Math.min(innerWidth - margin, center)) + "px";
  const below = rect.top < bubble.offsetHeight + 8;
  bubble.style.top = (below ? rect.bottom + 5 : rect.top - bubble.offsetHeight - 5) + "px";
}

document.addEventListener("pointerdown", (event) => {
  if (event.button === 0 && event.target.matches('input[type="range"]:enabled')) display(event.target);
});
document.addEventListener("input", (event) => {
  const input = event.target;
  if (input.type === "range" && (active === input || input === document.activeElement)) display(input);
});
document.addEventListener("focusout", (event) => {
  if (event.target === active) dismiss();
});
for (const type of ["pointerup", "pointercancel", "resize", "blur"]) {
  window.addEventListener(type, dismiss);
}
document.addEventListener("scroll", dismiss, true);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") dismiss();
});
