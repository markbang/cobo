import { expect, test } from "bun:test";
import type { AppDetailResponse } from "@neta-art/cohub";
import { workEntry } from "./work-entry";

const spaceId = "00000000-0000-4000-8000-000000000001";
const appId = "00000000-0000-4000-8000-000000000002";
const versionId = "00000000-0000-4000-8000-000000000003";
const userUuid = "00000000-0000-4000-8000-000000000004";
const owner = { userUuid, username: "alice", displayName: "Alice", avatarUrl: null };
const path = "exports/report.md";

function file(mimeType: string | null = "text/markdown", sizeBytes = 16): AppDetailResponse {
  const assetKey = `w/${spaceId}/report/2814f6010d69/content/content.md`;
  return {
    app: {
      id: appId,
      spaceId,
      userUuid,
      slug: "report",
      status: "published",
      visibility: "public",
      targetType: "file",
      targetRef: path,
      assetKey,
      currentVersionId: versionId,
      latestVersion: 1,
      publishedAt: null,
      appScopes: [],
      allowedViewerScopes: [],
      meta: null,
      createdAt: null,
      updatedAt: null,
    },
    space: { id: spaceId, slug: "example", name: null, userUuid },
    owner,
    publisher: owner,
    publicUrl: null,
    content: {
      kind: "file",
      url: `https://works.cohub.live/${assetKey}`,
      targetType: "file",
      path,
      name: "report.md",
      mimeType,
      sizeBytes,
      sha256: "a".repeat(64),
    },
  };
}

test("published HTML and directory sites use the corresponding CDN index", () => {
  for (const targetType of ["directory", "file"] as const) {
    const detail = file();
    const assetKey = `w/${spaceId}/report/837d3419f640/content/index.html`;
    const url = `https://works.cohub.live/${assetKey}`;
    const path = targetType === "file" ? "site/page.html" : "site";
    detail.app = { ...detail.app, targetType, targetRef: path, assetKey };
    detail.content = { kind: "web", targetType, path, url };
    expect(workEntry(detail)).toEqual({ url, workType: "web" });
    for (const replacement of [
      url.replace("https:", "http:"),
      url.replace("live/", "live.example/"),
      url.replace("live/", "live@elsewhere.invalid/"),
      url.replace("live/", "live:8443/"),
      url.replace("837d3419f640", "bbbbbbbbbbbb"),
      `${url}?token=placeholder`,
      `${url}#part`,
    ])
      expect(workEntry({ ...detail, content: { ...detail.content, url: replacement } })).toBeNull();
  }
});

test("legacy HTML can omit content but still requires a bound CDN asset", () => {
  const detail = file();
  detail.content = null;
  for (const root of ["dev/w", "w"]) {
    const assetKey = `${root}/${spaceId}/report/a174bca2/index.html`;
    detail.app.assetKey = assetKey;
    expect(workEntry(detail)).toEqual({
      url: `https://works.cohub.live/${assetKey}`,
      workType: "web",
    });
    detail.app.assetKey = assetKey.replace(spaceId, appId);
    expect(workEntry(detail)).toBeNull();
  }
});

test("ports bind to the workspace preview root on an allowed port only", () => {
  for (const port of ["3000", "5173", "8080"]) {
    const detail = file();
    const url = `https://s-${spaceId}-${port}.cohub.live/`;
    detail.app = { ...detail.app, targetType: "port", targetRef: port, assetKey: null };
    detail.content = { kind: "port", targetType: "port", url, port };
    expect(workEntry(detail)).toEqual(port === "8080" ? null : { url, workType: "web" });
    for (const replacement of [
      url.replace(spaceId, appId),
      url.replace("live/", "live.example/"),
      `${url}path`,
      `${url}?token=placeholder`,
      `${url}#fragment`,
    ])
      expect(workEntry({ ...detail, content: { ...detail.content, url: replacement } })).toBeNull();
    detail.content.port = "9999";
    expect(workEntry(detail)).toBeNull();
  }
});

