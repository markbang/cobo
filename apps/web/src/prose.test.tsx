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

const work = `/w/${id}`;
const named = "/w/alice-1/art_studio/today-2";

test("work paths stay clickable in prose, inline titles and additional references", () => {
  const text = `查看：${work}，或[**图表**](${named}?lang=zh-CN&title=%E6%98%9F+map#details)。`;
  for (const view of [
    <Prose text={text} />,
    <InlineText text={text} />,
    <CardLinks title="更多" fallback={text} />,
  ]) {
    const html = renderToStaticMarkup(view);
    expect(html.match(/<a /g)).toHaveLength(2);
    expect(html).toContain(`href="${work}" target="_blank" rel="noopener noreferrer">${work}</a>`);
    expect(html).toContain(
      `href="${named}?lang=zh-CN&amp;title=%E6%98%9F+map#details" target="_blank" rel="noopener noreferrer"><strong>图表</strong></a>`,
    );
  }
  const card = renderToStaticMarkup(
    <CardLinks title={`[查看](${work})`} fallback={`${work} ${named} ${named}`} />,
  );
  expect(card.match(/<a /g)).toHaveLength(1);
  expect(card).toContain(`href="${named}"`);
  expect(renderToStaticMarkup(<Prose text={text} preview />)).not.toContain("href=");
});

test("inline handoff text only activates the work among inert destinations", () => {
  const text = `See [report](${work}), [api](/api/help), [other](javascript:void), [data](data:,test) or [script](vbscript:void).`;
  const html = renderToStaticMarkup(<InlineText text={text} />);
  expect(html.match(/<a /g)).toHaveLength(1);
  expect(html).toContain(`href="${work}"`);
  expect(html).not.toMatch(/\/api\/help|javascript:|data:|vbscript:/);
});

test("work links require a literal path and the exact site, without making private routes clickable", () => {
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  const origin = "https://app.example.org";
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(origin) });
  try {
    const wiki = "https://en.wikipedia.org/w/index.php?title=World_Wide_Web";
    const docs = `https://docs.example.org/w/document/${id}?ref=${id}`;
    const text = `[查看](${origin}${work}) （${origin}${named}） ${source} [Wiki](${wiki}) ${docs}.`;
    const html = renderToStaticMarkup(<Prose text={text} />);
    for (const url of [work, named, source, wiki, docs]) expect(html).toContain(`href="${url}"`);
    for (const url of [
      `${work}/extra`,
      `${work}/../api/help`,
      `${work}\\extra`,
      `/w/${id.toUpperCase()}`,
      `//w/${id}`,
      `/api/view?work=${id}`,
      `javascript:${work}`,
      `data:${work}`,
      `vbscript:${work}`,
      `https://other.example.org${work}`,
      `${origin}.fake.test${named}`,
      `${origin}:444${named}`,
      `${origin}@example.org${work}`,
      `${origin}/w/index.php`,
      `https://user:pass@example.org/w/index.php`,
      `${origin}/api/help`,
      `${origin}/a/..${work}`,
      `${work}?to=%2Fapi%2Fhelp`,
      `${work}?next=%2F%2Fexample.org`,
      `${named}?to=javascript:alert`,
    ]) {
      expect(renderToStaticMarkup(<Prose text={`[查看](${url}) ${url}`} />), url).not.toContain(
        "href=",
      );
    }
  } finally {
    if (location) Object.defineProperty(globalThis, "location", location);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

test("links are not nested or enabled inside static file previews", () => {
  const text = `[${mirror}](${source}) and <${source}>.`;
  const html = renderToStaticMarkup(<Prose text={text} />);
  expect(html.match(/<a /g)).toHaveLength(2);
  expect(html).toContain(`>${mirror}</a>`);
  expect(renderToStaticMarkup(<Prose text={text} preview />)).not.toContain("href=");
});
