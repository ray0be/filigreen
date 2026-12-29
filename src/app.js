const MAX_SIDE = 2400;
const MIN_SIDE = 1400;
const DETECT_SIDE = 3600;
const REGION_SIDE = 1600;
const REGION_MIN_SIDE = 1200;
const CLICK_REGION = 0.24;
const PREVIEW_SIDE = 900;
const THUMB_SIDE = 160;
const OUTPUT_THUMB_SIDE = 480;
const JPEG_QUALITY = 0.82;
const A4_SHORT = 595.28;
const A4_LONG = 841.89;
const PAGE_MARGIN = 28;
const QUIET_ZONE_MODULES = 4;
const WORKER_START_TIMEOUT = 5000;
const PAGE_STRATEGIES = [{ scale: 1, options: {} }];
const REGION_STRATEGIES = [1, 2].flatMap((scale) =>
  [{}, { binarizer: "GlobalHistogram" }, { binarizer: "FixedThreshold" }, { tryDenoise: true }].map((options) => ({ scale, options })),
);

const STRENGTH_HINTS = {
  light: "watermark.hintLight",
  medium: "watermark.hintMedium",
  strong: "watermark.hintStrong",
};

const ICONS = {
  up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>',
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
  remove:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
  check:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
};

class AppError extends Error {
  constructor(key) {
    super(key);
    this.key = key;
  }
}

const $ = (selector) => document.querySelector(selector);
const I18N = JSON.parse($("#messages").textContent);
const LANGUAGE_CODES = I18N.languages.map((language) => language.code);
const LANGUAGE_PATH = new RegExp(`^/(${LANGUAGE_CODES.join("|")})/$`);
const LANGUAGE_PATH_SUFFIX = new RegExp(`/(${LANGUAGE_CODES.join("|")})/$`);
const panels = [...document.querySelectorAll("[data-panel]")];
const stepButtons = [...document.querySelectorAll("[data-goto]")];
const LAST_STEP = stepButtons.length - 1;

const state = {
  step: 0,
  documents: [],
  nextId: 1,
  nextZoneId: 1,
  output: null,
  generating: false,
  language: document.documentElement.lang,
  watermarkLanguageFollows: true,
  previewStatus: null,
  progress: null,
  generationError: null,
  preview: { index: 0, key: null, base: null, token: 0, timer: 0, searching: false, picking: false },
};

let pdfjsPromise = null;
let tasksPromise = null;
let codesPromise = null;

function localeOf(language) {
  return (I18N.languages.find((entry) => entry.code === language)?.ogLocale ?? "en_GB").replace("_", "-");
}

function t(key, params = {}, language = state.language) {
  const messages = I18N.messages[language] ?? I18N.messages.en;
  let message = messages[key] ?? I18N.messages.en[key] ?? key;
  if (typeof message === "object") message = message[new Intl.PluralRules(localeOf(language)).select(params.count ?? 0)] ?? message.other;
  return message.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ""));
}

function h(tag, attributes = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value === false || value == null) continue;
    if (key === "class") element.className = value;
    else element.setAttribute(key, value === true ? "" : String(value));
  }
  element.append(...children.filter((child) => child != null && child !== false));
  return element;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function createCanvas(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function releaseCanvas(canvas) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

function whiteCanvas(width, height) {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  context.imageSmoothingQuality = "high";
  return { canvas, context };
}

function scaleCanvas(source, width, height) {
  const { canvas, context } = whiteCanvas(width, height);
  context.drawImage(source, 0, 0, width, height);
  return canvas;
}

function canvasToBlob(canvas, type, quality) {
  const dataUrl = canvas.toDataURL(type, quality);
  if (!dataUrl.startsWith(`data:${type};base64,`)) throw new AppError("errors.memory");
  const binary = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

function pause() {
  return new Promise((resolve) => setTimeout(resolve, 30));
}

function fitSize(width, height, maxSide, minSide) {
  const longest = Math.max(width, height);
  let scale = Math.min(1, maxSide / longest);
  if (minSide && longest * scale < minSide) scale = minSide / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function formatSize(bytes) {
  const format = (value, digits) => new Intl.NumberFormat(localeOf(state.language), { maximumFractionDigits: digits }).format(value);
  if (bytes < 1024 * 1024) return t("unit.kb", { value: format(Math.max(1, Math.round(bytes / 1024)), 0) });
  return t("unit.mb", { value: format(bytes / (1024 * 1024), 1) });
}

function todayIso() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

function formatDate(iso, locale) {
  const [year, month, day] = iso.split("-").map(Number);
  const format = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return format.format(new Date(Date.UTC(year, month - 1, day)));
}

function slugify(value) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function decodeEmbedded(id, type) {
  const base64 = document.getElementById(id).textContent.trim();
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream, { headers: { "content-type": type } }).blob();
}

function loadScript(url) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = url;
    script.onload = resolve;
    script.onerror = () => reject(new AppError("errors.engine"));
    document.head.append(script);
  });
}

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const [library, worker] = await Promise.all([
        decodeEmbedded("pdfjs-lib", "text/javascript"),
        decodeEmbedded("pdfjs-worker", "text/javascript"),
      ]);
      const pdfjs = await import(URL.createObjectURL(library));
      const workerUrl = URL.createObjectURL(worker);
      if (location.protocol === "file:") globalThis.pdfjsWorker = await import(workerUrl);
      else pdfjs.GlobalWorkerOptions.workerPort = new Worker(workerUrl, { type: "module" });
      return pdfjs;
    })();
    pdfjsPromise.catch(() => {
      pdfjsPromise = null;
    });
  }
  return pdfjsPromise;
}

function startWorker(url) {
  const worker = new Worker(url);
  const pending = new Map();
  let nextTaskId = 1;
  const failAll = (error) => {
    pending.forEach((task) => task.reject(error));
    pending.clear();
  };
  worker.onmessage = ({ data }) => {
    const task = pending.get(data.id);
    if (!task) return;
    pending.delete(data.id);
    if (data.error) task.reject(new Error(data.error));
    else task.resolve(data.result);
  };
  const run = (name, payload, transfer = []) =>
    new Promise((resolve, reject) => {
      const id = nextTaskId++;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, name, payload }, transfer);
    });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error("worker-timeout"));
    }, WORKER_START_TIMEOUT);
    worker.onerror = (event) => {
      event.preventDefault();
      clearTimeout(timer);
      worker.terminate();
      failAll(new Error("worker-failed"));
      reject(new Error("worker-failed"));
    };
    run("ping", {}).then(() => {
      clearTimeout(timer);
      resolve({ inWorker: true, run });
    }, reject);
  });
}

