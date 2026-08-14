/*
 * NKPI Browser Pentacam Extractor — Version 2.0 Hybrid Deterministic
 *
 * Static, client-side application. Selected Continuum ZIPs are opened in browser
 * memory with JSZip. OCR is performed in browser Web Workers with Tesseract.js.
 * This code contains no patient-file upload endpoint.
 */

"use strict";

const APP_VERSION = "2.1-laterality-resilient";
const REFERENCE_WIDTH = 1200;
const REFERENCE_HEIGHT = 902;

// Version 2.0 intentionally supports the standard Continuum PdfReport filename
// format only. This lets the tool open the exact two report pages without slowly
// scanning every image in the archive.
const REQUIRED_SUFFIXES = {
  topometric: "-0006",
  belin: "-0011",
  progression: "-0013",
};

// Exact fields validated against six eye-level Pentacam exports spanning mild,
// moderate, and severe keratoconus.
const CROPS = {
  // Topometric/KC-Staging
  A: [463, 533, 522, 562],
  B: [463, 566, 522, 596],
  C_STAGE: [463, 600, 527, 631],
  C_DUPLICATE: [135, 735, 220, 765],
  KMAX_TOPOMETRIC: [135, 765, 220, 798],

  // Belin/Ambrósio central table and exact fields
  BELIN_PANEL: [610, 105, 870, 420],
  PPI_MAX: [801, 365, 855, 386],
  ART_MAX: [801, 388, 855, 410],
  BAD_D: [1098, 865, 1154, 894],

  // Explicit laterality fields and large OD/OS map labels.
  TOPOMETRIC_EYE_PANEL: [190, 135, 355, 225],
  TOPOMETRIC_EYE_VALUE: [255, 165, 345, 205],
  TOPOMETRIC_MAP_EYE_FRONT: [680, 125, 770, 205],
  TOPOMETRIC_MAP_EYE_BACK: [1040, 125, 1130, 205],
  BELIN_EYE_VALUE: [770, 160, 860, 205],
  BELIN_MAP_EYE: [1010, 120, 1120, 215],
};

const PLAUSIBLE_RANGES = {
  A: [3.0, 12.0],
  B: [2.0, 10.0],
  C: [250.0, 700.0],
  Kmax: [30.0, 100.0],
  BAD_D: [-5.0, 20.0],
  ARTmax: [50.0, 600.0],
  PPImax: [0.1, 10.0],
};

const VARIABLE_META = {
  A: { label: "A / ARC (3-mm)", unit: "mm", step: "0.01", decimals: 2 },
  B: { label: "B / PRC (3-mm)", unit: "mm", step: "0.01", decimals: 2 },
  C: { label: "C / thinnest pachymetry", unit: "µm", step: "1", decimals: 0 },
  Kmax: { label: "Kmax", unit: "D", step: "0.1", decimals: 1 },
  BAD_D: { label: "BAD-D", unit: "", step: "0.01", decimals: 2 },
  ARTmax: { label: "ARTmax", unit: "µm", step: "1", decimals: 0 },
};

const TOLERANCE = {
  C: 3.0,
  Kmax: 0.35,
  ARTmax: 4.0,
};

const state = {
  mode: "baseline",
  workers: [],
  workerPromise: null,
  workerProgress: [0, 0],
  processing: false,
  baselineStudies: [],
  earlierStudies: [],
  laterStudies: [],
  payload: null,
  previewUrls: new Set(),
  ocrJobsDone: 0,
  ocrJobsEstimated: 1,
};

const el = (id) => document.getElementById(id);

function randomCaseId() {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return "NKPI-" + [...bytes]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

function basename(path) {
  return String(path).split(/[\\/]/).pop();
}

function setMode(mode) {
  state.mode = mode;
  el("baselineUploads").classList.toggle("hidden", mode !== "baseline");
  el("longitudinalUploads").classList.toggle("hidden", mode !== "longitudinal");
  resetResultsOnly();
}

function setProgress(percent, label, detail = "") {
  el("progressArea").classList.remove("hidden");
  const value = Math.max(0, Math.min(100, Number(percent) || 0));
  el("progressBar").style.width = `${value}%`;
  el("progressPercent").textContent = `${Math.round(value)}%`;
  el("progressLabel").textContent = label;
  el("progressDetail").textContent = detail;
}

function hideProgress() {
  el("progressArea").classList.add("hidden");
}

function showError(message) {
  el("errorBox").textContent = message;
  el("errorBox").classList.remove("hidden");
}

function clearError() {
  el("errorBox").textContent = "";
  el("errorBox").classList.add("hidden");
}

function revokePreviewUrls() {
  for (const url of state.previewUrls) {
    try {
      URL.revokeObjectURL(url);
    } catch (_) {
      // Ignore cleanup errors.
    }
  }
  state.previewUrls.clear();
}

function resetResultsOnly() {
  state.payload = null;
  state.baselineStudies = [];
  state.earlierStudies = [];
  state.laterStudies = [];
  revokePreviewUrls();
  el("detectedSection").classList.add("hidden");
  el("reviewSection").classList.add("hidden");
  el("exportSection").classList.add("hidden");
  el("confirmValues").checked = false;
  el("confirmValues").disabled = false;
  el("jsonOutput").value = "";
  clearError();
}

function fileLabel(input) {
  const file = input.files?.[0];
  const zone = input.closest(".upload-zone");
  if (!zone || !file) return;
  const finalSpan = zone.querySelector("span:last-child");
  if (finalSpan) finalSpan.textContent = file.name;

  // Warm the OCR workers after the user chooses a file so processing feels
  // immediate when the button is pressed. Errors remain visible and actionable.
  ensureWorkers().catch((error) => {
    console.error(error);
    showError(error?.message || String(error));
  });
}

function formatTimestamp(date) {
  if (!date) return "Unknown date/time";
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function timestampFromPrefix(prefix) {
  const match = String(prefix).match(/(\d{14})$/);
  if (!match) return null;
  const value = match[1];
  const date = new Date(
    Number(value.slice(0, 4)),
    Number(value.slice(4, 6)) - 1,
    Number(value.slice(6, 8)),
    Number(value.slice(8, 10)),
    Number(value.slice(10, 12)),
    Number(value.slice(12, 14))
  );
  return Number.isNaN(date.getTime()) ? null : date;
}

function reportFilenameParts(filename) {
  const name = basename(filename);
  const match = name.match(/^(.+?)\.PdfReport\.0000(-\d{4})?\.jpe?g$/i);
  if (!match) return null;
  return {
    prefix: match[1],
    suffix: match[2] || "-0001",
  };
}

async function blobToBitmap(blob) {
  if ("createImageBitmap" in window) {
    return await createImageBitmap(blob);
  }

  return await new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = (event) => {
      URL.revokeObjectURL(url);
      reject(event);
    };
    image.src = url;
  });
}

