import { createHash } from "node:crypto";
import { z } from "zod";
import type { SpaceFiles } from "../cohub";
import { updateSpaceJson } from "../space-fs";
import { generateHooks } from "./hooks";

const logPath = ".cohub/cobo/hook-probe.json";
const challenge = z.strictObject({ version: z.literal(1), nonce: z.uuidv4() });
const evidence = challenge.extend({
  eventId: z.string().trim().min(1).max(128),
  hookPath: z.literal(".cohub/hooks/10-fs-sync.yml"),
  origin: z.string(),
  checkedAt: z.int().positive(),
  digests: z.strictObject({
    "00-turn-settled.yml": z.string(),
    "10-fs-sync.yml": z.string(),
  }),
});

export async function verifyHookDelivery(files: SpaceFiles, origin: string, timeoutMs = 15_000) {
  const hooks = generateHooks(origin);
  const nonce = crypto.randomUUID();
  const result = await updateSpaceJson(files, "goals/cobo-probe.json", challenge.parse, () => ({
    version: 1 as const,
    nonce,
  }));
  if (result.status !== "written") throw new Error("Hook challenge write failed");

  const controller = new AbortController();
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    deadline.reject(new Error("Cobo hook delivery timed out"));
    controller.abort();
  }, timeoutMs);
  try {
    for (;;) {
      const file = await Promise.race([files.read(logPath, controller.signal), deadline.promise]);
      if (file) {
        const record = JSON.parse(file.content);
        if (record?.nonce === nonce) {
          const proof = evidence.parse(record);
          if (proof.origin !== origin) throw new Error("Cobo hook origin mismatch");
          for (const [name, digest] of Object.entries(proof.digests)) {
            const expected = hooks.get(`.cohub/hooks/${name}`)!;
            if (digest !== createHash("sha256").update(expected).digest("hex"))
              throw new Error("Cobo hook digest mismatch");
          }
          return;
        }
      }
      await Promise.race([Bun.sleep(250), deadline.promise]);
    }
  } finally {
    clearTimeout(timer);
  }
}
