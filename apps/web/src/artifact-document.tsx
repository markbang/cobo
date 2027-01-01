import type { Preferences } from "@cobo/protocol";
import type { Preview } from "./artifact-preview";
import { Prose } from "./prose";

export function ArtifactDocument({
  preview,
  name,
  excerpt,
  preferences,
}: {
  preferences: Pick<Preferences, "locale" | "theme">;
  preview: Exclude<Preview, { kind: "image" }>;
  name: string;
  excerpt: boolean;
}) {
  if (preview.kind === "html")
    return (
      <iframe
        title={name}
        sandbox=""
        referrerPolicy="no-referrer"
        inert={excerpt}
        tabIndex={excerpt ? -1 : undefined}
        srcDoc={preview.render(preferences)}
      />
    );
  const limit = 1536;
  const end = (preview.text.codePointAt(limit - 1) ?? 0) > 0xffff ? limit - 1 : limit;
  const text = excerpt ? preview.text.slice(0, end) : preview.text;
  if (preview.kind === "markdown") return <Prose text={text} preview />;
  return (
    <pre>
      <code>{text}</code>
    </pre>
  );
}