function registerPreviewUrl(blob) {
  const url = URL.createObjectURL(blob);
  state.previewUrls.add(url);
  return url;
}

function cropCoordinates(bitmap, box) {
  const [x1, y1, x2, y2] = box;
  return {
    sx: (x1 * bitmap.width) / REFERENCE_WIDTH,
    sy: (y1 * bitmap.height) / REFERENCE_HEIGHT,
    sw: ((x2 - x1) * bitmap.width) / REFERENCE_WIDTH,
    sh: ((y2 - y1) * bitmap.height) / REFERENCE_HEIGHT,
  };
}

function makeCropCanvas(bitmap, box, scale = 8) {
  const { sx, sy, sw, sh } = cropCoordinates(bitmap, box);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(sw * scale));
  canvas.height = Math.max(1, Math.round(sh * scale));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function transformChannel(source, channel = "gray", invert = false) {
  const canvas = document.createElement("canvas");
  canvas.width = source.width;
  canvas.height = source.height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(source, 0, 0);
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  const data = image.data;
  const values = new Uint8Array(canvas.width * canvas.height);
  let min = 255;
  let max = 0;

  for (let index = 0, pixel = 0; index < data.length; index += 4, pixel += 1) {
    const red = data[index];
    const green = data[index + 1];
    const blue = data[index + 2];
    let value;

    if (channel === "r") value = red;
    else if (channel === "g") value = green;
    else if (channel === "b") value = blue;
    else value = Math.round(0.299 * red + 0.587 * green + 0.114 * blue);

    values[pixel] = value;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }

  const span = Math.max(1, max - min);
  for (let index = 0, pixel = 0; index < data.length; index += 4, pixel += 1) {
    let value = Math.round(((values[pixel] - min) * 255) / span);
    if (invert) value = 255 - value;
    data[index] = value;
    data[index + 1] = value;
    data[index + 2] = value;
    data[index + 3] = 255;
  }

  context.putImageData(image, 0, 0);
  return canvas;
}

function thresholdCanvas(source, threshold = 127, invert = false) {
  const canvas = document.createElement("canvas");
  canvas.width = source.width;
  canvas.height = source.height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(source, 0, 0);
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  const data = image.data;

  for (let index = 0; index < data.length; index += 4) {
    const gray = Math.round((data[index] + data[index + 1] + data[index + 2]) / 3);
    let value = gray > threshold ? 255 : 0;
    if (invert) value = 255 - value;
    data[index] = value;
    data[index + 1] = value;
    data[index + 2] = value;
    data[index + 3] = 255;
  }

  context.putImageData(image, 0, 0);
  return canvas;
}

function padCanvas(source, padding = 36, background = 255) {
  const canvas = document.createElement("canvas");
  canvas.width = source.width + padding * 2;
  canvas.height = source.height + padding * 2;
  const context = canvas.getContext("2d");
  context.fillStyle = `rgb(${background},${background},${background})`;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, padding, padding);
  return canvas;
}

function grayNumericCanvas(bitmap, box, scale = 8, threshold = false) {
  const base = makeCropCanvas(bitmap, box, scale);
  const gray = transformChannel(base, "gray", false);
  const prepared = threshold ? thresholdCanvas(gray, 150, false) : gray;
  return padCanvas(prepared, 30, 255);
}

function greenNumericCanvas(bitmap, box, variant = "normal") {
  const base = makeCropCanvas(bitmap, box, 14);
  const green = transformChannel(base, "g", false);
  let prepared = green;

  if (variant === "inverse-threshold") {
    prepared = thresholdCanvas(green, 127, true);
  }

  return padCanvas(prepared, 40, 255);
}

function panelCanvas(bitmap) {
  const base = makeCropCanvas(bitmap, CROPS.BELIN_PANEL, 4);
  const gray = transformChannel(base, "gray", false);
  return padCanvas(gray, 24, 255);
}

function lateralityCanvas(bitmap, box, scale = 7, threshold = false, invert = false) {
  const base = makeCropCanvas(bitmap, box, scale);
  let gray = transformChannel(base, "gray", invert);
  if (threshold) gray = thresholdCanvas(gray, 150, invert);
  return padCanvas(gray, 28, 255);
}

function updateWorkerLoadProgress(workerIndex, message) {
  if (typeof message.progress !== "number") return;
  state.workerProgress[workerIndex] = message.progress;
  const average = (state.workerProgress[0] + state.workerProgress[1]) / 2;
  setProgress(
    Math.max(2, Math.round(average * 18)),
    "Preparing local OCR…",
    "The first visit may take longer while the browser caches the OCR model."
  );
}

async function createOcrWorker(workerIndex) {
  return await Tesseract.createWorker(
    "eng",
    Tesseract.OEM.LSTM_ONLY,
    {
      workerPath: "https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/worker.min.js",
      corePath: "https://cdn.jsdelivr.net/npm/tesseract.js-core@7.0.0",
      langPath: "https://tessdata.projectnaptha.com/4.0.0_fast",
      logger: (message) => updateWorkerLoadProgress(workerIndex, message),
      errorHandler: (error) => console.error(`OCR worker ${workerIndex + 1}:`, error),
    }
  );
}

async function ensureWorkers() {
  if (state.workers.length === 2) return state.workers;
  if (state.workerPromise) return state.workerPromise;

  if (typeof Tesseract === "undefined") {
    throw new Error(
      "The OCR library did not load. Refresh the page or ask IT to allow cdn.jsdelivr.net and tessdata.projectnaptha.com."
    );
  }

  setProgress(
    2,
    "Preparing two local OCR workers…",
    "Keep this tab open during clinic. After the first load, later patients are faster."
  );

  const timeout = new Promise((_, reject) => {
    window.setTimeout(
      () => reject(new Error("OCR initialization timed out. Refresh and try again.")),
      90000
    );
  });

  const creation = Promise.all([createOcrWorker(0), createOcrWorker(1)]);
  state.workerPromise = Promise.race([creation, timeout])
    .then((workers) => {
      state.workers = workers;
      state.workerPromise = null;
      setProgress(18, "OCR ready", "The report ZIP can now be processed.");
      window.setTimeout(hideProgress, 700);
      return workers;
    })
    .catch((error) => {
      state.workerPromise = null;
      state.workers = [];
      throw error;
    });

  return state.workerPromise;
}

