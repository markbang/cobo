import { createHash } from "node:crypto";
import { isWorkPath, WorkCard, workLabel, workSlug } from "@cobo/protocol";
import type { WorkView } from "../work-view";
import type { WorkInput } from "./types";

// The offline profile has one workspace. Serve only built-in text, never the target path or port.
const works = new Map<string, { slug: string; card: WorkCard; hideHeader: boolean }>();
export const morningWalk = `河边的面包店刚开门，街灯还没熄。
一只白鹭站在桥下，等水面安静下来。
等我走到对岸，太阳已经照进了它的倒影。

The riverside bakery opens before the streetlights go out.
Under the bridge, an egret waits for the water to settle.
By the time I cross, sunlight has filled its reflection.`;

function workIdFor(slug: string) {
  const hash = createHash("sha256").update(`offline-work:${slug}`).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function fakePublish(input: WorkInput): WorkCard {
  const slug = workSlug.parse(input.slug);
  const workId = workIdFor(slug);
  const previous = works.get(workId);
  const subtitle = input.subtitle && workLabel(input.subtitle, 240);
  const card = WorkCard.parse({
    kind: "work",
    workId,
    title: workLabel(input.title, 120),
    ...(subtitle && { subtitle }),
    workType: "text",
    visibility: input.visibility ?? previous?.card.visibility ?? "space",
  });
  works.set(workId, {
    slug,
    card,
    hideHeader: input.hideHeader ?? previous?.hideHeader ?? false,
  });
  return { ...card };
}

function lookup(path: string) {
  if (!isWorkPath(path)) return;
  const [, , ownerOrId, workspace, slug] = path.split("/");
  if (!slug) return works.get(ownerOrId);
  if (ownerOrId !== "alex" || (workspace !== "studio" && workspace !== "sketchbook")) return;
  return works.get(workIdFor(slug));
}

export function fakeCanonical(path: string): string | undefined {
  const work = lookup(path);
  return work && `/w/alex/studio/${work.slug}`;
}

export function fakeResolve(path: string, signedIn: boolean): WorkView {
  const work = lookup(path);
  if (!work) return { status: 404 };
  if (!signedIn && work.card.visibility === "space") return { status: 401 };
  return {
    status: 200,
    title: work.card.title,
    hideHeader: work.hideHeader,
    body: { kind: "text", text: morningWalk, markdown: false },
  };
}
