/**
 * On-Device Visual Feature Extractor + Optional ONNX Runtime Web Plugin Hook.
 * Runs 100% offline in the browser on an offscreen canvas (<50 ms).
 */

let onnxSession = null;
let onnxLabels = null;

/**
 * Optional hook: load a quantized ONNX rock classifier (e.g., MobileNetV3 INT8)
 * if the user supplies a local or cached .onnx model URL and labels JSON.
 */
export async function loadOptionalOnnxModel(modelUrl, labelsUrl) {
  if (typeof window === 'undefined' || !window.ort) {
    return { loaded: false, reason: 'ONNX Runtime Web (ort) not loaded; using built-in Canvas CV.' };
  }
  try {
    const [session, labelsResp] = await Promise.all([
      window.ort.InferenceSession.create(modelUrl, { executionProviders: ['webgpu', 'wasm'] }),
      fetch(labelsUrl),
    ]);
    onnxSession = session;
    onnxLabels = await labelsResp.json();
    return { loaded: true, labelsCount: Array.isArray(onnxLabels) ? onnxLabels.length : 0 };
  } catch (err) {
    console.warn('Optional ONNX model load failed, falling back to Canvas CV:', err);
    return { loaded: false, reason: err.message };
  }
}

export function isOnnxModelLoaded() {
  return Boolean(onnxSession && onnxLabels);
}

/**
 * Extract calibrated visual cues from a center-weighted ROI of the rock image.
 * Works completely offline with zero external dependencies.
 */
export async function extractVisualFeatures(dataUrl) {
  const img = await loadHtmlImage(dataUrl);
  const size = 160;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  // Center-crop square to minimize background clutter
  const minSide = Math.min(img.width, img.height);
  const sx = Math.floor((img.width - minSide) / 2);
  const sy = Math.floor((img.height - minSide) / 2);
  ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);

  const { data } = ctx.getImageData(0, 0, size, size);

  // Sample inner 64% circular ROI (rock center)
  const cx = size / 2;
  const cy = size / 2;
  const maxR = size * 0.38;

  let count = 0;
  let sumR = 0, sumG = 0, sumB = 0;
  let sumR2 = 0, sumG2 = 0, sumB2 = 0;
  let specularCount = 0;
  let darkCount = 0;
  let brightCount = 0;

  const gray = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      gray[y * size + x] = lum;

      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= maxR * maxR) {
        count++;
        sumR += r; sumG += g; sumB += b;
        sumR2 += r * r; sumG2 += g * g; sumB2 += b * b;
        if (lum > 228) specularCount++;
        if (lum < 65) darkCount++;
        if (lum > 185) brightCount++;
      }
    }
  }

  const meanR = sumR / Math.max(count, 1);
  const meanG = sumG / Math.max(count, 1);
  const meanB = sumB / Math.max(count, 1);

  const stdR = Math.sqrt(Math.max(0, sumR2 / count - meanR * meanR));
  const stdG = Math.sqrt(Math.max(0, sumG2 / count - meanG * meanG));
  const stdB = Math.sqrt(Math.max(0, sumB2 / count - meanB * meanB));
  const colorStd = (stdR + stdG + stdB) / 3;

  // Sobel edge density & directional anisotropy (banding/foliation cue)
  let edgeSum = 0;
  let gxSum = 0;
  let gySum = 0;
  let edgePixels = 0;

  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy > maxR * maxR) continue;

      const tl = gray[(y - 1) * size + (x - 1)];
      const tc = gray[(y - 1) * size + x];
      const tr = gray[(y - 1) * size + (x + 1)];
      const ml = gray[y * size + (x - 1)];
      const mr = gray[y * size + (x + 1)];
      const bl = gray[(y + 1) * size + (x - 1)];
      const bc = gray[(y + 1) * size + x];
      const br = gray[(y + 1) * size + (x + 1)];

      const gx = Math.abs(-tl + tr - 2 * ml + 2 * mr - bl + br);
      const gy = Math.abs(-tl - 2 * tc - tr + bl + 2 * bc + br);
      const mag = Math.sqrt(gx * gx + gy * gy);

      edgeSum += mag;
      gxSum += gx;
      gySum += gy;
      edgePixels++;
    }
  }

  const avgEdge = edgeSum / Math.max(edgePixels, 1);
  const anisotropy = Math.abs(gxSum - gySum) / Math.max(gxSum + gySum, 1);
  const specularRatio = specularCount / Math.max(count, 1);
  const meanLum = 0.299 * meanR + 0.587 * meanG + 0.114 * meanB;

  const edgeLevel = avgEdge > 58 ? 'high' : avgEdge > 28 ? 'medium' : 'low';
  const varianceLevel = colorStd > 42 ? 'high' : colorStd > 22 ? 'medium' : 'low';
  const bandingCue = anisotropy > 0.14;
  const specularCue = specularRatio > 0.035;

  const hsv = rgbToHsv(meanR, meanG, meanB);
  const colorLabel = describeColor(meanR, meanG, meanB, hsv, colorStd);

  // Optional ONNX probabilities if a local model pack is loaded
  let onnxProbs = null;
  if (onnxSession && onnxLabels) {
    onnxProbs = await runOnnxInference(canvas);
  }

  return {
    meanRgb: [Math.round(meanR), Math.round(meanG), Math.round(meanB)],
    meanLum: Math.round(meanLum),
    hsv,
    colorLabel,
    colorStd: Math.round(colorStd),
    varianceLevel,
    avgEdge: Math.round(avgEdge),
    edgeLevel,
    anisotropy: Number(anisotropy.toFixed(3)),
    bandingCue,
    specularRatio: Number(specularRatio.toFixed(4)),
    specularCue,
    darkRatio: Number((darkCount / Math.max(count, 1)).toFixed(2)),
    brightRatio: Number((brightCount / Math.max(count, 1)).toFixed(2)),
    onnxProbs,
  };
}

