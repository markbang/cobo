import { expect, test } from "bun:test";
import { renderWork, type WorkView } from "./work-view";

const site = "https://cobo.example";
const path = "/w/test-user/studio/demo";
const url = "/api/works/59197d65-1953-437e-b25f-6fe760bb3645/content";
const web = { kind: "web", url } as const;

function request(search = "", lang = "zh-CN") {
  return new Request(site + path + search, {
    headers: { "Accept-Language": lang, Authorization: "Bearer private", Cookie: "secret=value" },
  });
}

function work(body: Extract<WorkView, { status: 200 }>["body"], hideHeader = false) {
  return { status: 200, title: '中文 "</title><script> &', hideHeader, body } as const;
}

test("work shells link same-origin icons and only image works allow remote images", async () => {
  for (const view of [
    work(web),
    work(web, true),
    work({ kind: "image", url }),
    work({ kind: "audio", url }),
    work({ kind: "video", url }),
    work({ kind: "text", text: "hello", markdown: false }),
    { status: 401 },
    { status: 403 },
    { status: 404 },
    { status: 503 },
  ] as const) {
    const response = await renderWork(view, request());
    const links: Record<string, string>[] = [];
    new HTMLRewriter()
      .on("head link", {
        element(link) {
          links.push(Object.fromEntries(link.attributes));
        },
      })
      .transform(await response.text());
    expect(links).toEqual([
      { rel: "icon", href: "/favicon.ico", type: "image/x-icon", sizes: "16x16 32x32 48x48" },
      { rel: "icon", href: "/favicon.svg", type: "image/svg+xml", sizes: "any" },
      { rel: "apple-touch-icon", href: "/apple-touch-icon.png", sizes: "180x180" },
    ]);
    const policy = response.headers.get("Content-Security-Policy");
    const image = view.status === 200 && view.body.kind === "image";
    expect(policy?.match(/img-src[^;]*/g)).toEqual([
      image ? "img-src 'self' https://works.cohub.live" : "img-src 'self'",
    ]);
  }
});

test("web shell keeps the content route local, forwards only language and delegates exact capabilities", async () => {
  const response = await renderWork(
    work({ ...web, url: url + "?version=5&lang=zh-CN" }),
    request("?lang=en&unrelated=private"),
  );
  const text = await response.text();
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const csp = response.headers.get("Content-Security-Policy");
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("frame-src 'self' https://works.cohub.live");
  expect(csp).toContain("frame-ancestors 'self'");
  const styles = text.match(/<style>([\s\S]+?)<\/style>/)?.[1] ?? "";
  expect(csp).toContain(`style-src 'sha256-${Bun.CryptoHasher.hash("sha256", styles, "base64")}'`);
  expect(text).toContain('<html lang="en">');
  expect(text).toContain('<meta name="color-scheme" content="light dark"');
  expect(text).toContain('<a href="/" target="_top"');
  expect(text).toContain('target="_blank" rel="noopener noreferrer"');
  expect(text).toContain("<iframe");
  expect(text).toContain(`src="${url}?version=5&amp;lang=en"`);
  expect(text).toContain('referrerpolicy="no-referrer"');
  expect(text).toContain(
    'sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads allow-modals allow-pointer-lock allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation"',
  );
  expect(text).toContain(
    'allow="fullscreen; clipboard-write; microphone; autoplay; encrypted-media; web-share"',
  );
  expect(text).toContain('title="中文 &quot;&lt;/title&gt;&lt;script&gt; &amp;"');
  expect(text).not.toMatch(/<script|cohub|private|unrelated|secret/i);
});

test("covers retain live local sources, restrict capabilities and omit interactive chrome", async () => {
  for (const remoteOrigin of ["https://works.cohub.live", "https://cohub.live"]) {
    const response = await renderWork(work({ ...web, remoteOrigin }), request("?cover=1&lang=en"));
    const csp = response.headers.get("Content-Security-Policy");
    expect(csp).toContain(`frame-src 'self' ${remoteOrigin}`);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toEndWith("sandbox allow-scripts allow-same-origin");
    const permissions = response.headers.get("Permissions-Policy");
    for (const feature of [
      "autoplay",
      "microphone",
      "clipboard-read",
      "clipboard-write",
      "fullscreen",
    ])
      expect(permissions).toContain(`${feature}=()`);
    const text = await response.text();
    expect(text).toContain(`src="${url}?cover=1&amp;lang=en"`);
    expect(text).toMatch(/<iframe\s+inert\s+tabindex="-1"/);
    expect(text).toContain('sandbox="allow-scripts allow-same-origin"');
    expect(text).not.toMatch(/<header>|<script|\sallow=|cohub/i);
  }
});

