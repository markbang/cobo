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
  onAccepted?: (turnId: string) => void;
  compactFirst?: boolean;
  signal?: AbortSignal;
};

export type DeliveryTarget = { outputDir: string; legacyPath?: string };
export type FileRecheck = {
  sessionId: string;
  signal: AbortSignal;
  targetFor: (source: string) => DeliveryTarget;
};
export type SettledTurn = { prompt: string; text: string; failed?: boolean };
// Full snapshots, not deltas: a new model round can replace earlier text.
export type Reply = { turnId: string; text: string; done: boolean; deliveryPath?: string };
export type Mount = { id: string; modSpaceId: string; mountSlug: string; enabled: boolean };
export type CronSpec = {
  sessionId: string;
  text: string;
  cronExpression: string;
  timezone: string;
};
export type CronJob = Omit<CronSpec, "text" | "sessionId"> & {
  id: string;
  sessionId: string | null;
  enabled: boolean;
};

export interface AssistantSpace {
  readonly id: string;
  readonly files: SpaceFiles;
  createSession(role: "main" | "memory"): Promise<string>;
  checkSession(sessionId: string): Promise<void>;
  prepareAgent?(sessionId: string, modSpaceId: string, busy: boolean): Promise<void>;
  recheckFile?(turnId: string, input: FileRecheck): Promise<string>;
  stream(input: Prompt): AsyncIterable<Reply>;
  submit(input: Prompt): Promise<string>;
  memoryPass?(input: Prompt): Promise<string>;
  promptCache(sessionId: string): Promise<PromptCache | null>;
  settled(sessionId: string, turnId: string): Promise<SettledTurn | null>;
  openFile(path: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array> | null>;
  listMods(): Promise<Mount[]>;
  mountMod(modSpaceId: string): Promise<void>;
  removeMod(id: string): Promise<void>;
  setup(): Promise<void>;
  probe(hooks: ReadonlyMap<string, string>): Promise<void>;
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
