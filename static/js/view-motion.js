// Camera interpolation is driven by the editor's single animation frame loop.
// Applying the same easing to pan and zoom keeps the image point under the cursor fixed.
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const easeOut = (t) => 1 - (1 - t) ** 3;

export class ViewMotion {
  constructor(state) {
    this.state = state;
    this.target = null;
    this.lastSelection = null;
    this.selectionProgress = 1;
  }

  move(target, duration) {
    const { zoom, panX, panY } = this.state;
    this.target = null;
    if (!duration || reducedMotion.matches) {
      Object.assign(this.state, target);
      return;
    }
    this.start = { zoom, panX, panY };
    this.target = target;
    this.duration = duration;
    this.started = performance.now();
  }

  zoomAt(x, y, amount, min, absolute = false, duration = 175) {
    // Wheel input can arrive just before every animation frame. Sample the
    // previous trajectory first, or each new gesture restarts at progress 0.
    const requested = absolute ? amount : (this.target?.zoom ?? this.state.zoom) * amount;
    if (this.target) this.advance(performance.now());
    const { zoom, panX, panY } = this.state;
    const next = Math.max(min, Math.min(10, requested));
    if (next === (this.target?.zoom ?? zoom)) return;
    const ratio = next / zoom;
    this.move({ zoom: next, panX: x - (x - panX) * ratio, panY: y - (y - panY) * ratio }, duration);
  }

  reveal(box, width, height) {
    if (!box || width < 50 || height < 50) return;
    const { zoom, panX, panY } = this.state;
    const left = panX + box.x * zoom;
    const top = panY + box.y * zoom;
    if (left >= 10 && top >= 10 && left + box.w * zoom <= width - 10 &&
        top + box.h * zoom <= height - 10) return;
    const next = Math.min(zoom, (width - 32) / box.w, (height - 32) / box.h);
    this.move({
      zoom: next,
      panX: width / 2 - (box.x + box.w / 2) * next,
      panY: height / 2 - (box.y + box.h / 2) * next,
    }, 245);
  }

  advance(now) {
    const target = this.target;
    if (target) {
      const t = reducedMotion.matches ? 1 : Math.max(0, (now - this.started) / this.duration);
      if (t >= 1) {
        Object.assign(this.state, target);
        this.target = null;
      } else {
        const progress = easeOut(t);
        for (const prop of ["zoom", "panX", "panY"]) {
          this.state[prop] = this.start[prop] + (target[prop] - this.start[prop]) * progress;
        }
      }
    }
    return Boolean(target);
  }

  tick(now) {
    const moving = this.advance(now);
    const ids = this.state.selectedIds;
    const key = ids.length === 1 ? ids[0] : null;
    if (key !== this.lastSelection) {
      this.lastSelection = key;
      this.selectionTime = now;
    }
    this.selectionProgress = !key || reducedMotion.matches ? 1
      : easeOut(Math.min(1, Math.max(0, (now - this.selectionTime) / 170)));
    return moving;
  }
}

// Touch gestures use absolute positions. A pinch can translate and zoom in the
// same frame without accumulating drift as fingers move independently.
export class TouchView {
  constructor(state) {
    this.state = state;
    this.points = new Map();
    this.origin = null;
  }

  measure() {
    const [a, b = a] = this.points.values();
    const x = (a.x + b.x) / 2, y = (a.y + b.y) / 2;
    return { x, y, gap: Math.max(8, Math.hypot(a.x - b.x, a.y - b.y)) };
  }

  resetOrigin() {
    const { zoom, panX, panY } = this.state;
    this.origin = this.points.size ? { ...this.measure(), zoom, panX, panY } : null;
  }

  start(id, x, y) {
    this.points.set(id, { x, y });
    if (this.points.size === 2) this.resetOrigin();
    return Boolean(this.origin);
  }

  update(id, x, y, minZoom) {
    if (!this.points.has(id)) return false;
    this.points.set(id, { x, y });
    const o = this.origin;
    if (!o) return false;
    const current = this.measure();
    const zoom = Math.max(minZoom, Math.min(10, o.zoom * current.gap / o.gap));
    this.state.zoom = zoom;
    this.state.panX = current.x - (o.x - o.panX) * zoom / o.zoom;
    this.state.panY = current.y - (o.y - o.panY) * zoom / o.zoom;
    return true;
  }

  end(id) {
    if (!this.points.delete(id) || !this.origin) return false;
    // Continue panning with the remaining finger, without starting a new edit.
    this.resetOrigin();
    return true;
  }
}

export function wheelFactor(event) {
  // Trackpads send many small pixel deltas. Discrete wheels may report lines or pages.
  const unit = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 110 : 1;
  const delta = event.deltaY * unit * (event.ctrlKey && unit === 1 ? 5 : 1);
  return Math.exp(-Math.max(-300, Math.min(300, delta)) * Math.log(1.12) / 100);
}
