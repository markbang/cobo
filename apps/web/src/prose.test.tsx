import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CardLinks, InlineText, Prose } from "./prose";

test("Markdown keeps emphasis and image descriptions without loading resources or injecting HTML", () => {
  const text = `**Summary** ![graph](https://example.org/pixel.png) [source](https://example.org/)\n\n<img src="/api/private">\n\n<script>alert(1)</script>`;
  const html = renderToStaticMarkup(<Prose text={text} />);
  expect(html).toContain("<strong>Summary</strong> graph ");
  expect(html).toContain(
    'href="https://example.org/" target="_blank" rel="noopener noreferrer">source</a>',
  );
  expect(html).not.toMatch(/<img|<script|src=|pixel\.png|private/);
});

const id = "6f92504c-e34a-47d2-8a65-32779e1e0302";
const source = `https://docs.example.org/${id}?ref=${id}#${id}`;
const mirror = `http://example.org/release_(v1)?id=${id}`;

test("message and card links preserve URL identifiers, punctuation and accessible labels", () => {
  const text = `[**说明**](${source})，另见（${mirror}）。`;
  for (const content of [
    <Prose text={text} />,
    <InlineText text={text} />,
    <CardLinks title="下载？" fallback={text} />,
  ]) {
    const html = renderToStaticMarkup(content);
    expect(html.match(/<a /g)).toHaveLength(2);
    expect(html).toContain(
      `href="${source}" target="_blank" rel="noopener noreferrer"><strong>说明</strong></a>`,
    );
    expect(html).toContain(
      `href="${mirror}" target="_blank" rel="noopener noreferrer">${mirror}</a>`,
    );
  }
});

test("card fallback contributes distinct references, not repeated questions or controls", () => {
  const title = `[Source](${source})`;
  const fallback = `Choose a version: ${source} [Download](${mirror}) [Download](${mirror}) https://docs.example.org`;
  const html = renderToStaticMarkup(<CardLinks title={title} fallback={fallback} />);
  expect(html.match(/<a /g)).toHaveLength(2);
  expect(html).toContain('href="https://docs.example.org"');
  expect(html).toContain(`href="${mirror}"`);
  expect(html).not.toContain("Choose");
});

test("unsafe schemes, relative paths, credentials, code and image sources stay inert", () => {
  const text = [
    "[unsafe](javascript:alert(1)) [data](data:text/html,test) [vb](vBScript:foo)",
    "[local](/api/files) [relative](../file) [other](//example.org) [mail](mailto:a@example.org)",
    "[malformed](https:///api/file) [bad](https://private:secret@example.org)",
    `\`${source}\` ![image](${source}) [${source}](#target)`,
    `\n\n\`\`\`\n${source}\n\`\`\``,
  ].join(" ");
  for (const content of [
    <Prose text={text} />,
    <InlineText text={text} />,
    <CardLinks title="More?" fallback={text} />,
  ]) {
    expect(renderToStaticMarkup(content)).not.toMatch(/<a |href=|src=|<img/);
  }
});

test("links are not nested or enabled inside static file previews", () => {
  const text = `[${mirror}](${source}) and <${source}>.`;
  const html = renderToStaticMarkup(<Prose text={text} />);
  expect(html.match(/<a /g)).toHaveLength(2);
  expect(html).toContain(`>${mirror}</a>`);
  expect(renderToStaticMarkup(<Prose text={text} preview />)).not.toContain("href=");
});
