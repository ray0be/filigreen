"""Builds dist/: one self-contained page per language, with the minified app, its styles, its translations,
pdf.js and zxing-wasm inlined, plus the _headers, robots.txt and sitemap.xml files Cloudflare serves."""

import base64
import gzip
import hashlib
import html
import json
import re
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent
ESBUILD = ROOT / "node_modules" / ".bin" / "esbuild"
SOURCE = ROOT / "src"
I18N = SOURCE / "i18n"
PDFJS = ROOT / "node_modules" / "pdfjs-dist" / "build"
ZXING = ROOT / "node_modules" / "zxing-wasm" / "dist"
ZXING_LIB = ZXING / "iife" / "reader" / "index.js"
ZXING_WASM = ZXING / "reader" / "zxing_reader.wasm"
DIST = ROOT / "dist"
SITE = "https://filigreen.ray0.be"
REFERENCE_LANGUAGE = "en"
HEADERS_LINE_LIMIT = 2000
BETWEEN_TAGS = re.compile(r">\s*\n\s*<")
MODULE_SCRIPT = re.compile(r'<script type="module">(.*?)</script>', re.DOTALL)
ZXING_WASM_HASH = re.compile(r"ZXING_WASM_SHA256=`([0-9a-f]{64})`")
TEXT_SLOT = re.compile(r'<(?P<tag>[a-z][a-z0-9]*)(?P<before>[^>]*?) data-i18n="(?P<key>[^"]+)"(?P<after>[^>]*)></(?P=tag)>')
ATTRIBUTE_SLOT = re.compile(r'data-i18n-attr="(?P<spec>[^"]+)"')
EMPTY_TEXT_SLOT = re.compile(r'data-i18n="[^"]+"[^>]*></')
PLACEHOLDER = re.compile(r"\{(\w+)\}")
PLURAL_CATEGORIES = {"zero", "one", "two", "few", "many", "other"}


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


def compact_html(page: str) -> str:
    return BETWEEN_TAGS.sub("><", page).strip() + "\n"


def placeholders(message: str) -> set[str]:
    return set(PLACEHOLDER.findall(message))


def message_variants(message: object, where: str) -> dict[str, str]:
    if isinstance(message, str):
        return {"": message}
    if isinstance(message, dict) and "other" in message and set(message) <= PLURAL_CATEGORIES:
        return message
    raise SystemExit(f"{where}: a message is either a string or plural forms with at least 'other'")


def check_translations(languages: list[dict], messages: dict[str, dict]) -> None:
    reference = messages[REFERENCE_LANGUAGE]
    for language in languages:
        code = language["code"]
        current = messages[code]
        missing = sorted(set(reference) - set(current))
        extra = sorted(set(current) - set(reference))
        if missing or extra:
            raise SystemExit(f"{code}.json: missing keys {missing}, unknown keys {extra}")
        for key, expected in reference.items():
            expected_variants = message_variants(expected, f"{REFERENCE_LANGUAGE}.json {key}")
            variants = message_variants(current[key], f"{code}.json {key}")
            if (len(expected_variants) == 1) != (len(variants) == 1):
                raise SystemExit(f"{code}.json {key}: plural forms do not match {REFERENCE_LANGUAGE}.json")
            expected_names = set().union(*(placeholders(text) for text in expected_variants.values()))
            for category, text in variants.items():
                if not text.strip():
                    raise SystemExit(f"{code}.json {key} {category}: empty message")
                if not placeholders(text) <= expected_names or (len(variants) == 1 and placeholders(text) != expected_names):
                    raise SystemExit(f"{code}.json {key} {category}: placeholders differ from {REFERENCE_LANGUAGE}.json")


def plain_message(messages: dict, key: str, code: str) -> str:
    if key not in messages:
        raise SystemExit(f"the template uses an unknown key: {key}")
    message = messages[key]
    if not isinstance(message, str):
        raise SystemExit(f"the template uses the plural key {key} ({code})")
    return message


def translate_template(template: str, messages: dict, code: str) -> str:
    def fill_text(match: re.Match) -> str:
        text = html.escape(plain_message(messages, match["key"], code), quote=False)
        return f'<{match["tag"]}{match["before"]} data-i18n="{match["key"]}"{match["after"]}>{text}</{match["tag"]}>'

    def fill_attributes(match: re.Match) -> str:
        pairs = [pair.split(":", 1) for pair in match["spec"].split(";")]
        filled = "".join(f' {name}="{html.escape(plain_message(messages, key, code))}"' for name, key in pairs)
        return f'{match.group(0)}{filled}'

    page = ATTRIBUTE_SLOT.sub(fill_attributes, TEXT_SLOT.sub(fill_text, template))
    if EMPTY_TEXT_SLOT.search(page):
        raise SystemExit(f"an element with data-i18n was left empty ({code}): it must contain no markup")
    return page


