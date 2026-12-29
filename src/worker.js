/* Heavy work of the page, run in a Web Worker: watermark blending, JPEG encoding and code reading.
   The page prepends zxing-wasm to this file in the same blob, and loads that blob as a plain
   script on the main thread when the browser cannot run it in a worker. */
(() => {
  const TAU = Math.PI * 2;
  const LINE_STRENGTH = 0.55;
  const NOISE_AMPLITUDE = 7;
  const NOTICE_EVERY = 3;
  const PROFILES = {
    light: { alpha: 0.42, lineThreshold: 0.996, guilloche: 1.4, rows: { spacing: [2.6, 0.8], size: 1, gap: [1.4, 1.4] }, cross: null },
    medium: { alpha: 0.6, lineThreshold: 0.993, guilloche: 1, rows: { spacing: [2, 0.8], size: 1, gap: [0.8, 1.2] }, cross: null },
    strong: {
      alpha: 0.68,
      lineThreshold: 0.993,
      guilloche: 0.7,
      rows: { spacing: [1.35, 0.45], size: 0.85, gap: [0.6, 0.8] },
      cross: { spacing: [3.2, 1], size: 0.8, gap: [1, 1.4] },
    },
  };
  const CODE_FORMATS = ["QRCode", "MicroQRCode", "RMQRCode", "DataMatrix", "PDF417", "Aztec"];
  const READER_OPTIONS = { formats: CODE_FORMATS, tryHarder: true, tryRotate: true, tryInvert: true, tryDownscale: true, maxNumberOfSymbols: 16 };
  const WATERMARK_FONTS = [
    "Arial, Helvetica, sans-serif",
    'Georgia, "Times New Roman", serif',
    '"Courier New", Courier, monospace',
    "Verdana, Geneva, sans-serif",
    '"Trebuchet MS", "DejaVu Sans", sans-serif',
  ];
  const inWorker = typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope;
  let zxing = null;

  function createRandom() {
    let [a, b, c, d] = crypto.getRandomValues(new Uint32Array(4));
    return () => {
      let t = (a + b) | 0;
      a = b ^ (b >>> 9);
      b = (c + (c << 3)) | 0;
      c = (c << 21) | (c >>> 11);
      d = (d + 1) | 0;
      t = (t + d) | 0;
      c = (c + t) | 0;
      return (t >>> 0) / 4294967296;
    };
  }

  function pick(items, random) {
    return items[Math.floor(random() * items.length)];
  }

  function makeCanvas(width, height) {
    if (inWorker) return new OffscreenCanvas(width, height);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  function release(canvas) {
    canvas.width = 0;
    canvas.height = 0;
  }

  function context(canvas) {
    return canvas.getContext("2d", { willReadFrequently: true });
  }

  function imageToCanvas(image) {
    const canvas = makeCanvas(image.width, image.height);
    context(canvas).drawImage(image, 0, 0);
    if (typeof image.close === "function") image.close();
    return canvas;
  }

  function scaledCopy(source, scale) {
    const canvas = makeCanvas(Math.max(1, Math.round(source.width * scale)), Math.max(1, Math.round(source.height * scale)));
    const target = context(canvas);
    target.imageSmoothingQuality = "high";
    target.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  async function encodeJpeg(canvas, quality) {
    if (typeof canvas.convertToBlob === "function") return canvas.convertToBlob({ type: "image/jpeg", quality });
    const dataUrl = canvas.toDataURL("image/jpeg", quality);
    if (!dataUrl.startsWith("data:image/jpeg;base64,")) throw new Error("jpeg-encoding-failed");
    const binary = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: "image/jpeg" });
  }

  function lineText(lines, row, noticeOffset) {
    return lines.notice && (row + noticeOffset) % NOTICE_EVERY === 0 ? lines.notice : lines.main;
  }

  function drawRows(target, lines, unit, reach, layout, random) {
    const noticeOffset = Math.floor(random() * NOTICE_EVERY);
    for (let y = -reach, row = 0; y < reach; y += unit * (layout.spacing[0] + random() * layout.spacing[1]), row++) {
      const text = lineText(lines, row, noticeOffset);
      let x = -reach - random() * unit * 8;
      while (x < reach) {
        const size = unit * layout.size * (0.8 + random() * 0.45);
        const shade = Math.round(120 + random() * 110);
        target.font = `700 ${size.toFixed(1)}px ${pick(WATERMARK_FONTS, random)}`;
        target.fillStyle = `rgb(${shade}, ${shade}, ${shade})`;
        target.save();
        target.translate(x, y + (random() - 0.5) * unit * 0.66);
        target.rotate(((random() - 0.5) * 4 * Math.PI) / 180);
        target.fillText(text, 0, 0);
        target.restore();
        x += target.measureText(text).width + unit * (layout.gap[0] + random() * layout.gap[1]);
      }
    }
  }

  function drawTextMask(width, height, lines, unit, profile, random) {
    const canvas = makeCanvas(width, height);
    const target = context(canvas);
    target.fillStyle = "#000000";
    target.fillRect(0, 0, width, height);
    target.translate(width / 2, height / 2);
    target.textBaseline = "middle";
    const reach = Math.hypot(width, height) / 2 + unit * 2;
    const angle = -(25 + random() * 15);
    target.save();
    target.rotate((angle * Math.PI) / 180);
    drawRows(target, lines, unit, reach, profile.rows, random);
    target.restore();
    if (profile.cross) {
      target.save();
      target.rotate(((angle + 50 + random() * 15) * Math.PI) / 180);
      drawRows(target, lines, unit, reach, profile.cross, random);
      target.restore();
    }
    const pixels = target.getImageData(0, 0, width, height).data;
    release(canvas);
    const mask = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < mask.length; i++, p += 4) mask[i] = pixels[p];
    return mask;
  }

  function wave(length, amplitude, period, random) {
    const phase = random() * TAU;
    const values = new Float32Array(length);
    for (let i = 0; i < length; i++) values[i] = amplitude * Math.sin(i / period + phase);
    return values;
  }

  function tintChannel(width, height, unit, random) {
    const columns = wave(width, 45, unit * (3 + random() * 6), random);
    const rows = wave(height, 25, unit * (4 + random() * 6), random);
    for (let x = 0; x < width; x++) columns[x] += 90;
    return { columns, rows };
  }

  function blendWatermark(data, textMask, width, height, unit, profile, random) {
    const { alpha, lineThreshold } = profile;
    const angle = -(0.3 + random() * 0.3);
    const period = unit * (0.35 + random() * 0.25) * profile.guilloche;
    const rowPhase = wave(height, 3, unit * (1.4 + random() * 0.6), random);
    const columnPhase = wave(width, 2, unit * (2 + random() * 0.6), random);
    for (let y = 0; y < height; y++) rowPhase[y] += (y * Math.sin(angle)) / period;
    for (let x = 0; x < width; x++) columnPhase[x] += (x * Math.cos(angle)) / period;
    const [red, green, blue] = [0, 1, 2].map(() => tintChannel(width, height, unit, random));
    for (let y = 0; y < height; y++) {
      const phaseY = rowPhase[y];
      const redRow = red.rows[y];
      const greenRow = green.rows[y];
      const blueRow = blue.rows[y];
      for (let x = 0, i = y * width, p = i * 4; x < width; x++, i++, p += 4) {
        const guilloche = Math.sin(phaseY + columnPhase[x]);
        const line = guilloche > lineThreshold || guilloche < -lineThreshold ? LINE_STRENGTH : 0;
        const letters = textMask[i] / 255;
        const coverage = (letters > line ? letters : line) * alpha * (0.75 + random() * 0.25);
        if (coverage > 0) {
          const keep = 1 - coverage;
          data[p] = data[p] * keep + (red.columns[x] + redRow) * coverage;
          data[p + 1] = data[p + 1] * keep + (green.columns[x] + greenRow) * coverage;
          data[p + 2] = data[p + 2] * keep + (blue.columns[x] + blueRow) * coverage;
        }
        data[p] += (random() + random() - 1) * NOISE_AMPLITUDE;
        data[p + 1] += (random() + random() - 1) * NOISE_AMPLITUDE;
        data[p + 2] += (random() + random() - 1) * NOISE_AMPLITUDE;
      }
    }
  }

  function applyWatermark(canvas, lines, strength) {
    const random = createRandom();
    const profile = PROFILES[strength] ?? PROFILES.medium;
    const { width, height } = canvas;
    const unit = Math.max(width, height) / 30;
    const textMask = drawTextMask(width, height, lines, unit, profile, random);
    const target = context(canvas);
    const image = target.getImageData(0, 0, width, height);
    blendWatermark(image.data, textMask, width, height, unit, profile, random);
    target.putImageData(image, 0, 0);
  }

  function scalePoint(point, scale) {
    return { x: point.x / scale, y: point.y / scale };
  }

  function describeCode(result, scale) {
    const { topLeft, topRight, bottomLeft, bottomRight } = result.position;
    return {
      format: result.format,
      text: result.text,
      symbolWidth: result.symbol?.width || 0,
      symbolHeight: result.symbol?.height || 0,
      position: {
        topLeft: scalePoint(topLeft, scale),
        topRight: scalePoint(topRight, scale),
        bottomLeft: scalePoint(bottomLeft, scale),
        bottomRight: scalePoint(bottomRight, scale),
      },
    };
  }

  const tasks = {
    ping() {
      return { result: "pong" };
    },

    async watermark({ image, lines, strength, output, quality }) {
      const canvas = imageToCanvas(image);
      applyWatermark(canvas, lines, strength);
      if (output === "jpeg") {
        const blob = await encodeJpeg(canvas, quality);
        const result = { blob, width: canvas.width, height: canvas.height };
        release(canvas);
        return { result };
      }
      if (typeof canvas.transferToImageBitmap === "function") {
        const bitmap = canvas.transferToImageBitmap();
        return { result: bitmap, transfer: [bitmap] };
      }
      return { result: canvas };
    },

    async initCodes({ wasm }) {
      if (zxing) return { result: true };
      const library = self.ZXingWASM;
      if (!library) throw new Error("code-reader-unavailable");
      await library.prepareZXingModule({ overrides: { wasmBinary: wasm }, fireImmediately: true });
      zxing = library;
      return { result: true };
    },

    async detect({ image, strategies }) {
      const source = imageToCanvas(image);
      try {
        for (const { scale, options } of strategies) {
          const canvas = scale === 1 ? source : scaledCopy(source, scale);
          const pixels = context(canvas).getImageData(0, 0, canvas.width, canvas.height);
          if (canvas !== source) release(canvas);
          const results = await zxing.readBarcodes(pixels, { ...READER_OPTIONS, ...options });
          const codes = results.filter((result) => result.isValid).map((result) => describeCode(result, scale));
          if (codes.length) return { result: { codes, width: source.width, height: source.height } };
        }
        return { result: { codes: [], width: source.width, height: source.height } };
      } finally {
        release(source);
      }
    },
  };

  if (inWorker) {
    self.onmessage = async ({ data }) => {
      try {
        const { result, transfer = [] } = await tasks[data.name](data.payload);
        self.postMessage({ id: data.id, result }, transfer);
      } catch (error) {
        self.postMessage({ id: data.id, error: String(error?.message ?? error) });
      }
    };
  } else {
    globalThis.filigreenTasks = tasks;
  }
})();
