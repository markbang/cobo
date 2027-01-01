import type { ExtraProps } from "react-markdown";

type Element = NonNullable<ExtraProps["node"]>;
type Children = Element["children"];

function external(href: unknown): href is string {
  if (typeof href !== "string" || !/^https?:\/\/[^/]/i.test(href) || /[\s\\]/.test(href))
    return false;
  try {
    const url = new URL(href);
    return !url.username && !url.password && url.origin !== globalThis.location?.origin;
  } catch {
    return false;
  }
}

function linkify(text: string): Children {
  const parts: Children = [];
  const links = /(?<![\w@/:\\])https?:\/\/[^\s<>"`“”‘’。，、；：！？（）【】]+/gi;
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
    const inTitle = cardTitle ? linkify(cardTitle) : [];
    function visit(parent: { children: Children }) {
      parent.children = parent.children.flatMap((node) =>
        node.type === "text" && /https?:\/\//i.test(node.value) ? linkify(node.value) : node,
      );
      for (const node of parent.children) {
        if (node.type !== "element" || node.tagName === "code" || node.tagName === "pre") continue;
        if (node.tagName !== "a") {
          visit(node);
          continue;
        }
        const { href } = node.properties;
        if (!external(href)) {
          delete node.properties.href;
          continue;
        }
        if (
          cardTitle !== undefined &&
          !references.has(href) &&
          !inTitle.some((part) => part.type === "element" && part.properties.href === href)
        )
          references.set(href, node);
      }
    }
    visit(tree);
    // The card already renders the question and controls; keep only additional references.
    if (cardTitle !== undefined) tree.children = [...references.values()];
  };
}