function loadTasks() {
  if (!tasksPromise) {
    tasksPromise = (async () => {
      const [codeReader, tasks] = await Promise.all([
        decodeEmbedded("zxing-lib", "text/javascript"),
        decodeEmbedded("tasks-lib", "text/javascript"),
      ]);
      const url = URL.createObjectURL(new Blob([codeReader, "\n", tasks], { type: "text/javascript" }));
      const canUseWorker = typeof Worker === "function" && typeof OffscreenCanvas === "function";
      const worker = canUseWorker ? await startWorker(url).catch(() => null) : null;
      if (worker) return worker;
      await loadScript(url);
      const handlers = globalThis.filigreenTasks;
      return { inWorker: false, run: async (name, payload) => (await handlers[name](payload)).result };
    })();
    tasksPromise.catch(() => {
      tasksPromise = null;
    });
  }
  return tasksPromise;
}

async function transferable(runner, canvas) {
  return runner.inWorker ? createImageBitmap(canvas) : canvas;
}

async function watermarkCanvas(canvas, lines, strength, output) {
  const runner = await loadTasks();
  const image = await transferable(runner, canvas);
  return runner.run("watermark", { image, lines, strength, output, quality: JPEG_QUALITY }, runner.inWorker ? [image] : []);
}

function prepareCodeReader() {
  if (!codesPromise) {
    codesPromise = (async () => {
      const runner = await loadTasks();
      const binary = await (await decodeEmbedded("zxing-wasm", "application/wasm")).arrayBuffer();
      await runner.run("initCodes", { wasm: binary }, runner.inWorker ? [binary] : []);
      return runner;
    })();
    codesPromise.catch(() => {
      codesPromise = null;
    });
  }
  return codesPromise;
}

async function readCodes(canvas, strategies) {
  const runner = await prepareCodeReader();
  const image = await transferable(runner, canvas);
  return runner.run("detect", { image, strategies }, runner.inWorker ? [image] : []);
}

function codeLabel(format, text) {
  if (format.startsWith("DataMatrix")) return /^DC0\d/.test(text) ? "code.twoDDoc" : "code.dataMatrix";
  if (/QRCode/.test(format)) return "code.qr";
  if (/PDF417/.test(format)) return "code.pdf417";
  if (format.startsWith("Aztec")) return "code.aztec";
  return format;
}

function codeZone(code, width, height) {
  const { topLeft, topRight, bottomLeft, bottomRight } = code.position;
  const corners = [topLeft, topRight, bottomRight, bottomLeft];
  const xs = corners.map((point) => point.x);
  const ys = corners.map((point) => point.y);
  const across = Math.hypot(topRight.x - topLeft.x, topRight.y - topLeft.y);
  const down = Math.hypot(bottomLeft.x - topLeft.x, bottomLeft.y - topLeft.y);
  const moduleSize =
    code.symbolWidth && code.symbolHeight ? Math.max(across / code.symbolWidth, down / code.symbolHeight) : Math.max(across, down) * 0.05;
  const margin = Math.max(moduleSize * QUIET_ZONE_MODULES, 6);
  return {
    left: clamp((Math.min(...xs) - margin) / width, 0, 1),
    top: clamp((Math.min(...ys) - margin) / height, 0, 1),
    right: clamp((Math.max(...xs) + margin) / width, 0, 1),
    bottom: clamp((Math.max(...ys) + margin) / height, 0, 1),
    format: code.format,
    text: code.text,
    label: codeLabel(code.format, code.text),
  };
}

async function detectCodes(canvas) {
  const { codes, width, height } = await readCodes(canvas, PAGE_STRATEGIES);
  return codes.map((code) => codeZone(code, width, height));
}

function pdfSource(data) {
  return { data, isEvalSupported: false, useSystemFonts: true, disableAutoFetch: true, disableStream: true, disableRange: true };
}

async function openPdf(file) {
  const pdfjs = await loadPdfjs();
  return pdfjs.getDocument(pdfSource(new Uint8Array(await file.arrayBuffer()))).promise;
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    const fail = () => {
      URL.revokeObjectURL(url);
      const heic = /\.(heic|heif)$/i.test(file.name) || /hei[cf]/i.test(file.type);
      reject(new AppError(heic ? "errors.heic" : "errors.image"));
    };
    image.onerror = fail;
    image.src = url;
    image.decode().then(() => {
      if (image.naturalWidth > 0 && image.naturalHeight > 0) resolve(image);
      else {
        URL.revokeObjectURL(url);
        reject(new AppError("errors.imageSize"));
      }
    }, fail);
  });
}

async function renderImage(file, maxSide, minSide) {
  const image = await loadImage(file);
  try {
    const { width, height } = fitSize(image.naturalWidth, image.naturalHeight, maxSide, minSide);
    return { canvas: scaleCanvas(image, width, height), pageSize: null };
  } finally {
    URL.revokeObjectURL(image.src);
  }
}

async function renderPdfPage(pdf, pageNumber, side) {
  const page = await pdf.getPage(pageNumber);
  try {
    const natural = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: side / Math.max(natural.width, natural.height) });
    const { canvas, context } = whiteCanvas(Math.round(viewport.width), Math.round(viewport.height));
    await page.render({ canvasContext: context, viewport }).promise;
    return { canvas, pageSize: { width: natural.width, height: natural.height } };
  } finally {
    page.cleanup();
  }
}

function renderPage(doc, pageNumber, maxSide, minSide) {
  if (doc.kind === "pdf") return renderPdfPage(doc.pdf, pageNumber, maxSide);
  return renderImage(doc.file, maxSide, minSide);
}

async function renderPdfRegion(pdf, pageNumber, region) {
  const page = await pdf.getPage(pageNumber);
  try {
    const natural = page.getViewport({ scale: 1 });
    const regionWidth = (region.right - region.left) * natural.width;
    const regionHeight = (region.bottom - region.top) * natural.height;
    const viewport = page.getViewport({ scale: REGION_SIDE / Math.max(regionWidth, regionHeight) });
    const { canvas, context } = whiteCanvas(
      Math.max(1, Math.round((region.right - region.left) * viewport.width)),
      Math.max(1, Math.round((region.bottom - region.top) * viewport.height)),
    );
    const transform = [1, 0, 0, 1, -region.left * viewport.width, -region.top * viewport.height];
    await page.render({ canvasContext: context, viewport, transform }).promise;
    return canvas;
  } finally {
    page.cleanup();
  }
}

