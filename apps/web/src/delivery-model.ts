import type { WorkbenchSnapshot, WorkCard } from "@cobo/protocol";

type Origin = { messageId: string; blockId: string; createdAt: number };

export function deliveries(
  { thread, artifacts }: Pick<WorkbenchSnapshot, "thread" | "artifacts">,
  owner?: string,
) {
  const files = artifacts.filter((file) => !owner || (file.botId ?? "cos") === owner);
  const owners = new Map(files.map((file) => [file.id, file.botId ?? "cos"]));
  const origins = new Map<string, Origin>();
  const works: { work: WorkCard; botId: string; origin: Origin }[] = [];
  for (const message of thread) {
    const botId = message.botId ?? "cos";
    if (message.role !== "assistant" || message.status !== "complete" || (owner && botId !== owner))
      continue;
    for (const part of message.parts) {
      if (part.type !== "interaction") continue;
      const { component } = part.spec;
      const origin = { messageId: message.id, blockId: part.blockId, createdAt: message.createdAt };
      if (component.kind === "work") {
        works.push({ work: component, botId, origin });
      } else if (component.kind === "artifact") {
        const { artifactId } = component;
        if (owners.get(artifactId) === botId && !origins.has(artifactId))
          origins.set(artifactId, origin);
      }
    }
  }
  return [
    ...works,
    ...files.map((file) => ({ file, botId: file.botId, origin: origins.get(file.id) })),
  ].sort((a, b) => (b.origin?.createdAt ?? 0) - (a.origin?.createdAt ?? 0));
}
