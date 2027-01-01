import { createHash, randomUUID } from "node:crypto";

type Note = { text: string; updatedAt: number };
export type MemoryState = {
  version: 1;
  entries: (Note & { id: string })[];
  forgotten: string[];
  log: Note[];
};
export type MemoryOp = {
  action: "remember" | "edit" | "forget" | "log";
  id?: string;
  text?: string;
};

export const maxMemoryBytes = 256 * 1024;
const maxLog = 80;
const normalized = (text: string) =>
  text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
const digest = (text: string) => createHash("sha256").update(normalized(text)).digest("hex");

function storedMemoryText(text: string): boolean {
  return (
    typeof text === "string" &&
    text.length <= 8192 &&
    text.trim().length > 0 &&
    text.isWellFormed() &&
    !text.includes("\0")
  );
}

export function safeMemoryText(text: string): boolean {
  return storedMemoryText(text) && !/<\/?interaction-json/iu.test(text);
}

export function emptyMemory(): MemoryState {
  return { version: 1, entries: [], forgotten: [], log: [] };
}

function keys(value: unknown, allowed: string[]) {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key))
  );
}

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

function validNote(note: Note, log: boolean) {
  return (
    keys(note, log ? ["text", "updatedAt"] : ["id", "text", "updatedAt"]) &&
    Number.isSafeInteger(note.updatedAt) &&
    note.updatedAt >= 0 &&
    storedMemoryText(note.text) &&
    (!log || (note.text.length <= 320 && !/[\r\n]/.test(note.text)))
  );
}

function validate(state: MemoryState) {
  if (
    !keys(state, ["version", "entries", "forgotten", "log"]) ||
    state.version !== 1 ||
    !Array.isArray(state.entries) ||
    !Array.isArray(state.forgotten) ||
    !Array.isArray(state.log) ||
    state.log.length > maxLog ||
    !state.forgotten.every((hash) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash))
  ) {
    throw new Error("invalid_memory");
  }
  const forgotten = new Set(state.forgotten);
  const ids = new Set<string>();
  const facts = new Set<string>();
  for (const entry of state.entries) {
    if (!validNote(entry, false) || !validId(entry.id) || ids.has(entry.id))
      throw new Error("invalid_memory_entry");
    const hash = digest(entry.text);
    if (forgotten.has(hash) || facts.has(hash)) throw new Error("conflicting_memory");
    ids.add(entry.id);
    facts.add(hash);
  }
  if (
    forgotten.size !== state.forgotten.length ||
    !state.log.every((item) => validNote(item, true) && !forgotten.has(digest(item.text)))
  ) {
    throw new Error("invalid_memory_history");
  }
  if (Buffer.byteLength(JSON.stringify(state, null, 2) + "\n") > maxMemoryBytes)
    throw new Error("memory_full");
  return state;
}

export function parseState(source: string): MemoryState {
  if (Buffer.byteLength(source) > maxMemoryBytes) throw new Error("memory_full");
  let value: MemoryState;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error("invalid_memory");
  }
  return validate(value);
}

export function changeMemory(current: MemoryState, op: MemoryOp, explicit = false): MemoryState {
  validate(current);
  if (
    !keys(op, ["action", "text", "id"]) ||
    !["remember", "edit", "forget", "log"].includes(op.action)
  ) {
    throw new Error("invalid_operation");
  }
  const { action, id, text } = op;
  if ((id !== undefined && !validId(id)) || (action === "log" && id !== undefined))
    throw new Error("invalid_id");
  const { entries, forgotten, log } = current;
  const old = entries.find((entry) => entry.id === id);
  if ((action === "edit" || action === "forget") && !old) throw new Error("memory_not_found");
  const next = { ...current };
  if (action === "forget") {
    if (text !== undefined) throw new Error("invalid_operation");
  } else {
    if (text === undefined || !safeMemoryText(text)) throw new Error("unsafe_memory_text");
    const note = { text, updatedAt: Date.now() };
    const hash = digest(note.text);
    if (action === "log") {
      if (!validNote(note, true)) throw new Error("invalid_log");
      if (forgotten.includes(hash) || log.some((item) => digest(item.text) === hash))
        return current;
      return validate({ ...current, log: [...log, note].slice(-maxLog) });
    }
    // Older explicit notes and their tombstones can retain the sentence terminator.
    if (!explicit) {
      const variants = new Set(["。", ".", "!", ";"].map((end) => digest(note.text + end)));
      if (
        forgotten.some((key) => variants.has(key)) ||
        entries.some((entry) => variants.has(digest(entry.text)))
      )
        return current;
    }
    const duplicate = entries.find((entry) => digest(entry.text) === hash);
    if (duplicate && duplicate === old && explicit && action === "edit" && old.text !== text) {
      next.entries = entries.map((entry) => (entry === old ? { ...entry, ...note } : entry));
      return validate(next);
    }
    if (duplicate && (!old || duplicate === old)) return current;
    if (duplicate || (action === "remember" && old)) throw new Error("conflicting_memory");
    if (forgotten.includes(hash)) {
      if (explicit !== true) return current;
      next.forgotten = forgotten.filter((item) => item !== hash);
    }
    next.entries = [...entries, { id: id ?? randomUUID(), ...note }];
  }
  if (old) {
    const hash = digest(old.text);
    next.entries = next.entries.filter((item) => item !== old);
    next.forgotten = [...next.forgotten, hash];
    next.log = log.filter((item) => digest(item.text) !== hash);
  }
  return validate(next);
}
