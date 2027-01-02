import { closeSync, constants, fstatSync, openSync, readlinkSync, readSync } from "node:fs";
import { parseArgs } from "node:util";
import { learnedClause } from "./learn.ts";
import { safeMemoryText } from "./memory-state.ts";

export class CliError extends Error {}

const scope = "[--scope personal|shared]";
const avatarSlots = ["still", "idle", "thinking", "working", "waiting", "error"];
const avatarTypes = new Map([
  ["png", "image/png"],
  ["apng", "image/apng"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
  ["webm", "video/webm"],
  ["mp4", "video/mp4"],
]);
const responsibilities =
  "State what the Bot owns in role and instructions. In antiJobs, say what it must not do and which Bot takes over (see cobo bot list).";
const usage = {
  say: "[TEXT]  Send Markdown to the user. Use cobo card for interactions and cobo artifact for private files.",
  card: `[JSON]  {"version":1,"fallback":"Markdown","component":{"kind":"decision","title":"Ship?","options":[{"id":"yes","label":"Yes"}]}}
    decision/options: title, options[{id,label}]; multi: 2–12 choices.
    comparison: 2–6 choices, each with benefit and tradeoff too.
    brief: title, time (HH:mm), parameters[{id,label,options,optionId}].`,
  inbox: " List pending decisions.",
  "preferences get": " Read current preferences.",
  "preferences set":
    "[JSON]  Patch locale (zh-CN|en), theme (system|light|dark), notifications (boolean).",
  "bot list": " Show own botId and team profiles.",
  "bot create": `[JSON]  {slug,name,role,instructions,antiJobs,avatar}; avatar: cos|pm|mint|plum|coral|indigo.
    ${responsibilities}
    cobo bot create '{"slug":"pm","name":"PM","role":"Project planning","instructions":"Plan milestones and track risks.","antiJobs":"Do not approve budgets. Refer budget requests to cos.","avatar":"pm"}'`,
  "bot update": `<slug> [JSON]  Patch name, role, instructions, antiJobs or preset avatar (your own avatar only).
    ${responsibilities}
    cobo bot update pm '{"role":"Release planning","instructions":"Track launch dates and blockers.","antiJobs":"Do not deploy. Refer deployment requests to cos."}'`,
  "avatar set": `<slot> <path>  Set your own avatar: ${avatarSlots.join("|")}.
    Use a file directly in this turn's outputDir (workspace-relative; max 5 MiB).
    Still: one static image. Other slots: images, animations or video without audio tracks (max 10 s).
    Extensions: ${[...avatarTypes.keys()].join(", ")}.`,
  "avatar reset": `[slot]  Clear one of ${avatarSlots.join("|")} or omit slot to restore your preset.`,
  tell: "<slug> [TEXT] [--context TEXT]  Delegate a goal; returns handoffId.",
  report: "<handoffId> [TEXT] [--artifact ID]...  Report back to the delegating Bot.",
  steer: "<handoffId> [TEXT]  Correct a running delegation.",
  artifact: `<path>  Attach a verified file as a private download for the owner (max 128 MiB).
    Use a workspace-relative path under this turn's outputDir.
    Packages: .apk .zip .tar.gz .tgz .dmg .exe .msi .deb .AppImage; also documents, images, text and code.`,
  "artifact list": " List existing files.",
  work: `<slug> (--file <path> | --dir <path> | --port 3000|5173) --title <title> [--subtitle <text>] [--visibility public|space] [--hide-header]
    Publish a requested work and send one card. Use a new file or built site under this turn's outputDir.
    New: choose --visibility space for workspace members. Use --visibility public only for explicit public or sharing requests.
    Update: reuse the slug; omit visibility to keep access. Publishing requires a platform username; never set it for the user.
    Even in space, anyone with a direct static asset URL can read it. Never publish private or restricted raw data, identifiable personal content or credentials.
    De-identify first or use cobo artifact for an authorized private original without credentials.`,
  "memory list": `${scope}  List memories (default scope: personal).`,
  "memory search": `<query> [--scope personal|shared|all] [--limit <1..50>]
    Search current memories for one literal phrase (defaults: all, 10 entries).
    cobo memory search 'release notes' --scope shared`,
  "history search": `<query> [--bot <slug>|all] [--limit <1..20>] [--context <0..3>]
    Search visible messages for one literal phrase (defaults: current Bot, 10 matches, no context).
    cobo history search '安卓' --bot all --context 1`,
  "memory learn":
    "[TEXT]  One verbatim durable preference, personal only. Never restores forgotten facts.",
  "memory remember": `[TEXT] ${scope}  Explicit save.`,
  "memory edit": `<id> [TEXT] ${scope}  Explicit replacement.`,
  "memory forget": `<id> ${scope}  Forget and prevent automatic restoration.`,
  "memory log": "[TEXT]  Append a personal work log line.",
  notify: "[TEXT] [--delivery banner|silent] [--collapse-key KEY]  Send a notification title.",
  "notification list": " List notifications.",
  "notification read": "<id>  Mark as read.",
  "loop list": " List automations.",
  "loop create": `[JSON]  {title,trigger,botId?}; trigger examples:
    {"kind":"schedule","cron":"0 9 * * *","timezone":"Asia/Shanghai"}
    {"kind":"change","source":"memory"} (or deliverables) | {"kind":"webhook"}`,
  "loop enable": "<id>  Enable automation.",
  "loop disable": "<id>  Disable automation.",
  "loop run": "<id>  Run once.",
  "loop webhook": "<id>  Show webhook configuration without the secret.",
  spawn:
    "[TEXT] [--model MODEL] [--provider PROVIDER] [--thinking-level low|medium|high] [--context-window N]  Start a task; returns workerId.",
  "worker list": " List own workers.",
  "worker get": "<workerId>  Check a worker.",
  "worker steer": "<workerId> [TEXT]  Correct a running worker.",
  wake: "[TEXT]  Worker only: report to your own Bot's main chat.",
  "hook fs": " Platform only: read file change event from COHUB_HOOK_*.",
  "hook webhook": " Platform only: read webhook event from COHUB_HOOK_*.",
  "hook settled": " Platform only: read finalized turn from COHUB_HOOK_*.",
};

type Name = keyof typeof usage;
const names = Object.keys(usage) as Name[];
const flags: Partial<Record<Name, string[]>> = {
  tell: ["context"],
  report: ["artifact"],
  work: ["file", "dir", "port", "title", "subtitle", "visibility", "hide-header"],
  notify: ["delivery", "collapse-key"],
  spawn: ["model", "provider", "thinking-level", "context-window"],
  "memory list": ["scope"],
  "memory search": ["scope", "limit"],
  "history search": ["bot", "limit", "context"],
  "memory remember": ["scope"],
  "memory edit": ["scope"],
  "memory forget": ["scope"],
};

function commandName(args: string[]) {
  return (
    names.find((key) => key === `${args[0]} ${args[1]}`) ??
    names.find((key) => !key.includes(" ") && key === args[0])
  );
}

export function help(args: string[]) {
  const end = args.indexOf("--");
  const words = end < 0 ? args : args.slice(0, end);
  const index = words.findIndex((word) => word === "--help" || word === "-h");
  if (args.length && index < 0) return;
  const key = words.slice(0, index).join(" ");
  const selected = names.filter((name) => !key || name === key || name.startsWith(`${key} `));
  if (!selected.length) throw new CliError("unknown_command");
  return `Usage: cobo <command> [--help]
Main chat only, except worker wake and platform hooks. Success: JSON; failure: stderr and nonzero exit.
HTTP errors report callback_http_<status> without the response body.
Quote TEXT or JSON as a single argument, omit it or use - to read UTF-8 stdin. Use -- before literal leading dashes.
${selected.map((name) => `  cobo ${name} ${usage[name]}`).join("\n")}`;
}

function parse(name: Name, args: string[]) {
  try {
    const options = Object.fromEntries(
      (flags[name] ?? []).map((key) => [
        key,
        { type: key === "hide-header" ? "boolean" : "string", multiple: true } as const,
      ]),
    );
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options });
    for (const [key, list] of Object.entries(values)) {
      if (
        !list ||
        (key !== "artifact" && list.length !== 1) ||
        list.some((item) => typeof item === "string" && !item.trim())
      )
        throw new CliError("invalid_option");
    }
    return { values, positionals };
  } catch {
    throw new CliError("invalid_option");
  }
}