async function renderImageRegion(file, region) {
  const image = await loadImage(file);
  try {
    const sourceX = region.left * image.naturalWidth;
    const sourceY = region.top * image.naturalHeight;
    const sourceWidth = Math.max(1, (region.right - region.left) * image.naturalWidth);
    const sourceHeight = Math.max(1, (region.bottom - region.top) * image.naturalHeight);
    const { width, height } = fitSize(sourceWidth, sourceHeight, REGION_SIDE, REGION_MIN_SIDE);
    const { canvas, context } = whiteCanvas(width, height);
    context.drawImage(image, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, width, height);
    return canvas;
  } finally {
    URL.revokeObjectURL(image.src);
  }
}

function regionToPage(zone, region) {
  const width = region.right - region.left;
  const height = region.bottom - region.top;
  return {
    ...zone,
    left: region.left + zone.left * width,
    right: region.left + zone.right * width,
    top: region.top + zone.top * height,
    bottom: region.top + zone.bottom * height,
  };
}

async function detectInRegion(source, region) {
  const canvas = source.pdf ? await renderPdfRegion(source.pdf, source.pageNumber, region) : await renderImageRegion(source.file, region);
  try {
    const { codes, width, height } = await readCodes(canvas, REGION_STRATEGIES);
    return codes.map((code) => regionToPage(codeZone(code, width, height), region));
  } finally {
    releaseCanvas(canvas);
  }
}

function zonePixels(zone, width, height) {
  const left = Math.floor(zone.left * width);
  const top = Math.floor(zone.top * height);
  const right = Math.max(left + 1, Math.ceil(zone.right * width));
  const bottom = Math.max(top + 1, Math.ceil(zone.bottom * height));
  return { left, top, width: right - left, height: bottom - top };
}

function overlapRatio(a, b) {
  const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (width <= 0 || height <= 0) return 0;
  const smaller = Math.min((a.right - a.left) * (a.bottom - a.top), (b.right - b.left) * (b.bottom - b.top));
  return (width * height) / smaller;
}

function expandRegion(rect, factor) {
  const padX = (rect.right - rect.left) * factor;
  const padY = (rect.bottom - rect.top) * factor;
  return {
    left: clamp(rect.left - padX, 0, 1),
    top: clamp(rect.top - padY, 0, 1),
    right: clamp(rect.right + padX, 0, 1),
    bottom: clamp(rect.bottom + padY, 0, 1),
  };
}

async function extractPatch(source, zone) {
  const area = zonePixels(zone, source.width, source.height);
  const rgba = source.getContext("2d", { willReadFrequently: true }).getImageData(area.left, area.top, area.width, area.height).data;
  const rgb = new Uint8Array(area.width * area.height * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i];
    rgb[j + 1] = rgba[i + 1];
    rgb[j + 2] = rgba[i + 2];
  }
  const canvas = createCanvas(area.width, area.height);
  canvas.getContext("2d").drawImage(source, area.left, area.top, area.width, area.height, 0, 0, area.width, area.height);
  return {
    width: area.width,
    height: area.height,
    rect: {
      left: area.left / source.width,
      top: area.top / source.height,
      right: (area.left + area.width) / source.width,
      bottom: (area.top + area.height) / source.height,
    },
    bytes: await deflate(rgb),
    canvas,
  };
}

function drawPatch(context, patch, width, height) {
  const { rect } = patch;
  context.drawImage(patch.canvas, rect.left * width, rect.top * height, (rect.right - rect.left) * width, (rect.bottom - rect.top) * height);
}

async function composeThumbnail(jpeg, patches) {
  const bitmap = await createImageBitmap(jpeg);
  const size = fitSize(bitmap.width, bitmap.height, OUTPUT_THUMB_SIDE, 0);
  const { canvas, context } = whiteCanvas(size.width, size.height);
  context.drawImage(bitmap, 0, 0, size.width, size.height);
  bitmap.close();
  patches.forEach((patch) => drawPatch(context, patch, size.width, size.height));
  const blob = canvasToBlob(canvas, "image/jpeg", 0.85);
  releaseCanvas(canvas);
  return URL.createObjectURL(blob);
}

function layoutPage(page) {
  if (page.pageSize) {
    return { pageWidth: page.pageSize.width, pageHeight: page.pageSize.height, x: 0, y: 0, drawWidth: page.pageSize.width, drawHeight: page.pageSize.height };
  }
  const landscape = page.width > page.height;
  const pageWidth = landscape ? A4_LONG : A4_SHORT;
  const pageHeight = landscape ? A4_SHORT : A4_LONG;
  const scale = Math.min((pageWidth - 2 * PAGE_MARGIN) / page.width, (pageHeight - 2 * PAGE_MARGIN) / page.height);
  const drawWidth = page.width * scale;
  const drawHeight = page.height * scale;
  return { pageWidth, pageHeight, drawWidth, drawHeight, x: (pageWidth - drawWidth) / 2, y: (pageHeight - drawHeight) / 2 };
}

function rectOnOutputPage(layout, rect) {
  const toTop = (value) => (layout.pageHeight - layout.y - (1 - value) * layout.drawHeight) / layout.pageHeight;
  return {
    left: (layout.x + rect.left * layout.drawWidth) / layout.pageWidth,
    right: (layout.x + rect.right * layout.drawWidth) / layout.pageWidth,
    top: toTop(rect.top),
    bottom: toTop(rect.bottom),
  };
}

function pdfNumber(value) {
  return Number(value.toFixed(3)).toString();
}

function imageObject(width, height, filter, bytes) {
  return [
    `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /${filter} /Length ${bytes.length} >>\nstream\n`,
    bytes,
    "\nendstream",
  ];
}

function placement(layout, rect) {
  const width = (rect.right - rect.left) * layout.drawWidth;
  const height = (rect.bottom - rect.top) * layout.drawHeight;
  const x = layout.x + rect.left * layout.drawWidth;
  const y = layout.y + (1 - rect.bottom) * layout.drawHeight;
  return `${pdfNumber(width)} 0 0 ${pdfNumber(height)} ${pdfNumber(x)} ${pdfNumber(y)} cm`;
}