/**
 * Compute visual match likelihood [0.15 .. 1.0] for a rock entry.
 */
export function scoreVisualMatch(rock, features) {
  if (!features) return 0.5;

  // 1. If ONNX classifier is loaded and has a matching label, blend heavily
  if (features.onnxProbs && features.onnxProbs[rock.id] !== undefined) {
    const onnxScore = Math.max(0.05, Math.min(1.0, features.onnxProbs[rock.id]));
    const cvScore = scoreCanvasCv(rock, features);
    return 0.7 * onnxScore + 0.3 * cvScore;
  }

  return scoreCanvasCv(rock, features);
}

function scoreCanvasCv(rock, features) {
  // Perceptual RGB distance against closest prototype swatch
  const [r, g, b] = features.meanRgb;
  let minDist = 999;
  const protos = rock.rgb_prototypes || [[128, 128, 128]];
  for (const [pr, pg, pb] of protos) {
    // Redmean perceptual color distance
    const rMean = (r + pr) / 2;
    const dr = r - pr;
    const dg = g - pg;
    const db = b - pb;
    const dist = Math.sqrt(
      (2 + rMean / 256) * dr * dr +
      4 * dg * dg +
      (2 + (255 - rMean) / 256) * db * db
    );
    if (dist < minDist) minDist = dist;
  }

  // Gaussian falloff on perceptual color distance (max possible ~765)
  const colorScore = Math.exp(-(minDist * minDist) / (2 * 135 * 135));

  // Texture & surface cues
  const tp = rock.texture_profile || {};
  let textureScore = 0.5;
  let checks = 0;
  let hits = 0;

  if (tp.edge_density) {
    checks++;
    if (tp.edge_density === features.edgeLevel) hits += 1.0;
    else if (
      (tp.edge_density === 'medium') ||
      (features.edgeLevel === 'medium')
    ) hits += 0.5;
  }
  if (tp.color_variance) {
    checks++;
    if (tp.color_variance === features.varianceLevel) hits += 1.0;
    else if (tp.color_variance === 'medium' || features.varianceLevel === 'medium') hits += 0.5;
  }
  if (typeof tp.banding === 'boolean') {
    checks++;
    hits += tp.banding === features.bandingCue ? 1.0 : 0.35;
  }
  if (typeof tp.specular === 'boolean') {
    checks++;
    hits += tp.specular === features.specularCue ? 1.0 : 0.4;
  }

  if (checks > 0) textureScore = hits / checks;

  // Weighted blend: color 62%, texture/surface 38%, floor 0.12 so field tests can override lighting errors
  return Math.max(0.12, Math.min(1.0, 0.62 * colorScore + 0.38 * textureScore));
}

async function runOnnxInference(canvas) {
  try {
    const size = 224;
    const tmp = document.createElement('canvas');
    tmp.width = size;
    tmp.height = size;
    const ctx = tmp.getContext('2d');
    ctx.drawImage(canvas, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);

    const floatData = new Float32Array(3 * size * size);
    const mean = [0.485, 0.456, 0.406];
    const std = [0.229, 0.224, 0.225];
    for (let i = 0; i < size * size; i++) {
      floatData[i] = (data[i * 4] / 255 - mean[0]) / std[0];
      floatData[size * size + i] = (data[i * 4 + 1] / 255 - mean[1]) / std[1];
      floatData[2 * size * size + i] = (data[i * 4 + 2] / 255 - mean[2]) / std[2];
    }

    const inputName = onnxSession.inputNames[0];
    const tensor = new window.ort.Tensor('float32', floatData, [1, 3, size, size]);
    const results = await onnxSession.run({ [inputName]: tensor });
    const logits = Array.from(results[onnxSession.outputNames[0]].data);
    const maxLogit = Math.max(...logits);
    const exps = logits.map((v) => Math.exp(v - maxLogit));
    const sumExp = exps.reduce((a, b) => a + b, 0);

    const probMap = {};
    onnxLabels.forEach((label, idx) => {
      if (idx < exps.length) probMap[label] = exps[idx] / sumExp;
    });
    return probMap;
  } catch (err) {
    console.warn('ONNX inference error:', err);
    return null;
  }
}

function loadHtmlImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode image for visual analysis'));
    img.src = src;
  });
}

function rgbToHsv(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h = Math.round(h * 60);
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return { h, s: Number(s.toFixed(2)), v: Number(max.toFixed(2)) };
}

function describeColor(r, g, b, hsv, std) {
  if (std > 48 && hsv.s < 0.25) return 'Speckled / Salt-and-Pepper';
  if (hsv.v < 0.25) return 'Black / Charcoal';
  if (hsv.s < 0.14) {
    if (hsv.v > 0.78) return 'White / Pale Grey';
    if (hsv.v > 0.45) return 'Medium Grey';
    return 'Dark Grey';
  }
  const h = hsv.h;
  if (h < 18 || h >= 340) return hsv.v > 0.68 ? 'Pink / Salmon' : 'Red / Rusty Brown';
  if (h < 42) return hsv.v > 0.65 ? 'Tan / Buff' : 'Brown / Terracotta';
  if (h < 68) return 'Yellow / Brass';
  if (h < 165) return hsv.v < 0.42 ? 'Dark Green / Olive' : 'Green';
  if (h < 255) return 'Blue-Grey';
  return 'Purple / Violet';
}
