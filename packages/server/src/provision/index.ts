import { HttpError } from "@neta-art/cohub";
import type { AssistantSpace, CohubAdapter, CronSpec } from "../cohub";
import { updateSpaceText } from "../space-fs";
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
  saveBinding?: (binding: AssistantBinding) => void | Promise<void>;
};

export async function ensureCoboModMounted(space: AssistantSpace, modSpaceId: string) {
  if (!modSpaceId.trim()) throw new Error("COBO_PLATFORM_MOD_SPACE_ID is required");
  const readMount = async () =>
    (await space.listMods()).find((mount) => mount.mountSlug === "cobo");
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
When requesting a decision, include a standalone block like this, localized to the user:
<interaction-json>{"version":1,"fallback":"Proceed? Yes or no.","component":{"kind":"decision","title":"Proceed?","options":[{"id":"yes","label":"Yes"},{"id":"no","label":"No"}]}}</interaction-json>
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
  }
  await installHooks(space, origin);
  return { space, spaceId, mainSessionId, memorySessionId };
}

export async function verifyCron(
  space: AssistantSpace,
  id: string,
  spec: Omit<CronSpec, "text">,
  enabled = true,
) {
  const job = (await space.listCronJobs()).find((job) => job.id === id);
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

export async function createVerifiedCron(
  space: AssistantSpace,
  spec: CronSpec,
  saveId?: (id: string) => void | Promise<void>,
) {
  const id = await space.createCronJob(spec);
  await saveId?.(id);
  return verifyCron(space, id, spec);
}
