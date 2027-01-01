import { fixedWeight } from "./state.js?v=a598ad7aa698";

// A condensed face can look like a scaled regular face on a single short
// word. Distinct labels provide an extra candidate, never a ranking bonus.
export function supportingFont(layers) {
  const groups = new Map();
  let count = 0;
  for (const { originalText, style } of layers) {
    if (!originalText || originalText.length < 3 || style.hints?.hasCjk) continue;
    count++;
    const seed = style.hints?.probes?.[0];
    if (!seed?.fontId || !(seed.score >= 0.87) || !seed.fontWeight) continue;
    const votes = groups.get(seed.fontId) || new Map();
    votes.set(originalText, seed.fontWeight);
    groups.set(seed.fontId, votes);
  }
  const ranked = [...groups].sort((a, b) => b[1].size - a[1].size);
  if (!ranked.length) return;
  const [fontId, votes] = ranked[0];
  if (votes.size < 3 || votes.size <= count * 0.42 || votes.size === ranked[1]?.[1].size) return;
  const weights = [...votes.values()].sort((a, b) => a - b);
  return { fontId, fontWeight: weights[Math.floor(weights.length / 2)] };
}

// Test natural spacing and width at the inferred pixel density. Keep the
// search bounded and let the original row's pixel score decide every tie.
export function trySupportedFont(support, family, entry, winner, ref, metrics, tryGrid) {
  if (!family || !entry || ref.width > 240 || ref.height < 10 ||
      entry.rank < winner.rank - 0.18) return;
  const same = support.fontId === winner.spec.fontId;
  if (same && !fixedWeight(family)) return;
  if (winner.fit.score >= (same ? 0.98 : 0.97)) return;
  const base = { ...entry.spec, nativeItalic: false, slantDeg: 0, blurPx: 0, scaleX: 1, letterSpacing: 0 };
  const w = support.fontWeight;
  const weights = family.isVariable ? [w - 50, w, w - 100, w + 50] : [w];
  for (const fontWeight of weights) {
    if (fontWeight < family.weightMin || fontWeight > family.weightMax) continue;
    const ink = metrics({ ...base, fontWeight, fontSize: 120 });
    if (!ink.width) continue;
    const center = Math.round(4 * 120 * ref.width / ink.width) / 4;
    if (Math.abs(ink.height * center / 120 - ref.height) > 3.3) continue;
    for (const offset of [0, -0.25, 0.25]) {
      const spec = { ...base, fontSize: center + offset, fontWeight };
      tryGrid(spec, [1.25, 1.5, 1.75, 2, 3], [0, 0.5]);
    }
  }
}
