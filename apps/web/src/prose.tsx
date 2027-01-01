import { useEffect, useEffectEvent, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import { externalLinks } from "./external-links";

const components: Components = {
  img: ({ alt }) => <>{alt}</>,
  a: ({ href, children }) =>
    href ? (
      <a className="external-link" href={href} target="_blank" rel="noopener noreferrer">
        {children ?? href}
      </a>
    ) : (
      <>{children}</>
    ),
  h1: ({ children }) => <h2>{children}</h2>,
};

export function InlineText({ text }: { text: string }) {
  if (!/https?:\/\//i.test(text)) return text;
  return (
    <Markdown
      components={components}
      rehypePlugins={[externalLinks]}
      allowedElements={["a", "img", "code", "strong", "em", "br"]}
      unwrapDisallowed
    >
      {text}
    </Markdown>
  );
}

export function CardLinks({ title, fallback }: { title: string; fallback?: string }) {
  if (!fallback || !/https?:\/\//i.test(fallback)) return null;
  return (
    <span className="card-links">
      <Markdown skipHtml components={components} rehypePlugins={[[externalLinks, title]]}>
        {fallback}
      </Markdown>
    </span>
  );
}

export function Prose({
  text,
  streaming = false,
  preview = false,
}: {
  text: string;
  streaming?: boolean;
  preview?: boolean;
}) {
  const [length, setLength] = useState(streaming ? 0 : text.length);
  const pending = streaming && length < text.length;
  const advance = useEffectEvent(() => {
    const step = Math.max(4, Math.ceil((text.length - length) / 4));
    setLength(
      matchMedia("(prefers-reduced-motion: reduce)").matches
        ? text.length
        : Math.min(text.length, length + step),
    );
  });
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(advance, 48);
    return () => clearInterval(timer);
  }, [pending]);
  const end = streaming ? length : text.length;
  const visible = text.slice(0, end - (/[\ud800-\udbff]/.test(text.charAt(end - 1)) ? 1 : 0));
  return (
    <div className="prose">
      <Markdown
        skipHtml
        components={components}
        rehypePlugins={preview || streaming ? [] : [externalLinks]}
        disallowedElements={preview || streaming ? ["a"] : []}
        unwrapDisallowed
      >
        {visible}
      </Markdown>
    </div>
  );
}