function buildPdf(pages) {
  const objects = [];
  const allocate = () => objects.push(null);
  const catalogId = allocate();
  const pagesId = allocate();
  const pageIds = pages.map((page) => {
    const pageId = allocate();
    const contentId = allocate();
    const imageId = allocate();
    const patchIds = page.patches.map(() => allocate());
    const layout = layoutPage(page);
    const full = { left: 0, top: 0, right: 1, bottom: 1 };
    const content = [`q ${placement(layout, full)} /Im Do Q`, ...page.patches.map((patch, index) => `q ${placement(layout, patch.rect)} /P${index} Do Q`)].join("\n");
    const xobjects = [`/Im ${imageId} 0 R`, ...patchIds.map((id, index) => `/P${index} ${id} 0 R`)].join(" ");
    objects[pageId - 1] = [
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pdfNumber(layout.pageWidth)} ${pdfNumber(layout.pageHeight)}] /Resources << /XObject << ${xobjects} >> >> /Contents ${contentId} 0 R >>`,
    ];
    objects[contentId - 1] = [`<< /Length ${content.length} >>\nstream\n${content}\nendstream`];
    objects[imageId - 1] = imageObject(page.width, page.height, "DCTDecode", page.bytes);
    page.patches.forEach((patch, index) => {
      objects[patchIds[index] - 1] = imageObject(patch.width, patch.height, "FlateDecode", patch.bytes);
    });
    return pageId;
  });
  objects[catalogId - 1] = [`<< /Type /Catalog /Pages ${pagesId} 0 R >>`];
  objects[pagesId - 1] = [`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`];

  const encoder = new TextEncoder();
  const chunks = [];
  const offsets = [];
  let length = 0;
  const write = (part) => {
    const bytes = typeof part === "string" ? encoder.encode(part) : part;
    chunks.push(bytes);
    length += bytes.length;
  };
  write("%PDF-1.4\n");
  write(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  objects.forEach((parts, index) => {
    offsets.push(length);
    write(`${index + 1} 0 obj\n`);
    parts.forEach(write);
    write("\nendobj\n");
  });
  const size = objects.length + 1;
  const xrefOffset = length;
  write(`xref\n0 ${size}\n0000000000 65535 f \n`);
  offsets.forEach((offset) => write(`${String(offset).padStart(10, "0")} 00000 n \n`));
  write(`trailer\n<< /Size ${size} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return new Blob(chunks, { type: "application/pdf" });
}

function describeError(error) {
  if (error instanceof AppError) return error.key;
  if (error?.name === "PasswordException") return "errors.password";
  if (error?.name === "InvalidPDFException") return "errors.invalidPdf";
  console.error(error);
  return "errors.generic";
}

function isPdf(file) {
  return file.type === "application/pdf" || /\.pdf$/i.test(file.name);
}

function isImage(file) {
  return file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif|svg)$/i.test(file.name);
}

function kindOf(file) {
  if (isPdf(file)) return "pdf";
  if (isImage(file)) return "image";
  return "unknown";
}

function disposeDocument(doc) {
  if (doc.thumbnail) URL.revokeObjectURL(doc.thumbnail);
  doc.thumbnail = null;
  if (doc.pdf) doc.pdf.destroy();
  doc.pdf = null;
}

function disposeOutput() {
  if (!state.output) return;
  URL.revokeObjectURL(state.output.url);
  state.output.pages.forEach((url) => URL.revokeObjectURL(url));
  state.output = null;
  clearOutputView();
}

function clearOutputView() {
  $("#output-pages").replaceChildren();
  $("#output-summary").textContent = "";
  $("#output-checks").hidden = true;
  $("#output-checks-list").replaceChildren();
  $("#filename").value = "";
  $("#download").setAttribute("href", "#");
}

function recoverRestoredPage(event) {
  if (!event.persisted) return;
  if (state.step === 4 && !state.output) goTo(0);
  else if (state.step === 3 && !state.generating) goTo(state.output ? 4 : 2);
}

function disposePreview() {
  releaseCanvas(state.preview.base);
  state.preview.base = null;
  state.preview.key = null;
}

function newZone(zone) {
  return { ...zone, enabled: true, key: `zone-${state.nextZoneId++}` };
}

async function findCodes(doc) {
  doc.codes = [];
  try {
    for (let pageNumber = 1; pageNumber <= doc.pageCount; pageNumber++) {
      doc.progress =
        doc.pageCount > 1 ? { key: "documents.searchingPage", params: { page: pageNumber, total: doc.pageCount } } : { key: "documents.searching" };
      renderDocumentList();
      const { canvas } = await renderPage(doc, pageNumber, DETECT_SIDE, 0);
      const zones = await detectCodes(canvas);
      releaseCanvas(canvas);
      doc.codes.push(zones.map(newZone));
    }
    doc.codesChecked = true;
  } catch (error) {
    console.error(error);
    doc.codes = [];
    doc.codesChecked = false;
  }
}

async function inspectDocument(doc) {
  try {
    if (doc.kind === "unknown") throw new AppError("errors.unsupported");
    if (doc.kind === "pdf") {
      doc.pdf = await openPdf(doc.file);
      doc.pageCount = doc.pdf.numPages;
    } else {
      doc.pageCount = 1;
    }
    const { canvas } = await renderPage(doc, 1, THUMB_SIDE, 0);
    doc.thumbnail = URL.createObjectURL(canvasToBlob(canvas, "image/jpeg", 0.8));
    releaseCanvas(canvas);
    await findCodes(doc);
    doc.status = "ready";
  } catch (error) {
    doc.status = "error";
    doc.error = describeError(error);
  }
  if (!state.documents.includes(doc)) disposeDocument(doc);
}

async function addFiles(files) {
  const added = [...files].map((file) => ({
    id: state.nextId++,
    file,
    kind: kindOf(file),
    pageCount: 0,
    thumbnail: null,
    pdf: null,
    codes: [],
    codesChecked: false,
    progress: { key: "documents.reading" },
    status: "loading",
    error: null,
  }));
  if (!added.length) return;
  state.documents.push(...added);
  renderDocuments();
  for (const doc of added) {
    await inspectDocument(doc);
    renderDocuments();
  }
}

function describeCodes(zones) {
  const labels = [...new Set(zones.map((zone) => t(zone.label)))].join(", ");
  return t("documents.codesFound", { count: zones.length, labels });
}

