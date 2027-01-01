/** Refine FreeType's shortlist with the rasterizer that will actually export the text. */
import { getCssFontStack, waitForPatchImage } from "./state.js?v=dacc4072e32e";
import { fitColor, makeProbe, readReference, refineInk, refineRotation } from "./raster-fit.js?v=dacc4072e32e";
import { canBlendJpeg, jpegColor } from "./jpeg-blend.js?v=dacc4072e32e";
import { chooseRaster } from "./local-type.js?v=dacc4072e32e";
import { fitStrokes, matchesToneCurve, sampleProfile } from "./stroke-fit.js?v=dacc4072e32e";

function candidates(state, style) {
  const small = style.fontSize <= 25;
  const ids = new Set([style.fontId, ...(style.suggestedFontIds || []).slice(0, small ? 8 : 5)]);
  // Common UI fonts are useful when FreeType and DirectWrite hint small glyphs differently.
  const common = style.hints?.hasCjk
    ? ["Microsoft YaHei", "SimSun", "Noto Sans SC"]
    : ["Arial", "Segoe UI", "Roboto", "Inter"];
  if (small && !style.hints?.hasCjk) {
    common.push("Microsoft YaHei", "Noto Sans SC", "Calibri", "Times New Roman");
  }
  for (const name of common) {
    const fam = state.fonts.find((f) => f.family === name);
    if (fam) ids.add(fam.id);
  }
  return [...ids].map((id) => state.fontById.get(id)).filter(Boolean);
}

function seedFor(state, style, family) {
  const alt = style.hints?.probes?.find((s) => s.fontId === family.id);
  const seed = alt || style;
  return {
    stack: getCssFontStack(state, family.id),
    fontId: family.id,
    fontWeight: seed.fontWeight || 400,
    fontSize: seed.fontSize,
    letterSpacing: seed.letterSpacing || 0,
    scaleX: seed.scaleX || 1,
    slantDeg: seed.slantDeg || 0,
    nativeItalic: Boolean(seed.nativeItalic),
    blurPx: 0,
  };
}

// The ink area of a variable face usually increases with its weight. Use it
// to locate intermediate weights, then require the outlines to match as well.
function naturalWeight(ref, winner, family, compare) {
  if (!family.isVariable || winner.fit.score < 0.95 || winner.fit.score >= 0.99995) return;
  const base = { ...winner.spec, sampleScale: undefined, scaleX: 1, letterSpacing: 0 };
  const size = Math.round(base.fontSize);
  let best, score = Math.max(0.998, winner.fit.score);
  for (const fontSize of [size, size - 1, size + 1]) {
    let lo = Math.ceil(Math.max(base.fontWeight - 100, family.weightMin));
    let hi = Math.floor(Math.min(base.fontWeight + 100, family.weightMax));
    while (lo <= hi) {
      const fontWeight = Math.round((lo + hi) / 2);
      const spec = { ...base, fontSize, fontWeight };
      const fit = compare(spec);
      if (!fit) break;
      if (fit.score > score) {
        best = spec;
        score = fit.score;
        if (score >= 0.99995) return best;
      }
      if (fit.probe.ink > ref.ink) hi = fontWeight - 1;
      else lo = fontWeight + 1;
    }
  }
  return best;
}

