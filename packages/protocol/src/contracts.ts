import { z } from "zod";
import { workId, workLabel } from "./works";

export const ProductId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const Cursor = z.int().nonnegative();
const timestamp = z.int().nonnegative();
const marker = /<\/?interaction-json(?:\s|>)/i;
const cardText = (text: string) => !marker.test(text);
const title = z.string().trim().min(1).max(256);
const cardLabel = title.refine((value) => cardText(value) && !/[\r\n]/.test(value));
const uniqueIds = (items: { id: string }[]) =>
  new Set(items.map((item) => item.id)).size === items.length;
const options = z
  .array(z.strictObject({ id: ProductId, label: title }))
  .min(1)
  .max(12)
  .refine(uniqueIds);
const option = z.strictObject({ id: ProductId, label: cardLabel });
const choices = z.array(option).min(2).max(12).refine(uniqueIds);
const comparison = z.strictObject({
  kind: z.literal("comparison"),
  title: cardLabel,
  options: z
    .array(option.extend({ benefit: cardLabel, tradeoff: cardLabel }))
    .min(2)
    .max(6)
    .refine(uniqueIds),
});
const multi = z.strictObject({
  kind: z.literal("multi"),
  title: cardLabel,
  options: choices,
});
const optionIds = z
  .array(ProductId)
  .min(1)
  .max(12)
  .refine((ids) => new Set(ids).size === ids.length);
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const parameter = option
  .extend({ options: choices, optionId: ProductId })
  .refine((field) => field.options.some((item) => item.id === field.optionId));
const brief = z.strictObject({
  kind: z.literal("brief"),
  title: cardLabel,
  time,
  parameters: z.array(parameter).min(1).max(6).refine(uniqueIds),
});
const confirmation = z.strictObject({
  time,
  parameters: z
    .array(z.strictObject({ id: ProductId, optionId: ProductId }))
    .min(1)
    .max(6)
    .refine(uniqueIds),
});

const reservedBotIds = new Set([
  "constructor",
  "prototype",
  "system",
  "root",
  "admin",
  "internal",
  "api",
  "bots",
  "shared",
  "memory",
  "goals",
  "deliverables",
]);
export const BotId = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,30}[a-z0-9]$/)
  .refine((slug) => !reservedBotIds.has(slug));
export type BotId = z.infer<typeof BotId>;
export const BotAvatarPreset = z.enum(["cos", "pm", "mint", "plum", "coral", "indigo"]);
export type BotAvatarPreset = z.infer<typeof BotAvatarPreset>;

export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
export const AvatarMime = z.enum([
  "image/png",
  "image/apng",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "video/webm",
  "video/mp4",
]);
export type AvatarMime = z.infer<typeof AvatarMime>;
export const AvatarMedia = z.strictObject({ id: ProductId, mime: AvatarMime });
export type AvatarMedia = z.infer<typeof AvatarMedia>;
export const AvatarSet = z
  .strictObject({
    still: AvatarMedia,
    idle: AvatarMedia,
    thinking: AvatarMedia,
    working: AvatarMedia,
    waiting: AvatarMedia,
    error: AvatarMedia,
  })
  .partial();
export type AvatarSet = z.infer<typeof AvatarSet>;
export const AvatarSlot = AvatarSet.keyof();
export type AvatarSlot = z.infer<typeof AvatarSlot>;

const line = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\r\n\u2028\u2029]+$/);
// Historical plain text may quote protocol tags. Only new submissions reserve them.
const storedText = (limit: number) =>
  z
    .string()
    .max(limit)
    .refine((text) => !!text.trim() && text.isWellFormed() && !text.includes("\0"));
const bodyText = (limit: number) =>
  storedText(limit).refine((text) => !/<\/?interaction-json/iu.test(text));
const instructions = bodyText(4000);
export const CreateBot = z.strictObject({
  slug: BotId,
  name: line.max(48),
  role: line.max(160),
  instructions,
  antiJobs: instructions,
  avatar: BotAvatarPreset,
});
export type CreateBot = z.infer<typeof CreateBot>;
export const UpdateBot = CreateBot.omit({ slug: true })
  .partial()
  .refine((patch) => Object.values(patch).some((value) => value !== undefined));
export type UpdateBot = z.infer<typeof UpdateBot>;
export const BotProfile = CreateBot.extend({
  appearance: AvatarSet.optional(),
  instructions: storedText(4000),
  antiJobs: storedText(4000),
  isPrimary: z.boolean(),
  starters: z.array(z.string().trim().min(1)).max(4),
  status: z.enum(["thinking", "working", "waiting", "done", "error"]),
  pendingCount: z.int().nonnegative(),
});
export type BotProfile = z.infer<typeof BotProfile>;

