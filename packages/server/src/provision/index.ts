import { HttpError } from "@neta-art/cohub";
import { eq } from "drizzle-orm";
import type { AssistantSpace, CohubAdapter, CronJob, CronSpec } from "../cohub";
import { assistants, loops, type CoboDatabase } from "../db";
import { fail, unwrap } from "../errors";
import { notify } from "../feed";
import { parseMemory, updateMemory, updateSpaceText } from "../space-fs";
import { verifyHookDelivery } from "./delivery";
import { installHooks, trustedOrigin } from "./hooks";

export { generateHooks, installHooks, type HookTrigger } from "./hooks";

export type AssistantBinding = {
  spaceId: string;
  mainSessionId?: string | null;
  memorySessionId?: string | null;
};
export type ProvisionOptions = {
  origin: string;
  modSpaceId?: string;
  binding?: AssistantBinding;
  schedules?: Omit<CronJob, "sessionId">[];
  saveBinding?: (binding: AssistantBinding) => void | Promise<void>;
};

export async function ensureCoboModMounted(space: AssistantSpace, modSpaceId: string) {
  if (!modSpaceId.trim()) throw new Error("COBO_PLATFORM_MOD_SPACE_ID is required");
  const readMount = async () => {
    const mounts = (await space.listMods()).filter((mount) => mount.mountSlug === "cobo");
    if (mounts.length > 1) throw new Error("Ambiguous Cobo mount");
    return mounts[0];
  };
  const current = await readMount();
  if (current?.enabled && current.modSpaceId === modSpaceId) return;
  if (current) await space.removeMod(current.id);
  try {
    await space.mountMod(modSpaceId);
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 409)) throw error;
  }
  const verified = await readMount();
  if (!verified?.enabled || verified.modSpaceId !== modSpaceId)
    throw new Error("Cobo mount verification failed");
}

const instructions = `You are Cobo, one personal assistant. Reply in the user's language.
Keep internal workspace details private. Use memory/entries.json for durable preferences,
goals/ for ongoing tasks, and deliverables/ for finished work. Follow the Cobo CLI instructions
for controlled writes and callbacks. Never expose credentials or claim unverified results.
Before asking for choices or delivering files, read /mods/cobo/.agents/skills/cobo-delivery/SKILL.md.
Use one localized v1 interaction-json block with Markdown fallback per question, not a second CLI
registration. Only register finished files via the artifact command; never invent an artifactId.
`;

export async function provisionAssistant(adapter: CohubAdapter, options: ProvisionOptions) {
  const origin = trustedOrigin(options.origin);
  const modSpaceId =
    options.modSpaceId?.trim() || (adapter.kind === "fake" ? "local-cobo" : undefined);
  if (!modSpaceId) throw new Error("COBO_PLATFORM_MOD_SPACE_ID is required");
  const { binding, saveBinding } = options;
  const space = binding
    ? await adapter.getSpace(binding.spaceId)
    : await adapter.createSpace({ origin, modSpaceId });
  const spaceId = space.id;
  if (!binding) await saveBinding?.({ spaceId });
  await ensureCoboModMounted(space, modSpaceId);
  await space.setup();
  const mainSessionId = binding?.mainSessionId || (await space.createSession("main"));
  if (binding?.mainSessionId) await space.checkSession(mainSessionId);
  else await saveBinding?.({ ...binding, spaceId, mainSessionId });
  const memorySessionId = binding?.memorySessionId || (await space.createSession("memory"));
  if (mainSessionId === memorySessionId) throw new Error("Assistant sessions must be distinct");
  if (binding?.memorySessionId) await space.checkSession(memorySessionId);
  else await saveBinding?.({ spaceId, mainSessionId, memorySessionId });
  for (const [path, content] of [
    ["AGENTS.md", instructions],
    ["memory/entries.json", "[]\n"],
  ]) {
    const seeded = await updateSpaceText(space.files, path, (current) =>
      current ? null : content,
    );
    if (seeded.status === "conflict") throw new Error("Workspace initialization conflict");
    const file = await space.files.read(path);
    if (!file) throw new Error("Workspace initialization readback failed");
    if (path === "memory/entries.json") parseMemory(file.content);
  }
  await installHooks(space, origin);
  await verifyHookDelivery(space.files, origin);
  const jobs = await space.listCronJobs();
  for (const schedule of options.schedules ?? []) {
    checkCron(jobs, schedule.id, { ...schedule, sessionId: mainSessionId }, schedule.enabled);
  }
  return { space, spaceId, mainSessionId, memorySessionId };
}