function solve(state, layer, ref, fonts, text, quick = false) {
  const { style, box } = layer;
  const { compare, metrics } = makeProbe(ref, text);
  const seen = new Set();
  const leaders = new Map();
  const natural = [];
  let winner = null;

  function consider(spec, phase = 0) {
    // A resized bold face may win the coarse search for a native semibold.
    // Recheck the original resolution whenever refining that candidate.
    if (spec.sampleScale && !spec.edgeMix && !spec.blurPx) {
      evaluate({ ...spec, sampleScale: undefined }, phase);
    }
    evaluate(spec, phase);
  }

  function evaluate(spec, phase) {
    if (spec.fontSize < 6 || spec.fontSize > 512 || spec.scaleX < 0.5 || spec.scaleX > 1.6) return;
    const key = [spec.fontId, spec.fontSize, spec.fontWeight, spec.scaleX, spec.letterSpacing,
      spec.slantDeg, spec.nativeItalic, spec.blurPx, spec.sampleScale, spec.edgeMix, phase].join("/");
    if (seen.has(key)) return;
    seen.add(key);
    const fit = compare(spec, phase);
    if (!fit) return;
    // A softer mask can also conceal a mismatched font. Only accept it when
    // it explains nearly all the original pixels by itself.
    if (spec.edgeMix && fit.score < 0.995) return;
    // A blurry or heavy face can overlap the original while filling its counters.
    // Compare both the coverage and the mean width of its strokes.
    const stemGap = Math.abs(Math.log(fit.probe.stem / ref.stem));
    const massGap = Math.abs(Math.log(fit.probe.ink / ref.ink));
    const rank = fit.score - 0.025 * Math.abs(Math.log(spec.scaleX))
      - 0.085 * Math.max(0, stemGap - 0.035) - 0.045 * Math.max(0, massGap - 0.06)
      - 0.001 * Math.abs(spec.letterSpacing) - 0.0005 * (spec.fontSize % 1 !== 0)
      - (spec.sampleScale ? 0.002 : 0) - 0.014 * Math.abs(spec.edgeMix || 0);
    if (rank > (leaders.get(spec.fontId)?.rank || 0)) {
      const entry = { spec, rank, fit, phase };
      leaders.set(spec.fontId, entry);
      if (!winner || rank > winner.rank) winner = entry;
    }
  }

  function trySize(spec, fontSize) {
    const base = { ...spec, fontSize, scaleX: 1, letterSpacing: 0 };
    const m = metrics(base);
    if (!m.width || Math.abs(m.height - ref.height) > Math.max(3, ref.height * 0.18)) return;
    const sx = ref.width / m.width;
    if (sx < 0.54 || sx > 1.57) return;
    if (Math.abs(m.width - ref.width) <= 4) consider(base);
    consider({ ...base, scaleX: Math.round(sx * 1000) / 1000 });
    const gaps = Array.from(text).length - 1;
    const tracking = (ref.width - m.width) / gaps;
    if (gaps >= 2 && Math.abs(tracking) <= 4 && Math.abs(tracking) > 0.2) {
      const step = Math.round(tracking * 2) / 2;
      consider({ ...base, letterSpacing: step });
      // Canvas metrics include fractional side bearings and a trailing spacing advance.
      if (Math.abs(m.height - ref.height) <= 1) {
        consider({ ...base, letterSpacing: step - 0.5 });
        consider({ ...base, letterSpacing: step + 0.5 });
      }
    }
  }

  // A one-pixel hinting jump is significant for small type. Check nearby
  // natural sizes before compensating for it with horizontal scaling.
  function tryNatural(base, fromW, fromH) {
    const sizes = new Set([fromW, fromH, Math.round(base.fontSize)]);
    for (const center of [fromW, fromH]) {
      sizes.add(center - 1);
      sizes.add(center + 1);
    }
    for (const fontSize of sizes) {
      if (fontSize < 6 || Math.abs(fontSize - fromH) > Math.max(4, fromH * 0.2)) continue;
      const spec = { ...base, fontSize, scaleX: 1, letterSpacing: 0 };
      const m = metrics(spec);
      if (Math.abs(m.width - ref.width) <= 3 && Math.abs(m.height - ref.height) <= 2) {
        consider(spec);
        if (winner?.rank >= 0.9998) return;
      }
    }
  }

  for (const family of fonts) {
    const seed = seedFor(state, style, family);
    consider(seed);
    const weights = new Set(quick ? [seed.fontWeight] : [seed.fontWeight, 400, 700]);
    for (const fontWeight of weights) {
      if (winner?.rank >= 0.9998) break;
      const base = { ...seed, fontWeight, letterSpacing: 0 };
      const m = metrics({ ...base, fontSize: 80 });
      if (!m.height || !m.width) continue;
      const fromH = Math.round(80 * ref.height / m.height);
      const fromW = Math.round(80 * ref.width / m.width);
      if (Math.abs(fromW - fromH) <= Math.max(3, fromH * 0.15)) {
        natural.push({ base, fromW, fromH });
      }
      tryNatural(base, fromW, fromH);
      if (winner?.rank >= 0.9998) break;
      if (quick) break;
      if (fontWeight === 400 && family.weightMin <= 300) {
        const fit = leaders.get(family.id)?.fit;
        if (!fit || fit.probe.ink > ref.ink * 1.05 || fit.score < 0.86) weights.add(300);
      }
      if (base.nativeItalic || base.slantDeg) {
        tryNatural({ ...base, slantDeg: 0, nativeItalic: false }, fromW, fromH);
      }
      for (const size of new Set([fromH, fromW, Math.round(seed.fontSize)])) {
        if (Math.abs(size - fromH) < Math.max(4, fromH * 0.15)) trySize(base, size);
      }
    }
    if (winner?.rank >= 0.9998) break;
  }
  if (!winner) return null;
  const native = winner;
  if (!quick && !ref.raw && winner.fit.score < 0.989 && ref.height < 72) {
    const byScore = item => leaders.get(item.base.fontId)?.rank || 0;
    natural.sort((a,b) => byScore(b) - byScore(a));
    let budget = 20;
    for (const { base, fromW, fromH } of natural) {
      if (winner.fit.score >= 0.997 || budget <= 0) break;
      const prior = leaders.get(base.fontId);
      if (!prior || prior.rank < winner.rank - 0.18) continue;
      const sizes = new Set([fromW, fromH, Math.round(base.fontSize)]);
      for (const fontSize of sizes) {
        const spec = { ...base, fontSize, scaleX: 1 };
        const m = metrics(spec);
        if (Math.abs(m.width - ref.width) > 4 || Math.abs(m.height - ref.height) > 3) continue;
        budget--;
        for (const sampleScale of [2, 3]) consider({ ...spec, sampleScale });
      }
    }
  }
  const best = [...leaders.values()].sort((a,b) => b.rank - a.rank).slice(0, 3);
  for (const { spec } of best) {
    if (quick || winner.fit.score >= 0.9988) break;
    for (const delta of [-1, 1, -0.5, 0.5]) trySize(spec, spec.fontSize + delta);
    const local = leaders.get(spec.fontId).spec;
    const family = state.fontById.get(spec.fontId);
    if (family.isVariable || family.weightMax - family.weightMin >= 400) {
      for (const delta of [-100, 100, -200, 200]) {
        const w = local.fontWeight + delta;
        if (w >= family.weightMin && w <= family.weightMax) {
          trySize({ ...local, fontWeight: w }, local.fontSize);
        }
      }
    }
    if (style.hints?.detectedSlantDeg || style.nativeItalic || winner.rank < 0.97) {
      const alt = { ...local, slantDeg: 0, nativeItalic: !local.nativeItalic };
      const m = metrics({ ...alt, fontSize: 80 });
      tryNatural(alt, Math.round(80 * ref.width / m.width), Math.round(80 * ref.height / m.height));
      trySize(alt, local.fontSize);
    }
  }
  // A condensed family and a scaled regular face often tie on the source string.
  // Search nearby scales for more than one family before committing to either.
  for (const { spec, rank } of [...leaders.values()]) {
    if (quick || winner.fit.score >= 0.9988 || rank < winner.rank - 0.045) continue;
    const base = { ...spec, fontSize: Math.round(spec.fontSize) };
    const scales = new Set([spec.scaleX, 1]);
    if (spec.scaleX !== 1) {
      const sx = Math.round(100 * spec.scaleX);
      for (let k = -2; k <= 2; k++) scales.add((sx + k) / 100);
    }
    for (const scaleX of scales) consider({ ...base, scaleX });
    const family = state.fontById.get(base.fontId);
    if (family.isVariable) {
      const local = leaders.get(base.fontId).spec;
      for (const delta of [-150,-100,-50,50,100,150]) {
        const w = local.fontWeight + delta;
        if (w < family.weightMin || w > family.weightMax) continue;
        consider({ ...local, fontWeight: w });
        if (local.fontSize % 1 !== 0 || local.scaleX !== 1) {
          for (const size of new Set([Math.floor(local.fontSize), Math.ceil(local.fontSize)])) {
            consider({ ...base, fontWeight:w, fontSize:size, scaleX:1, letterSpacing:0 });
          }
        }
      }
    }
  }
  if (!quick && !ref.raw) {
    const accurate = naturalWeight(ref, winner, state.fontById.get(winner.spec.fontId), compare);
    if (accurate) consider(accurate);
  }
  if (!quick && winner.fit.score < 0.9988) {
    const base = winner.spec;
    for (const delta of [-0.01, 0.01, -0.005, 0.005, -0.02, 0.02]) {
      consider({ ...base, scaleX: Math.round((base.scaleX + delta) * 1000) / 1000 });
    }
    const shifted = winner.spec;
    for (const phase of [0.25, 0.5, 0.75]) consider(shifted, phase);
    if (!ref.raw && winner.fit.score > 0.92 && winner.fit.score < 0.998) {
      const { spec, phase } = winner;
      for (const edgeMix of [0.04, 0.08, 0.12]) consider({ ...spec, edgeMix }, phase);
    }
    if (!ref.raw && winner.fit.score < 0.98) {
      const { spec, phase } = winner;
      for (const blurPx of new Set([0.5, 0.8, style.blurPx || 0])) {
        if (blurPx > 0) consider({ ...spec, blurPx }, phase);
      }
    }
  }

  if (ref.raw) {
    const short = [...leaders.values()].sort((a,b) => b.rank - a.rank).slice(0, 3);
    winner = refineRotation(ref, text, short);
    if (!winner) return null;
  } else if ((winner.spec.sampleScale || winner.spec.blurPx) &&
      winner.fit.score < 0.999 && matchesToneCurve(ref, native)) {
    winner = native;
  }
  const { spec } = winner;
  let { fit } = winner;
  const x = fit.x - box.x;
  const y = fit.y - box.y - box.h / 2;
  if (fit.score < 0.68 || Math.abs(x) > box.h * 0.6 || Math.abs(y) > box.h * 0.9) return null;
  const { stack, sampleScale, edgeMix, ...params } = spec;
  const estimate = canBlendJpeg(state, layer) ? jpegColor : fitColor;
  let color = fit.score >= 0.92 ? estimate(ref.raw || ref, fit, style.color) : style.color;
  if (!ref.raw && color !== ref.color) {
    if (estimate === fitColor) {
      ({ fit, color } = refineInk(ref, fit, color, hex => compare(spec, winner.phase, hex)));
    } else {
      // The JPEG color model already estimates the final fill. Repaint the
      // glyph mask with that fill before transferring its edge coverage.
      const painted = compare(spec, winner.phase, color);
      if (painted) fit = { ...fit, probe: painted.probe };
    }
  }
  const hints = { ...style.hints, rasterScore: fit.score, referenceSize: spec.fontSize };
  const sample = sampleProfile(spec);
  if (sample) hints.sampleFit = sample;
  else delete hints.sampleFit;
  const correction = fitStrokes(ref.raw || ref, fit, spec, color, Boolean(state.jpegQuality));
  if (correction) hints.strokeFit = correction;
  else delete hints.strokeFit;
  return {
    ...params,
    color,
    inkOffsetX: x,
    baselineOffset: y,
    suggestedFontIds: [...new Set([spec.fontId, ...(style.suggestedFontIds || [])])].slice(0,24),
    hints,
  };
}

