import { applyEvent, Cursor, WorkbenchEvent, type WorkbenchSnapshot } from "@cobo/protocol";
import {
  EventSourceParserStream,
  ParseError,
  type EventSourceMessage,
} from "eventsource-parser/stream";
import { CoboError, type RequestApi, validate } from "./http";

function applyFrame(current: WorkbenchSnapshot, frame: EventSourceMessage) {
  try {
    const id = Cursor.parse(Number(frame.id));
    if (String(id) !== frame.id) throw new Error();
    const event = WorkbenchEvent.parse(JSON.parse(frame.data));
    return applyEvent(current, id, event);
  } catch {
    throw new CoboError("invalid_response");
  }
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function* watch(
  request: RequestApi,
  initial: WorkbenchSnapshot,
  signal: AbortSignal,
  retryMs: number,
) {
  validate(Cursor, initial.cursor);
  let current = initial;
  let backoff = retryMs;
  while (!signal.aborted) {
    try {
      const response = await request("/events", {
        headers: { Accept: "text/event-stream", "Last-Event-ID": String(current.cursor) },
        signal,
      });
      if (response.status === 204) return;
      if (
        !response.body ||
        !/^text\/event-stream(?:;|$)/i.test(response.headers.get("content-type") ?? "")
      ) {
        await response.body?.cancel().catch(() => {});
        throw new CoboError("invalid_response", response.status);
      }
      const events = response.body
        .pipeThrough(new TextDecoderStream(), { signal })
        .pipeThrough(
          new EventSourceParserStream({ maxBufferSize: 8 * 1024 * 1024, onError: "terminate" }),
        );
      for await (const frame of events) {
        if (signal.aborted) return;
        const next = applyFrame(current, frame);
        if (next === current) continue;
        current = next;
        backoff = retryMs;
        yield current;
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ParseError) throw new CoboError("invalid_response");
      if (
        error instanceof CoboError &&
        error.code !== "network" &&
        error.status < 500 &&
        error.status !== 429
      )
        throw error;
    }
    if (signal.aborted) return;
    await delay(backoff, signal);
    backoff = Math.min(30000, backoff * 2);
  }
}
