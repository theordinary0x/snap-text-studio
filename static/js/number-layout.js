// A font may switch between proportional and tabular figures at a weight
// boundary. Use independent rows, never the replacement, as width evidence.
export function columnNumbers(layer, layers) {
  const { originalText: text, box, style, angleDeg } = layer;
  if (!style.hints?.isNumericOnly || angleDeg || box.h > 28 ||
      !/^[\d.,:]{4,16}$/.test(text)) return;
  const punctuation = text.replace(/\d/g, "");
  const peers = new Set();
  for (const row of layers.slice(0, 512)) {
    const { originalText: word, box: b } = row;
    if (!word || word === text || row.angleDeg || !row.style.hints?.isNumericOnly ||
        word.length !== text.length || word.replace(/\d/g, "") !== punctuation ||
        Math.abs(b.y - box.y) < Math.min(b.h, box.h) || Math.abs(b.h - box.h) > 6 ||
        Math.abs(b.w - box.w) > box.w * .13) continue;
    const dx = b.x - box.x;
    if (Math.min(Math.abs(dx), Math.abs(dx + b.w - box.w)) <= 4) peers.add(word);
    if (peers.size >= 12) break;
  }
  if (peers.size >= 2) return [...peers];
}

export function changesDigitWidths(spec, text, peers, meter) {
  if (!peers || spec.fontWeight === 400) return false;
  function spread(weight) {
    meter.font = weight + " 96px " + spec.stack;
    const width = meter.measureText(text).width;
    if (!width) return 0;
    return Math.max(...peers.map(word => Math.abs(meter.measureText(word).width / width - 1)));
  }
  return spread(spec.fontWeight) - spread(400) > .12;
}
