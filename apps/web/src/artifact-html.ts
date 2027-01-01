import type { Preferences } from "@cobo/protocol";
import { defaultTreeAdapter, html, parse, serialize, type DefaultTreeAdapterTypes } from "parse5";

const allowed = new Set(
  `main header footer article section div aside figure figcaption
   h1 h2 h3 h4 h5 h6 p br hr blockquote pre code
   strong b em i small span time mark sub sup s u
   ul ol li dl dt dd table caption thead tbody tfoot tr th td`.split(/\s+/),
);

// Parse without a browser document; only text and attribute-free formatting survive.
function clean(parent: DefaultTreeAdapterTypes.Element, depth = 0) {
  if (depth > 64) throw new Error("Document too deep to preview");
  parent.childNodes = parent.childNodes.filter((node) => {
    if (defaultTreeAdapter.isTextNode(node)) return true;
    if (!defaultTreeAdapter.isElementNode(node) || node.namespaceURI !== html.NS.HTML) return false;
    if (node.tagName === "a") node.tagName = "span";
    if (!allowed.has(node.tagName)) return false;
    node.attrs = [];
    clean(node, depth + 1);
    return true;
  });
}

export function htmlPreview(source: string) {
  const root = parse(source).childNodes.find(defaultTreeAdapter.isElementNode);
  const body = root?.childNodes.find((node) => node.nodeName === "body");
  if (!body || !defaultTreeAdapter.isElementNode(body)) throw new Error("Missing document body");
  clean(body);
  const content = serialize(body).trim();
  if (!content) throw new Error("No previewable content");
  const nonce = crypto.randomUUID();
  return ({
    locale,
    theme,
  }: Pick<Preferences, "locale" | "theme">) => `<!doctype html><html lang="${locale}"><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'nonce-${nonce}'">
<title>${locale === "en" ? "Document preview" : "文档预览"}</title>
<style nonce="${nonce}">
:root { color-scheme: ${theme === "system" ? "light dark" : theme}; overflow-wrap: anywhere; }
body { margin: 0 auto; max-width: 40rem; font: 1rem/1.65 system-ui, sans-serif; color: light-dark(#282722, #f7f4ed); }
h1, h2, h3 { font-family: Georgia, "Songti SC", serif; line-height: 1.3; text-wrap: balance; }
h1 { margin-top: 0; font-size: clamp(1.5rem, 7.5vw, 2rem); }
p:has(> time:only-child) { display: grid; grid-template-columns: fit-content(45%) 1fr; }
time { font-variant-numeric: tabular-nums; color: light-dark(#416747, #a4cea7); margin-right: 1em; }
pre { white-space: pre-wrap; }
table { border-collapse: collapse; }
th, td { text-align: start; padding: .4em; border-bottom: 1px solid; }
@media (max-height: 14rem) {
  body { font-size: .875rem; line-height: 1.45; }
  h1 { font-size: 1.25rem; margin-bottom: .5rem; }
  p { margin-block: .45rem; }
  time { margin-right: .7em; }
}
</style></head><body>${content}</body></html>`;
}
