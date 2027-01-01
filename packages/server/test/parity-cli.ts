import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { cpSync, lstatSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type Denial = 400 | 403;

const delta = "cobo-context-delta-v1";

export function sandbox(workspace: string, origin: string, legacyMod = false) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const home = mkdtempSync(join(dirname(workspace), "sandbox-"));
  const mod = join(home, "mod");
  const bin = join(home, ".local/bin");
  const env = { HOME: home, PATH: `${bin}:${process.env.PATH}` };
  cpSync(join(import.meta.dir, "../../cobo-cli/platform-mod"), mod, { recursive: true });
  const guide = join(mod, "AGENTS.md");
  assert.ok(lstatSync(guide).isFile() && readFileSync(guide, "utf8").includes(delta));
  if (legacyMod) writeFileSync(guide, readFileSync(guide, "utf8").replace(delta, ""));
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
          assert.ok(command.includes(`command -p grep -Fq ${marker} /mods/cobo/${file}`));
          assert.ok(readFileSync(join(mod, file), "utf8").includes(marker));
        }
      }
      assert.ok(command.startsWith("{ test ! -e /mods/cobo/bin/cobo && "));
      assert.ok(command.includes("/bin/bash /mods/cobo/.cohub/setup.sh && "));
      assert.match(command, /command -v cobo/);
      const options = { cwd: workspace, env, encoding: "utf8" } as const;
      execFileSync("/bin/bash", [join(mod, ".cohub/setup.sh")], options);
      const system = join(workspace, ".agents/SYSTEM.md");
      assert.ok(lstatSync(dirname(system)).isDirectory());
      assert.ok(lstatSync(system).isFile());
      assert.deepEqual(readFileSync(system), readFileSync(join(mod, ".agents/SYSTEM.md")));
      const resolved = execFileSync("/bin/bash", ["-c", "command -v cobo"], options).trim();
      assert.equal(resolved, join(bin, "cobo"));
      assert.match(execFileSync(resolved, ["--help"], options), /cobo say/);
      const detect = `if test ! -L /mods/cobo/AGENTS.md && command -p grep -Fq ${delta} /mods/cobo/AGENTS.md; then echo ${delta}; else test "$?" -eq 1; fi 2>/dev/null`;
      assert.ok(command.endsWith(`cobo --help; } >/dev/null 2>&1 && ${detect}`));
      const check = detect.replaceAll("/mods/cobo/AGENTS.md", '"$1"');
      const output = execFileSync(
        "/bin/bash",
        ["-c", `{ ${check}; } 2>&1`, "probe", guide],
        options,
      );
      assert.equal(output, legacyMod ? "" : `${delta}\n`);
      return {
        ok: true,
        output,
        exitCode: 0,
        termination: { reason: "exited", exitCode: 0 },
        truncated: false,
        outputTruncated: false,
      };
    },
    async run(token: string, args: string[], denied?: Denial) {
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
        assert.ok(!stderr.includes(token) && !stderr.includes(args[1]));
        const { error } = JSON.parse(stderr);
        assert.equal(error, `callback_http_${denied}`);
        return;
      }
      assert.equal(code, 0, `cobo ${args[0]}: ${stderr}`);
      return JSON.parse(stdout);
    },
  };
}
