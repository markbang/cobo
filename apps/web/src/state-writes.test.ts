import type { Preferences, WorkbenchSnapshot } from "@cobo/protocol";
import { CoboError } from "@cobo/sdk";
import { expect, test } from "bun:test";
import { newer } from "./model";
import { optimistic, ViewerWrites, type Changes } from "./state-writes";

const initial: WorkbenchSnapshot = {
  cursor: 1,
  viewer: {
    id: "alice",
    displayName: "Alice",
    preferences: { locale: "en", theme: "system", notifications: true },
  },
  thread: [],
  decisions: [],
  notifications: [{ id: "n", delivery: "banner", title: "Ready", readAt: null, createdAt: 1 }],
  memory: [],
  loops: [
    {
      id: "l",
      enabled: true,
      title: "Review",
      trigger: { kind: "webhook" },
      lastTriggeredAt: null,
    },
  ],
  artifacts: [],
};

function session() {
  let confirmed = initial;
  let changes: Changes = new Map();
  const writes = new ViewerWrites(initial.viewer.id, (next) => {
    changes = next;
  });
  return {
    writes,
    accept(next: WorkbenchSnapshot) {
      confirmed = newer(confirmed, next);
    },
    view: () => optimistic(confirmed, changes),
    failed: (target: string) => changes.get(target) === "failed",
  };
}

test("rapid changes serialize only the same setting; stale failures never undo the latest choice", async () => {
  const { writes, view, failed, accept } = session();
  const first = Promise.withResolvers<void>();
  const calls: string[] = [];
  const theme = (value: Preferences["theme"]) =>
    writes.save("theme", { kind: "preference", patch: { theme: value } }, async () => {
      calls.push(value);
      if (value === "dark") await first.promise;
      else
        accept({
          ...initial,
          cursor: 2,
          viewer: {
            ...initial.viewer,
            preferences: { ...initial.viewer.preferences, theme: value },
          },
        });
    });
  const dark = theme("dark");
  expect(view().viewer.preferences.theme).toBe("dark");
  const intermediate = theme("system");
  const light = theme("light");
  const locale = writes.save(
    "locale",
    { kind: "preference", patch: { locale: "zh-CN" } },
    async () => {
      calls.push("locale");
      throw new Error("offline");
    },
  );
  expect(calls).toEqual(["dark", "locale"]);
  expect(view().viewer.preferences).toMatchObject({ theme: "light", locale: "zh-CN" });
  await locale;
  expect(failed("locale")).toBeTrue();
  expect(view().viewer.preferences).toMatchObject({ theme: "light", locale: "en" });
  first.reject(new Error("timeout"));
  await Promise.all([dark, intermediate, light]);
  expect(calls).toEqual(["dark", "locale", "light"]);
  expect(failed("theme")).toBeFalse();
  expect(view().viewer.preferences.theme).toBe("light");
});

test("pending reads hide banners across stream updates; failure restores only the latest confirmed state", async () => {
  const { writes, accept, view, failed } = session();
  const read = Promise.withResolvers<void>();
  const toggled = Promise.withResolvers<void>();
  const marking = writes.save(
    "read:n",
    { kind: "read", id: "n", createdAt: 1, readAt: 2 },
    () => read.promise,
  );
  const pausing = writes.save(
    "loop:l",
    { kind: "loop", id: "l", enabled: false },
    () => toggled.promise,
  );
  expect(view().notifications[0].readAt).toBe(2);
  expect(view().loops[0].enabled).toBeFalse();
  const streamed: WorkbenchSnapshot = {
    ...initial,
    cursor: 4,
    thread: [
      {
        id: "m",
        createdAt: 3,
        role: "user",
        status: "complete",
        parts: [{ type: "markdown", text: "hello" }],
      },
    ],
    loops: [{ ...initial.loops[0], lastTriggeredAt: 3 }],
  };
  accept(streamed);
  accept({ ...initial, cursor: 3 });
  expect(view().thread).toBe(streamed.thread);
  expect(view().notifications[0].readAt).toBe(2);
  expect(view().loops[0]).toMatchObject({ enabled: false, lastTriggeredAt: 3 });
  read.reject(new Error("offline"));
  await marking;
  expect(view().notifications[0].readAt).toBeNull();
  expect(failed("read:n")).toBeTrue();
  expect(view().loops[0].enabled).toBeFalse();
  toggled.reject(new Error("offline"));
  await pausing;
  expect(view()).toBe(streamed);
  expect(failed("loop:l")).toBeTrue();
});

test("closing a viewer cancels changes queued behind a loop run", async () => {
  const { writes, view } = session();
  const gate = Promise.withResolvers<void>();
  const running = writes.serial("loop:l", () => gate.promise);
  let sent = false;
  const queued = writes.save("loop:l", { kind: "loop", id: "l", enabled: false }, async () => {
    sent = true;
  });
  expect(view().loops[0].enabled).toBeFalse();
  expect(sent).toBeFalse();
  writes.close();
  gate.resolve();
  await Promise.all([running, queued]);
  expect(sent).toBeFalse();
});

test("a rejected session blocks the next request before the caller observes the error", async () => {
  const { writes } = session();
  const gate = Promise.withResolvers<void>();
  const running = writes.serial("loop:l", () => gate.promise);
  let sent = false;
  const queued = writes.save("loop:l", { kind: "loop", id: "l", enabled: false }, async () => {
    sent = true;
  });
  gate.reject(new CoboError("unauthorized", 401));
  await expect(running).rejects.toThrow("unauthorized");
  await queued;
  expect(sent).toBeFalse();
});
