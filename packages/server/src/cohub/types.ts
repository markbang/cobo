import type { WorkCard } from "@cobo/protocol";

export type WorkInput = {
  slug: string;
  targetType: "file" | "directory" | "port";
  targetRef: string;
  title: string;
  subtitle?: string;
  visibility?: "public" | "space";
  hideHeader?: boolean;
};

export type SpaceVersion = { mtimeMs: number; size: number };
export type SpaceText = SpaceVersion & { content: string };
export interface SpaceFiles {
  read(path: string, signal?: AbortSignal): Promise<SpaceText | null>;
  write(input: {
    path: string;
    content: string;
    encoding: "utf-8";
    expected?: SpaceVersion;
  }): Promise<void>;
}

export type PromptCache = { completedAtMs: number; ttlMs?: number };
export type Prompt = {
  sessionId: string;
  text: string;
  clientMessageId?: string;
  chatSystem?: string;
  task?: string;
  outputDir?: string;
  onFile?: () => void;
  onSending?: (text: string) => void;
  onAccepted?: (turnId: string) => void;
  compactFirst?: boolean;
  native?: boolean;
  liveFollowup?: boolean;
  isUserTurn?: (turnId: string) => boolean;
  privateNotes?: boolean;
  model?: string;
  provider?: string;
  thinkingLevel?: "low" | "medium" | "high";
  contextWindow?: number;
  signal?: AbortSignal;
};

export type Steering = Pick<Prompt, "sessionId" | "text" | "clientMessageId"> & { turnId: string };
export type DeliveryTarget = { outputDir: string; legacyPath?: string };
export type FileRecheck = {
  sessionId: string;
  signal: AbortSignal;
  targetFor: (source: string) => DeliveryTarget;
};
export type SettledTurn = { prompt: string; text: string; failed?: boolean };
// Full snapshots, not deltas: a new model round can replace earlier text.
export type Reply = {
  turnId: string;
  text: string;
  done: boolean;
  deliveryPath?: string;
  mergedIntoTurnId?: string;
};
export type Mount = { id: string; modSpaceId: string; mountSlug: string; enabled: boolean };
export type CronSpec = {
  native?: boolean;
  sessionId: string;
  text: string;
  cronExpression: string;
  timezone: string;
};
export type CronJob = Omit<CronSpec, "text" | "sessionId" | "native"> & {
  id: string;
  sessionId: string | null;
  enabled: boolean;
};

export interface AssistantSpace {
  readonly id: string;
  readonly files: SpaceFiles;
  createSession(role: "main" | "memory"): Promise<string>;
  createMain?(): Promise<string>;
  checkSession(sessionId: string): Promise<void>;
  checkScheduledTurns?(sessionId: string, prompts: ReadonlySet<string>): Promise<void>;
  prepareAgent?(
    sessionId: string,
    modSpaceId: string,
    busy: boolean,
    allowFollowup?: boolean,
  ): Promise<void>;
  publishWork?(input: WorkInput, ownsWork?: (workId: string) => boolean): Promise<WorkCard>;
  recheckFile?(turnId: string, input: FileRecheck): Promise<string>;
  stream(input: Prompt): AsyncIterable<Reply>;
  submit(input: Prompt): Promise<string>;
  createWorker?(): Promise<string>;
  steer?(input: Steering): Promise<void>;
  waitNative?(
    sessionId: string,
    turnId: string,
    signal: AbortSignal,
    onMerged?: (mergedIntoTurnId: string) => void,
  ): Promise<"completed" | "failed">;
  memoryPass?(input: Prompt): Promise<string>;
  promptCache(sessionId: string): Promise<PromptCache | null>;
  settled(
    sessionId: string,
    turnId: string,
    options?: { native: true },
  ): Promise<SettledTurn | null>;
  openFile(path: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array> | null>;
  listMods(): Promise<Mount[]>;
  mountMod(modSpaceId: string): Promise<void>;
  removeMod(id: string): Promise<void>;
  setup(): Promise<void>;
  probe(hooks: ReadonlyMap<string, string>): Promise<void>;
  waitWebhooks?(names: string[], signal: AbortSignal): Promise<void>;
  createCronJob(spec: CronSpec): Promise<string>;
  listCronJobs(): Promise<CronJob[]>;
  toggleCronJob(id: string, enabled: boolean): Promise<void>;
  deleteCronJob(id: string): Promise<void>;
}

export interface CohubAdapter {
  readonly kind: "sdk" | "fake";
  createSpace(input: { origin: string; modSpaceId: string }): Promise<AssistantSpace>;
  getSpace(spaceId: string): Promise<AssistantSpace>;
  close(): Promise<void>;
}
