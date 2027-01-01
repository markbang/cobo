import { isWorkPath } from "@cobo/protocol";
import type { ExtraProps } from "react-markdown";

type Element = NonNullable<ExtraProps["node"]>;
type Children = Element["children"];

export const hasLink = /https?:\/\/|\/w\//i;

function publicHref(href: unknown) {
  if (typeof href !== "string" || /[\s\\\p{Cc}]/u.test(href)) return;
  try {
    let local = href;
    if (!local.startsWith("/w/")) {
      if (!/^https?:\/\/[^/]/i.test(href)) return;
      const url = new URL(href);
      if (url.username || url.password) return;
      if (url.origin !== globalThis.location?.origin) return href;
      if (href === url.origin || href === `${url.origin}/`) return href;
      if (href.slice(0, url.origin.length) !== url.origin) return;
      local = href.slice(url.origin.length);
    }
    const path = local.split(/[?#]/, 1)[0];
    if (!isWorkPath(path)) return;
    const tail = decodeURIComponent(local.slice(path.length));
    if (/[\\\p{Cc}]|(?:javascript|data|vbscript):|\/\/|\/api\//iu.test(tail)) return;
    return href;
  } catch {
    return;
  }
}

function linkify(text: string): Children {
  const parts: Children = [];
  const links = /(?<![\w@/:\\.+%-])(?:https?:\/\/|\/w\/)[^\s<>"`“”‘’。，、；：！？（）【】]+/gi;
  let start = 0;
  for (const match of text.matchAll(links)) {
    let href = match[0].replace(/[.,!?:;'}]+$/, "");
    for (const [open, close] of [
      ["(", ")"],
      ["[", "]"],
    ]) {
      if (!href.endsWith(close)) continue;
      const excess = href.split(close).length - href.split(open).length;
      for (let n = 0; n < excess && href.endsWith(close); n++) href = href.slice(0, -1);
    }
    if (match.index > start) parts.push({ type: "text", value: text.slice(start, match.index) });
    parts.push({
      type: "element",
      tagName: "a",
      properties: { href },
      children: [{ type: "text", value: href }],
    });
    start = match.index + href.length;
  }
  if (start < text.length) parts.push({ type: "text", value: text.slice(start) });
  return parts;
}

// Work on parsed text, never Markdown syntax, image sources, code or existing link labels.
export function externalLinks(cardTitle?: string) {
  return (tree: { children: Children }) => {
    const references = new Map<string, Element>();
    const inTitle = new Set<string>();
    for (const part of cardTitle ? linkify(cardTitle) : []) {
      if (part.type !== "element") continue;
      const href = publicHref(part.properties.href);
      if (href) inTitle.add(href);
    }
    function visit(parent: { children: Children }) {
      parent.children = parent.children.flatMap((node) =>
        node.type === "text" && hasLink.test(node.value) ? linkify(node.value) : node,
      );
      for (const node of parent.children) {
        if (node.type !== "element" || node.tagName === "code" || node.tagName === "pre") continue;
        if (node.tagName !== "a") {
          visit(node);
          continue;
        }
        const href = publicHref(node.properties.href);
        if (!href) {
          delete node.properties.href;
          continue;
        }
        node.properties.href = href;
        if (cardTitle !== undefined && !references.has(href) && !inTitle.has(href))
          references.set(href, node);
      }
    }
    visit(tree);
    // The card already renders the question and controls; keep only additional references.
    if (cardTitle !== undefined) tree.children = [...references.values()];
  };
}
