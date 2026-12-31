import { HttpError } from "@neta-art/cohub";
import type { SpaceFiles, SpaceText } from "../cohub";

export type Update<T> =
  | { status: "written"; value: T }
  | { status: "unchanged"; value: T | null }
  | { status: "conflict" };

export type TextEdit = (current: SpaceText | null) => string | null;

export async function updateSpaceText(
  files: SpaceFiles,
  path: string,
  edit: TextEdit,
): Promise<Update<string>> {
  for (let retries = 0; ; retries++) {
    const current = await files.read(path);
    const next = edit(current);
    if (next === null || next === current?.content) {
      return { status: "unchanged", value: current?.content ?? null };
    }
    try {
      await files.write({
        path,
        content: next,
        encoding: "utf-8",
        ...(current && { expected: { mtimeMs: current.mtimeMs, size: current.size } }),
      });
      return { status: "written", value: next };
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 409)) throw error;
      if (retries === 5) return { status: "conflict" };
    }
  }
}

export async function updateSpaceJson<T>(
  files: SpaceFiles,
  path: string,
  decode: (value: unknown) => T,
  edit: (current: T | null) => T | null,
): Promise<Update<T>> {
  const parse = (text: string) => decode(JSON.parse(text));
  const result = await updateSpaceText(files, path, (current) => {
    const next = edit(current ? parse(current.content) : null);
    return next === null ? null : `${JSON.stringify(decode(next), null, 2)}\n`;
  });
  if (result.status === "conflict") return result;
  if (result.value === null) return { status: "unchanged", value: null };
  return { status: result.status, value: parse(result.value) };
}