function checkCron(jobs: CronJob[], id: string, spec: Omit<CronSpec, "text">, enabled: boolean) {
  const job = jobs.find((job) => job.id === id);
  if (
    !job ||
    job.enabled !== enabled ||
    job.sessionId !== spec.sessionId ||
    job.cronExpression !== spec.cronExpression ||
    job.timezone !== spec.timezone
  ) {
    throw new Error("Cron verification failed");
  }
  return job;
}

export async function verifyCron(
  space: AssistantSpace,
  id: string,
  spec: Omit<CronSpec, "text">,
  enabled = true,
) {
  return checkCron(await space.listCronJobs(), id, spec, enabled);
}

export async function createVerifiedCron(
  space: AssistantSpace,
  spec: CronSpec,
  saveId?: (id: string) => void | Promise<void>,
) {
  const id = await space.createCronJob(spec);
  await saveId?.(id);
  return verifyCron(space, id, spec);
}

export const SETUP_VERSION = 3;

function expectedSchedules(db: CoboDatabase, userId: string) {
  const schedules: Omit<CronJob, "sessionId">[] = [];
  for (const loop of db.select().from(loops).where(eq(loops.userId, userId)).all()) {
    const { cohubCronJobId: id, triggerJson: trigger, scheduleCron, timezone, enabled } = loop;
    if (trigger.kind !== "schedule") continue;
    if (!id || scheduleCron !== trigger.cron || timezone !== trigger.timezone)
      throw new Error("Invalid cron binding");
    schedules.push({ id, cronExpression: scheduleCron, timezone, enabled });
  }
  return schedules;
}

type SetupOptions = Pick<ProvisionOptions, "origin" | "modSpaceId"> & { execution: boolean };
const installing = new Map<string, Promise<unknown>>();

export async function provisionAssistantSpace(
  db: CoboDatabase,
  userId: string,
  adapter: CohubAdapter,
  options: SetupOptions,
) {
  // Wait for the checkpoint, never reuse a space handle carrying another caller's credentials.
  const pending = installing.get(userId);
  if (pending && !options.execution) await pending;
  const owner = eq(assistants.userId, userId);
  const row = db.select().from(assistants).where(owner).get();
  if (row && (row.spaceState === "migrating" || row.setupVersion > SETUP_VERSION)) fail("conflict");
  if (
    row?.spaceState === "ready" &&
    row.setupVersion === SETUP_VERSION &&
    row.cohubSpaceId &&
    row.mainSessionId &&
    row.memorySessionId &&
    row.mainSessionId !== row.memorySessionId
  ) {
    return {
      space: await adapter.getSpace(row.cohubSpaceId),
      mainSessionId: row.mainSessionId,
      memorySessionId: row.memorySessionId,
    };
  }
  if (options.execution) fail("unavailable");
  const setup = configure(db, userId, adapter, options, row);
  installing.set(userId, setup);
  try {
    return await setup;
  } finally {
    installing.delete(userId);
  }
}

async function configure(
  db: CoboDatabase,
  userId: string,
  adapter: CohubAdapter,
  options: SetupOptions,
  row: typeof assistants.$inferSelect | undefined,
) {
  const owner = eq(assistants.userId, userId);
  db.insert(assistants)
    .values({ userId })
    .onConflictDoUpdate({
      target: assistants.userId,
      set: { spaceState: "provisioning", updatedAt: Date.now() },
    })
    .run();
  const result = await provisionAssistant(adapter, {
    origin: options.origin,
    modSpaceId: options.modSpaceId,
    schedules: expectedSchedules(db, userId),
    binding: row?.cohubSpaceId
      ? {
          spaceId: row.cohubSpaceId,
          mainSessionId: row.mainSessionId,
          memorySessionId: row.memorySessionId,
        }
      : undefined,
    saveBinding: ({ spaceId, mainSessionId, memorySessionId }) => {
      db.update(assistants)
        .set({ cohubSpaceId: spaceId, mainSessionId, memorySessionId, updatedAt: Date.now() })
        .where(owner)
        .run();
    },
  });
  if (adapter.kind === "fake" && !row?.setupVersion) {
    unwrap(
      await updateMemory(result.space.files, (current) =>
        current.length
          ? current
          : [{ id: "brief", text: "晨报先看日程，再看待办。", updatedAt: Date.now() }],
      ),
    );
    notify(db, { userId, eventId: "welcome", title: "晨报偏好已保存", delivery: "silent" });
  }
  db.update(assistants)
    .set({ spaceState: "ready", setupVersion: SETUP_VERSION, updatedAt: Date.now() })
    .where(owner)
    .run();
  return result;
}