test("text, image and unavailable covers keep only same-origin sandbox access", async () => {
  for (const view of [
    work({ kind: "text", text: "# Hello", markdown: true }),
    work({ kind: "text", text: "Hello", markdown: false }),
    work({ kind: "image", url }),
    { status: 401 },
    { status: 403 },
    { status: 404 },
    { status: 503 },
  ] as const) {
    const response = await renderWork(view, request("?cover=1"));
    expect(response.status).toBe(view.status);
    const policy = response.headers.get("Content-Security-Policy");
    expect(policy).toEndWith("sandbox allow-same-origin");
    expect(policy).not.toMatch(/allow-scripts|frame-src|media-src/);
    expect(response.headers.get("Permissions-Policy")).toContain("autoplay=()");
    const html = await response.text();
    expect(html).not.toMatch(/<iframe|<script|<header>/);
    if (view.status !== 200) expect(html).not.toMatch(/<img|<article/);
    else if (view.body.kind === "image") expect(html).toContain(`src="${url}?cover=1"`);
    else expect(html).toContain("Hello");
  }
});

test("immersive mode by metadata or query; language preference falls back by quality", async () => {
  for (const [hideHeader, query] of [
    [true, "?embed=0"],
    [false, "?embed=1&lang=invalid"],
  ] as const) {
    const result = await renderWork(
      work(web, hideHeader),
      request(query, "fr,zh;q=0.2,en-GB;q=0.8"),
    );
    const text = await result.text();
    expect(text).not.toContain("<header>");
    expect(text).toContain(`src="${url}?lang=en"`);
  }
  const result = await renderWork(work(web), request("?embed=0&lang=zh-CN", "en"));
  expect(await result.text()).toContain("返回工作台");
});

test("Board allows its player origin only via CSP, not in the embedded URL", async () => {
  const remoteOrigin = "https://cohub.live";
  const result = await renderWork(work({ ...web, remoteOrigin }), request());
  expect(result.headers.get("Content-Security-Policy")).toContain(
    `frame-src 'self' ${remoteOrigin}`,
  );
  const page = await result.text();
  expect(page).toContain(`src="${url}?lang=zh-CN"`);
  expect(page).not.toContain(remoteOrigin);
});

test("port redirect origins stay out of both HTML and CSP", async () => {
  const id = "04088d6c-dda8-427e-b040-7e449cf1baf4";
  for (const port of [3000, 5173]) {
    const remoteOrigin = `https://s-${id}-${port}.cohub.live`;
    const result = await renderWork(work({ ...web, remoteOrigin }), request());
    const csp = result.headers.get("Content-Security-Policy");
    expect(csp).toContain("frame-src 'self' https://*.cohub.live");
    expect(csp).not.toContain(id);
    expect(await result.text()).not.toContain(remoteOrigin);
  }
});

test("invalid destinations cannot render active work on this origin or expose an upstream URL", async () => {
  for (const body of [
    { ...web, url: "/" },
    { ...web, url: "https://works.cohub.live/w/demo" },
    { ...web, url: url + "/../x" },
    { ...web, url: "javascript:alert(0)" },
    { ...web, remoteOrigin: site },
    { ...web, remoteOrigin: "https://works.cohub.live.example" },
    { ...web, remoteOrigin: "https://demo.example; script-src *" },
  ]) {
    const result = await renderWork(work(body), request());
    expect(result.status).toBe(404);
    expect(await result.text()).not.toContain("<iframe");
  }
});

test("native media use local sources and only permit the matching resource type", async () => {
  for (const kind of ["image", "audio", "video"] as const) {
    const response = await renderWork(work({ kind, url }), request());
    const policy = response.headers.get("Content-Security-Policy");
    const directive = kind === "image" ? "img-src" : "media-src";
    expect(policy).toContain(`${directive} 'self' https://works.cohub.live`);
    expect(policy).not.toContain("frame-src");
    const text = await response.text();
    expect(text).toContain(`src="${url}"`);
    expect(text).not.toContain("<iframe");
    if (kind === "image") expect(text).toContain('<img alt="中文');
    else expect(text).toMatch(new RegExp(`<${kind}\\s+controls`));
  }
});

test("plain text preserves whitespace and punctuation without interpreting Markdown", async () => {
  const text = "# 你好\n  </article><script>x</script>\n![x](https://example.test)";
  const result = await renderWork(work({ kind: "text", text, markdown: false }), request());
  const page = await result.text();
  expect(page).toContain(
    "># 你好\n  &lt;/article&gt;&lt;script&gt;x&lt;/script&gt;\n![x](https://example.test)</article>",
  );
  expect(page).not.toMatch(/<script|<img|<iframe/i);
  expect(result.headers.get("Content-Security-Policy")).not.toContain("frame-src");
});

