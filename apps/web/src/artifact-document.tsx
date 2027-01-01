import type { Preview } from "./artifact-preview";
import { Prose } from "./prose";

export function ArtifactDocument({
  preview,
  name,
  excerpt,
}: {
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
        srcDoc={preview.text}
      />
    );
  const text = excerpt ? preview.text.slice(0, 1536) : preview.text;
  if (preview.kind === "markdown") return <Prose text={text} preview />;
  return (
    <pre>
      <code>{text}</code>
    </pre>
  );
}
