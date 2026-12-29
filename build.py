"""Builds dist/: one self-contained page per language, with the minified app, its styles, pdf.js and
zxing-wasm inlined, and the _headers file Cloudflare serves the pages with."""

import base64
import gzip
import hashlib
import re
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent
ESBUILD = ROOT / "node_modules" / ".bin" / "esbuild"
BETWEEN_TAGS = re.compile(r">\s*\n\s*<")
SOURCE = ROOT / "src"
PDFJS = ROOT / "node_modules" / "pdfjs-dist" / "build"
ZXING = ROOT / "node_modules" / "zxing-wasm" / "dist"
ZXING_LIB = ZXING / "iife" / "reader" / "index.js"
ZXING_WASM = ZXING / "reader" / "zxing_reader.wasm"
DIST = ROOT / "dist"
LANGUAGE = "fr"
HEADERS_LINE_LIMIT = 2000
MODULE_SCRIPT = re.compile(r'<script type="module">(.*?)</script>', re.DOTALL)
ZXING_WASM_HASH = re.compile(r"ZXING_WASM_SHA256=`([0-9a-f]{64})`")


def embedded_bytes(data: bytes) -> str:
    compressed = gzip.compress(data, compresslevel=9, mtime=0)
    return base64.b64encode(compressed).decode("ascii")


def embedded_module(path: Path) -> str:
    return embedded_bytes(path.read_bytes())


def check_zxing_wasm() -> None:
    declared = ZXING_WASM_HASH.search(ZXING_LIB.read_text(encoding="utf-8"))
    actual = hashlib.sha256(ZXING_WASM.read_bytes()).hexdigest()
    if not declared or declared.group(1) != actual:
        raise SystemExit("zxing_reader.wasm does not match the hash declared by zxing-wasm")


def content_security_policy(script_hash: str) -> str:
    return "; ".join(
        [
            "default-src 'none'",
            f"script-src 'sha256-{script_hash}' blob: 'wasm-unsafe-eval'",
            "worker-src blob:",
            "style-src 'unsafe-inline'",
            "img-src blob: data:",
            "font-src blob: data:",
            "connect-src blob: data:",
            "object-src 'none'",
            "base-uri 'none'",
            "form-action 'none'",
        ]
    )


def headers_file(policy: str) -> str:
    headers = [
        f"Content-Security-Policy: {policy}; frame-ancestors 'none'",
        "Strict-Transport-Security: max-age=31536000; includeSubDomains",
        "X-Content-Type-Options: nosniff",
        "Referrer-Policy: no-referrer",
        "X-Frame-Options: DENY",
        "Cross-Origin-Opener-Policy: same-origin",
        "Cross-Origin-Resource-Policy: same-origin",
        "Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=()",
    ]
    if any(len(header) + 2 > HEADERS_LINE_LIMIT for header in headers):
        raise SystemExit("a header of dist/_headers exceeds the line limit of Cloudflare")
    return "/*\n" + "".join(f"  {header}\n" for header in headers)


def minify(path: Path, loader: str, *options: str) -> str:
    if not ESBUILD.exists():
        raise SystemExit("esbuild is missing: run pnpm install --frozen-lockfile --ignore-scripts")
    result = subprocess.run(
        [str(ESBUILD), f"--loader={loader}", "--minify", "--legal-comments=none", "--charset=utf8", *options],
        input=path.read_bytes(),
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        raise SystemExit(f"esbuild failed on {path.name}:\n{result.stderr.decode()}")
    return result.stdout.decode("utf-8").strip()


def compact_html(html: str) -> str:
    return BETWEEN_TAGS.sub("><", html).strip() + "\n"


def main() -> None:
    template = compact_html((SOURCE / "index.html").read_text(encoding="utf-8"))
    styles = minify(SOURCE / "styles.css", "css", "--target=chrome100,firefox100,safari15")
    app = minify(SOURCE / "app.js", "js", "--format=esm", "--target=es2022")
    tasks = minify(SOURCE / "worker.js", "js", "--target=es2022")
    for name, text in (("styles.css", styles), ("app.js", app)):
        if "</script" in text.lower() or "</style" in text.lower():
            raise SystemExit(f"{name} contains a closing tag that would break the page")
    check_zxing_wasm()

    page = (
        template.replace("__STYLES__", styles)
        .replace("__APP__", app)
        .replace("__PDFJS_LIB__", embedded_module(PDFJS / "pdf.min.mjs"))
        .replace("__PDFJS_WORKER__", embedded_module(PDFJS / "pdf.worker.min.mjs"))
        .replace("__ZXING_LIB__", embedded_module(ZXING_LIB))
        .replace("__ZXING_WASM__", embedded_module(ZXING_WASM))
        .replace("__TASKS_LIB__", embedded_bytes(tasks.encode("utf-8")))
    )
    scripts = MODULE_SCRIPT.findall(page)
    if len(scripts) != 1:
        raise SystemExit("expected exactly one inline module script")
    script_hash = base64.b64encode(hashlib.sha256(scripts[0].encode("utf-8")).digest()).decode("ascii")
    policy = content_security_policy(script_hash)
    page = page.replace("__CSP__", policy)

    shutil.rmtree(DIST, ignore_errors=True)
    output = DIST / LANGUAGE / "index.html"
    output.parent.mkdir(parents=True)
    output.write_text(page, encoding="utf-8")
    (DIST / "_headers").write_text(headers_file(policy), encoding="utf-8")
    print(f"{output.relative_to(ROOT)} written, {output.stat().st_size / 1024:.0f} KiB")


if __name__ == "__main__":
    main()