test("Markdown typesets Chinese prose, lists and code without double escaping", async () => {
  const text = [
    "# 你好，世界",
    "段落里有**粗体**、*强调*和 `a < b`。",
    "## 计划",
    "- 准备\n- 交付",
    "1. 整理\n2. 检查",
    "> 先看这里。",
    "```html\n<div>示例 & 代码</div>\n```",
  ].join("\n\n");
  const page = await (
    await renderWork(work({ kind: "text", text, markdown: true }), request())
  ).text();
  expect(page).toContain("<h1>你好，世界</h1>");
  expect(page).toContain(
    "<p>段落里有<strong>粗体</strong>、<em>强调</em>和 <code>a &lt; b</code>。</p>",
  );
  expect(page).toContain("<h2>计划</h2>");
  expect(page).toContain("<ul><li>准备</li><li>交付</li></ul>");
  expect(page).toContain("<ol><li>整理</li><li>检查</li></ol>");
  expect(page).toContain("<blockquote><p>先看这里。</p></blockquote>");
  expect(page).toContain("<pre><code>&lt;div&gt;示例 &amp; 代码&lt;/div&gt;\n</code></pre>");
});

test("Markdown never emits active tags, links, image sources or code-fence attributes", async () => {
  const text = [
    '<script>alert("中文")</script>',
    '段落 </article><img src=x onerror="run()">',
    '```js" onclick="run()\n</code><iframe src=x>\n```',
    "&#60;script&#62;恶意&#60;/script&#62;",
    "[说明](javascript:alert) ![示例](https://hidden.example/pixel) [标签](https://hidden.example)",
    "<https://visible.example> https://visible.example",
  ].join("\n\n");
  const result = await renderWork(work({ kind: "text", text, markdown: true }, true), request());
  const page = await result.text();
  expect(page).toContain("&lt;script&gt;alert(&quot;中文&quot;)&lt;/script&gt;");
  expect(page).toContain("&lt;/article&gt;&lt;img src=x onerror=&quot;run()&quot;&gt;");
  expect(page).toContain("&lt;/code&gt;&lt;iframe src=x&gt;");
  expect(page).toContain("&lt;script&gt;恶意&lt;/script&gt;");
  expect(page).toContain("说明 示例 标签");
  expect(page).not.toMatch(/<script|<img|<iframe|<a\s|hidden\.example|javascript:|onclick=/i);
  expect(page.match(/<\/article>/g)).toHaveLength(1);
  const policy = result.headers.get("Content-Security-Policy");
  expect(policy).not.toMatch(/frame-src|media-src/);
  expect(policy?.match(/img-src[^;]*/g)).toEqual(["img-src 'self'"]);
});

test("2 MiB UTF-8 Markdown with many paragraphs and a long line renders intact within the test deadline", async () => {
  const prefix = "# 预览\n\n" + "一段**重点**和 `示例`。\n\n".repeat(32000);
  const line = "x".repeat(2 * 1024 * 1024 - Buffer.byteLength(prefix));
  const body = { kind: "text", markdown: true, text: prefix + line } as const;
  const result = await renderWork(work(body), request());
  expect(result.status).toBe(200);
  const page = await result.text();
  expect(page).toContain("<p>一段<strong>重点</strong>和 <code>示例</code>。</p>");
  expect(page.includes(`<p>${line}</p></article>`)).toBe(true);
  const oversized = await renderWork(work({ ...body, text: body.text + "!" }), request());
  expect(oversized.status).toBe(404);
});

test("login returns to the local work including its original query, not the request origin", async () => {
  const search = "?embed=1&lang=zh-CN&from=x%26y";
  const result = await renderWork({ status: 401 }, request(search, "en"));
  const page = await result.text();
  expect(page).toContain(
    `href="/api/auth/login?returnTo=${encodeURIComponent(path + search)}" target="_top"`,
  );
  expect(page).not.toContain(site);
});

test("errors retain the actual status, localized recovery and no-store", async () => {
  for (const [status, zh, en] of [
    [401, "请先登录查看", "Sign in"],
    [403, "无权查看", "access"],
    [404, "作品不可用", "unavailable"],
    [503, "重试", "Retry"],
  ] as const) {
    for (const lang of ["zh-CN", "en"] as const) {
      const result = await renderWork({ status }, request("", lang));
      const text = await result.text();
      expect(result.status).toBe(status);
      expect(result.headers.get("Cache-Control")).toBe("no-store");
      expect(text).toContain(lang === "en" ? en : zh);
      expect(text).not.toMatch(/<iframe|<script|cohub/i);
      if (status !== 401) expect(text).not.toContain("/api/auth/login");
    }
  }
});
