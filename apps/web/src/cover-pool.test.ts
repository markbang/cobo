import { expect, test } from "bun:test";
import { CoverPool } from "./cover-pool";

test("chat and deliverables retain independent hosts up to twelve covers across repeated visits", () => {
  const pool = new CoverPool();
  const changes: string[] = [];
  const hosts = Array.from({ length: 12 }, (_, i) => (state: string) => {
    changes.push(`${i}:${state}`);
  });
  for (const host of hosts) {
    pool.show(host);
    pool.hide(host);
  }
  for (const host of hosts.toReversed()) {
    pool.show(host);
    pool.hide(host);
  }
  expect(changes).toEqual(hosts.map((_, i) => `${i}:loading`));
  pool.show(hosts[11]);
  pool.show((state) => changes.push(`new:${state}`));
  expect(changes.slice(12)).toEqual(["10:offscreen", "new:loading"]);
  pool.show(hosts[10]);
  expect(changes.slice(14)).toEqual(["9:offscreen", "10:loading"]);
});

test("visible covers wait for a slot without displacing each other or reviving stale hosts", () => {
  const pool = new CoverPool(1);
  const changes: string[] = [];
  const host = (id: string) => (state: string) => changes.push(`${id}:${state}`);
  const a = host("a");
  const b = host("b");
  const c = host("c");
  const d = host("d");
  pool.show(a);
  pool.show(b);
  pool.show(c);
  pool.hide(b);
  expect(changes).toEqual(["a:loading"]);
  pool.hide(a);
  expect(changes).toEqual(["a:loading", "a:offscreen", "c:loading"]);
  pool.show(b);
  pool.show(d);
  pool.release(b);
  pool.release(c);
  expect(changes.slice(3)).toEqual(["d:loading"]);
  pool.hide(d);
  pool.release(d);
  pool.show(b);
  expect(changes.slice(4)).toEqual(["b:loading"]);
});