export const BotHandoff = z
  .strictObject({
    id: ProductId,
    fromBotId: BotId,
    toBotId: BotId,
    goal: bodyText(500),
    status: z.enum(["running", "completed", "failed"]),
    report: bodyText(2000).nullable(),
    artifactIds: z
      .array(ProductId)
      .max(12)
      .refine((ids) => new Set(ids).size === ids.length),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .refine((handoff) => handoff.fromBotId !== handoff.toBotId);
export type BotHandoff = z.infer<typeof BotHandoff>;

export const Preferences = z.strictObject({
  locale: z.enum(["zh-CN", "en"]),
  theme: z.enum(["system", "light", "dark"]),
  notifications: z.boolean(),
});
export type Preferences = z.infer<typeof Preferences>;
export const UpdatePreferences = Preferences.partial().refine(
  (patch) => Object.keys(patch).length > 0,
);
export type UpdatePreferences = z.infer<typeof UpdatePreferences>;

export const AuthViewer = z.strictObject({
  id: ProductId,
  displayName: title,
  preferences: Preferences,
});
export type AuthViewer = z.infer<typeof AuthViewer>;

const workCardLabel = (limit: number) =>
  z
    .string()
    .min(1)
    .refine(cardText)
    .refine((text) => text.isWellFormed() && text === workLabel(text, limit));
export const WorkCard = z.strictObject({
  kind: z.literal("work"),
  workId,
  title: workCardLabel(120),
  subtitle: workCardLabel(240).optional(),
  workType: z.enum(["web", "board", "text", "image", "audio", "video", "file"]),
  visibility: z.enum(["public", "space"]),
});
export type WorkCard = z.infer<typeof WorkCard>;

export const InteractionSpec = z.strictObject({
  version: z.literal(1),
  fallback: z
    .string()
    .min(1)
    .max(8192)
    .refine((text) => !!text.trim() && cardText(text)),
  component: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("decision"), title, options }),
    z.strictObject({ kind: z.literal("options"), title, options }),
    comparison,
    multi,
    brief,
    z.strictObject({ kind: z.literal("artifact"), title, artifactId: ProductId }),
    WorkCard,
  ]),
});
export type InteractionSpec = z.infer<typeof InteractionSpec>;

const origin = { messageId: ProductId, blockId: ProductId };
export const InteractionAction = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("decision.resolve"), ...origin, optionId: ProductId }),
  z.strictObject({ type: z.literal("comparison.choose"), ...origin, optionId: ProductId }),
  z.strictObject({ type: z.literal("multi.submit"), ...origin, optionIds }),
  confirmation.extend({ type: z.literal("brief.confirm"), ...origin }),
  z.strictObject({ type: z.literal("option.send"), ...origin, optionId: ProductId }),
]);
export type InteractionAction = z.infer<typeof InteractionAction>;
export const ArtifactOpen = z.strictObject({
  type: z.literal("artifact.open"),
  ...origin,
  artifactId: ProductId,
});
export type ArtifactOpen = z.infer<typeof ArtifactOpen>;
export const InteractionIntent = z.union([InteractionAction, ArtifactOpen]);
export type InteractionIntent = z.infer<typeof InteractionIntent>;

const decision = {
  id: ProductId,
  botId: BotId.optional(),
  ...origin,
  status: z.enum(["pending", "resolved", "dismissed"]),
};
const single = { ...decision, optionId: ProductId.nullable() };
export const DecisionCard = z
  .discriminatedUnion("kind", [
    z.strictObject({ ...single, kind: z.literal("decision").optional(), title, options }),
    comparison.extend(single),
    multi.extend({ ...decision, optionId: z.null(), optionIds: optionIds.nullable() }),
    brief.extend({
      ...decision,
      options: z.array(option).length(0),
      optionId: z.null(),
      confirmation: confirmation.nullable(),
    }),
  ])
  .refine((card) => {
    const resolved = card.status === "resolved";
    if (card.kind === "brief") {
      const values = card.confirmation?.parameters;
      if (!values) return !resolved;
      return (
        resolved &&
        values.length === card.parameters.length &&
        card.parameters.every((field) => {
          const value = values.find((item) => item.id === field.id);
          return field.options.some((item) => item.id === value?.optionId);
        })
      );
    }
    const ids = card.kind === "multi" ? card.optionIds : card.optionId && [card.optionId];
    if (!ids) return !resolved;
    return resolved && ids.every((id) => card.options.some((option) => option.id === id));
  });
export type DecisionCard = z.infer<typeof DecisionCard>;

export const MessagePart = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("markdown"), text: z.string().min(1) }),
  z.strictObject({ type: z.literal("interaction"), blockId: ProductId, spec: InteractionSpec }),
]);
export type MessagePart = z.infer<typeof MessagePart>;

function validReply(parts: MessagePart[]) {
  const ids = new Set<string>();
  return parts.every((part) => {
    if (part.type === "markdown") return cardText(part.text);
    if (ids.has(part.blockId)) return false;
    ids.add(part.blockId);
    return true;
  });
}

