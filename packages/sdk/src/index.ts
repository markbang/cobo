import {
  AVATAR_MAX_BYTES,
  ArtifactOpen,
  AvatarMime,
  AvatarSlot,
  BotId,
  CreateBot,
  CreateLoop,
  InteractionAction,
  ProductId,
  SaveMemory,
  SendMessage,
  UpdateBot,
  UpdateLoop,
  UpdatePreferences,
  WebhookConfig,
  WorkbenchSnapshot,
} from "@cobo/protocol";
import { CoboError, createRequest, type Transport, validate } from "./http";
import { watch } from "./watch";

export { CoboError, type ErrorCode } from "./http";

export type WriteKey = { clientRequestId: string; viewerId: string };

export interface ClientOptions {
  origin?: string;
  fetch?: Transport;
  retryMs?: number;
  timeoutMs?: number;
}

export function createCoboClient(options: ClientOptions = {}) {
  const origin = options.origin ? new URL(options.origin).origin : "";
  const request = createRequest(
    origin,
    options.fetch ?? globalThis.fetch.bind(globalThis),
    options.timeoutMs,
  );
  const id = (value: string) => validate(ProductId, value);
  const botPath = (slug: BotId) => `/bots/${validate(BotId, slug)}`;
  const memoryPath = (botId?: BotId) =>
    botId === undefined ? "/memory" : `${botPath(botId)}/memory`;
  function artifactPath(input: ArtifactOpen, preview = false) {
    const { messageId, blockId, artifactId } = validate(ArtifactOpen, input);
    const params = new URLSearchParams({ messageId, blockId });
    return `/artifacts/${artifactId}${preview ? "/preview" : ""}?${params}`;
  }
  const mutate = async (
    method: string,
    path: string,
    body?: unknown,
    allowAgentFor?: string,
    key?: WriteKey,
  ) =>
    request(
      path,
      {
        method,
        headers: {
          ...(body !== undefined && { "Content-Type": "application/json" }),
          ...(allowAgentFor !== undefined && { "X-Cobo-Allow-Agent": id(allowAgentFor) }),
          ...(key !== undefined && {
            "Idempotency-Key": id(key?.clientRequestId),
            "X-Cobo-Viewer": id(key?.viewerId),
          }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      },
      WorkbenchSnapshot,
    );

  return {
    loginUrl: `${origin}/api/auth/login`,
    async logout() {
      const response = await request("/auth/logout", { method: "POST" });
      if (response.status !== 204) throw new CoboError("invalid_response", response.status);
    },
    async workbench(signal?: AbortSignal) {
      return request("/workbench", { signal }, WorkbenchSnapshot);
    },
    watch(initial: WorkbenchSnapshot, signal: AbortSignal) {
      return watch(request, initial, signal, options.retryMs ?? 1000);
    },
    async createBot(input: CreateBot, key?: WriteKey) {
      return mutate("POST", "/bots", validate(CreateBot, input), undefined, key);
    },
    async updateBot(slug: BotId, patch: UpdateBot) {
      return mutate("PATCH", botPath(slug), validate(UpdateBot, patch));
    },
    avatarUrl(mediaId: string) {
      return `${origin}/api/avatars/${id(mediaId)}`;
    },
    async setAvatar(slug: BotId, slot: AvatarSlot, file: Blob, viewerId: string) {
      if (!(file instanceof Blob) || !file.size || file.size > AVATAR_MAX_BYTES)
        throw new CoboError("invalid_request");
      return request(
        `${botPath(slug)}/avatar/${validate(AvatarSlot, slot)}`,
        {
          method: "PUT",
          headers: {
            "X-Cobo-Avatar-Owner": id(viewerId),
            "Content-Type": validate(AvatarMime, file.type),
          },
          body: file,
        },
        WorkbenchSnapshot,
      );
    },
    async resetAvatar(slug: BotId, viewerId: string, slot?: AvatarSlot) {
      const suffix = slot === undefined ? "" : `/${validate(AvatarSlot, slot)}`;
      return request(
        `${botPath(slug)}/avatar${suffix}`,
        { method: "DELETE", headers: { "X-Cobo-Avatar-Owner": id(viewerId) } },
        WorkbenchSnapshot,
      );
    },
    async resetContext(botId: BotId, userId: string) {
      return mutate("POST", `${botPath(botId)}/reset-context`, {}, id(userId));
    },
    async sendMessage(input: SendMessage, allowAgentFor?: string, key?: WriteKey) {
      return mutate("POST", "/messages", validate(SendMessage, input), allowAgentFor, key);
    },
    async recheckFile(messageId: string) {
      return mutate("POST", `/messages/${id(messageId)}/recheck`);
    },
    async interact(input: InteractionAction, allowAgentFor?: string, key?: WriteKey) {
      return mutate(
        "POST",
        "/interactions",
        validate(InteractionAction, input),
        allowAgentFor,
        key,
      );
    },
    artifactUrl(input: ArtifactOpen) {
      return `${origin}/api${artifactPath(input)}`;
    },
    async previewArtifact(input: ArtifactOpen, signal?: AbortSignal) {
      return request(artifactPath(input, true), { signal });
    },
    async downloadArtifact(input: ArtifactOpen, signal?: AbortSignal) {
      return request(artifactPath(input), { signal });
    },
    async updatePreferences(patch: UpdatePreferences) {
      return mutate("PATCH", "/preferences", validate(UpdatePreferences, patch));
    },
    async markRead(notificationId: string) {
      return mutate("POST", `/notifications/${id(notificationId)}/read`);
    },
    async addMemory(input: SaveMemory, botId?: BotId, key?: WriteKey) {
      return mutate("POST", memoryPath(botId), validate(SaveMemory, input), undefined, key);
    },
    async editMemory(entryId: string, input: SaveMemory, botId?: BotId) {
      return mutate("PUT", `${memoryPath(botId)}/${id(entryId)}`, validate(SaveMemory, input));
    },
    async forgetMemory(entryId: string, botId?: BotId) {
      return mutate("DELETE", `${memoryPath(botId)}/${id(entryId)}`);
    },
    async createLoop(input: CreateLoop, allowAgentFor?: string, key?: WriteKey) {
      return mutate("POST", "/loops", validate(CreateLoop, input), allowAgentFor, key);
    },
    async updateLoop(loopId: string, patch: UpdateLoop, allowAgentFor?: string) {
      return mutate("PATCH", `/loops/${id(loopId)}`, validate(UpdateLoop, patch), allowAgentFor);
    },
    async runLoop(loopId: string, allowAgentFor?: string, key?: WriteKey) {
      return mutate("POST", `/loops/${id(loopId)}/run`, undefined, allowAgentFor, key);
    },
    async webhookConfig(loopId: string): Promise<WebhookConfig> {
      return request(`/loops/${id(loopId)}/webhook`, { method: "POST" }, WebhookConfig);
    },
  };
}

export type CoboClient = ReturnType<typeof createCoboClient>;
