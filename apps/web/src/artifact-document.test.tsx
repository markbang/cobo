import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ArtifactDocument } from "./artifact-document";
import { htmlPreview } from "./artifact-html";

function render(kind: "markdown" | "code" | "html", text: string, excerpt: boolean) {
  return renderToStaticMarkup(
    <ArtifactDocument name="Briefing" preview={{ kind, text }} excerpt={excerpt} />,
  );
}

test("the excerpt renders a bounded, noninteractive Markdown document without changing the reader", () => {
  const text = [
    "# 晨报",
    "[**安排**](https://example.org) ![封面](https://example.org/cover.png)",
    "[local](/api/private) [other](javascript:run())",
    "<script>ignored()</script>",
    "正文".repeat(2000),
    "## 文末",
  ].join("\n\n");
  const card = render("markdown", text, true);
  const reader = render("markdown", text, false);
  for (const html of [card, reader]) {
    expect(html).toContain("<h2>晨报</h2>");
    expect(html).toContain("<p><strong>安排</strong> 封面</p>");
    expect(html).not.toMatch(/<a |<img|<script|javascript:|\/api\/private/);
  }
  expect(card).not.toContain("文末");
  expect(reader).toContain("<h2>文末</h2>");
});

test("code stays literal and only the excerpt is shortened", () => {
  const text = '<img src="cover.png">\n' + "x".repeat(3000) + "\nend";
  const card = render("code", text, true);
  expect(card).toContain("<pre><code>&lt;img");
  expect(card).not.toContain("end");
  expect(render("code", text, false)).toEndWith("\nend</code></pre>");
});

test("the HTML summary cannot take focus; the reader keeps the same sandbox", () => {
  const text = htmlPreview("<main>Briefing</main>", { locale: "en", theme: "dark" });
  const card = render("html", text, true);
  const reader = render("html", text, false);
  for (const html of [card, reader]) {
    expect(html).toContain('sandbox=""');
    expect(html).toContain('referrerPolicy="no-referrer"');
    expect(html).toContain("&lt;main&gt;Briefing&lt;/main&gt;");
  }
  expect(card).toContain('inert=""');
  expect(card).toContain('tabindex="-1"');
  expect(reader).not.toContain("inert");
});