function documentDetails(doc) {
  if (doc.status === "loading") return t(doc.progress.key, doc.progress.params);
  if (doc.status === "error") return t(doc.error);
  const zones = doc.codes.flat();
  const kind = t(doc.kind === "pdf" ? "documents.kindPdf" : "documents.kindImage");
  const parts = [kind, t("common.pages", { count: doc.pageCount }), formatSize(doc.file.size)];
  if (zones.length) parts.push(describeCodes(zones));
  else if (!doc.codesChecked) parts.push(t("documents.codesUnchecked"));
  return parts.join(" · ");
}

function iconButton(action, id, label, icon, disabled, extraClass = "") {
  const button = h("button", {
    class: `icon-button ${extraClass}`.trim(),
    type: "button",
    "data-action": action,
    "data-id": id,
    "aria-label": label,
    title: label,
    disabled,
  });
  button.innerHTML = icon;
  return button;
}

function documentItem(doc, index) {
  const thumbnail = doc.thumbnail
    ? h("img", { src: doc.thumbnail, alt: "" })
    : doc.status === "loading"
      ? h("span", { class: "mini-spinner" })
      : h("span", { class: "warning" }, "!");
  return h(
    "li",
    { class: `document ${doc.status}` },
    h("div", { class: "thumb" }, thumbnail),
    h("div", { class: "meta" }, h("strong", { title: doc.file.name }, doc.file.name), h("span", {}, documentDetails(doc))),
    h(
      "div",
      { class: "tools" },
      iconButton("move-up", doc.id, t("documents.moveUp"), ICONS.up, index === 0),
      iconButton("move-down", doc.id, t("documents.moveDown"), ICONS.down, index === state.documents.length - 1),
      iconButton("remove", doc.id, t("documents.remove"), ICONS.remove, false, "danger"),
    ),
  );
}

function readyDocuments() {
  return state.documents.filter((doc) => doc.status === "ready");
}

function pageJobs() {
  return readyDocuments().flatMap((doc) =>
    Array.from({ length: doc.pageCount }, (_, index) => ({ doc, pageNumber: index + 1, zones: doc.codes[index] ?? [] })),
  );
}

