import { readFileSync } from "node:fs";
import { html, raw } from "hono/html";
import { parseAccept } from "hono/utils/accept";

type WorkBody =
  | { kind: "web" | "image" | "audio" | "video"; url: string; remoteOrigin?: string }
  | { kind: "text"; text: string; markdown: boolean };
type ErrorStatus = 401 | 403 | 404 | 503;
export type WorkView =
  | { status: 200; title: string; hideHeader: boolean; body: WorkBody }
  | { status: ErrorStatus };

const styles = readFileSync(new URL("./work-view.css", import.meta.url), "utf8");
const styleHash = Bun.CryptoHasher.hash("sha256", styles, "base64");
const copy = {
  "zh-CN": {
    home: "返回工作台",
    open: "在新窗口打开",
    login: "登录",
    retry: "重试",
    401: ["请先登录查看", "这件作品仅对工作区成员开放。"],
    403: ["无权查看", "请联系作者，确认你有查看这件作品的权限。"],
    404: ["作品不可用", "请检查链接，或向作者索取最新的作品地址。"],
    503: ["暂时无法加载作品", "连接遇到了问题，请稍后再试。"],
  },
  en: {
    home: "Back to workbench",
    open: "Open in a new window",
    login: "Sign in",
    retry: "Retry",
    401: ["Sign in to view this work", "Only workspace members can view this work."],
    403: ["You don’t have access", "Ask the author for permission to view this work."],
    404: ["Work unavailable", "Check the link or ask the author for an updated one."],
    503: ["Couldn’t load this work", "There’s a connection problem. Please try again later."],
  },
};
type Language = keyof typeof copy;
type Copy = (typeof copy)[Language];

function language(page: URL, request: Request): Language {
  const lang = page.searchParams.get("lang");
  if (lang === "en" || lang === "zh-CN") return lang;
  for (const { type, q } of parseAccept(request.headers.get("Accept-Language") ?? "")) {
    if (!q) continue;
    if (/^en(-|$)/i.test(type)) return "en";
    if (/^zh(-|$)/i.test(type)) return "zh-CN";
  }
  return "zh-CN";
}

function toolbar(title: string, t: Copy) {
  return html`<header>
    <a href="/" target="_top" title="${t.home}" aria-label="${t.home}">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
    </a>
    <h1 dir="auto" title="${title}">${title}</h1>
    <a href="" target="_blank" rel="noopener noreferrer" title="${t.open}" aria-label="${t.open}">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 18 18 6M7 6h11v11" /></svg>
    </a>
  </header>`;
}

function unavailable(status: ErrorStatus, page: URL, t: Copy) {
  const [title, detail] = t[status];
  const href =
    status === 401
      ? `/api/auth/login?returnTo=${encodeURIComponent(page.pathname + page.search)}`
      : status === 503
        ? ""
        : "/";
  const action = status === 401 ? t.login : status === 503 ? t.retry : t.home;
  return html`<div class="notice">
    <h1>${title}</h1>
    <p>${detail}</p>
    <a href="${href}" target="${status === 503 ? "_self" : "_top"}">${action}</a>
  </div>`;
}

const markdownTags: Bun.markdown.RenderCallbacks = {
  text: Bun.escapeHTML,
  html: Bun.escapeHTML,
  heading: (s, { level }) => `<h${level}>${s}</h${level}>`,
  paragraph: (s) => `<p>${s}</p>`,
  blockquote: (s) => `<blockquote>${s}</blockquote>`,
  list: (s, { ordered }) => (ordered ? `<ol>${s}</ol>` : `<ul>${s}</ul>`),
  listItem: (s) => `<li>${s}</li>`,
  strong: (s) => `<strong>${s}</strong>`,
  emphasis: (s) => `<em>${s}</em>`,
  strikethrough: (s) => `<del>${s}</del>`,
  code: (s) => `<pre><code>${s}</code></pre>`,
  codespan: (s) => `<code>${s}</code>`,
  hr: () => "<hr>",
  link: (label) => label,
  image: (alt) => alt,
};

function markdownArticle(text: string) {
  const formatted = Bun.markdown.render(text, markdownTags, {
    noHtmlBlocks: true,
    noHtmlSpans: true,
    autolinks: false,
    headings: false,
    tables: false,
    tasklists: false,
  });
  // Even if parser callbacks change, only attribute-free formatting tags may reach raw().
  if (/<(?!hr>|\/?(?:h[1-6]|p|blockquote|ol|ul|li|strong|em|del|pre|code)>)/.test(formatted))
    return null;
  return html`<article dir="auto" class="prose">${raw(formatted)}</article>`;
}

