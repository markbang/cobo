import { expect, test } from "bun:test";
import { parse } from "yaml";
import { generateHooks, type HookTrigger } from "./hooks";

const origin = "https://cobo.example";

test("file triggers accept exact scoped memory and deliverable globs alongside legacy paths", () => {
  const hooks = generateHooks(origin, [
    {
      id: "project",
      event: "space.fs.changed",
      paths: ["memory/**", "bots/qa-1/memory/**", "bots/qa-1/deliverables/**"],
    },
  ]);
  expect(parse(hooks.get(".cohub/hooks/trigger-project.yml")!)).toMatchObject({
    on: {
      event: "space.fs.changed",
      paths: ["memory/**", "bots/qa-1/memory/**", "bots/qa-1/deliverables/**"],
    },
    run: `COBO_ORIGIN='${origin}' /mods/cobo/bin/cobo hook fs-sync`,
  });
});

test("dynamic hooks cannot subscribe to arbitrary paths, reserved names or team-wide globs", () => {
  for (const path of [
    "bots/*/memory/**",
    "bots/pm/goals/**",
    "bots/pm/**",
    "bots/pm/memory/*",
    "bots/pm/memory/**/x",
    "bots/pm/../cos/deliverables/**",
    "bots/constructor/memory/**",
    "bots/PM/memory/**",
    "bots/pm/deliverables/**\n",
    ".cohub/**",
  ]) {
    const trigger = {
      id: "test",
      event: "space.fs.changed",
      paths: ["memory/**", path],
    } as HookTrigger;
    expect(() => generateHooks(origin, [trigger])).toThrow("Invalid trigger paths");
  }
});
