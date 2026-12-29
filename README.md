# Filigreen

Watermark applicator for documents.

A single offline HTML page that assembles PDFs and images into one PDF, every page flattened into a JPEG with a watermark blended into its pixels. QR codes, DataMatrix (2D-Doc), PDF417 and Aztec codes are detected and kept readable: each one is laid over the fully watermarked page as a small lossless image, so removing it only reveals the watermark underneath. After creation, the page re-reads every preserved code from the final PDF and reports whether it is still readable.

Nothing leaves the browser: the page's Content-Security-Policy allows no network destination.

## Layout

- `src/`: sources of the page (`index.html` template, `styles.css`, `app.js`).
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

- Opened from `file://`, Chromium refuses module workers created from blobs, so pdf.js then runs on the main thread.
- JPEG encoding uses `canvas.toDataURL`: Chromium schedules `toBlob` and `convertToBlob` on idle periods, which can delay each page by several seconds while the page animates.