function content(body: WorkBody, title: string, page: URL, lang: Language) {
  if (body.kind === "text") {
    if (Buffer.byteLength(body.text) > 2 * 1024 * 1024) return null;
    const article = body.markdown ? markdownArticle(body.text) : null;
    return {
      policy: "",
      markup:
        article ??
        html`<article dir="auto" class="plain">${raw(Bun.escapeHTML(body.text))}</article>`,
    };
  }

  const url = URL.parse(body.url, page);
  const origin = body.remoteOrigin ?? "https://works.cohub.live";
  const port = /^https:\/\/s-[a-f0-9-]{36}-(?:3000|5173)\.cohub\.live$/.test(origin);
  if (
    !url ||
    !/^\/api\/works\/[a-f0-9-]{36}\/content(?:\?|$)/.test(body.url) ||
    (!port && origin !== "https://works.cohub.live" && origin !== "https://cohub.live") ||
    origin === page.origin
  )
    return null;
  // Port hosts contain a workspace ID. The redirect handler validates the exact destination.
  const sources = port ? "'self' https://*.cohub.live" : `'self' ${origin}`;
  const cover = page.searchParams.get("cover") === "1";
  if (cover) url.searchParams.set("cover", "1");
  if (body.kind === "web") url.searchParams.set("lang", lang);
  const src = url.pathname + url.search;
  switch (body.kind) {
    case "web":
      return {
        policy: `; frame-src ${sources}`,
        markup: cover
          ? html`<iframe
              inert
              tabindex="-1"
              title="${title}"
              src="${src}"
              referrerpolicy="no-referrer"
              sandbox="allow-scripts allow-same-origin"
            ></iframe>`
          : html`<iframe
              title="${title}"
              src="${src}"
              referrerpolicy="no-referrer"
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads allow-modals allow-pointer-lock allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation"
              allow="fullscreen; clipboard-write; microphone; autoplay; encrypted-media; web-share"
            ></iframe>`,
      };
    case "image":
      return {
        policy: "",
        imageSources: sources,
        markup: html`<img alt="${title}" src="${src}" />`,
      };
    case "audio":
      return {
        policy: `; media-src ${sources}`,
        markup: html`<audio
          controls
          preload="metadata"
          aria-label="${title}"
          src="${src}"
        ></audio>`,
      };
    case "video":
      return {
        policy: `; media-src ${sources}`,
        markup: html`<video
          controls
          playsinline
          preload="metadata"
          aria-label="${title}"
          src="${src}"
        ></video>`,
      };
  }
}

export async function renderWork(view: WorkView, request: Request): Promise<Response> {
  const page = new URL(request.url);
  const lang = language(page, request);
  const t = copy[lang];
  const title = view.status === 200 ? view.title : t[view.status][0];
  const cover = page.searchParams.get("cover") === "1";
  const showHeader =
    view.status === 200 && !cover && !view.hideHeader && page.searchParams.get("embed") !== "1";
  const result =
    view.status === 200
      ? content(view.body, title, page, lang)
      : { policy: "", markup: unavailable(view.status, page, t) };
  if (!result) return renderWork({ status: 404 }, request);
  const imageSources = "imageSources" in result ? result.imageSources : "'self'";
  const scripted = view.status === 200 && view.body.kind === "web";
  const sandbox = scripted
    ? "sandbox allow-scripts allow-same-origin"
    : "sandbox allow-same-origin";

  const document = await html`<!doctype html>
    <html lang="${lang}">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        <title>${title} · Cobo</title>
        <link rel="icon" href="/favicon.ico" type="image/x-icon" sizes="16x16 32x32 48x48" />
        <link rel="icon" type="image/svg+xml" sizes="any" href="/favicon.svg" />
        <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />
        <style>${raw(styles)}</style>
      </head>
      <body>
        ${showHeader && toolbar(title, t)}
        <main>${result.markup}</main>
      </body>
    </html>`;
  return new Response(request.method === "HEAD" ? null : String(document), {
    status: view.status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Language": lang,
      "Content-Security-Policy": `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; style-src 'sha256-${styleHash}'; img-src ${imageSources}${result.policy}${cover ? `; ${sandbox}` : ""}`,
      ...(cover && {
        "Permissions-Policy":
          "autoplay=(), microphone=(), camera=(), geolocation=(), clipboard-read=(), clipboard-write=(), fullscreen=(), encrypted-media=(), web-share=()",
      }),
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "SAMEORIGIN",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}
