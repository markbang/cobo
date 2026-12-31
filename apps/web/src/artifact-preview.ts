import type { Preferences } from "@cobo/protocol";

export type Preview =
  | { kind: "image"; blob: Blob }
  | { kind: "markdown" | "code" | "html"; text: string };

export async function readPreview(
  response: Response,
  signal: AbortSignal,
  preferences: Pick<Preferences, "locale" | "theme">,
): Promise<Preview> {
  const kind = response.headers.get("X-Cobo-Preview");
  const type = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (kind === "image" && type && /^image\/(png|jpeg|gif|webp)$/.test(type))
    return { kind, blob: await response.blob() };
  if (type === "text/plain") {
    if (kind === "markdown" || kind === "code") return { kind, text: await response.text() };
    if (kind === "html") {
      const [text, { htmlPreview }] = await Promise.all([
        response.text(),
        import("./artifact-html"),
      ]);
      signal.throwIfAborted();
      return { kind, text: htmlPreview(text, preferences) };
    }
  }
  await response.body?.cancel();
  throw new Error("Unsupported preview format");
}
