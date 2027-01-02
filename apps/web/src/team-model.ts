import type {
  BotHandoff,
  BotProfile,
  CreateBot,
  UpdateBot,
  WorkbenchSnapshot,
} from "@cobo/protocol";
import { agentState, streamStates, translator, type Locale } from "./model";

export type Member = Pick<
  BotProfile,
  | "slug"
  | "name"
  | "avatar"
  | "appearance"
  | "role"
  | "starters"
  | "status"
  | "pendingCount"
  | "isPrimary"
> & { active: boolean };

export function teamMembers(snapshot: WorkbenchSnapshot): Member[] {
  const { bots, thread, decisions, viewer } = snapshot;
  if (!bots?.length) {
    const pendingCount = decisions.filter((card) => card.status === "pending").length;
    const state = agentState(thread, !!pendingCount);
    return [
      {
        slug: "cos",
        name: "CoS",
        avatar: "cos",
        isPrimary: true,
        starters: [],
        role: translator(viewer.preferences.locale)("幕僚长", "Chief of Staff"),
        pendingCount,
        status: state === "complete" ? "done" : state === "failed" ? "error" : state,
        active: !!thread.length,
      },
    ];
  }
  const active = new Set(thread.map((item) => item.botId ?? "cos"));
  const streams = streamStates(thread);
  for (const job of snapshot.handoffs ?? []) {
    active.add(job.fromBotId);
    active.add(job.toBotId);
  }
  return bots.map(
    ({ slug, name, role, avatar, appearance, starters, pendingCount, isPrimary, status }) => {
      // Deltas update message parts without refreshing the roster.
      return {
        slug,
        name,
        role,
        avatar,
        ...(appearance && { appearance }),
        starters,
        pendingCount,
        isPrimary,
        active: active.has(slug),
        status: status === "working" ? status : (streams.get(slug) ?? status),
      };
    },
  );
}

export function statusAvatar(
  { appearance, status }: Pick<Member, "appearance" | "status">,
  size: number,
) {
  if (size < 40) return;
  return appearance?.[status === "done" ? "idle" : status];
}

export function profileChanges(original: CreateBot, values: CreateBot): UpdateBot {
  const patch: UpdateBot = {};
  for (const key of ["name", "role", "instructions", "antiJobs"] as const) {
    if (values[key] !== original[key]) patch[key] = values[key];
  }
  if (values.avatar !== original.avatar) patch.avatar = values.avatar;
  return patch;
}

export function statusLabel(bot: Member, locale: Locale) {
  const t = translator(locale);
  return {
    thinking: t("思考中", "Thinking"),
    working: t("处理中", "Working"),
    waiting: t("等你拍板", "Waiting for you"),
    done: bot.active ? t("已完成", "Done") : t("随时待命", "Ready"),
    error: t("未完成", "Interrupted"),
  }[bot.status];
}

export function isResetBlocked({ thread, resetBlocked }: WorkbenchSnapshot, slug: string) {
  if (resetBlocked?.includes(slug)) return true;
  return thread.some(
    (item) => (item.botId ?? "cos") === slug && item.role === "user" && item.status === "streaming",
  );
}

export function timeline({ thread, handoffs }: WorkbenchSnapshot, slug: string) {
  const messages = thread.filter((item) => (item.botId ?? "cos") === slug);
  const jobs = handoffs?.filter((item) => item.fromBotId === slug || item.toBotId === slug);
  return jobs?.length ? [...messages, ...jobs].sort((a, b) => a.createdAt - b.createdAt) : messages;
}

export function reportedFiles({ thread, artifacts }: WorkbenchSnapshot, job: BotHandoff) {
  return job.artifactIds.flatMap((id) => {
    const file = artifacts.find((item) => item.id === id);
    if (!file || (file.botId ?? "cos") !== job.toBotId) return [];
    for (const message of thread) {
      if (
        (message.botId ?? "cos") !== job.toBotId ||
        message.role !== "assistant" ||
        message.status !== "complete"
      )
        continue;
      for (const part of message.parts) {
        if (
          part.type === "interaction" &&
          part.spec.component.kind === "artifact" &&
          part.spec.component.artifactId === id
        )
          return [{ file, messageId: message.id, blockId: part.blockId }];
      }
    }
    return [];
  });
}