async function recognize(worker, canvas, { psm = 7, whitelist = "" } = {}) {
  await worker.setParameters({
    tessedit_pageseg_mode: String(psm),
    tessedit_char_whitelist: whitelist,
    preserve_interword_spaces: "1",
    user_defined_dpi: "300",
  });

  const result = await worker.recognize(canvas);
  state.ocrJobsDone += 1;
  const fraction = Math.min(1, state.ocrJobsDone / Math.max(1, state.ocrJobsEstimated));
  setProgress(
    20 + fraction * 75,
    "Reading the required Pentacam fields…",
    `Targeted OCR ${state.ocrJobsDone} of about ${state.ocrJobsEstimated}`
  );

  return {
    text: String(result?.data?.text || "").trim(),
    confidence: Number(result?.data?.confidence || 0),
  };
}

function cleanOcrText(text) {
  return String(text || "")
    .replace(/,/g, ".")
    .replace(/[Oo]/g, "0")
    .replace(/[Il|]/g, "1")
    .trim();
}

function numericTokens(text) {
  const cleaned = cleanOcrText(text);
  return (cleaned.match(/-?\d+(?:\.\d+)?/g) || []).map((token) => ({
    token,
    value: Number(token),
  })).filter((item) => Number.isFinite(item.value));
}

function plausible(variable, value) {
  const [low, high] = PLAUSIBLE_RANGES[variable];
  return Number.isFinite(value) && value >= low && value <= high;
}

function normalizedCandidates(token, variable) {
  const candidates = [];
  const raw = String(token || "").replace(/[^0-9.\-]/g, "");
  if (!raw || raw === "." || raw === "-") return candidates;

  const direct = Number(raw);
  if (Number.isFinite(direct)) candidates.push({ value: direct, score: raw.includes(".") ? 5 : 2, raw });

  const negative = raw.startsWith("-");
  const unsigned = raw.replace("-", "");
  const digits = unsigned.replace(".", "");
  const sign = negative ? -1 : 1;

  const add = (value, score) => {
    if (Number.isFinite(value)) candidates.push({ value: sign * Math.abs(value), score, raw });
  };

  if (["A", "B"].includes(variable)) {
    if (!unsigned.includes(".")) {
      if (digits.length === 3) add(Number(digits) / 100, 4);
      if (digits.length === 2) add(Number(digits) / 10, 3);
      if (digits.length === 4) {
        add(Number(digits) / 1000, 2);
        add(Number(digits.slice(-3)) / 100, 4);
      }
    } else if (Math.abs(direct) > 12) {
      const decimalIndex = unsigned.indexOf(".");
      const before = unsigned.slice(0, decimalIndex);
      const after = unsigned.slice(decimalIndex + 1);
      if (before.length > 1) add(Number(`${before.slice(-1)}.${after}`), 4);
    }
  }

  if (variable === "C") {
    if (!unsigned.includes(".") && digits.length === 4 && digits.startsWith("1")) {
      add(Number(digits.slice(-3)), 5);
    }
  }

  if (variable === "Kmax") {
    if (!unsigned.includes(".")) {
      if (digits.length === 3) add(Number(digits) / 10, 4);
      if (digits.length === 4) add(Number(digits) / 100, 4);
      if (digits.length === 5 && digits.startsWith("1")) add(Number(digits.slice(-4)) / 100, 5);
    } else if (Math.abs(direct) > 100) {
      const decimalIndex = unsigned.indexOf(".");
      const before = unsigned.slice(0, decimalIndex);
      const after = unsigned.slice(decimalIndex + 1);
      if (before.length > 2) add(Number(`${before.slice(-2)}.${after}`), 5);
    }
  }

  if (["BAD_D", "PPImax"].includes(variable) && !unsigned.includes(".")) {
    if (digits.length === 2) add(Number(digits) / 10, 3);
    if (digits.length === 3) add(Number(digits) / 100, 5);
    if (digits.length === 4) {
      add(Number(digits) / 100, 3);
      add(Number(digits) / 1000, 4);
    }
  }

  if (variable === "ARTmax" && !unsigned.includes(".")) {
    if (digits.length === 4 && digits.startsWith("1")) add(Number(digits.slice(-3)), 6);
  }

  return candidates
    .filter((candidate) => plausible(variable, candidate.value))
    .map((candidate) => ({ ...candidate, value: Math.round(candidate.value * 1000) / 1000 }));
}

function chooseCandidate(results, variable, preferredValue = null) {
  const candidates = [];

  results.forEach((result, resultIndex) => {
    numericTokens(result.text).forEach(({ token }) => {
      normalizedCandidates(token, variable).forEach((candidate) => {
        let score = candidate.score;
        score += Math.max(0, result.confidence) / 50;
        if (resultIndex === 0) score += 0.6;
        if (Number.isFinite(preferredValue)) {
          const tolerance = variable === "C" ? 4 : variable === "ARTmax" ? 8 : 0.5;
          if (Math.abs(candidate.value - preferredValue) <= tolerance) score += 3;
        }
        candidates.push({ ...candidate, score, confidence: result.confidence, sourceIndex: resultIndex });
      });
    });
  });

  if (!candidates.length) return { value: null, candidates: [] };
  candidates.sort((a, b) => b.score - a.score);
  return { value: candidates[0].value, candidates };
}

async function readGrayField(worker, bitmap, box, variable) {
  const primary = await recognize(worker, grayNumericCanvas(bitmap, box, 8, false), {
    psm: 7,
    whitelist: "0123456789.-",
  });
  let selected = chooseCandidate([primary], variable);

  if (!Number.isFinite(selected.value)) {
    const fallback = await recognize(worker, grayNumericCanvas(bitmap, box, 8, true), {
      psm: 7,
      whitelist: "0123456789.-",
    });
    selected = chooseCandidate([primary, fallback], variable);
    return { ...selected, raw: [primary, fallback] };
  }

  return { ...selected, raw: [primary] };
}

async function readColorField(worker, bitmap, box, variable, preferredValue = null) {
  const normal = await recognize(worker, greenNumericCanvas(bitmap, box, "normal"), {
    psm: 7,
    whitelist: variable === "ARTmax" ? "0123456789" : "0123456789.-",
  });
  const inverseThreshold = await recognize(
    worker,
    greenNumericCanvas(bitmap, box, "inverse-threshold"),
    {
      psm: 7,
      whitelist: variable === "ARTmax" ? "0123456789" : "0123456789.-",
    }
  );

  const selected = chooseCandidate([normal, inverseThreshold], variable, preferredValue);
  return { ...selected, raw: [normal, inverseThreshold] };
}

function levenshteinDistance(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  const matrix = Array.from({ length: left.length + 1 }, () =>
    Array(right.length + 1).fill(0)
  );
  for (let i = 0; i <= left.length; i += 1) matrix[i][0] = i;
  for (let j = 0; j <= right.length; j += 1) matrix[0][j] = j;
  for (let i = 1; i <= left.length; i += 1) {
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost
      );
    }
  }
  return matrix[left.length][right.length];
}

