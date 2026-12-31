import { BotId } from "@cobo/protocol";
import { parse } from "./errors";

type Source = "memory" | "deliverables";
type ChangePath = `${Source}/**` | `bots/${string}/${Source}/**`;

export function changePaths(botId: string, source: Source): ChangePath[] {
  const scoped = `bots/${parse(BotId, botId)}/${source}/**` as const;
  return source === "memory" || botId === "cos" ? [`${source}/**`, scoped] : [scoped];
}

export function matchingPaths(botId: string, source: Source, paths: string[]) {
  const roots = changePaths(botId, source).map((glob) => glob.slice(0, -2));
  return paths.filter((path) => roots.some((root) => path.startsWith(root)));
}