async function input(name: Name, value?: string) {
  const maxBytes = 128 * 1024;
  if (value === undefined || value === "-") {
    if (process.stdin.isTTY) throw new CliError("missing_input");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > maxBytes) throw new CliError("input_too_large");
      chunks.push(chunk);
    }
    try {
      value = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      if (name === "memory learn" || name === "memory log") value = value.replace(/\r?\n$/, "");
    } catch {
      throw new CliError("invalid_utf8");
    }
  }
  if (!value.trim()) throw new CliError("missing_input");
  if (Buffer.byteLength(value) > maxBytes) throw new CliError("input_too_large");
  return value;
}

function json(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new CliError("invalid_json");
  }
}

function hook(name: "hook fs" | "hook webhook" | "hook settled") {
  const field = (key: string) => {
    const value = process.env[`COHUB_HOOK_${key}`];
    if (!value) throw new CliError(`missing_hook_${key.toLowerCase()}`);
    return value;
  };
  const list = (key: string) => {
    const value = field(key);
    const items = value.startsWith("[") ? json(value) : value.split("\n").filter(Boolean);
    if (!Array.isArray(items) || !items.every((item) => typeof item === "string"))
      throw new CliError("invalid_hook_list");
    return items;
  };
  const eventType = field("EVENT_TYPE");
  const expected = {
    "hook fs": "space.fs.changed",
    "hook webhook": "webhook",
    "hook settled": "session.turn.finalized",
  };
  if (expected[name] !== eventType) throw new CliError("wrong_hook_event");
  const event = {
    eventId: field("EVENT_ID"),
    eventType,
    hookPath: process.env.COHUB_HOOK_PATH,
    spaceId: process.env.COHUB_HOOK_SPACE_ID,
    occurredAt: process.env.COHUB_HOOK_OCCURRED_AT,
  };
  if (name === "hook settled")
    return { ...event, sessionId: field("SESSION_ID"), turnId: field("TURN_ID") };
  if (name === "hook webhook")
    return { ...event, webhookName: field("WEBHOOK_NAME"), body: json(field("WEBHOOK_BODY")) };
  const changeCount = Number(field("FS_CHANGE_COUNT"));
  if (!Number.isSafeInteger(changeCount) || changeCount < 0)
    throw new CliError("invalid_change_count");
  return { ...event, paths: list("FS_PATHS"), kinds: list("FS_KINDS"), changeCount };
}

