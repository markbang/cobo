import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseSync, Visitor, type Node } from "oxc-parser";

const backend = /^packages\/(server|cobo-cli)(?:\/|$)/;
const workspace = /^(apps|packages)\//;
const code = /\.[cm]?[jt]sx?$/i;
const test = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const ignored = new Set([
  ".git",
  "node_modules",
  "dist",
  ".tanstack",
  ".output",
  "coverage",
  "test-results",
  "blob-report",
  "playwright-report",
]);
const sdk = /@neta-art\/cohub\b/i;
const serverOnly = /@cobo\/(?:server|cli)\b|packages\/(?:server|cobo-cli)\b/i;
const topology =
  /(?:space|session|turn|cohubUser|cohubCronJob)[_-]?ids?\b|\b(?:space|session|turn|mod)\s+ids?\b|\b(?:cohub|spaceFS|worktree(?:s|[_-]?(?:Path|Dir))?|deliveryKey|session\.turn\.finalized|space\.fs\.changed)\b|COHUB_|cohub\.live\b|\/api\/(?:spaces|sessions|turns|mods|internal\/agent)\b/i;
const privatePrompt = /\bcobo:profile\b|\[cobo-|\bbot\s+(?:list|tell|report)\b|\bplatform\s+mod\b/i;
const platformLabel =
  /\b(?:Space|Session|Turn|Mod)\b(?:\s*[:：]|\s*[/→|]\s*(?:Space|Session|Turn|Mod)\b)/;
const privatePath =
  /\.(?:agents|cohub)\b|bot\.json\b|\bAGENTS\.md\b|\/(?:workspace|mods|configs)\b|(?<![\w./-])\/(?:home|tmp|root)\/|(?<![\w/])(?:\.\.?\/)?(?:bots|goals|deliverables|memory)\/|\/bots\/[a-z0-9-]+\/(?:goals|deliverables)\b|\bmemory\/entries\.json\b/i;

const remoteRequest =
  /\b(?:fetch|EventSource|WebSocket|sendBeacon)\s*\(\s*["'`](?:(?:https?|wss?):)?\/\//i;

function privateReference(value: string) {
  for (const pattern of [sdk, serverOnly, topology, privatePrompt, platformLabel, privatePath]) {
    const match = pattern.exec(value);
    if (match) return match[0];
  }
}

type Dependencies = Partial<
  Record<"dependencies" | "optionalDependencies" | "peerDependencies", Record<string, string>>
>;

function checkLockfile(path: string, errors: Set<string>) {
  const lock = Bun.JSONC.parse(readFileSync(path, "utf8")) as {
    workspaces: Record<string, Dependencies>;
    packages: Record<string, [string, string?, Dependencies?]>;
  };
  const visited = new Set<string>();
  function walk(deps: Dependencies, trail: string, parent = "") {
    for (const name of Object.keys({
      ...deps.dependencies,
      ...deps.optionalDependencies,
      ...deps.peerDependencies,
    })) {
      const nested = `${parent}/${name}`;
      const key = lock.packages[nested] ? nested : name;
      if (visited.has(key)) continue;
      visited.add(key);
      const [id, , next] = lock.packages[key] ?? [key];
      if (sdk.test(id) || serverOnly.test(id)) errors.add(`bun.lock: ${trail} -> ${id}`);
      else if (next) walk(next, `${trail} -> ${name}`, key);
    }
  }
  for (const [dir, deps] of Object.entries(lock.workspaces)) {
    if (workspace.test(dir) && !backend.test(dir)) walk(deps, dir);
  }
}

function* files(root: string, dir = "", built = false): Generator<string> {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (built || !ignored.has(entry.name)) yield* files(root, path, built);
    } else if (entry.isFile()) yield path;
  }
}

function text(node: Node | undefined): string | undefined {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && !node.expressions.length)
    return node.quasis[0].value.cooked ?? undefined;
  if (node?.type === "BinaryExpression" && node.operator === "+") {
    const left = text(node.left);
    const right = text(node.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
}

function checkSource(root: string, file: string, source: string, report: (reason: string) => void) {
  const browser = workspace.test(file);
  const checkPublic = (value: string) => {
    if (!browser || test.test(file)) return;
    const match = privateReference(value);
    if (match) report(`private browser reference: ${match}`);
  };

  function checkImport(node: Node | undefined) {
    const spec = text(node);
    if (spec === undefined) {
      if (browser) report("use a literal module specifier so the browser boundary can be checked");
      return;
    }
    if (sdk.test(spec)) report("Cohub SDK imports belong in packages/server or packages/cobo-cli");
    if (!browser) return;
    if (serverOnly.test(spec)) report(`server-only import: ${spec}`);
    const path = spec.split("?")[0];
    const dir = resolve(root, dirname(file));
    let resolved: string;
    try {
      resolved = Bun.resolveSync(path, dir);
    } catch {
      if (!path.startsWith(".") && !path.startsWith("/")) return;
      resolved = resolve(dir, path);
    }
    if (!isAbsolute(resolved)) return;
    const target = relative(root, resolved);
    if (
      sdk.test(target) ||
      backend.test(target) ||
      test.test(target) ||
      (!workspace.test(target) && !target.startsWith("node_modules/"))
    ) {
      report(`import outside browser source: ${spec}`);
    }
  }

  function checkRequest(callee: Node, url?: Node) {
    if (!browser || test.test(file)) return;
    if (
      callee.type === "MemberExpression" &&
      callee.object.type === "Identifier" &&
      ["globalThis", "window", "self", "navigator"].includes(callee.object.name)
    )
      callee = callee.property;
    if (
      callee.type !== "Identifier" ||
      !["fetch", "EventSource", "WebSocket", "XMLHttpRequest", "sendBeacon"].includes(callee.name)
    )
      return;
    const path = url?.type === "TemplateLiteral" ? url.quasis[0].value.cooked : text(url);
    if (
      !path?.startsWith("/api/") ||
      !new URL(path, "https://local.invalid").pathname.startsWith("/api/")
    )
      report("browser requests must use a local /api/ path");
  }

  if (!code.test(file)) {
    if (file.endsWith("package.json") && sdk.test(source))
      report("Cohub SDK dependency outside server/CLI");
    checkPublic(source);
    return;
  }
  const parsed = parseSync(file, source, { preserveParens: false });
  for (const error of parsed.errors) report(`cannot verify syntax: ${error.message}`);
  new Visitor({
    ImportDeclaration: (n) => checkImport(n.source),
    ExportNamedDeclaration: (n) => {
      if (n.source) checkImport(n.source);
    },
    ExportAllDeclaration: (n) => checkImport(n.source),
    ImportExpression: (n) => checkImport(n.source),
    TSImportType: (n) => checkImport(n.source),
    TSExternalModuleReference: (n) => checkImport(n.expression),
    NewExpression: (n) => checkRequest(n.callee, n.arguments[0]),
    CallExpression(n) {
      checkRequest(n.callee, n.arguments[0]);
      if (n.callee.type === "Identifier" && n.callee.name === "require")
        checkImport(n.arguments[0]);
    },
    Identifier: (n) => checkPublic(n.name),
    JSXIdentifier: (n) => checkPublic(n.name),
    JSXText: (n) => checkPublic(n.value),
    Literal: (n) => {
      if (typeof n.value === "string") checkPublic(n.value);
    },
    TemplateElement: (n) => checkPublic(n.value.cooked ?? n.value.raw),
    BinaryExpression: (n) => checkPublic(text(n) ?? ""),
  }).visit(parsed.program);
}

export function checkBoundary(root: string, requireBuild = false): string[] {
  const errors = new Set<string>();
  const lockfile = join(root, "bun.lock");
  if (existsSync(lockfile)) checkLockfile(lockfile, errors);
  for (const file of files(root)) {
    if (
      backend.test(file) ||
      !(code.test(file) || /\.(?:html?|css|json|svg|webmanifest)$/i.test(file))
    )
      continue;
    checkSource(root, file, readFileSync(join(root, file), "utf8"), (reason) =>
      errors.add(`${file}: ${reason}`),
    );
  }

  const client = "apps/web/dist/client";
  let hasScript = false;
  if (existsSync(join(root, client))) {
    for (const file of files(root, client, true)) {
      if (/\.[cm]?js$/i.test(file)) hasScript = true;
      const source = readFileSync(join(root, file), "utf8");
      const match = privateReference(source);
      if (match) errors.add(`${file}: private browser reference: ${match}`);
      if (code.test(file) && remoteRequest.test(source))
        errors.add(`${file}: remote browser request`);
    }
  }
  if (requireBuild && !hasScript) errors.add(`${client}: no built browser scripts to verify`);
  return [...errors];
}

if (import.meta.main) {
  const failures = checkBoundary(process.cwd(), Bun.argv.includes("--built"));
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  } else console.log("Server boundary OK");
}
