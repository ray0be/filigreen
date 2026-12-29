# Filigreen

Watermark applicator for documents.

A single offline HTML page that assembles PDFs and images into one PDF, every page flattened into a JPEG with a watermark blended into its pixels. QR codes, DataMatrix (2D-Doc), PDF417 and Aztec codes are detected and kept readable: each one is laid over the fully watermarked page as a small lossless image, so removing it only reveals the watermark underneath. After creation, the page re-reads every preserved code from the final PDF and reports whether it is still readable.

Nothing leaves the browser: the page's Content-Security-Policy allows no network destination.

## Layout

- `src/`: sources of the page: the `index.html` template, `styles.css`, `app.js` for the interface and rendering, and `worker.js` for the heavy work (watermark blending, JPEG encoding, code reading), run in a Web Worker together with zxing-wasm, or on the main thread when the browser cannot.
- `src/i18n/`: `languages.json` lists the languages (English, French, German, Italian, Spanish, Portuguese), and one file per language holds its messages. Plural messages hold one form per plural category, `other` at least.
- `build.py`: writes one self-contained page per language, `dist/<code>/index.html`, plus `dist/_headers`, `dist/robots.txt` and `dist/sitemap.xml`. It checks that every language has the keys, plural forms and placeholders of English, renders the static texts of the page in its language for search engines, embeds every language so the page can switch without reloading, minifies the app with esbuild, inlines pdf.js (reads PDFs) and zxing-wasm (reads codes), checks the zxing WebAssembly binary against the hash zxing-wasm declares, and writes the Content-Security-Policy, which pins the app script by hash, both in the pages and in the headers.
- `worker/index.js` and `wrangler.jsonc`: the Cloudflare Worker serving `filigreen.ray0.be`. The Worker only runs on `/`, where it redirects to the language the browser prefers, English otherwise; every other path is a static asset of `dist/`, served with the headers of `dist/_headers`.

## Languages

- An element with `data-i18n="key"` gets the message as its text; `data-i18n-attr="name:key;other:key"` sets attributes. The build fills them in each page, and the app fills them again when the language changes.
- The language menu switches in place, keeps the documents and replaces the URL with `/<code>/`. An explicit URL is never redirected.
- The watermark has its own language, which follows the interface until it is changed. Its date is written in full in that language.

## Build

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
pnpm run dev
```

`pnpm run dev` serves `dist/` with `wrangler dev`, the same runtime as production, on `0.0.0.0:3612`. It picks up rebuilt pages but reads `dist/_headers` only when it starts: restart it after a build that changes `src/app.js`, whose hash the Content-Security-Policy pins.

Dependencies are pinned by `pnpm-lock.yaml`: esbuild, pdfjs-dist (Apache-2.0), zxing-wasm (MIT, wrapping zxing-cpp under Apache-2.0) and wrangler. The Node-only `@napi-rs/canvas` optional dependency of pdfjs-dist is excluded.

## Deployment

Workers Builds deploys every push to `main`:

| Setting | Value |
| --- | --- |
| Production branch | `main` |
| Build command | `pnpm install --frozen-lockfile --ignore-scripts && pnpm run build` |
| Deploy command | `pnpm exec wrangler deploy` |
| Build variable | `SKIP_DEPENDENCY_INSTALL=1` |
| Builds for non-production branches | disabled |

The Node version comes from `.node-version` and the pnpm version from `packageManager` in `package.json`.

## Notes

- Opened from `file://`, Chromium refuses module workers created from blobs and `importScripts` of blobs, so pdf.js then runs on the main thread, and zxing-wasm is prepended to the worker blob rather than imported.
- A code missed on the whole page can be searched again from the preview: after "Rechercher un code non détecté", a click on the code renders the area around the click at a higher resolution and reads it with several binarizers, with and without upscaling and denoising. The final check reads each preserved code the same way.
- Pages are encoded to JPEG in the worker with `convertToBlob`. On the main thread, encoding uses `canvas.toDataURL`: Chromium schedules `toBlob` and `convertToBlob` there on idle periods, which can delay each page by several seconds while the page animates.
