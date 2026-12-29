# Filigreen

Watermark applicator for documents.

A single offline HTML page that assembles PDFs and images into one PDF, every page flattened into a JPEG with a watermark blended into its pixels. QR codes, DataMatrix (2D-Doc), PDF417 and Aztec codes are detected and kept readable: each one is laid over the fully watermarked page as a small lossless image, so removing it only reveals the watermark underneath. After creation, the page re-reads every preserved code from the final PDF and reports whether it is still readable.

Nothing leaves the browser: the page's Content-Security-Policy allows no network destination.

## Layout

- `src/`: sources of the page: the `index.html` template, `styles.css`, `app.js` for the interface and rendering, and `worker.js` for the heavy work (watermark blending, JPEG encoding, code reading), run in a Web Worker together with zxing-wasm, or on the main thread when the browser cannot.
- `build.py`: writes `dist/index.html`, a single self-contained page. It minifies the app with esbuild, inlines pdf.js (reads PDFs) and zxing-wasm (reads codes), checks the zxing WebAssembly binary against the hash zxing-wasm declares, and writes the Content-Security-Policy, which pins the app script by hash.
- `server.py`: serves `dist/index.html` only, gzip-compressed, on `0.0.0.0:3612`, for local testing.

## Build

```bash
pnpm install --frozen-lockfile --ignore-scripts
python3 -I build.py
python3 -I server.py
```

Dependencies are pinned by `pnpm-lock.yaml`: esbuild, pdfjs-dist (Apache-2.0) and zxing-wasm (MIT, wrapping zxing-cpp under Apache-2.0). The Node-only `@napi-rs/canvas` optional dependency of pdfjs-dist is excluded.

## Notes

- Opened from `file://`, Chromium refuses module workers created from blobs and `importScripts` of blobs, so pdf.js then runs on the main thread, and zxing-wasm is prepended to the worker blob rather than imported.
- A code missed on the whole page can be searched again from the preview: after "Rechercher un code non détecté", a click on the code renders the area around the click at a higher resolution and reads it with several binarizers, with and without upscaling and denoising. The final check reads each preserved code the same way.
- Pages are encoded to JPEG in the worker with `convertToBlob`. On the main thread, encoding uses `canvas.toDataURL`: Chromium schedules `toBlob` and `convertToBlob` there on idle periods, which can delay each page by several seconds while the page animates.
