import type { WorkbenchSnapshot } from "@cobo/protocol";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Connection, useConnection, useWriteKey } from "./connection";
import { createEditors } from "./editor-sessions";

const useNotes = createEditors<string>();

function openEditors() {
  const snapshot: WorkbenchSnapshot = {
    cursor: 1,
    viewer: {
      id: "alice",
      displayName: "Alice",
      preferences: { locale: "en", theme: "system", notifications: true },
    },
    thread: [],
    decisions: [],
    notifications: [],
    memory: [],
    loops: [],
    artifacts: [],
  };
  const editors: {
    sessions: ReturnType<typeof useNotes>["sessions"];
    keys: ReturnType<typeof useWriteKey>;
  }[] = [];
  function Editor({ scope }: { scope: string }) {
    const { sessions } = useNotes(scope);
    const keys = useWriteKey();
    editors.push({ sessions, keys });
    return null;
  }
  function Desk() {
    const connection = useConnection();
    const other = { ...snapshot, viewer: { ...snapshot.viewer, id: "bob" } };
    return (
      <>
        <Connection value={{ ...connection, snapshot }}>
          <Editor scope="cos" />
          <Editor scope="cos" />
          <Editor scope="shared" />
        </Connection>
        <Connection value={{ ...connection, snapshot: other }}>
          <Editor scope="cos" />
        </Connection>
      </>
    );
  }
  renderToStaticMarkup(<Desk />);
  return editors;
}

test("two memory panels share one pending submission, never another scope's draft", async () => {
  const [drawer, details, shared, other] = openEditors();
  const gate = Promise.withResolvers<void>();
  const text = "  报告\n\tsecond line  \n";
  const first = drawer.sessions.submit("", text, drawer.keys, () => gate.promise);
  expect(details.sessions.read().get("")).toMatchObject({ value: text, busy: true });
  expect(shared.sessions.read().size).toBe(0);
  expect(other.sessions.read().size).toBe(0);
  details.sessions.edit("another", "independent");
  let repeats = 0;
  await details.sessions.submit("", text, details.keys, async () => {
    repeats++;
  });
  expect(repeats).toBe(0);
  details.sessions.cancel("");
  const failure = new Error("offline");
  gate.reject(failure);
  await first;
  expect(drawer.sessions.read().get("another")?.value).toBe("independent");
  expect(details.sessions.read().get("")).toMatchObject({ value: text, busy: false, failure });
});

test("retrying the original create from another panel reuses its key until success or cancel", async () => {
  const [drawer, details] = openEditors();
  const sent: string[] = [];
  async function save(panel: typeof drawer, text: string, fail: boolean) {
    panel.sessions.edit("", text);
    await panel.sessions.submit("", text, panel.keys, async ({ keyFor }) => {
      sent.push(keyFor({ text }).clientRequestId);
      if (fail) throw new Error("offline");
    });
  }
  await save(drawer, "a", true);
  await save(details, "b", true);
  await save(details, "a", false);
  expect(sent[0]).not.toBe(sent[1]);
  expect(sent[2]).toBe(sent[0]);
  expect(drawer.sessions.read().size).toBe(0);
  await save(drawer, "a", true);
  expect(sent[3]).not.toBe(sent[0]);
  details.sessions.cancel("");
  await save(drawer, "a", false);
  expect(sent[4]).not.toBe(sent[3]);
});
