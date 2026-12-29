/* Runs only on "/": sends the visitor to the page of the language their browser prefers.
   Every other path is a static asset of dist/, served with the headers of dist/_headers. */

import languages from "../src/i18n/languages.json";

const LANGUAGES = languages.map((language) => language.code);
const DEFAULT_LANGUAGE = "en";

const REDIRECT_HEADERS = {
  "Cache-Control": "no-store",
  Vary: "Accept-Language",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function rankedLanguages(header) {
  return (header ?? "")
    .split(",")
    .map((entry, index) => {
      const [tag, ...parameters] = entry.trim().split(";");
      const quality = parameters.map((parameter) => parameter.trim()).find((parameter) => parameter.startsWith("q="));
      return { language: tag.trim().toLowerCase().split("-")[0], quality: quality ? Number(quality.slice(2)) : 1, index };
    })
    .filter((entry) => entry.language && entry.quality > 0)
    .sort((a, b) => b.quality - a.quality || a.index - b.index)
    .map((entry) => entry.language);
}

export function preferredLanguage(header) {
  return rankedLanguages(header).find((language) => LANGUAGES.includes(language)) ?? DEFAULT_LANGUAGE;
}

export default {
  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/") return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    const language = preferredLanguage(request.headers.get("Accept-Language"));
    return new Response(null, { status: 302, headers: { ...REDIRECT_HEADERS, Location: `/${language}/` } });
  },
};