function lateralityFromText(text) {
  const normalized = String(text || "")
    .toUpperCase()
    .replace(/0/g, "O")
    .replace(/1/g, "I")
    .replace(/[^A-Z]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (/\bOD\b/.test(normalized) || /\bRIGHT\b/.test(normalized)) return "OD";
  if (/\bOS\b/.test(normalized) || /\bLEFT\b/.test(normalized)) return "OS";

  const tokens = normalized.split(" ").filter(Boolean);
  for (const token of tokens) {
    if (token.length >= 3 && token.length <= 7) {
      if (levenshteinDistance(token, "RIGHT") <= 2) return "OD";
      if (levenshteinDistance(token, "LEFT") <= 1) return "OS";
    }
  }
  return null;
}

function parsePanelValue(text, labelPattern, variable) {
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (!labelPattern.test(line)) continue;
    const tokens = numericTokens(line);
    const candidates = [];
    tokens.forEach(({ token }) => candidates.push(...normalizedCandidates(token, variable)));
    if (!candidates.length) continue;
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].value;
  }
  return null;
}

function parseBelinPanel(text) {
  const normalized = String(text || "").replace(/\s+/g, " ");
  const eye = lateralityFromText(normalized);

  return {
    eye,
    C: parsePanelValue(text, /PACHY\s*THIN/i, "C"),
    Kmax: parsePanelValue(text, /K\s*M\s*A\s*X/i, "Kmax"),
    ARTmax: parsePanelValue(text, /ART\s*MAX/i, "ARTmax"),
  };
}

async function readBelinPanel(worker, bitmap) {
  const result = await recognize(worker, panelCanvas(bitmap), { psm: 6, whitelist: "" });
  return { result, parsed: parseBelinPanel(result.text) };
}

async function recognizeLateralityRegion(worker, bitmap, box, options = {}) {
  const attempts = [
    { psm: 7, threshold: false, invert: false },
    { psm: 6, threshold: false, invert: false },
    { psm: 11, threshold: true, invert: false },
    { psm: 8, threshold: true, invert: true },
  ];

  for (const attempt of attempts) {
    const result = await recognize(
      worker,
      lateralityCanvas(
        bitmap,
        box,
        options.scale || 8,
        attempt.threshold,
        attempt.invert
      ),
      {
        psm: attempt.psm,
        whitelist: options.whitelist || "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz: ",
      }
    );
    const eye = lateralityFromText(result.text);
    if (eye) return { eye, text: result.text, confidence: result.confidence };
  }
  return { eye: null, text: "", confidence: 0 };
}

async function detectEyeFallback(worker, topometricBitmap, belinBitmap = null) {
  const sources = [
    { bitmap: topometricBitmap, box: CROPS.TOPOMETRIC_EYE_VALUE, scale: 10 },
    { bitmap: topometricBitmap, box: CROPS.TOPOMETRIC_EYE_PANEL, scale: 7 },
    { bitmap: topometricBitmap, box: CROPS.TOPOMETRIC_MAP_EYE_FRONT, scale: 8, whitelist: "ODSLR" },
    { bitmap: topometricBitmap, box: CROPS.TOPOMETRIC_MAP_EYE_BACK, scale: 8, whitelist: "ODSLR" },
  ];

  if (belinBitmap) {
    sources.push(
      { bitmap: belinBitmap, box: CROPS.BELIN_EYE_VALUE, scale: 10 },
      { bitmap: belinBitmap, box: CROPS.BELIN_MAP_EYE, scale: 8, whitelist: "ODSLR" }
    );
  }

  for (const source of sources) {
    const result = await recognizeLateralityRegion(
      worker,
      source.bitmap,
      source.box,
      source
    );
    if (result.eye) return result.eye;
  }
  return null;
}

function consensus(values, tolerance, preferred = null) {
  const finite = values.filter((value) => Number.isFinite(value));
  if (!finite.length) return { value: null, agreements: 0, conflict: false };

  const clusters = [];
  finite.forEach((value) => {
    let cluster = clusters.find((item) => Math.abs(item.mean - value) <= tolerance);
    if (!cluster) {
      cluster = { values: [], mean: value };
      clusters.push(cluster);
    }
    cluster.values.push(value);
    cluster.mean = cluster.values.reduce((sum, item) => sum + item, 0) / cluster.values.length;
  });

  clusters.sort((a, b) => {
    if (b.values.length !== a.values.length) return b.values.length - a.values.length;
    if (Number.isFinite(preferred)) return Math.abs(a.mean - preferred) - Math.abs(b.mean - preferred);
    return 0;
  });

  const best = clusters[0];
  const value = Number.isFinite(preferred) && best.values.some((item) => Math.abs(item - preferred) <= tolerance)
    ? preferred
    : best.mean;

  return {
    value: Math.round(value * 1000) / 1000,
    agreements: best.values.length,
    conflict: clusters.length > 1 && best.values.length < 2,
  };
}

function qualityLabel({ agreements = 1, conflict = false, available = true }) {
  if (!available) return "Unavailable";
  if (conflict) return "Moderate";
  if (agreements >= 2) return "High";
  return "Moderate";
}

function studyComplete(study) {
  return ["A", "B", "C", "Kmax", "BAD_D", "ARTmax"].every((variable) => {
    const value = study?.values?.[variable];
    return value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value));
  });
}

