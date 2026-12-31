import { useEffect, useEffectEvent, useState } from "react";
import Markdown, { type Components } from "react-markdown";

const components: Components = {
  img: ({ alt }) => <>{alt}</>,
  a: ({ children }) => <>{children}</>,
  h1: ({ children }) => <h2>{children}</h2>,
};

export function Prose({ text, streaming = false }: { text: string; streaming?: boolean }) {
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
      <Markdown skipHtml components={components}>
        {visible}
      </Markdown>
    </div>
  );
}