export const ThreadItem = z
  .strictObject({
    id: ProductId,
    botId: BotId.optional(),
    role: z.enum(["user", "assistant"]),
    clientRequestId: ProductId.optional(),
    status: z.enum(["streaming", "complete", "failed"]),
    canRecheck: z.literal(true).optional(),
    parts: z.array(MessagePart),
    createdAt: timestamp,
  })
  .refine((item) =>
    item.role === "assistant"
      ? item.clientRequestId === undefined && validReply(item.parts)
      : item.parts.every((part) => part.type === "markdown"),
  );
export type ThreadItem = z.infer<typeof ThreadItem>;
export const SendMessage = z.strictObject({
  text: bodyText(32000),
  botId: BotId.optional(),
});
export type SendMessage = z.infer<typeof SendMessage>;

export const NotificationItem = z.strictObject({
  id: ProductId,
  botId: BotId.optional(),
  title,
  delivery: z.enum(["banner", "silent"]),
  createdAt: timestamp,
  readAt: timestamp.nullable(),
});
export type NotificationItem = z.infer<typeof NotificationItem>;

export const SaveMemory = z.strictObject({ text: bodyText(8192) });
export type SaveMemory = z.infer<typeof SaveMemory>;
export const MemoryEntry = SaveMemory.extend({
  id: ProductId,
  botId: BotId.optional(),
  updatedAt: timestamp,
});
export type MemoryEntry = z.infer<typeof MemoryEntry>;

export const HookTriggerSpec = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("schedule"),
    cron: z.string().trim().min(1).max(128),
    timezone: title,
  }),
  z.strictObject({ kind: z.literal("change"), source: z.enum(["memory", "deliverables"]) }),
  z.strictObject({ kind: z.literal("webhook") }),
]);
export type HookTriggerSpec = z.infer<typeof HookTriggerSpec>;
export const CreateLoop = z.strictObject({
  title,
  trigger: HookTriggerSpec,
  botId: BotId.optional(),
});
export type CreateLoop = z.infer<typeof CreateLoop>;
export const UpdateLoop = z.strictObject({ enabled: z.boolean() });
export type UpdateLoop = z.infer<typeof UpdateLoop>;
export const LoopRun = z.strictObject({
  status: z.enum(["received", "submitted", "completed", "failed"]),
  summary: title.nullable(),
});
export type LoopRun = z.infer<typeof LoopRun>;
export const LoopSpec = CreateLoop.extend({
  id: ProductId,
  enabled: z.boolean(),
  lastTriggeredAt: timestamp.nullable(),
  lastRun: LoopRun.nullable().optional(),
});
export type LoopSpec = z.infer<typeof LoopSpec>;
export const WebhookConfig = z.strictObject({
  endpoint: z.url({ protocol: /^https?$/ }),
  secret: z.string().regex(/^[0-9a-f]{64}$/),
});
export type WebhookConfig = z.infer<typeof WebhookConfig>;

export const ArtifactRef = z.strictObject({
  id: ProductId,
  botId: BotId.optional(),
  name: title.regex(/^[^/\\]+$/),
  mime: title,
  size: z
    .int()
    .nonnegative()
    .max(128 * 1024 * 1024)
    .optional(),
});
export type ArtifactRef = z.infer<typeof ArtifactRef>;

export const WorkbenchSnapshot = z.strictObject({
  agent: z.literal(true).optional(),
  chatOnly: z.literal(true).optional(),
  cursor: Cursor,
  viewer: AuthViewer,
  bots: z.array(BotProfile).optional(),
  resetBlocked: z.array(BotId).optional(),
  handoffs: z.array(BotHandoff).optional(),
  thread: z.array(ThreadItem),
  decisions: z.array(DecisionCard),
  notifications: z.array(NotificationItem),
  memory: z.array(MemoryEntry.extend({ text: storedText(8192) })),
  memoryUnavailable: z.array(z.union([z.literal("shared"), BotId])).optional(),
  loops: z.array(LoopSpec),
  artifacts: z.array(ArtifactRef),
});
export type WorkbenchSnapshot = z.infer<typeof WorkbenchSnapshot>;

export const WorkbenchEvent = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("snapshot"), snapshot: WorkbenchSnapshot }),
  z.strictObject({
    type: z.literal("message.delta"),
    messageId: ProductId,
    parts: z.array(MessagePart).min(1).refine(validReply),
  }),
]);
export type WorkbenchEvent = z.infer<typeof WorkbenchEvent>;

export const ApiError = z.strictObject({
  error: z.enum([
    "unauthorized",
    "forbidden",
    "not_found",
    "invalid_request",
    "conflict",
    "rate_limited",
    "unavailable",
    "internal",
  ]),
});
export type ApiError = z.infer<typeof ApiError>;
