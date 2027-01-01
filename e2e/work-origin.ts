import { execFileSync } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import type { LaunchOptions, Request } from "@playwright/test";

const host = "works.cohub.live";
const asset =
  /^\/w\/[a-f0-9-]{36}\/(counter|members)\/[a-f0-9]{12}\/content\/index\.html\?lang=(zh-CN|en)$/;

export function isWorkAsset(request: Request, origin: string) {
  const url = new URL(request.url());
  const source = request.redirectedFrom();
  if (!source || request.method() !== "GET" || request.resourceType() !== "document") return false;
  const redirect = new URL(source.url());
  return (
    url.origin === `https://${host}` &&
    asset.test(url.pathname + url.search) &&
    redirect.origin === origin &&
    /^\/api\/works\/[a-f0-9-]{36}\/content$/.test(redirect.pathname) &&
    (redirect.search === url.search || redirect.search === `?cover=1&${url.search.slice(1)}`)
  );
}

let artifact: Buffer | undefined;
export function mountWork(html?: Buffer) {
  artifact = html;
}

// Keep the real asset URL, redirect and CSP. Only this Chromium worker resolves it to loopback.
export async function serveWorks(use: (options: LaunchOptions) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "cobo-works-"));
  const path = join(dir, "key");
  const cert = execFileSync(
    "openssl",
    [
      "req",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-x509",
      "-days",
      "1",
      "-subj",
      `/CN=${host}`,
      "-keyout",
      path,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const key = readFileSync(path);
  rmSync(dir, { recursive: true });
  const spki = createPublicKey(cert).export({ type: "spki", format: "der" });
  const pin = createHash("sha256").update(spki).digest("base64");
  const server = createServer({ key, cert }, (req, res) => {
    if (
      !artifact ||
      req.method !== "GET" ||
      req.headers.host !== host ||
      req.headers.authorization ||
      req.headers.cookie ||
      req.headers.referer ||
      !asset.test(req.url!)
    ) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(artifact);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  try {
    await use({
      args: [
        "--no-proxy-server",
        `--host-resolver-rules=MAP ${host} 127.0.0.1:${port}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`,
        `--ignore-certificate-errors-spki-list=${pin}`,
      ],
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
