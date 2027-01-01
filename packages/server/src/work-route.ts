import { isWorkPath, workLabel } from "@cobo/protocol";
import { createCohubClient, HttpError, type AppDetailResponse } from "@neta-art/cohub";
import type { Auth } from "./auth";
import { fakeCanonical, fakeResolve } from "./cohub/fake-works";
import { workEntry } from "./cohub/work-entry";
import { renderWork, type WorkView } from "./work-view";

const maxTextBytes = 2 * 1024 * 1024;

type Entry = NonNullable<ReturnType<typeof workEntry>>;
type Body = Extract<WorkView, { status: 200 }>["body"];

type Resolution = Exclude<WorkView, { status: 200 }> | { detail: AppDetailResponse; entry: Entry };

function inlineText({ workType, mime, size }: Entry) {
  return (
    workType === "text" && mime !== "text/html" && (size === undefined || size <= maxTextBytes)
  );
}

function canCover(entry: Entry) {
  if (entry.workType === "image")
    return (
      entry.size !== undefined &&
      entry.size <= 12 * 1024 * 1024 &&
      /^image\/(png|jpeg|gif|webp)$/.test(entry.mime ?? "")
    );
  return entry.workType === "web" || entry.workType === "board" || inlineText(entry);
}

async function workBody(id: string, entry: Entry, signal: AbortSignal): Promise<Body> {
  const { url, workType, mime } = entry;
  if (!inlineText(entry)) {
    const media = workType === "audio" || workType === "video" || workType === "image";
    return {
      kind: media ? workType : "web",
      url: `/api/works/${id}/content`,
      remoteOrigin: new URL(url).origin,
    };
  }

  const response = await fetch(url, { credentials: "omit", redirect: "error", signal });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error("Work text unavailable");
  }
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  await response.body.pipeTo(
    new WritableStream<Uint8Array>({
      write(chunk) {
        bytes += chunk.byteLength;
        if (bytes > maxTextBytes) throw new Error("Work text too large");
        text += decoder.decode(chunk, { stream: true });
      },
    }),
    { signal },
  );
  return { kind: "text", text: text + decoder.decode(), markdown: mime === "text/markdown" };
}

function canonicalPath({ owner, space, app }: AppDetailResponse) {
  const parts = [owner?.username, space?.slug, app.slug];
  if (parts.every((part) => typeof part === "string" && part)) return `/w/${parts.join("/")}`;
}

function canonicalRedirect(url: URL, path?: string) {
  if (url.searchParams.get("cover") === "1" || !path || !isWorkPath(path) || path === url.pathname)
    return;
  return workResponse(302, path + url.search);
}

function workResponse(status: number, location?: string) {
  const headers = new Headers({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  if (location) headers.set("Location", location);
  return new Response(null, { status, headers });
}

async function resolveWork(
  request: Request,
  path: string,
  auth: Auth,
  baseUrl: string | undefined,
  signal: AbortSignal,
): Promise<Resolution> {
  const viewer = await auth.readPrincipal(request);
  const client = createCohubClient({
    baseUrl,
    // Omitting this getter would let the SDK use the server's execution credential.
    getAccessToken: () => viewer?.accessToken ?? null,
    fetch: Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        fetch(input, { ...init, credentials: "omit", redirect: "error", signal }),
      { preconnect: fetch.preconnect },
    ),
  });
  try {
    const [key, world, slug] = path.slice(3).split("/");
    const detail = slug
      ? await client.apps.getBySlug(key, world, slug)
      : await client.apps.getPublicById(key);
    const app = detail?.app;
    if (!app || (!slug && app.id !== key)) return { status: 404 };
    const entry = workEntry(detail);
    if (!entry) return { status: 404 };
    const origin = new URL(entry.url).origin;
    if (origin === auth.origin || origin === new URL(request.url).origin) return { status: 404 };

    if (app.visibility === "space") {
      if (!viewer) return { status: 401 };
      const space = await client.spaces.get(app.spaceId).catch((error) => {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      });
      if (
        space?.id !== app.spaceId ||
        space.accessLevel === "minimal" ||
        (space.userUuid !== viewer.cohubUserId && !space.access?.permissions.includes("space.view"))
      )
        return { status: 403 };
    } else if (app.visibility !== "public") return { status: 404 };
    if (new URL(request.url).searchParams.get("cover") === "1" && !canCover(entry))
      return { status: 404 };
    return { detail, entry };
  } catch (error) {
    if (error instanceof HttpError) {
      if (error.status === 401 || error.status === 403) return { status: viewer ? 403 : 401 };
      if (error.status === 404 || error.status === 410) return { status: 404 };
    }
    return { status: 503 };
  } finally {
    client.dispose();
  }
}

function deadline(request: Request) {
  return AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]);
}

export async function openWorkContent(request: Request, auth: Auth, baseUrl?: string) {
  const url = new URL(request.url);
  const id = /^\/api\/works\/([^/]+)\/content$/.exec(url.pathname)?.[1];
  if (auth.mode === "dev" || !id || !isWorkPath(`/w/${id}`)) return workResponse(404);
  try {
    const result = await resolveWork(request, `/w/${id}`, auth, baseUrl, deadline(request));
    if ("status" in result) return workResponse(result.status);
    if (inlineText(result.entry)) return workResponse(404);
    const target = new URL(result.entry.url);
    const lang = url.searchParams.get("lang");
    if (lang === "zh-CN" || lang === "en") target.searchParams.set("lang", lang);
    return workResponse(302, target.href);
  } catch {
    return workResponse(503);
  }
}

export async function openWork(request: Request, auth: Auth, baseUrl?: string) {
  const url = new URL(request.url);
  if (!isWorkPath(url.pathname)) return renderWork({ status: 404 }, request);
  try {
    if (auth.mode === "dev") {
      const viewer = await auth.readPrincipal(request);
      const view = fakeResolve(url.pathname, !!viewer);
      const canonical = view.status === 200 && canonicalRedirect(url, fakeCanonical(url.pathname));
      return canonical || renderWork(view, request);
    }
    const signal = deadline(request);
    const result = await resolveWork(request, url.pathname, auth, baseUrl, signal);
    if ("status" in result) return renderWork(result, request);
    const canonical = canonicalRedirect(url, canonicalPath(result.detail));
    if (canonical) return canonical;
    const { app } = result.detail;
    const title = [app.meta?.title, app.meta?.name, app.meta?.extracted?.title, app.slug].find(
      (value): value is string => typeof value === "string" && !!value.trim(),
    );
    return renderWork(
      {
        status: 200,
        title: workLabel(title ?? "Cobo", 120),
        hideHeader: app.meta?.presentation?.hideCohubBar === true,
        body: await workBody(app.id, result.entry, signal),
      },
      request,
    );
  } catch {
    return renderWork({ status: 503 }, request);
  }
}
