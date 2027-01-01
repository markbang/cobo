import { expect, test } from "bun:test";
import { ArtifactRef } from "./index";

test("artifact size is optional and limited to whole bytes through 128 MiB", () => {
  const ref = { id: "build", name: "demo.zip", mime: "application/zip" };
  const max = 128 * 1024 * 1024;
  expect(ArtifactRef.parse(ref)).toStrictEqual(ref);
  for (const size of [0, 1, max])
    expect(ArtifactRef.parse({ ...ref, size })).toStrictEqual({ ...ref, size });
  for (const size of [null, -1, 0.5, max + 1, "1"])
    expect(ArtifactRef.safeParse({ ...ref, size }).success).toBeFalse();
});
