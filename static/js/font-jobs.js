// One pool per import. Jobs never outlive the image or run while typing.
// Retain the inputs for an identical main-thread retry on unsupported browsers.
const batches = new WeakMap();

export function fontJobs(signal) {
  return batches.get(signal);
}

export function finishFontJobs(signal) {
  batches.get(signal)?.close();
}

export function startFontJobs(signal, url, setup, count) {
  const cores = navigator.hardwareConcurrency || 2;
  if (!signal || signal.aborted || count < 4 || cores < 4 ||
      typeof Worker !== "function" || typeof OffscreenCanvas !== "function" ||
      setup.fonts.some(f => f.source === "custom")) return;

  const size = Math.min(4, Math.floor(cores / 2), Math.ceil(count / 2));
  const slots = [], queue = [];
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    batches.delete(signal);
    signal.removeEventListener("abort", close);
    for (const slot of slots) {
      clearTimeout(slot.timer);
      slot.worker.terminate();
      slot.busy?.resolve(null);
    }
    for (const job of queue) job.resolve(null);
    queue.length = 0;
  }
  function fallback(error) {
    if (closed) return;
    console.warn("并行字体匹配不可用，已切换到当前页面继续匹配。", error);
    close();
  }
  function dispatch(slot) {
    if (closed || slot.busy || !queue.length) return;
    slot.busy = queue.shift();
    slot.timer = setTimeout(() => fallback(new Error("字体匹配超时")), 30000);
    try { slot.worker.postMessage(slot.busy.input); }
    catch (error) { fallback(error); }
  }
  function run(input) {
    if (closed) return null;
    return new Promise(resolve => {
      queue.push({ input, resolve });
      const idle = slots.find(s => !s.busy);
      if (idle) dispatch(idle);
    });
  }
  try {
    for (let i = 0; i < size; i++) {
      const worker = new Worker(url, { type: "module" });
      const slot = { worker, busy: null };
      slots.push(slot);
      worker.onerror = e => {
        e.preventDefault();
        fallback(e.message || "加载失败");
      };
      worker.onmessageerror = fallback;
      worker.onmessage = ({ data }) => {
        if (closed) return;
        if (data.error) return fallback(data.error);
        clearTimeout(slot.timer);
        slot.busy.resolve(data.result);
        slot.busy = null;
        dispatch(slot);
      };
      worker.postMessage({ setup });
    }
    batches.set(signal, { size, run, close });
    signal.addEventListener("abort", close, { once: true });
  } catch (error) { fallback(error); }
  return batches.get(signal);
}