function eligible({ originalText, style, erase, box, angleDeg }) {
  return originalText && originalText.length <= 64 && !originalText.includes("\n")
    && !style.vertical && style.fontId && style.fontSize >= 6
    && erase?.patchDataUrl && erase.patchW * erase.patchH <= (angleDeg ? 85000 : 54000)
    && box.w <= 1200 && box.h <= 200 && box.w * box.h <= 54000;
}

export async function calibrateLayers(state, source, layers, loadFont, signal, { checkTilt = false } = {}) {
  const work = layers.filter(eligible);
  if (!work.length || !source) return;
  // Bound expensive searches on long pages. Smaller lines still get a compact
  // fit, including the original color and antialiased stroke profile.
  work.sort((a,b) => b.style.fontSize - a.style.fontSize);
  let lastYield = performance.now();
  for (const [index, layer] of work.slice(0, 512).entries()) {
    if (signal.aborted) return;
    const { style, erase } = layer;
    const quick = index >= 64;
    const fonts = candidates(state, style).slice(0, quick ? 2 : undefined);
    if (!fonts.length) continue;
    const [patch] = await Promise.all([
      waitForPatchImage(state, erase.patchDataUrl),
      ...fonts.filter((f) => f.source !== "system").map((f) => loadFont(f.id)),
    ]);
    if (signal.aborted) return;
    if (!patch || style !== layer.style || !state.layers.includes(layer)) continue;
    const sample = erase.sourceRegion ? { ...layer, ...erase.sourceRegion } : layer;
    const ref = readReference(source, patch, sample, style.color);
    let calibration = ref && solve(state, sample, ref, fonts, layer.originalText, quick);
    const narrow = style.hints?.numericProbe;
    if (ref && narrow && (!calibration || calibration.hints.rasterScore < 0.995)) {
      const alt = solve(state, sample, ref, fonts, narrow, quick);
      if (alt && (!calibration || alt.hints.rasterScore > calibration.hints.rasterScore)) {
        calibration = alt;
      }
    }
    // A short horizontal word with a descender can tilt its OCR quadrilateral.
    // Only reconsider the initial detection, never a user rotation or rematch.
    const score = calibration?.hints.rasterScore || 0;
    if (checkTilt && !layer.isManual && ref?.raw && Math.abs(sample.angleDeg) <= 9 && score < 0.96) {
      const straight = solve(state, sample, ref.raw, fonts, narrow || layer.originalText, quick);
      if (straight && straight.hints.rasterScore > Math.max(0.74, score + 0.035)) {
        calibration = straight;
        layer.angleDeg = 0;
        if (erase.sourceRegion) erase.sourceRegion.angleDeg = 0;
      }
    }
    chooseRaster(state, style, calibration);
    if (performance.now() - lastYield > 18) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }
}