def language_options(languages: list[dict], selected: str) -> str:
    return "".join(
        f'<option value="{language["code"]}" lang="{language["code"]}"{" selected" if language["code"] == selected else ""}>'
        f'{html.escape(language["name"])}</option>'
        for language in languages
    )


def alternate_links(languages: list[dict]) -> str:
    links = [f'<link rel="alternate" hreflang="{language["code"]}" href="{SITE}/{language["code"]}/" />' for language in languages]
    links.append(f'<link rel="alternate" hreflang="x-default" href="{SITE}/" />')
    return "".join(links)


def sitemap(languages: list[dict]) -> str:
    alternates = "".join(
        f'<xhtml:link rel="alternate" hreflang="{language["code"]}" href="{SITE}/{language["code"]}/"/>' for language in languages
    )
    entries = "".join(f"<url><loc>{SITE}/{language['code']}/</loc>{alternates}</url>" for language in languages)
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">'
        f"{entries}</urlset>\n"
    )


def robots() -> str:
    return f"User-agent: *\nAllow: /\nSitemap: {SITE}/sitemap.xml\n"


def embedded_json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")


def main() -> None:
    languages = json.loads((I18N / "languages.json").read_text(encoding="utf-8"))
    messages = {language["code"]: json.loads((I18N / f"{language['code']}.json").read_text(encoding="utf-8")) for language in languages}
    check_translations(languages, messages)
    template = compact_html((SOURCE / "index.html").read_text(encoding="utf-8"))
    styles = minify(SOURCE / "styles.css", "css", "--target=chrome100,firefox100,safari15")
    app = minify(SOURCE / "app.js", "js", "--format=esm", "--target=es2022")
    tasks = minify(SOURCE / "worker.js", "js", "--target=es2022")
    for name, text in (("styles.css", styles), ("app.js", app)):
        if "</script" in text.lower() or "</style" in text.lower():
            raise SystemExit(f"{name} contains a closing tag that would break the page")
    check_zxing_wasm()

    script_hash = base64.b64encode(hashlib.sha256(app.encode("utf-8")).digest()).decode("ascii")
    policy = content_security_policy(script_hash)
    assets = {
        "__STYLES__": styles,
        "__MESSAGES__": embedded_json({"languages": languages, "messages": messages}),
        "__PDFJS_LIB__": embedded_module(PDFJS / "pdf.min.mjs"),
        "__PDFJS_WORKER__": embedded_module(PDFJS / "pdf.worker.min.mjs"),
        "__ZXING_LIB__": embedded_module(ZXING_LIB),
        "__ZXING_WASM__": embedded_module(ZXING_WASM),
        "__TASKS_LIB__": embedded_bytes(tasks.encode("utf-8")),
        "__CSP__": policy,
        "__ALTERNATES__": alternate_links(languages),
    }

    shutil.rmtree(DIST, ignore_errors=True)
    for language in languages:
        code = language["code"]
        page = translate_template(template, messages[code], code)
        page = (
            page.replace("__LANG__", code)
            .replace("__OG_LOCALE__", language["ogLocale"])
            .replace("__CANONICAL__", f"{SITE}/{code}/")
            .replace("__LANGUAGE_OPTIONS__", language_options(languages, code))
        )
        for placeholder, value in assets.items():
            page = page.replace(placeholder, value)
        page = page.replace("__APP__", app)
        scripts = MODULE_SCRIPT.findall(page)
        if scripts != [app]:
            raise SystemExit(f"{code}: the inline module script is not the app pinned by the policy")
        output = DIST / code / "index.html"
        output.parent.mkdir(parents=True)
        output.write_text(page, encoding="utf-8")
        print(f"{output.relative_to(ROOT)} written, {output.stat().st_size / 1024:.0f} KiB")

    (DIST / "_headers").write_text(headers_file(policy), encoding="utf-8")
    (DIST / "robots.txt").write_text(robots(), encoding="utf-8")
    (DIST / "sitemap.xml").write_text(sitemap(languages), encoding="utf-8")


if __name__ == "__main__":
    main()
