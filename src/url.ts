// The browser is for the web. This is the one place a navigation address is judged, and
// the refusal CLASS (`why`) is the shared contract vocabulary (conformance, url.schemes);
// the sentence in `error` is this implementation own to word.

// Schemes a page may be navigated to. file:, chrome:, devtools:, view-source:,
// javascript: and data: are refused: the browser is for the web, not for the
// zone's files or the browser's own internals.
export const SCHEMES = new Set(["http:", "https:", "about:"]);
/** The URL a navigation may go to, or the reason it may not. A bare host
 * ("example.com") is read as https, which is what a person typing it means.
 *
 * `why` is the refusal's CLASS, and it is not decoration: it is the tag the shared
 * contract's cases compare (pc-agent-browser conformance, "url.schemes"), because a
 * sentence is this implementation's to word and the class is the contract's. The
 * sentence in `error` is what a person reads. */
export function checkUrl(raw) {
  const text = String(raw ?? "").trim();
  if (text === "") return { why: "empty", error: "no address given" };
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    return { why: "parse", error: `not an address: ${text.slice(0, 200)}` };
  }
  if (!SCHEMES.has(url.protocol)) return { why: "scheme", error: `the browser only opens http and https pages, not ${url.protocol}` };
  if (url.protocol === "about:" && url.href !== "about:blank") return { why: "about", error: "only about:blank is allowed" };
  return { url: url.href };
}

// Where a page may END UP, which is wider than what an address bar may open: a
// failed load is chrome-error:, and a page may hand itself a blob: or data:
// document (neither reads a file). file: is not here, nor is anything that can
// show one (view-source:, chrome:, devtools:).
const PAGE_SCHEMES = new Set(["http:", "https:", "about:", "blob:", "data:", "chrome-error:"]);

/** May the tab stay on this URL? A redirect, a link, window.open and history
 * reach a page without going through OPS.navigate, so the navigation events ask
 * here. Chromium refuses file: from a web page by itself; this is the driver's own
 * answer if that ever fails, because this user's files ARE the sign-ins. A child
 * frame is held only to file: and view-source: (the PDF viewer is an extension
 * frame of the browser's own). */
export function frameUrlAllowed(raw, { child = false }: { child?: boolean } = {}) {
  const text = String(raw ?? "");
  if (text === "") return true;
  let protocol;
  try {
    protocol = new URL(text).protocol;
  } catch {
    return false;
  }
  if (child) return protocol !== "file:" && protocol !== "view-source:";
  return PAGE_SCHEMES.has(protocol);
}
