import { expect, test } from "bun:test";
import { htmlPreview } from "./artifact-html";
import { readPreview } from "./artifact-preview";

const preferences = { locale: "en", theme: "dark" } as const;

test("the static HTML preview preserves typography but never document controls or resources", () => {
  const preview = htmlPreview(
    `<!doctype html><html>
    <head><title>Original</title><link rel="stylesheet" href="theme.css"><style>body { color: red }</style></head>
    <body><main class="intro"><h1>Briefing</h1><p style="color:red"><time>09:30</time> Review</p>
    <a href="https://example.org">Reference</a><img src="cover.png"><iframe></iframe>
    <form><input type="text"></form><script>ignored</script><svg><title>Logo</title></svg>
    <code>&lt;title&gt; &amp; &lt;hr&gt;</code></main></body></html>`,
    preferences,
  );
  expect(preview).toContain("default-src 'none'; base-uri 'none'; form-action 'none'");
  expect(preview).toContain("color-scheme: dark");
  expect(preview.split("<body>")[1].replace(/\s+/g, " ")).toBe(
    "<main><h1>Briefing</h1><p><time>09:30</time> Review</p> <span>Reference</span> <code>&lt;title&gt; &amp; &lt;hr&gt;</code></main></body></html>",
  );
});

test("documents without static content or beyond the display depth fall back to download", () => {
  expect(() => htmlPreview("<form><input></form>", preferences)).toThrow("No previewable content");
  expect(() => htmlPreview("<div>".repeat(65), preferences)).toThrow("Document too deep");
});

test("the preview header and transport type must agree before display", async () => {
  const { signal } = new AbortController();
  const preview = (kind: string, type: string) =>
    readPreview(
      new Response("<h1>Briefing</h1>", {
        headers: { "X-Cobo-Preview": kind, "Content-Type": type },
      }),
      signal,
      preferences,
    );
  expect(await preview("code", "text/plain; charset=utf-8")).toEqual({
    kind: "code",
    text: "<h1>Briefing</h1>",
  });
  expect(await preview("html", "text/plain")).toMatchObject({
    kind: "html",
    text: expect.stringContaining("<body><h1>Briefing</h1></body>"),
  });
  await expect(preview("html", "text/html")).rejects.toThrow("Unsupported");
  await expect(preview("image", "image/svg+xml")).rejects.toThrow("Unsupported");
  await expect(preview("unknown", "text/plain")).rejects.toThrow("Unsupported");
});
