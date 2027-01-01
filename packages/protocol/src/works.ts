import { z } from "zod";

export const workId = z.uuid().lowercase();
const username = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const slug = /^[a-z0-9](?:[a-z0-9_-]{0,78}[a-z0-9])?$/;
export const workSlug = z.string().regex(slug);

export function workPath(id: string): string {
  return `/w/${workId.parse(id)}`;
}

export function isWorkPath(path: string): boolean {
  if (!path.startsWith("/w/")) return false;
  const parts = path.slice(3).split("/", 4);
  if (parts.length === 1) return workId.safeParse(parts[0]).success;
  const [owner, collection, work] = parts;
  return (
    parts.length === 3 &&
    owner.length <= 39 &&
    username.test(owner) &&
    slug.test(collection) &&
    slug.test(work)
  );
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function workLabel(text: string, limit: number): string {
  if (limit <= 0) return "";
  const line = text.replace(/[\s\p{Cc}]+/gu, " ").trim();
  if (line.length <= limit) return line;
  let count = 0;
  let last = 0;
  for (const { index } of graphemes.segment(line)) {
    if (count++ === limit) return `${line.slice(0, last).trimEnd()}…`;
    last = index;
  }
  return line;
}
