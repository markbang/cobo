import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBoundary } from "./check-server-boundary";

const fixtures: string[] = [];
async function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "cobo-boundary-"));
  fixtures.push(root);
  for (const [path, source] of Object.entries(files)) await Bun.write(join(root, path), source);
  return root;
}

afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("the repository keeps platform code behind the server boundary", () => {
  expect(checkBoundary(join(import.meta.dir, ".."))).toEqual([]);
});

test("allows product imports, server/CLI platform calls and SSR assets", async () => {
  const root = await fixture({
    "packages/server/src/server.ts": `if (import.meta.main) await import("./index");`,
    "packages/server/src/index.ts": `import "@neta-art/cohub";`,
    "packages/cobo-cli/src/index.ts": `require("@neta-art/cohub");`,
    "apps/web/src/component.tsx": `import {client} from "@cobo/sdk"; const item = <div>{client.messageId}</div>;`,
    "packages/sdk/src/index.ts": `export type {Message} from "@cobo/protocol";`,
    "packages/ui/src/index.tsx": `export const load = () => import("./dialog");`,
    "apps/web/dist/server/main.js": `const sessionId = 1;`,
    "apps/web/dist/client/main.js": `fetch("/api/workbench")`,
  });
  expect(checkBoundary(root, true)).toEqual([]);
});

test("keeps product routes, normal copy, keyboard events and framework syntax public", async () => {
  const root = await fixture({
    "packages/sdk/src/bots.ts": "const path = (slug: string) => `/bots/${slug}/memory`;",
    "apps/web/src/routes.tsx": `
      const load = (slug: string) => fetch(\`/api/bots/\${slug}/memory\`);
      const shortcut = (event: KeyboardEvent) => event.code === "Space";
      const copy = <p>Turn on notifications. Check free space. Session notes.</p>;
    `,
    "apps/web/src/styles.css": "p { white-space: pre-wrap; justify-content: space-between; }",
    "apps/web/dist/client/main.js": `const attrs={space:"svg"}; if(e.code==="Space") fetch("/api/bots/pm");`,
  });
  expect(checkBoundary(root, true)).toEqual([]);
});

for (const [file, source] of [
  ["apps/web/src/routes.tsx", `const title = <div>Cohub Space</div>`],
  ["apps/web/src/routes.tsx", `const label = "Session ID: "`],
  ["apps/web/src/routes.tsx", `const label = "Platform Mod"`],
  ["apps/web/src/routes.tsx", `const label = "Space / Session / Turn / Mod"`],
  ["packages/sdk/src/index.ts", `fetch("https://other.invalid/api/bots")`],
  ["apps/web/src/index.ts", `globalThis.fetch("/external")`],
  ["apps/web/src/index.ts", `new EventSource("/api/turns")`],
  ["apps/web/src/index.ts", `new WebSocket("wss://other.invalid/ws")`],
  ["packages/protocol/src/index.ts", `type Status = { worktreePath: string }`],
  ["apps/web/src/home.ts", "const path = `bots/${slug}/notes.md`"],
  ["apps/web/src/home.ts", `const path = "memory/entries.json"`],
  ["apps/web/public/raw.json", `{"file":"/workspace/notes.md"}`],
  ["apps/web/public/raw.json", `{"file":"/mods/team/README.md"}`],
  ["apps/web/dist/client/bots.js", `show("bots/pm/goals/check.md")`],
  ["apps/web/dist/client/remote.js", `fetch("https://other.invalid/api/bots")`],
  ["apps/web/dist/client/bots.js", `show("AGENTS.md")`],
  ["apps/web/dist/client/copy.js", `show("[cobo-handoff:pm] internal")`],
  ["apps/web/dist/client/copy.js", `show("bot tell pm")`],
  ["apps/web/dist/client/copy.js", `show("session.turn.finalized")`],
  ["server.ts", `const f = () => import("@neta-art/cohub")`],
  ["scripts/tasks.cts", `const f = 1; require("@neta-art/cohub/subpath")`],
  ["apps/web/src/view.tsx", `export {x} from "@cobo/server"`],
  ["packages/protocol/src/model.ts", `type T = import("@neta-art/cohub").User`],
  ["packages/sdk/src/index.mts", `const f = async () => import(\`@cobo/cli\`)`],
  ["packages/ui/src/index.tsx", `import X = require("../../server/src/index")`],
  ["apps/web/src/routes/home.tsx", `import "../../../../server.ts"`],
  ["apps/web/src/index.js", `require("@neta-art/" + "cohub")`],
  ["apps/web/src/index.ts", `const load = (name: string) => import(name)`],
  ["packages/shared/package.json", `{"dependencies":{"@neta-art/cohub":"*"}}`],
  ["packages/sdk/package.json", `{"dependencies":{"@cobo/cli":"workspace:*"}}`],
  ["packages/protocol/src/index.ts", `interface Snapshot { spaceId: string }`],
  ["packages/sdk/src/view.ts", `const key = 'session' + 'Id'`],
  ["packages/ui/src/view.tsx", `const x = <div>{item.turn_id}</div>`],
  ["apps/web/src/index.ts", `fetch("https://api.cohub.live/x")`],
  ["apps/web/public/raw.json", `{"file":".cohub/hooks/update.yml"}`],
  ["apps/web/public/index.html", `<a href="/.agents/bot.json">Open</a>`],
  ["apps/web/dist/client/chunks/lazy.js.map", `{"sources":["packages/cobo-cli/src/index.ts"]}`],
  ["apps/web/dist/client/worker.js", `const key = 'COHUB_EXECUTION_TOKEN';`],
]) {
  test(`rejects ${file}: ${source}`, async () => {
    const root = await fixture({ [file]: source });
    expect(checkBoundary(root).join("\n")).toContain(`${file}:`);
  });
}

test("resolves package import aliases before checking the browser path", async () => {
  const root = await fixture({
    "apps/web/src/home.ts": `import "#private"`,
    "apps/web/package.json": `{"imports":{"#private":"./adapter.ts"}}`,
    "packages/server/src/api.ts": `export {}`,
  });
  symlinkSync(join(root, "packages/server/src/api.ts"), join(root, "apps/web/adapter.ts"));
  expect(checkBoundary(root).join("\n")).toContain("import outside browser source: #private");
});

test("rejects a transitive browser dependency on the SDK", async () => {
  const root = await fixture({
    "bun.lock": JSON.stringify({
      workspaces: { "packages/ui": { dependencies: { helper: "1" } } },
      packages: {
        helper: ["helper@1", "", { dependencies: { "@neta-art/cohub": "1" } }],
        "@neta-art/cohub": ["@neta-art/cohub@1"],
      },
    }),
  });
  expect(checkBoundary(root)).toEqual(["bun.lock: packages/ui -> helper -> @neta-art/cohub@1"]);
});

test("build verification requires JavaScript and inspects bundled dependencies", async () => {
  const root = await fixture({ "external.ts": `console.log("space" + "Id");` });
  expect(checkBoundary(root, true)).toContain(
    "apps/web/dist/client: no built browser scripts to verify",
  );
  const build = await Bun.build({
    entrypoints: [join(root, "external.ts")],
    outdir: join(root, "apps/web/dist/client/assets"),
    target: "browser",
    minify: true,
  });
  expect(build.success).toBe(true);
  expect(checkBoundary(root, true)).toEqual([
    "apps/web/dist/client/assets/external.js: private browser reference: spaceId",
  ]);
});
