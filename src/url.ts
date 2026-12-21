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