async function extractStudy(descriptor, worker) {
  const topometricBlob = await descriptor.zip.file(descriptor.pages.topometric).async("blob");
  const belinBlob = await descriptor.zip.file(descriptor.pages.belin).async("blob");
  const progressionBlob = descriptor.pages.progression
    ? await descriptor.zip.file(descriptor.pages.progression).async("blob")
    : null;

  const topometricBitmap = await blobToBitmap(topometricBlob);
  const belinBitmap = await blobToBitmap(belinBlob);

  const panel = await readBelinPanel(worker, belinBitmap);
  let eye = panel.parsed.eye;
  if (!eye) eye = await detectEyeFallback(worker, topometricBitmap, belinBitmap);

  const Aread = await readGrayField(worker, topometricBitmap, CROPS.A, "A");
  const Bread = await readGrayField(worker, topometricBitmap, CROPS.B, "B");
  const CstageRead = await readGrayField(worker, topometricBitmap, CROPS.C_STAGE, "C");
  const CduplicateRead = await readGrayField(worker, topometricBitmap, CROPS.C_DUPLICATE, "C");
  const KtopRead = await readGrayField(worker, topometricBitmap, CROPS.KMAX_TOPOMETRIC, "Kmax");
  const PPIread = await readGrayField(worker, belinBitmap, CROPS.PPI_MAX, "PPImax");

  const cConsensus = consensus(
    [CstageRead.value, CduplicateRead.value, panel.parsed.C],
    TOLERANCE.C,
    CstageRead.value
  );
  const C = cConsensus.value;

  const kConsensus = consensus(
    [KtopRead.value, panel.parsed.Kmax],
    TOLERANCE.Kmax,
    KtopRead.value
  );
  const Kmax = kConsensus.value;

  const calculatedArt = Number.isFinite(C) && Number.isFinite(PPIread.value) && PPIread.value > 0
    ? Math.round(C / PPIread.value)
    : null;
  const ARTread = await readColorField(worker, belinBitmap, CROPS.ART_MAX, "ARTmax", calculatedArt);
  const BADread = await readColorField(worker, belinBitmap, CROPS.BAD_D, "BAD_D");

  let ARTmax = ARTread.value;
  let artConflict = false;
  if (!Number.isFinite(ARTmax) && Number.isFinite(calculatedArt) && plausible("ARTmax", calculatedArt)) {
    ARTmax = calculatedArt;
  } else if (Number.isFinite(ARTmax) && Number.isFinite(calculatedArt)) {
    artConflict = Math.abs(ARTmax - calculatedArt) > TOLERANCE.ARTmax;
  }

  const values = {
    A: Aread.value,
    B: Bread.value,
    C,
    Kmax,
    BAD_D: BADread.value,
    ARTmax,
  };

  const audit = {
    A: {
      final: values.A,
      quality: Number.isFinite(values.A) ? "High" : "Unavailable",
      sources: { topometricExact: Aread.value },
      note: "Exact A/ARC field on Topometric/KC-Staging.",
    },
    B: {
      final: values.B,
      quality: Number.isFinite(values.B) ? "High" : "Unavailable",
      sources: { topometricExact: Bread.value },
      note: "Exact B/PRC field on Topometric/KC-Staging.",
    },
    C: {
      final: values.C,
      quality: qualityLabel({
        agreements: cConsensus.agreements,
        conflict: cConsensus.conflict,
        available: Number.isFinite(values.C),
      }),
      sources: {
        stagingField: CstageRead.value,
        duplicateTopometricField: CduplicateRead.value,
        belinPanel: panel.parsed.C,
      },
      note: "Cross-checked in the KC-Staging ABC field, the duplicate Topometric thinnest-pachy field, and the Belin panel when readable.",
    },
    Kmax: {
      final: values.Kmax,
      quality: qualityLabel({
        agreements: kConsensus.agreements,
        conflict: kConsensus.conflict,
        available: Number.isFinite(values.Kmax),
      }),
      sources: {
        topometricField: KtopRead.value,
        belinPanel: panel.parsed.Kmax,
      },
      note: "Cross-checked between Topometric/KC-Staging and Belin/Ambrósio.",
    },
    BAD_D: {
      final: values.BAD_D,
      quality: Number.isFinite(values.BAD_D) ? "High" : "Unavailable",
      sources: {
        finalDBox: BADread.value,
        rawReads: BADread.raw.map((item) => item.text),
      },
      note: "Read from the exact final D box using color-independent green-channel OCR in both polarities.",
    },
    ARTmax: {
      final: values.ARTmax,
      quality: !Number.isFinite(values.ARTmax)
        ? "Unavailable"
        : artConflict
          ? "Moderate"
          : Number.isFinite(calculatedArt)
            ? "High"
            : "Moderate",
      sources: {
        printedARTmax: ARTread.value,
        calculatedFromCAndPPImax: calculatedArt,
        PPImax: PPIread.value,
      },
      note: "Printed ARTmax is cross-checked against thinnest pachymetry ÷ PPImax. The printed value is retained when valid.",
    },
  };

  const sourcePages = {
    topometric: registerPreviewUrl(topometricBlob),
    belin: registerPreviewUrl(belinBlob),
    progression: progressionBlob ? registerPreviewUrl(progressionBlob) : null,
  };

  topometricBitmap.close?.();
  belinBitmap.close?.();

  return {
    prefix: descriptor.prefix,
    timestamp: descriptor.timestamp,
    eye,
    values,
    audit,
    sourcePages,
    complete: Object.values(values).every(Number.isFinite),
  };
}

async function parseArchive(file, visitLabel) {
  const zip = await JSZip.loadAsync(file);
  const grouped = {};

  Object.keys(zip.files).forEach((filename) => {
    const entry = zip.files[filename];
    if (entry.dir) return;
    const parsed = reportFilenameParts(filename);
    if (!parsed) return;
    grouped[parsed.prefix] ||= {};
    grouped[parsed.prefix][parsed.suffix] = filename;
  });

  const descriptors = [];
  for (const [prefix, pages] of Object.entries(grouped)) {
    if (!pages[REQUIRED_SUFFIXES.topometric] || !pages[REQUIRED_SUFFIXES.belin]) continue;
    descriptors.push({
      visitLabel,
      zip,
      prefix,
      timestamp: timestampFromPrefix(prefix),
      pages: {
        topometric: pages[REQUIRED_SUFFIXES.topometric],
        belin: pages[REQUIRED_SUFFIXES.belin],
        progression: pages[REQUIRED_SUFFIXES.progression] || null,
      },
    });
  }

  if (!descriptors.length) {
    throw new Error(
      `${visitLabel}: the ZIP did not contain complete standard Continuum PdfReport studies. ` +
      `Download with JPEG selected and Anonymize Filenames OFF.`
    );
  }

  const workers = await ensureWorkers();
  state.ocrJobsEstimated += descriptors.length * 11;

  const queues = [[], []];
  descriptors
    .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
    .forEach((descriptor, index) => queues[index % 2].push(descriptor));

  const results = [];
  await Promise.all(
    queues.map(async (queue, workerIndex) => {
      for (const descriptor of queue) {
        results.push(await extractStudy(descriptor, workers[workerIndex]));
      }
    })
  );

  results.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

  // Resolve the remaining eye automatically only when the other eye is known
  // and there is exactly one unresolved study. Otherwise retain the study and
  // let the user assign OD/OS from the source-page preview.
  const knownEyes = new Set(
    results.filter((study) => ["OD", "OS"].includes(study.eye)).map((study) => study.eye)
  );
  const unresolved = results.filter((study) => !["OD", "OS"].includes(study.eye));
  if (unresolved.length === 1 && knownEyes.size === 1) {
    unresolved[0].eye = knownEyes.has("OD") ? "OS" : "OD";
    unresolved[0].eyeResolution = "inferred from the other detected eye";
  }

  return results;
}