export function avatarBotId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(value) &&
    !/^(constructor|prototype|system|root|admin|internal|api|bots|shared|memory|goals|deliverables)$/.test(
      value,
    )
  );
}

function avatarSlot(slot: string) {
  if (!avatarSlots.includes(slot)) throw new CliError("invalid_avatar_slot");
  return slot;
}

function avatarFile(input: string) {
  const path = input.replace(/^\/workspace\//, "");
  const parts = path.split("/");
  const [root, bot, directory, turn, name] = parts;
  if (
    parts.length !== 5 ||
    root !== "bots" ||
    !avatarBotId(bot) ||
    directory !== "deliverables" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(turn) ||
    !/^[\p{L}\p{N}_()-][\p{L}\p{N}_() .+-]*\.[a-zA-Z0-9]+$/u.test(name) ||
    name.includes("..") ||
    Buffer.byteLength(name) > 255
  )
    throw new CliError("invalid_avatar_path");
  const mime = avatarTypes.get(name.slice(name.lastIndexOf(".") + 1).toLowerCase());
  if (!mime) throw new CliError("invalid_avatar_format");

  const workspace = import.meta.dirname.startsWith("/mods/") ? "/workspace" : process.cwd();
  const descriptors: number[] = [];
  try {
    // Linux O_PATH pins each component without opening a device or following a link.
    const pathOnly = 0o10000000;
    let dir = workspace;
    for (const [i, part] of parts.entries()) {
      const flags =
        pathOnly | constants.O_NOFOLLOW | (i < parts.length - 1 ? constants.O_DIRECTORY : 0);
      const fd = openSync(`${dir}/${part}`, flags);
      descriptors.push(fd);
      dir = `/proc/self/fd/${fd}`;
    }
    const before = fstatSync(descriptors[descriptors.length - 1], { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw new CliError("unsafe_avatar_file");
    if (before.size === 0n) throw new CliError("empty_avatar_file");
    if (before.size > 5n * 1024n * 1024n) throw new CliError("avatar_too_large");
    const fd = openSync(dir, constants.O_RDONLY | constants.O_NONBLOCK);
    descriptors.push(fd);
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) throw new CliError("avatar_file_changed");
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      after.nlink !== 1n ||
      readlinkSync(dir) !== `${workspace}/${path}`
    )
      throw new CliError("avatar_file_changed");
    return { path, mime, data: bytes.toString("base64") };
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("cannot_read_avatar_file");
  } finally {
    for (const fd of descriptors) closeSync(fd);
  }
}

type Call = { action: string; payload: object; deliveryKey?: string };

export async function command(args: string[]): Promise<Call> {
  const name = commandName(args);
  if (!name) throw new CliError("unknown_command");
  const { values, positionals } = parse(name, args.slice(name.split(" ").length));
  const option = (key: string) => {
    const value = values[key]?.[0];
    return typeof value === "string" ? value : undefined;
  };
  const choice = (key: string, allowed: string[]) => {
    const value = option(key);
    if (value && !allowed.includes(value)) throw new CliError(`invalid_${key}`);
    return value;
  };
  const integer = (key: string, min: number, max: number) => {
    const value = option(key);
    if (value === undefined) return;
    const number = Number(value);
    if (!/^(0|[1-9]\d*)$/.test(value) || number < min || number > max)
      throw new CliError(`invalid_${key}`);
    return number;
  };
  const id = () => {
    const value = positionals.shift();
    if (!value?.trim()) throw new CliError("missing_argument");
    return value;
  };
  const text = () => input(name, positionals.shift());
  const object = async () => {
    const data = json(await text());
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new CliError("expected_json_object");
    return data;
  };
  const send = (payload: object, action = name.replace(" ", "-"), deliveryKey?: string) => {
    if (positionals.length) throw new CliError("unexpected_argument");
    return { action, payload, deliveryKey };
  };
  switch (name) {
    case "say":
      return send({ text: await text() });
    case "card":
      return send({ spec: await object() });
    case "inbox":
    case "bot list":
    case "preferences get":
    case "artifact list":
    case "notification list":
    case "loop list":
    case "worker list":
      return send({});
    case "preferences set":
    case "bot create":
    case "loop create":
      return send(await object());
    case "bot update":
      return send({ slug: id(), patch: await object() });
    case "avatar set": {
      const slot = avatarSlot(id());
      const path = id();
      if (positionals.length) throw new CliError("unexpected_argument");
      return send({ slot, ...avatarFile(path) });
    }
    case "avatar reset":
      return send(positionals.length ? { slot: avatarSlot(id()) } : {});
    case "tell":
      return send({ toBotId: id(), goal: await text(), context: option("context") });
    case "report":
      return send({ handoffId: id(), report: await text(), artifactIds: values.artifact });
    case "steer":
      return send({ handoffId: id(), text: await text() });
    case "artifact":
      return send({ path: id() });
    case "work": {
      const slug = id();
      if (!/^[a-z0-9](?:[a-z0-9_-]{0,78}[a-z0-9])?$/.test(slug)) throw new CliError("invalid_slug");
      const title = option("title");
      if (!title) throw new CliError("missing_title");
      const file = option("file");
      const dir = option("dir");
      const port = choice("port", ["3000", "5173"]);
      if ([file, dir, port].filter(Boolean).length !== 1)
        throw new CliError("choose_one_of_file_dir_port");
      const path = file ?? dir;
      if (
        path &&
        (path.includes("\\") || path.split("/").some((part) => !part || part.startsWith(".")))
      )
        throw new CliError("invalid_work_path");
      return send({
        slug,
        targetType: file ? "file" : dir ? "directory" : "port",
        targetRef: path ?? port,
        title,
        subtitle: option("subtitle"),
        visibility: choice("visibility", ["public", "space"]),
        hideHeader: values["hide-header"]?.[0],
      });
    }
    case "memory search":
      return send({
        query: id(),
        scope: choice("scope", ["personal", "shared", "all"]),
        limit: integer("limit", 1, 50),
      });
    case "history search": {
      const bot = option("bot");
      if (bot && !/^[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(bot)) throw new CliError("invalid_bot");
      return send({
        query: id(),
        bot,
        limit: integer("limit", 1, 20),
        context: integer("context", 0, 3),
      });
    }
    case "memory list":
    case "memory learn":
    case "memory remember":
    case "memory edit":
    case "memory forget":
    case "memory log": {
      const action = name.split(" ")[1];
      const scope = choice("scope", ["personal", "shared"]) ?? "personal";
      const entry = action === "edit" || action === "forget" ? id() : undefined;
      let value = action === "forget" || action === "list" ? undefined : await text();
      if (action === "learn") {
        try {
          value = learnedClause(value);
        } catch {
          throw new CliError("invalid_clause");
        }
      }
      if (value && !safeMemoryText(value)) throw new CliError("unsafe_memory_text");
      return send({ action, scope, id: entry, text: value }, "memory");
    }
    case "notify":
      return send({
        title: await text(),
        delivery: choice("delivery", ["banner", "silent"]),
        collapseKey: option("collapse-key"),
      });
    case "notification read":
    case "loop run":
    case "loop webhook":
      return send({ id: id() });
    case "loop enable":
    case "loop disable":
      return send({ id: id(), enabled: name === "loop enable" }, "loop-update");
    case "spawn": {
      const size = option("context-window");
      if (size && (!/^[1-9]\d*$/.test(size) || !Number.isSafeInteger(Number(size))))
        throw new CliError("invalid_context_window");
      return send({
        task: await text(),
        model: option("model"),
        provider: option("provider"),
        thinkingLevel: choice("thinking-level", ["low", "medium", "high"]),
        contextWindow: size ? Number(size) : undefined,
      });
    }
    case "worker get":
      return send({ workerId: id() });
    case "worker steer":
      return send({ workerId: id(), text: await text() });
    case "wake":
      return send({ report: await text() });
    case "hook fs":
    case "hook webhook":
    case "hook settled": {
      const payload = hook(name);
      return send(payload, name.replace(" ", "-"), payload.eventId);
    }
  }
}
