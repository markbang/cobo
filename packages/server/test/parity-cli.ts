import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ContentReason } from "../src/errors";

export type Denial = boolean | { reason: ContentReason; value: string };

export function sandbox(workspace: string, origin: string) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const home = mkdtempSync(join(dirname(workspace), "sandbox-"));
  const mod = join(home, "mod");
  const bin = join(home, ".local/bin");
  const env = { HOME: home, PATH: `${bin}:${process.env.PATH}` };
  cpSync(join(import.meta.dir, "../../cobo-cli/platform-mod"), mod, { recursive: true });
  const path = join(mod, "tools/origin.ts");
  const prod = "https://s-f18fb135-66ec-4e45-bb02-f7490b4dc65c-3000.cohub.live";
  const source = readFileSync(path, "utf8");
  assert.equal(source.trim(), `export const origin = "${prod}";`);
  writeFileSync(path, source.replace(prod, origin));

  const key = randomBytes(32);
  const issued = new Map<string, string[]>();
  function issue(actorUserId: string, spaceId: string, sessionId: string, turnId: string) {
    const iat = Math.floor(Date.now() / 1000);
    const grant = {
      actorUserId,
      spaceId,
      sessionId,
      turnId,
      source: "public_api",
      iat,
      exp: iat + 120,
      scopes: [],
    };
    const body = [{ typ: "JWT", alg: "HS256" }, grant]
      .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
      .join(".");
    const token = body + "." + createHmac("sha256", key).update(body).digest("base64url");
    const requests: string[] = [];
    issued.set(`Bearer ${token}`, requests);
    return { token, requests };
  }

  return {
    issued,
    issue,
    probe(command: string) {
      // Do not execute arbitrary command strings from the upstream transport.
      for (const version of ["v2", "v3"]) {
        for (const file of [
          "AGENTS.md",
          ".cohub/APPEND_SYSTEM.md",
          ".agents/skills/cobo-delivery/SKILL.md",
        ]) {
          const marker = `cobo-delivery-${version}`;
          assert.ok(command.includes(`${marker} /mods/cobo/${file}`));
          assert.ok(readFileSync(join(mod, file), "utf8").includes(marker));
        }
      }
      assert.match(command, /\/bin\/bash \/mods\/cobo\/\.cohub\/setup\.sh/);
      assert.match(command, /command -v cobo/);
      assert.match(command, /cobo --help/);
      const options = { cwd: workspace, env, encoding: "utf8" } as const;
      execFileSync("/bin/bash", [join(mod, ".cohub/setup.sh")], options);
      const resolved = execFileSync("/bin/bash", ["-c", "command -v cobo"], options).trim();
      assert.equal(resolved, join(bin, "cobo"));
      assert.match(execFileSync(resolved, ["--help"], options), /cobo say/);
    },
    async run(token: string, args: string[], denied: Denial = false) {
      const child = Bun.spawn([join(bin, "cobo"), ...args], {
        cwd: workspace,
        env: { ...env, COHUB_EXECUTION_TOKEN: token },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (denied) {
        assert.notEqual(code, 0);
        assert.equal(stdout, "");
        const { error } = JSON.parse(stderr);
        if (denied === true) assert.match(error, /callback_http_403/);
        else {
          assert.ok(!stderr.includes(denied.value) && !stderr.includes(token));
          assert.match(
            error,
            new RegExp(`^callback_http_400: ${denied.reason}: (Remove|Rewrite) .+`),
          );
        }
        return;
      }
      assert.equal(code, 0, `cobo ${args[0]}: ${stderr}`);
      return JSON.parse(stdout);
    },
  };
}