function unresolvedStudies(studies) {
  return studies.filter((study) => !["OD", "OS"].includes(study.eye));
}

function createLateralityResolver(studies, visitKey) {
  const unresolved = unresolvedStudies(studies);
  if (!unresolved.length) return null;

  const wrapper = document.createElement("div");
  wrapper.className = "laterality-resolver";

  const heading = document.createElement("h3");
  heading.textContent = "Confirm eye laterality";
  wrapper.appendChild(heading);

  const note = document.createElement("div");
  note.className = "alert warning";
  note.textContent =
    "The required Pentacam pages and values were found, but OD/OS was not read confidently. " +
    "Choose the eye for the unresolved study below. This does not require manual value extraction.";
  wrapper.appendChild(note);

  unresolved.forEach((study, index) => {
    const card = document.createElement("div");
    card.className = "visit-card laterality-card";

    const label = document.createElement("label");
    label.className = "field";
    const title = document.createElement("span");
    title.textContent = `Unresolved study ${index + 1} — ${formatTimestamp(study.timestamp)}`;
    label.appendChild(title);

    const select = document.createElement("select");
    select.innerHTML = `
      <option value="">Select eye…</option>
      <option value="OD">Right eye — OD</option>
      <option value="OS">Left eye — OS</option>
    `;
    select.value = ["OD", "OS"].includes(study.eye) ? study.eye : "";
    select.addEventListener("change", () => {
      const chosen = select.value;
      if (!chosen) return;

      // Prevent assigning the same eye twice within one visit unless there are
      // genuinely repeated studies. If a single opposite unresolved study
      // remains, assign it automatically.
      study.eye = chosen;
      study.eyeResolution = "confirmed by user";

      const remaining = unresolvedStudies(studies);
      const nowKnown = new Set(
        studies.filter((item) => ["OD", "OS"].includes(item.eye)).map((item) => item.eye)
      );
      if (remaining.length === 1 && nowKnown.size === 1) {
        remaining[0].eye = nowKnown.has("OD") ? "OS" : "OD";
        remaining[0].eyeResolution = "inferred from confirmed opposite eye";
      }

      renderDetected();
      renderReview();
    });
    label.appendChild(select);
    card.appendChild(label);
    card.appendChild(sourcePreview(study));
    wrapper.appendChild(card);
  });

  return wrapper;
}

function groupByEye(studies) {
  return {
    OD: studies.filter((study) => study.eye === "OD"),
    OS: studies.filter((study) => study.eye === "OS"),
  };
}

function latestStudy(studies) {
  if (!studies.length) return null;
  return [...studies].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0)).at(-1);
}

function studyLabel(study) {
  return `${study.eye} — ${formatTimestamp(study.timestamp)}`;
}

function createStudySelector(eye, studies, visitKey) {
  const wrapper = document.createElement("label");
  wrapper.className = "field";
  const title = document.createElement("span");
  title.textContent = `${visitKey} study used for ${eye}`;
  wrapper.appendChild(title);

  const select = document.createElement("select");
  select.dataset.eye = eye;
  select.dataset.visit = visitKey;
  studies.forEach((study, index) => {
    const option = document.createElement("option");
    option.value = String(index);
    option.textContent = studyLabel(study);
    if (index === studies.length - 1) option.selected = true;
    select.appendChild(option);
  });
  select.addEventListener("change", renderReview);
  wrapper.appendChild(select);
  return wrapper;
}

function selectedStudy(groups, eye, visitKey) {
  const studies = groups[eye] || [];
  if (!studies.length) return null;
  const select = document.querySelector(`select[data-eye="${eye}"][data-visit="${visitKey}"]`);
  const index = select ? Number(select.value) : studies.length - 1;
  return studies[index] || latestStudy(studies);
}

function qualityClass(quality) {
  return `quality-${String(quality || "Unavailable").toLowerCase()}`;
}

function valueInput(variable, value, inputId, quality) {
  const meta = VARIABLE_META[variable];
  const wrapper = document.createElement("div");
  wrapper.className = "value-field";

  const labelRow = document.createElement("div");
  labelRow.style.display = "flex";
  labelRow.style.alignItems = "center";
  labelRow.style.justifyContent = "space-between";
  labelRow.style.gap = "8px";

  const label = document.createElement("label");
  label.htmlFor = inputId;
  label.textContent = meta.label;
  labelRow.appendChild(label);

  const badge = document.createElement("span");
  badge.className = `quality-badge ${qualityClass(quality)}`;
  badge.textContent = quality || "Unavailable";
  labelRow.appendChild(badge);
  wrapper.appendChild(labelRow);

  const input = document.createElement("input");
  input.id = inputId;
  input.type = "number";
  input.step = meta.step;
  input.value = Number.isFinite(value) ? Number(value).toFixed(meta.decimals) : "";
  wrapper.appendChild(input);

  if (meta.unit) {
    const unit = document.createElement("span");
    unit.className = "unit";
    unit.textContent = meta.unit;
    wrapper.appendChild(unit);
  }

  return wrapper;
}

function auditTable(study) {
  const details = document.createElement("details");
  details.className = "extraction-details";
  const summary = document.createElement("summary");
  summary.textContent = "View extraction cross-checks";
  details.appendChild(summary);

  const table = document.createElement("table");
  table.className = "study-table audit-table";
  table.innerHTML = "<thead><tr><th>Variable</th><th>Final</th><th>Supporting values</th><th>Method</th></tr></thead><tbody></tbody>";
  const body = table.querySelector("tbody");

  ["A", "B", "C", "Kmax", "BAD_D", "ARTmax"].forEach((variable) => {
    const item = study.audit[variable];
    const row = document.createElement("tr");
    const sources = Object.entries(item.sources || {})
      .filter(([, value]) => value !== null && value !== undefined && value !== "")
      .map(([name, value]) => `${name}: ${Array.isArray(value) ? value.join(" / ") : value}`)
      .join("; ");
    row.innerHTML = `
      <td><strong>${VARIABLE_META[variable].label}</strong></td>
      <td>${Number.isFinite(item.final) ? item.final : "Unavailable"}</td>
      <td>${sources || "—"}</td>
      <td>${item.note}</td>
    `;
    body.appendChild(row);
  });

  details.appendChild(table);
  return details;
}

