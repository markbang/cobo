import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Prose } from "./prose";

test("Markdown keeps emphasis and image descriptions without loading resources or injecting HTML", () => {
  const text = `**Summary** ![graph](https://example.org/pixel.png) [source](https://example.org/)\n\n<img src="/api/private">\n\n<script>alert(1)</script>`;
  const html = renderToStaticMarkup(<Prose text={text} />);
  expect(html).toContain("<strong>Summary</strong> graph source");
  expect(html).not.toMatch(/<img|<script|href=|src=|example.org/);
});