function renderDocumentList() {
  $("#documents").replaceChildren(...state.documents.map(documentItem));
  const ready = readyDocuments();
  const loading = state.documents.some((doc) => doc.status === "loading");
  const failed = state.documents.filter((doc) => doc.status === "error").length;
  const pages = ready.reduce((total, doc) => total + doc.pageCount, 0);
  const summary = $("#documents-summary");
  summary.hidden = state.documents.length === 0;
  summary.textContent = [
    t("documents.summary", { ready: t("documents.ready", { count: ready.length }), pages: t("common.pages", { count: pages }) }),
    failed ? t("documents.ignored", { count: failed }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  $("#documents-next").disabled = loading || ready.length === 0;
}

function renderDocuments() {
  renderDocumentList();
  disposePreview();
  state.preview.index = 0;
  invalidateOutput();
}

function invalidateOutput() {
  if (state.generating || !state.output) return;
  disposeOutput();
  renderStepper();
}

function moveDocument(id, offset) {
  const index = state.documents.findIndex((doc) => doc.id === id);
  const target = index + offset;
  if (index < 0 || target < 0 || target >= state.documents.length) return;
  const [doc] = state.documents.splice(index, 1);
  state.documents.splice(target, 0, doc);
  renderDocuments();
}

function removeDocument(id) {
  const index = state.documents.findIndex((doc) => doc.id === id);
  if (index < 0) return;
  const [doc] = state.documents.splice(index, 1);
  if (doc.status !== "loading") disposeDocument(doc);
  renderDocuments();
}

function readSettings() {
  return {
    recipient: $("#recipient").value.trim(),
    purpose: $("#purpose").value.trim(),
    date: $("#date").value,
    disclaimer: $("#disclaimer").checked,
    strength: document.querySelector('input[name="strength"]:checked').value,
    watermarkLanguage: $("#watermark-language").value,
  };
}

function composeWatermarkLines(settings) {
  const language = settings.watermarkLanguage;
  const locale = localeOf(language);
  const parts = [t("stamp.copyFor", { recipient: settings.recipient || "…" }, language)];
  if (settings.purpose) parts.push(settings.purpose);
  if (settings.date) parts.push(formatDate(settings.date, locale));
  return {
    main: parts.join(" – ").toLocaleUpperCase(locale),
    notice: settings.disclaimer ? t("stamp.notice", {}, language).toLocaleUpperCase(locale) : null,
  };
}

function describeLines(lines) {
  if (lines.notice) return t("output.textTwo", { main: lines.main, notice: lines.notice });
  return t("output.textOne", { main: lines.main });
}

function renderSettings() {
  const settings = readSettings();
  const lines = composeWatermarkLines(settings);
  $("#watermark-text").textContent = lines.main;
  $("#watermark-notice").hidden = !lines.notice;
  $("#watermark-notice").textContent = lines.notice ? t("watermark.noticeEvery", { notice: lines.notice }) : "";
  $("#strength-hint").textContent = t(STRENGTH_HINTS[settings.strength]);
  $("#watermark-next").disabled = !settings.recipient;
}

function renderCodes() {
  const items = pageJobs().flatMap((job, index) => job.zones.map((zone) => ({ zone, index })));
  $("#codes-empty").hidden = items.length > 0;
  $("#codes-list").hidden = items.length === 0;
  $("#codes-list").replaceChildren(
    ...items.map(({ zone, index }) =>
      h(
        "li",
        {},
        h(
          "label",
          { class: "check" },
          h("input", { type: "checkbox", "data-zone": zone.key, "data-page": index, checked: zone.enabled }),
          t("codes.item", { page: index + 1, label: t(zone.label) }),
        ),
        h("button", { class: "link", type: "button", "data-action": "preview-page", "data-page": index }, t("codes.view")),
      ),
    ),
  );
}

function findZone(key) {
  return pageJobs()
    .flatMap((job) => job.zones)
    .find((zone) => zone.key === key);
}

function schedulePreview() {
  clearTimeout(state.preview.timer);
  state.preview.timer = setTimeout(refreshPreview, 200);
}

function outlineZone(context, zone, width, height) {
  const area = zonePixels(zone, width, height);
  context.save();
  context.lineWidth = 2;
  context.setLineDash([6, 4]);
  context.strokeStyle = zone.enabled ? "#2b8a3e" : "rgba(95, 102, 114, 0.7)";
  context.strokeRect(area.left + 1, area.top + 1, area.width - 2, area.height - 2);
  context.restore();
}

function setPreviewStatus(key, tone, labels = []) {
  state.previewStatus = key ? { key, tone, labels } : null;
  renderPreviewStatus();
}

function renderPreviewStatus() {
  const status = $("#preview-status");
  const current = state.previewStatus;
  status.hidden = !current;
  status.textContent = current ? t(current.key, { labels: current.labels.map((label) => t(label)).join(", ") }) : "";
  status.className = `preview-status ${current?.tone ?? ""}`.trim();
}

async function refreshPreview() {
  const jobs = pageJobs();
  if (!jobs.length || state.step !== 2) return;
  state.preview.index = clamp(state.preview.index, 0, jobs.length - 1);
  const job = jobs[state.preview.index];
  const key = `${job.doc.id}:${job.pageNumber}`;
  const token = ++state.preview.token;
  $("#preview-page").textContent = t("preview.page", { page: state.preview.index + 1, total: jobs.length });
  $("#preview-prev").disabled = state.preview.index === 0;
  $("#preview-next").disabled = state.preview.index === jobs.length - 1;
  try {
    if (state.preview.key !== key || !state.preview.base) {
      const { canvas } = await renderPage(job.doc, job.pageNumber, PREVIEW_SIDE, 0);
      if (token !== state.preview.token) {
        releaseCanvas(canvas);
        return;
      }
      disposePreview();
      state.preview.base = canvas;
      state.preview.key = key;
    }
    const settings = readSettings();
    const base = state.preview.base;
    const watermarked = await watermarkCanvas(base, composeWatermarkLines(settings), settings.strength, "bitmap");
    if (token !== state.preview.token || base !== state.preview.base) {
      if (typeof watermarked.close === "function") watermarked.close();
      return;
    }
    const target = $("#preview-canvas");
    target.width = base.width;
    target.height = base.height;
    const context = target.getContext("2d");
    context.drawImage(watermarked, 0, 0);
    if (typeof watermarked.close === "function") watermarked.close();
    for (const zone of job.zones) {
      if (zone.enabled) {
        const area = zonePixels(zone, base.width, base.height);
        context.drawImage(base, area.left, area.top, area.width, area.height, area.left, area.top, area.width, area.height);
      }
      outlineZone(context, zone, base.width, base.height);
    }
  } catch (error) {
    console.error(error);
  }
}

function clickRegion(x, y, width, height) {
  const half = (CLICK_REGION / 2) * Math.max(width, height);
  return {
    left: clamp(x - half / width, 0, 1),
    right: clamp(x + half / width, 0, 1),
    top: clamp(y - half / height, 0, 1),
    bottom: clamp(y + half / height, 0, 1),
  };
}

function mergeFoundZones(job, found) {
  const zones = (job.doc.codes[job.pageNumber - 1] ??= []);
  const outcome = { added: [], reactivated: [], known: [] };
  for (const zone of found) {
    const existing = zones.find((candidate) => (candidate.text === zone.text && candidate.format === zone.format) || overlapRatio(candidate, zone) > 0.5);
    if (!existing) {
      const created = newZone(zone);
      zones.push(created);
      outcome.added.push(created.label);
    } else if (!existing.enabled) {
      existing.enabled = true;
      outcome.reactivated.push(existing.label);
    } else {
      outcome.known.push(existing.label);
    }
  }
  return outcome;
}

function describeOutcome(outcome) {
  const unique = (labels) => [...new Set(labels)];
  if (outcome.added.length) return { tone: "ok", key: "preview.found", labels: unique(outcome.added) };
  if (outcome.reactivated.length) return { tone: "ok", key: "preview.reactivated", labels: unique(outcome.reactivated) };
  return { tone: "", key: "preview.known", labels: [] };
}

function setPicking(picking) {
  const wasPicking = state.preview.picking;
  state.preview.picking = picking;
  $("#preview-canvas").classList.toggle("picking", picking);
  $("#pick-code").setAttribute("aria-pressed", String(picking));
  renderPickLabel();
  if (picking) setPreviewStatus("preview.instructions", "busy");
  else if (wasPicking && !state.preview.searching) setPreviewStatus(null);
}

function renderPickLabel() {
  $("#pick-code-label").textContent = t(state.preview.picking ? "preview.cancel" : "preview.pick");
}

function togglePicking() {
  if (state.preview.searching) return;
  setPicking(!state.preview.picking);
}

async function searchCodeAt(event) {
  const jobs = pageJobs();
  const job = jobs[state.preview.index];
  const base = state.preview.base;
  if (!state.preview.picking || !job || !base || state.preview.searching || state.generating) return;
  const bounds = event.currentTarget.getBoundingClientRect();
  const x = clamp((event.clientX - bounds.left) / bounds.width, 0, 1);
  const y = clamp((event.clientY - bounds.top) / bounds.height, 0, 1);
  state.preview.searching = true;
  setPicking(false);
  $("#pick-code").disabled = true;
  $("#preview-canvas").classList.add("searching");
  setPreviewStatus("preview.searching", "busy");
  try {
    const found = await detectInRegion({ pdf: job.doc.pdf, file: job.doc.file, pageNumber: job.pageNumber }, clickRegion(x, y, base.width, base.height));
    if (!found.length) {
      setPreviewStatus("preview.notFound", "warning");
      return;
    }
    const { tone, key, labels } = describeOutcome(mergeFoundZones(job, found));
    setPreviewStatus(key, tone, labels);
    invalidateOutput();
    renderCodes();
    renderDocumentList();
    refreshPreview();
  } catch (error) {
    console.error(error);
    setPreviewStatus("preview.failed", "warning");
  } finally {
    state.preview.searching = false;
    $("#pick-code").disabled = false;
    $("#preview-canvas").classList.remove("searching");
  }
}

function setProgress(done, total, key, params) {
  state.progress = { done, total, key, params };
  renderProgress();
}

function renderProgress() {
  const { progress } = state;
  if (!progress) return;
  const percent = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;
  $("#progress-fill").style.width = `${percent}%`;
  $("#progress").setAttribute("aria-valuenow", String(percent));
  $("#progress-label").textContent = t(progress.key, progress.params);
}

function showGenerationError(key) {
  state.generationError = key;
  renderGenerationError();
}

function renderGenerationError() {
  const key = state.generationError;
  $("#generation-error").hidden = !key;
  $("#generation-error").textContent = key ? t(key) : "";
  $("#generation-actions").hidden = !key;
  $("#generation-spinner").hidden = Boolean(key);
}

function defaultFilename(settings) {
  const parts = [t("output.filePrefix"), slugify(settings.recipient), settings.date].filter(Boolean);
  return `${parts.join("-")}.pdf`;
}

function normalizedFilename() {
  const raw = $("#filename").value.trim().replace(/[\\/:*?"<>|]+/g, "-");
  const name = raw || t("output.fileFallback");
  return /\.pdf$/i.test(name) ? name : `${name}.pdf`;
}

function checkItem(check) {
  const text = t(check.readable ? "output.checkReadable" : "output.checkUnreadable", { page: check.page, label: t(check.label) });
  return h("li", { class: check.readable ? "ok" : "ko" }, h("span", { class: "mark" }, check.readable ? "✓" : "!"), text);
}

function renderChecks(checks) {
  const box = $("#output-checks");
  box.hidden = checks !== null && checks.length === 0;
  box.classList.toggle("warning", checks === null || checks.some((check) => !check.readable));
  if (checks === null) {
    $("#output-checks-title").textContent = t("output.checksUnknownTitle");
    $("#output-checks-list").replaceChildren(h("li", {}, t("output.checksUnknown")));
    return;
  }
  const failures = checks.filter((check) => !check.readable).length;
  $("#output-checks-title").textContent = failures
    ? t("output.checksFailed", { count: failures })
    : t("output.checksOk", { count: checks.length });
  $("#output-checks-list").replaceChildren(...checks.map(checkItem));
}

function renderOutput() {
  const { output } = state;
  $("#filename").value = defaultFilename(output.settings);
  const link = $("#download");
  link.href = output.url;
  link.download = normalizedFilename();
  renderOutputTexts();
}

function renderOutputTexts() {
  const { output } = state;
  if (!output) return;
  const pages = t("common.pages", { count: output.pages.length });
  $("#output-summary").textContent = `${pages} · ${formatSize(output.size)} · ${describeLines(output.lines)}`;
  renderChecks(output.checks);
  $("#output-pages").replaceChildren(
    ...output.pages.map((url, index) => h("li", {}, h("img", { src: url, alt: t("output.pageAlt", { page: index + 1 }) }))),
  );
}

async function renderForOutput(job) {
  const zones = job.zones.filter((zone) => zone.enabled);
  if (!zones.length) {
    const { canvas, pageSize } = await renderPage(job.doc, job.pageNumber, MAX_SIDE, MIN_SIDE);
    return { canvas, pageSize, patches: [] };
  }
  const detailed = await renderPage(job.doc, job.pageNumber, DETECT_SIDE, MIN_SIDE);
  try {
    const patches = [];
    for (const zone of zones) patches.push({ ...(await extractPatch(detailed.canvas, zone)), zone });
    const size = fitSize(detailed.canvas.width, detailed.canvas.height, MAX_SIDE, MIN_SIDE);
    return { canvas: scaleCanvas(detailed.canvas, size.width, size.height), pageSize: detailed.pageSize, patches };
  } finally {
    releaseCanvas(detailed.canvas);
  }
}

async function verifyCodes(pdfBlob, expected) {
  const pdfjs = await loadPdfjs();
  const pdf = await pdfjs.getDocument(pdfSource(new Uint8Array(await pdfBlob.arrayBuffer()))).promise;
  try {
    const checks = [];
    for (const { page, zone, region } of expected) {
      const found = await detectInRegion({ pdf, pageNumber: page }, region);
      checks.push({ page, label: zone.label, readable: found.some((code) => code.format === zone.format && code.text === zone.text) });
    }
    return checks;
  } finally {
    pdf.destroy();
  }
}

async function generate() {
  if (state.generating) return;
  state.generating = true;
  renderStepper();
  disposeOutput();
  showGenerationError(null);
  setProgress(0, 1, "creation.preparing");
  const settings = readSettings();
  const lines = composeWatermarkLines(settings);
  const jobs = pageJobs();
  const pages = [];
  try {
    for (const [index, job] of jobs.entries()) {
      setProgress(index, jobs.length + 1, "creation.page", { page: index + 1, total: jobs.length, name: job.doc.file.name });
      await pause();
      const { canvas, pageSize, patches } = await renderForOutput(job);
      const jpeg = await watermarkCanvas(canvas, lines, settings.strength, "jpeg");
      releaseCanvas(canvas);
      const preview = await composeThumbnail(jpeg.blob, patches);
      pages.push({ bytes: new Uint8Array(await jpeg.blob.arrayBuffer()), width: jpeg.width, height: jpeg.height, pageSize, patches, preview });
      patches.forEach((patch) => releaseCanvas(patch.canvas));
    }
    setProgress(jobs.length, jobs.length + 1, "creation.assembling");
    await pause();
    const pdf = buildPdf(pages);
    const expected = pages.flatMap((page, index) => {
      const layout = layoutPage(page);
      return page.patches.map((patch) => ({ page: index + 1, zone: patch.zone, region: expandRegion(rectOnOutputPage(layout, patch.rect), 0.5) }));
    });
    let checks = [];
    if (expected.length) {
      setProgress(jobs.length, jobs.length + 1, "creation.verifying");
      await pause();
      checks = await verifyCodes(pdf, expected).catch((error) => {
        console.error(error);
        return null;
      });
    }
    state.output = { url: URL.createObjectURL(pdf), size: pdf.size, pages: pages.map((page) => page.preview), settings, lines, checks };
    renderOutput();
    state.generating = false;
    goTo(4);
  } catch (error) {
    pages.forEach((page) => URL.revokeObjectURL(page.preview));
    state.generating = false;
    renderStepper();
    showGenerationError(describeError(error));
  }
}

function canVisit(step) {
  if (state.generating || step === state.step) return false;
  if (step < state.step) return step !== 3;
  return step === 4 && Boolean(state.output);
}

function renderStepper() {
  stepButtons.forEach((button, index) => {
    const done = index < state.step;
    button.classList.toggle("done", done);
    button.classList.toggle("current", index === state.step);
    button.disabled = !canVisit(index);
    if (index === state.step) button.setAttribute("aria-current", "step");
    else button.removeAttribute("aria-current");
    const dot = button.querySelector(".dot");
    if (done) dot.innerHTML = ICONS.check;
    else dot.textContent = String(index + 1);
  });
  $("#stepper-fill").style.width = `${(state.step / LAST_STEP) * 100}%`;
}

function goTo(step) {
  setPicking(false);
  state.step = step;
  panels.forEach((panel) => {
    panel.hidden = Number(panel.dataset.panel) !== step;
  });
  renderStepper();
  window.scrollTo({ top: 0, behavior: "smooth" });
  if (step === 2) {
    renderSettings();
    renderCodes();
    setPreviewStatus(null);
    refreshPreview();
  }
  if (step === 3) generate();
}

function next() {
  if (state.step === 1 && $("#documents-next").disabled) return;
  if (state.step === 2 && $("#watermark-next").disabled) return;
  goTo(Math.min(state.step + 1, LAST_STEP));
}

function reset() {
  state.documents.forEach(disposeDocument);
  state.documents = [];
  disposeOutput();
  disposePreview();
  $("#watermark-form").reset();
  state.watermarkLanguageFollows = true;
  $("#watermark-language").value = state.language;
  $("#date").value = todayIso();
  $("#file-input").value = "";
  renderDocuments();
  goTo(1);
}

function showPreviewPage(index) {
  state.preview.index = index;
  if (!state.preview.picking) setPreviewStatus(null);
  refreshPreview();
}

function renderNetworkStatus() {
  const element = $("#network-status");
  const offline = !navigator.onLine;
  element.className = `network ${offline ? "offline" : "online"}`;
  element.textContent = t(offline ? "network.offline" : "network.online");
}

function translateStaticTexts() {
  document.querySelectorAll("[data-i18n]").forEach((element) => {
    element.textContent = t(element.dataset.i18n);
  });
  document.querySelectorAll("[data-i18n-attr]").forEach((element) => {
    element.dataset.i18nAttr.split(";").forEach((pair) => {
      const [name, key] = pair.split(":");
      element.setAttribute(name, t(key));
    });
  });
}

function updateLanguageLinks(language) {
  const localized = (url) => url.replace(LANGUAGE_PATH_SUFFIX, `/${language}/`);
  const canonical = document.querySelector('link[rel="canonical"]');
  const ogUrl = document.querySelector('meta[property="og:url"]');
  const ogLocale = document.querySelector('meta[property="og:locale"]');
  if (canonical) canonical.href = localized(canonical.href);
  if (ogUrl) ogUrl.content = localized(ogUrl.content);
  if (ogLocale) ogLocale.content = localeOf(language).replace("-", "_");
  if (/^https?:$/.test(location.protocol) && LANGUAGE_PATH.test(location.pathname)) {
    history.replaceState(history.state, "", `/${language}/${location.search}${location.hash}`);
  }
}

function setLanguage(language) {
  if (!LANGUAGE_CODES.includes(language) || language === state.language) return;
  state.language = language;
  document.documentElement.lang = language;
  $("#language").value = language;
  if (state.watermarkLanguageFollows) $("#watermark-language").value = language;
  translateStaticTexts();
  updateLanguageLinks(language);
  renderNetworkStatus();
  renderPickLabel();
  renderDocumentList();
  renderSettings();
  renderCodes();
  renderPreviewStatus();
  renderProgress();
  renderGenerationError();
  renderOutputTexts();
  if (state.step === 2) schedulePreview();
}

function handleAction(action, target) {
  const id = Number(target.dataset.id);
  if (action === "start") goTo(1);
  else if (action === "back") goTo(Math.max(state.step - 1, 0));
  else if (action === "next") next();
  else if (action === "pick") $("#file-input").click();
  else if (action === "move-up") moveDocument(id, -1);
  else if (action === "move-down") moveDocument(id, 1);
  else if (action === "remove") removeDocument(id);
  else if (action === "edit") goTo(2);
  else if (action === "retry") generate();
  else if (action === "reset") reset();
  else if (action === "preview-prev") showPreviewPage(state.preview.index - 1);
  else if (action === "preview-next") showPreviewPage(state.preview.index + 1);
  else if (action === "preview-page") showPreviewPage(Number(target.dataset.page));
  else if (action === "pick-code") togglePicking();
}

function setupDragAndDrop() {
  const dropzone = $("#dropzone");
  let depth = 0;
  const hasFiles = (event) => [...(event.dataTransfer?.types ?? [])].includes("Files");
  window.addEventListener("dragover", (event) => event.preventDefault());
  window.addEventListener("drop", (event) => {
    event.preventDefault();
    depth = 0;
    dropzone.classList.remove("dragging");
    if (state.step === 1 && event.dataTransfer?.files.length) addFiles(event.dataTransfer.files);
  });
  dropzone.addEventListener("dragenter", (event) => {
    if (!hasFiles(event)) return;
    depth++;
    dropzone.classList.add("dragging");
  });
  dropzone.addEventListener("dragleave", () => {
    depth = Math.max(0, depth - 1);
    if (!depth) dropzone.classList.remove("dragging");
  });
}

function onWatermarkInput(event) {
  if (event.target.id === "watermark-language") state.watermarkLanguageFollows = false;
  invalidateOutput();
  const key = event.target.dataset?.zone;
  if (key) {
    const zone = findZone(key);
    if (zone) zone.enabled = event.target.checked;
    state.preview.index = Number(event.target.dataset.page);
  }
  renderSettings();
  schedulePreview();
}

function setup() {
  document.addEventListener("click", (event) => {
    const step = event.target.closest("[data-goto]");
    if (step && !step.disabled) {
      goTo(Number(step.dataset.goto));
      return;
    }
    const target = event.target.closest("[data-action]");
    if (target && !target.disabled) handleAction(target.dataset.action, target);
  });
  $("#file-input").addEventListener("change", (event) => {
    addFiles(event.target.files);
    event.target.value = "";
  });
  $("#watermark-form").addEventListener("submit", (event) => {
    event.preventDefault();
    next();
  });
  $("#watermark-form").addEventListener("input", onWatermarkInput);
  $("#preview-canvas").addEventListener("click", searchCodeAt);
  $("#language").addEventListener("change", (event) => setLanguage(event.target.value));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.preview.picking) setPicking(false);
  });
  $("#filename").addEventListener("input", () => {
    $("#download").download = normalizedFilename();
  });
  $("#download").addEventListener("click", (event) => {
    if (!state.output) event.preventDefault();
    else $("#download").download = normalizedFilename();
  });
  window.addEventListener("pageshow", recoverRestoredPage);
  window.addEventListener("online", renderNetworkStatus);
  window.addEventListener("offline", renderNetworkStatus);
  setupDragAndDrop();
  $("#date").value = todayIso();
  renderNetworkStatus();
  renderDocuments();
  renderSettings();
  goTo(0);
}

setup();
