import { BotId, SaveMemory, WorkbenchSnapshot } from "@cobo/protocol";
import { HttpError } from "@neta-art/cohub";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";
import type { SpaceFiles } from "../cohub";
import { updateSpaceJson, updateSpaceText, type TextEdit, type Update } from "./mvcc";

export { updateSpaceJson, updateSpaceText, type TextEdit, type Update } from "./mvcc";

export type DomainError = {
  kind: "invalid_path" | "invalid_data" | "conflict" | "denied" | "unavailable";
};
type Outcome<T> = Promise<Result<T, DomainError>>;

class InvalidPath extends Error {}

async function safely<T>(operation: () => Promise<T>): Outcome<T> {
  try {
    return ok(await operation());
  } catch (error) {
    if (error instanceof InvalidPath) return err({ kind: "invalid_path" });
    if (error instanceof SyntaxError || error instanceof z.ZodError)
      return err({ kind: "invalid_data" });
    if (error instanceof HttpError && (error.status === 401 || error.status === 403))
      return err({ kind: "denied" });
    return err({ kind: "unavailable" });
  }
}

async function mutate<T>(operation: () => Promise<Update<T>>): Outcome<T | null> {
  const result = await safely(operation);
  if (result.isErr()) return err(result.error);
  return result.value.status === "conflict" ? err({ kind: "conflict" }) : ok(result.value.value);
}

const entries = z
  .array(WorkbenchSnapshot.shape.memory.element.omit({ botId: true }))
  .refine((items) => new Set(items.map((item) => item.id)).size === items.length);
export type MemoryEntry = z.infer<typeof entries>[number];

export function memoryPath(botId?: BotId) {
  if (botId === undefined) return "memory/entries.json";
  if (!BotId.safeParse(botId).success) throw new InvalidPath("Invalid Bot ID");
  return `bots/${botId}/memory/entries.json`;
}

export function parseMemory(content: string): MemoryEntry[] {
  return entries.parse(JSON.parse(content));
}

export function readMemory(files: SpaceFiles, botId?: BotId): Outcome<MemoryEntry[]> {
  return safely(async () => {
    const file = await files.read(memoryPath(botId));
    return file ? parseMemory(file.content) : [];
  });
}

export async function updateMemory(
  files: SpaceFiles,
  edit: (current: MemoryEntry[]) => MemoryEntry[],
  botId?: BotId,
): Outcome<MemoryEntry[]> {
  const result = await mutate(() =>
    updateSpaceJson(files, memoryPath(botId), entries.parse, (current) => {
      const previous = new Map(current?.map(({ id, text }) => [id, text]));
      const next = edit(current ?? []);
      for (const { id, text } of next) {
        if (previous.get(id) !== text) SaveMemory.shape.text.parse(text);
      }
      return next;
    }),
  );
  return result.map((value) => value ?? []);
}

function safePath(path: string, root: "goals" | "deliverables", botId?: BotId) {
  if (botId !== undefined) {
    if (!BotId.safeParse(botId).success) return false;
    const scope = `bots/${botId}/`;
    if (path.startsWith(scope)) path = path.slice(scope.length);
    else if (botId !== "cos") return false;
  }
  const [first, ...parts] = path.split("/");
  return (
    first === root &&
    parts.length > 0 &&
    parts.every(
      (part) =>
        part.length > 0 &&
        part.trim() === part &&
        !part.startsWith(".") &&
        !part.endsWith(".flock") &&
        !/[\\%\p{Cc}]/u.test(part),
    )
  );
}

export function isDeliverablePath(path: string, botId?: BotId) {
  return safePath(path, "deliverables", botId);
}

export async function updateGoal(
  files: SpaceFiles,
  path: string,
  edit: TextEdit,
  botId?: BotId,
): Outcome<string | null> {
  if (!safePath(path, "goals", botId) || !path.endsWith(".md"))
    return err({ kind: "invalid_path" });
  return mutate(() => updateSpaceText(files, path, edit));
}

export async function updateDeliverable(
  files: SpaceFiles,
  path: string,
  edit: TextEdit,
  botId?: BotId,
): Outcome<string | null> {
  if (!isDeliverablePath(path, botId)) return err({ kind: "invalid_path" });
  return mutate(() => updateSpaceText(files, path, edit));
}

export async function updateHook(
  files: SpaceFiles,
  path: string,
  content: string,
): Outcome<string | null> {
  if (
    !/^\.cohub\/hooks\/(00-turn-settled|10-fs-sync|trigger-[A-Za-z0-9_-]{1,128})\.yml$/.test(path)
  ) {
    return err({ kind: "invalid_path" });
  }
  return mutate(() => updateSpaceText(files, path, () => content));
}