test("a preview cannot execute on the deployment's own origin", () => {
  const previous = process.env.COBO_ORIGIN;
  try {
    const detail = file();
    const url = `https://s-${spaceId}-3000.cohub.live/`;
    process.env.COBO_ORIGIN = url;
    detail.app = { ...detail.app, targetType: "port", targetRef: "3000", assetKey: null };
    detail.content = { kind: "port", targetType: "port", url, port: "3000" };
    expect(workEntry(detail)).toBeNull();
  } finally {
    if (previous === undefined) delete process.env.COBO_ORIGIN;
    else process.env.COBO_ORIGIN = previous;
  }
});

test("boards use the matching public player and never the raw snapshot", () => {
  const detail = file();
  const assetKey = `w/${spaceId}/report/e55ef846da6e/content/board.json`;
  const path = "story.board";
  detail.app = { ...detail.app, assetKey, targetRef: path };
  detail.content = {
    kind: "board",
    targetType: "file",
    path,
    boardId: "story",
    boardVersion: 2,
    versionId,
    url: `https://works.cohub.live/${assetKey}`,
  };
  const publicUrl = "https://cohub.live/alice/example/w/report";
  const expected = { url: `${publicUrl}?embed=1`, workType: "board" } as const;
  expect(workEntry(detail)).toEqual(expected);
  expect(workEntry({ ...detail, publicUrl })).toEqual(expected);
  for (const replacement of [
    publicUrl.replace("alice", "bob"),
    publicUrl.replace("live/", "live.example/"),
    `${publicUrl}?token=placeholder`,
  ])
    expect(workEntry({ ...detail, publicUrl: replacement })).toBeNull();
  for (const username of ["", "bad--name", "a/b", "a%2fb"])
    expect(workEntry({ ...detail, owner: { ...detail.owner, username } })).toBeNull();
  expect(workEntry({ ...detail, space: { ...detail.space, slug: "" } })).toBeNull();
  expect(workEntry({ ...detail, content: { ...detail.content, versionId: appId } })).toBeNull();
  expect(workEntry({ ...detail, app: { ...detail.app, assetKey: null } })).toBeNull();
});

test("normalizes file MIME parameters and classifies text, HTML, media and binary content", () => {
  for (const [type, workType] of [
    ["text/markdown", "text"],
    ["text/plain", "text"],
    ["application/json", "text"],
    ["text/html", "web"],
    ["image/svg+xml", "image"],
    ["audio/mpeg", "audio"],
    ["video/mp4", "video"],
    ["application/pdf", "file"],
  ] as const) {
    const detail = file(` ${type.toUpperCase()} ; charset=UTF-8`);
    expect(workEntry(detail)).toEqual({
      url: `https://works.cohub.live/${detail.app.assetKey}`,
      workType,
      mime: type,
      size: 16,
    });
  }
});

test("malformed sizes cannot qualify for a bounded text read", () => {
  for (const size of [-1, 2.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])
    expect(workEntry(file("text/plain", size))).toBeNull();
});

test("rejects path escapes, URL components, missing assets and a different app's key", () => {
  const detail = file();
  const key = detail.app.assetKey!;
  for (const assetKey of [
    `/${key}`,
    `\\${key}`,
    ` ${key}`,
    `${key} `,
    `${key}?private=1`,
    `${key}#section`,
    `${key}\n`,
    key.replace(spaceId, appId),
    key.replace("/report/", "/elsewhere/"),
    ...["..", ".", "", "\\", "%2E%2E", "%2f", "%255c", "x\ny"].map((part) =>
      key.replace("/content.md", `/${part}/content.md`),
    ),
  ]) {
    const content = { ...detail.content!, url: `https://works.cohub.live/${assetKey}` };
    expect(
      workEntry({ ...detail, app: { ...detail.app, assetKey }, content }),
      assetKey,
    ).toBeNull();
  }
});

test("only published, ready content matching its workspace and target is eligible", () => {
  const detail = file();
  expect(workEntry({ ...detail, content: null })).toBeNull();
  expect(workEntry({ ...detail, space: { ...detail.space, id: appId } })).toBeNull();
  expect(
    workEntry({
      ...detail,
      version: { id: appId, version: 1, contentKind: "file", source: null, createdAt: null },
    }),
  ).toBeNull();
  for (const patch of [
    { id: "not-a-work-id" },
    { status: "disabled" },
    { targetType: "directory" },
    { currentVersionId: null },
    { assetKey: null },
    { assetKey: "" },
  ] as const)
    expect(workEntry({ ...detail, app: { ...detail.app, ...patch } })).toBeNull();
});