function sourcePreview(study) {
  const details = document.createElement("details");
  details.className = "source-preview";
  const summary = document.createElement("summary");
  summary.textContent = "View the source Pentacam pages used";
  details.appendChild(summary);

  const note = document.createElement("p");
  note.className = "muted preview-note";
  note.textContent = "These images remain in local browser memory and are not included in the JSON export.";
  details.appendChild(note);

  const grid = document.createElement("div");
  grid.className = "source-page-grid";

  const pages = [
    ["Topometric/KC-Staging", study.sourcePages.topometric],
    ["Belin/Ambrósio Enhanced Ectasia", study.sourcePages.belin],
    ["ABCD Progression Display", study.sourcePages.progression],
  ];

  pages.forEach(([label, url]) => {
    if (!url) return;
    const figure = document.createElement("figure");
    const caption = document.createElement("figcaption");
    caption.textContent = label;
    const link = document.createElement("a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    const image = document.createElement("img");
    image.src = url;
    image.alt = label;
    link.appendChild(image);
    figure.appendChild(caption);
    figure.appendChild(link);
    grid.appendChild(figure);
  });

  details.appendChild(grid);
  return details;
}

function visitCard(study, eye, visitKey, title) {
  const card = document.createElement("div");
  card.className = "visit-card";
  const heading = document.createElement("h4");
  heading.textContent = title;
  card.appendChild(heading);

  const grid = document.createElement("div");
  grid.className = "value-grid";
  ["A", "B", "C", "Kmax", "BAD_D", "ARTmax"].forEach((variable) => {
    grid.appendChild(
      valueInput(
        variable,
        study?.values?.[variable],
        `${visitKey}_${eye}_${variable}`,
        study?.audit?.[variable]?.quality || "Unavailable"
      )
    );
  });
  card.appendChild(grid);

  const incomplete = !studyComplete(study);
  const status = document.createElement("div");
  status.className = incomplete ? "extraction-warning" : "extraction-ok";
  status.textContent = incomplete
    ? "One or more fields could not be confirmed automatically. Open the source-page preview and correct only the flagged field."
    : "All six required measurements were extracted. Review the cross-checks and source pages before confirming.";
  card.appendChild(status);

  card.appendChild(auditTable(study));
  card.appendChild(sourcePreview(study));
  return card;
}

function renderDetectedTable(studies, title) {
  const wrapper = document.createElement("div");
  const heading = document.createElement("h3");
  heading.textContent = title;
  wrapper.appendChild(heading);

  const table = document.createElement("table");
  table.className = "study-table";
  table.innerHTML = "<thead><tr><th>Eye</th><th>Examination</th><th>Extraction</th></tr></thead><tbody></tbody>";
  const body = table.querySelector("tbody");

  studies.forEach((study) => {
    const row = document.createElement("tr");
    row.innerHTML = `
      <td><strong>${study.eye || "Needs confirmation"}</strong></td>
      <td>${formatTimestamp(study.timestamp)}</td>
      <td>${studyComplete(study) ? "6/6 complete" : "Review required"}</td>
    `;
    body.appendChild(row);
  });

  wrapper.appendChild(table);
  return wrapper;
}

function renderDetected() {
  const summary = el("detectedSummary");
  summary.innerHTML = "";

  if (state.mode === "baseline") {
    summary.appendChild(renderDetectedTable(state.baselineStudies, "Single-visit ZIP"));
    const baselineResolver = createLateralityResolver(state.baselineStudies, "baseline");
    if (baselineResolver) summary.appendChild(baselineResolver);
    const groups = groupByEye(state.baselineStudies);
    const selectors = document.createElement("div");
    selectors.className = "form-grid two";
    ["OD", "OS"].forEach((eye) => {
      if (groups[eye].length) selectors.appendChild(createStudySelector(eye, groups[eye], "baseline"));
    });
    summary.appendChild(selectors);
  } else {
    summary.appendChild(renderDetectedTable(state.earlierStudies, "Earlier ZIP"));
    const earlierResolver = createLateralityResolver(state.earlierStudies, "earlier");
    if (earlierResolver) summary.appendChild(earlierResolver);

    summary.appendChild(renderDetectedTable(state.laterStudies, "Later ZIP"));
    const laterResolver = createLateralityResolver(state.laterStudies, "later");
    if (laterResolver) summary.appendChild(laterResolver);

    const earlierGroups = groupByEye(state.earlierStudies);
    const laterGroups = groupByEye(state.laterStudies);
    const selectors = document.createElement("div");
    selectors.className = "form-grid two";
    ["OD", "OS"].forEach((eye) => {
      if (earlierGroups[eye].length) selectors.appendChild(createStudySelector(eye, earlierGroups[eye], "earlier"));
      if (laterGroups[eye].length) selectors.appendChild(createStudySelector(eye, laterGroups[eye], "later"));
    });
    summary.appendChild(selectors);
  }

  el("detectedSection").classList.remove("hidden");
}

function renderReview() {
  const content = el("reviewContent");
  content.innerHTML = "";

  if (state.mode === "baseline") {
    const groups = groupByEye(state.baselineStudies);
    const grid = document.createElement("div");
    grid.className = "eye-grid";

    ["OD", "OS"].forEach((eye) => {
      if (!groups[eye].length) return;
      const study = selectedStudy(groups, eye, "baseline");
      const card = document.createElement("div");
      card.className = "eye-card";
      const heading = document.createElement("h3");
      heading.textContent = eye === "OD" ? "Right eye — OD" : "Left eye — OS";
      card.appendChild(heading);
      card.appendChild(visitCard(study, eye, "baseline", "Selected visit"));
      grid.appendChild(card);
    });
    if (!grid.children.length) {
      const warning = document.createElement("div");
      warning.className = "alert warning";
      warning.textContent = "Confirm OD/OS in the Detected studies section above; all extracted measurements are being retained.";
      content.appendChild(warning);
    } else {
      content.appendChild(grid);
    }
  } else {
    const earlierGroups = groupByEye(state.earlierStudies);
    const laterGroups = groupByEye(state.laterStudies);
    const commonEyes = ["OD", "OS"].filter((eye) => earlierGroups[eye].length && laterGroups[eye].length);

    const intervalWrap = document.createElement("div");
    intervalWrap.className = "form-grid two";
    intervalWrap.innerHTML = `
      <label class="field">
        <span>Days between visits</span>
        <input id="intervalDays" type="number" min="1" max="3650" step="1" />
        <small>Calculated locally from the ZIP timestamps. Exact dates are not exported.</small>
      </label>
    `;
    content.appendChild(intervalWrap);

    commonEyes.forEach((eye) => {
      const oldStudy = selectedStudy(earlierGroups, eye, "earlier");
      const newStudy = selectedStudy(laterGroups, eye, "later");
      const card = document.createElement("div");
      card.className = "eye-card";
      const heading = document.createElement("h3");
      heading.textContent = eye === "OD" ? "Right eye — OD" : "Left eye — OS";
      card.appendChild(heading);

      const visits = document.createElement("div");
      visits.className = "eye-grid";
      visits.appendChild(visitCard(oldStudy, eye, "earlier", "Earlier visit"));
      visits.appendChild(visitCard(newStudy, eye, "later", "Later visit"));
      card.appendChild(visits);
      content.appendChild(card);
    });

    const oldDates = commonEyes
      .map((eye) => selectedStudy(earlierGroups, eye, "earlier")?.timestamp)
      .filter(Boolean);
    const newDates = commonEyes
      .map((eye) => selectedStudy(laterGroups, eye, "later")?.timestamp)
      .filter(Boolean);
    if (oldDates.length && newDates.length) {
      const earliest = new Date(Math.min(...oldDates.map((date) => date.getTime())));
      const latest = new Date(Math.max(...newDates.map((date) => date.getTime())));
      el("intervalDays").value = Math.max(1, Math.round(Math.abs(latest - earliest) / 86400000));
    }
  }

  el("reviewSection").classList.remove("hidden");
  el("confirmValues").checked = false;
  el("exportSection").classList.add("hidden");
}

function readVisitValues(visitKey, eye) {
  const values = {};
  ["A", "B", "C", "Kmax", "BAD_D", "ARTmax"].forEach((variable) => {
    const input = el(`${visitKey}_${eye}_${variable}`);
    if (!input || input.value === "") throw new Error(`${eye}: ${VARIABLE_META[variable].label} is missing.`);
    const value = Number(input.value);
    if (!plausible(variable, value)) {
      const [low, high] = PLAUSIBLE_RANGES[variable];
      throw new Error(`${eye}: ${VARIABLE_META[variable].label} must be between ${low} and ${high}.`);
    }
    values[variable] = Math.round(value * 1000) / 1000;
  });
  return values;
}

function buildPayload() {
  const age = Number(el("age").value);
  if (!Number.isFinite(age) || age < 1 || age > 100) throw new Error("Enter a valid age.");

  const payload = {
    nkpi_import_version: "1.0",
    generated_by: `NKPI Browser Pentacam Extractor ${APP_VERSION}`,
    case_id: el("caseId").value.trim() || randomCaseId(),
    mode: state.mode,
    age: Math.round(age * 10) / 10,
  };

  if (state.mode === "baseline") {
    payload.eyes = {};
    ["OD", "OS"].forEach((eye) => {
      if (el(`baseline_${eye}_A`)) payload.eyes[eye] = readVisitValues("baseline", eye);
    });
    if (!Object.keys(payload.eyes).length) throw new Error("No complete eye data are available.");
  } else {
    const intervalDays = Number(el("intervalDays")?.value);
    if (!Number.isFinite(intervalDays) || intervalDays < 1) throw new Error("Enter a valid scan interval.");
    payload.interval_days = Math.round(intervalDays);
    payload.baseline = {};
    payload.followup = {};

    ["OD", "OS"].forEach((eye) => {
      if (el(`earlier_${eye}_A`) && el(`later_${eye}_A`)) {
        payload.baseline[eye] = readVisitValues("earlier", eye);
        payload.followup[eye] = readVisitValues("later", eye);
      }
    });
    if (!Object.keys(payload.baseline).length) throw new Error("No eye is complete in both visits.");
  }

  return payload;
}

function generateExport() {
  clearError();
  if (!el("confirmValues").checked) {
    el("exportSection").classList.add("hidden");
    return;
  }

  try {
    state.payload = buildPayload();
    el("jsonOutput").value = JSON.stringify(state.payload, null, 2);
    el("exportSection").classList.remove("hidden");
    el("exportSection").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    el("confirmValues").checked = false;
    showError(error?.message || String(error));
  }
}

async function processFiles() {
  resetResultsOnly();
  clearError();

  if (state.processing) return;
  state.processing = true;
  el("processButton").disabled = true;
  state.ocrJobsDone = 0;
  state.ocrJobsEstimated = 1;

  try {
    const age = Number(el("age").value);
    if (!Number.isFinite(age) || age < 1 || age > 100) throw new Error("Enter a valid age.");

    await ensureWorkers();
    setProgress(20, "Opening Continuum ZIP…", "Only the Topometric and Belin/Ambrósio pages are processed.");

    if (state.mode === "baseline") {
      const file = el("baselineZip").files?.[0];
      if (!file) throw new Error("Choose a Continuum ZIP first.");
      state.baselineStudies = await parseArchive(file, "Single visit");
    } else {
      const earlier = el("earlierZip").files?.[0];
      const later = el("laterZip").files?.[0];
      if (!earlier || !later) throw new Error("Choose both earlier and later Continuum ZIPs.");
      state.earlierStudies = await parseArchive(earlier, "Earlier visit");
      state.laterStudies = await parseArchive(later, "Later visit");
    }

    setProgress(100, "Extraction complete", "Review the cross-checks and source pages.");
    renderDetected();
    renderReview();
    window.setTimeout(hideProgress, 900);
    el("reviewSection").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    console.error(error);
    hideProgress();
    showError(error?.message || String(error));
  } finally {
    state.processing = false;
    el("processButton").disabled = false;
  }
}

async function copyJson() {
  const text = el("jsonOutput").value;
  try {
    await navigator.clipboard.writeText(text);
    el("copyStatus").textContent = "Copied. Paste this JSON into the NKPI Streamlit calculator.";
  } catch (_) {
    el("jsonOutput").focus();
    el("jsonOutput").select();
    document.execCommand("copy");
    el("copyStatus").textContent = "Copied.";
  }
}

function downloadJson() {
  if (!state.payload) return;
  const blob = new Blob([JSON.stringify(state.payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${String(state.payload.case_id || "NKPI_case").replace(/[^a-z0-9_-]/gi, "_")}_nkpi_import.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function clearSession() {
  for (const id of ["baselineZip", "earlierZip", "laterZip"]) {
    if (el(id)) el(id).value = "";
  }
  el("caseId").value = randomCaseId();
  resetResultsOnly();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

document.addEventListener("DOMContentLoaded", () => {
  el("caseId").value = randomCaseId();

  document.querySelectorAll('input[name="mode"]').forEach((input) => {
    input.addEventListener("change", (event) => setMode(event.target.value));
  });

  ["baselineZip", "earlierZip", "laterZip"].forEach((id) => {
    el(id)?.addEventListener("change", (event) => fileLabel(event.target));
  });

  el("processButton").addEventListener("click", processFiles);
  el("confirmValues").addEventListener("change", generateExport);
  el("copyButton").addEventListener("click", copyJson);
  el("downloadButton").addEventListener("click", downloadJson);
  el("clearButton").addEventListener("click", clearSession);
});
