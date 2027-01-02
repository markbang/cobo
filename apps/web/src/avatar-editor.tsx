import { AVATAR_MAX_BYTES, AvatarMime, AvatarSlot, type BotProfile } from "@cobo/protocol";
import { CoboError } from "@cobo/sdk";
import { Eye, RotateCcw, Upload, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { actionError, useCobo, useWriteKey } from "./connection";
import { createEditors } from "./editor-sessions";
import { MemberAvatar } from "./member-avatar";
import "./avatar-editor.css";

const useAvatars = createEditors<{ slot?: AvatarSlot; size?: number }>();
const images = AvatarMime.options
  .filter((mime) => mime.startsWith("image/") && mime !== "image/apng")
  .join(",");
const media = AvatarMime.options.join(",");

export function AvatarEditor({ profile }: { profile: BotProfile }) {
  const { api, apply, snapshot, t } = useCobo();
  const { slug, appearance } = profile;
  const viewer = snapshot!.viewer.id;
  const id = useId();
  const keys = useWriteKey();
  const { drafts, sessions } = useAvatars("avatars");
  const draft = drafts.get(slug);
  const [preview, setPreview] = useState<AvatarSlot>();
  const focusAfterReset = useRef<AvatarSlot | null>(null);
  const failed = draft && !draft.busy;
  const revision =
    failed &&
    (draft.value.slot
      ? appearance?.[draft.value.slot]?.id
      : AvatarSlot.options.map((slot) => appearance?.[slot]?.id).join());
  useLayoutEffect(() => {
    if (!failed) return;
    return () => sessions.cancel(slug);
  }, [failed, revision, sessions, slug]);
  useLayoutEffect(() => {
    if (draft?.busy || !focusAfterReset.current) return;
    if (document.activeElement === document.body)
      document.getElementById(`${id}-${focusAfterReset.current}`)?.focus();
    focusAfterReset.current = null;
  }, [draft, id]);
  const labels = {
    still: t("静态", "Still"),
    idle: t("空闲", "Idle"),
    thinking: t("思考中", "Thinking"),
    working: t("处理中", "Working"),
    waiting: t("等待", "Waiting"),
    error: t("异常", "Error"),
  };

  function update(slot?: AvatarSlot, file?: File) {
    if (!file && (!slot || slot === preview)) setPreview(undefined);
    void sessions.submit(slug, { slot, size: file?.size }, keys, () =>
      apply(
        slot && file
          ? api.setAvatar(slug, slot, file, viewer)
          : api.resetAvatar(slug, viewer, slot),
      ),
    );
  }

  function reset(event: MouseEvent<HTMLButtonElement>, slot?: AvatarSlot) {
    if (event.detail === 0 && document.activeElement === event.currentTarget)
      focusAfterReset.current = slot ?? "still";
    update(slot);
  }

  function feedback(slot?: AvatarSlot) {
    if (!draft || draft.busy || draft.value.slot !== slot) return null;
    const { failure, value } = draft;
    const message =
      value.size !== undefined && failure instanceof CoboError && failure.code === "invalid_request"
        ? value.size > AVATAR_MAX_BYTES
          ? t("文件不能超过 5 MB。", "Maximum file size: 5 MB.")
          : slot === "still"
            ? t("请选择有效的静态图片。", "Choose a valid still image.")
            : t("请选择有效的图片或无声短视频。", "Choose a valid image or silent clip.")
        : actionError(failure, t);
    return (
      <span role="alert" id={`${id}-error`}>
        {message}
      </span>
    );
  }

  const restore = t("恢复内置头像", "Restore preset avatar");
  return (
    <fieldset className="avatar-editor" disabled={draft?.busy} aria-busy={draft?.busy}>
      <legend>{t("自定义形象", "Custom avatars")}</legend>
      {draft?.busy ? (
        <span className="muted" role="status">
          {t("保存中…", "Saving…")}
        </span>
      ) : (
        appearance && (
          <button
            type="button"
            onClick={(event) => reset(event)}
            aria-label={restore}
            title={restore}
          >
            <RotateCcw size={15} />
            {t("恢复内置头像", "Restore preset")}
          </button>
        )
      )}
      {feedback()}
      {AvatarSlot.options.map((slot) => {
        const name = labels[slot];
        const current = appearance?.[slot];
        const selected = preview === slot;
        const upload = t(`上传${name}形象`, `Upload ${name} avatar`);
        const remove = t(`移除${name}形象`, `Remove ${name} avatar`);
        const view = t(`预览${name}形象`, `Preview ${name} avatar`);
        const invalid =
          draft?.value.slot === slot && draft.value.size !== undefined && "failure" in draft;
        return (
          <div key={slot}>
            <div className="avatar-slot">
              <label htmlFor={`${id}-${slot}`} title={upload}>
                <Upload size={17} />
                {name}
                <input
                  type="file"
                  id={`${id}-${slot}`}
                  aria-label={upload}
                  aria-invalid={invalid || undefined}
                  aria-describedby={invalid ? `${id}-error` : undefined}
                  accept={slot === "still" ? images : media}
                  onChange={({ currentTarget }) => {
                    const file = currentTarget.files?.[0];
                    currentTarget.value = "";
                    if (file) update(slot, file);
                  }}
                />
              </label>
              {current && (
                <button
                  type="button"
                  aria-label={view}
                  title={view}
                  aria-pressed={selected}
                  onClick={() => setPreview(selected ? undefined : slot)}
                >
                  {selected ? (
                    <MemberAvatar
                      preview
                      bot={{
                        ...profile,
                        status: slot === "still" || slot === "idle" ? "done" : slot,
                        appearance: slot === "still" ? { still: current } : appearance,
                      }}
                      size={44}
                    />
                  ) : (
                    <Eye size={18} />
                  )}
                </button>
              )}
              {current && (
                <button
                  type="button"
                  aria-label={remove}
                  title={remove}
                  onClick={(event) => reset(event, slot)}
                >
                  <X size={17} />
                </button>
              )}
            </div>
            {feedback(slot)}
          </div>
        );
      })}
    </fieldset>
  );
}
