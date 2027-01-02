import { BotAvatarPreset, CreateBot, type BotProfile } from "@cobo/protocol";
import { CoboError } from "@cobo/sdk";
import { BotAvatar, Button } from "@cobo/ui";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { AvatarEditor } from "./avatar-editor";
import { actionError, useCobo, useWriteKey } from "./connection";
import { createEditors } from "./editor-sessions";
import { MemberAvatar } from "./member-avatar";
import { profileChanges } from "./team-model";
import "./bot-editor.css";

const empty: CreateBot = {
  name: "",
  slug: "",
  role: "",
  instructions: "",
  antiJobs: "",
  avatar: "mint",
};
const limits = { name: 48, slug: 32, role: 160, instructions: 4000, antiJobs: 4000 };
type Field = keyof typeof limits;

const fields = Object.keys(limits) as Field[];
const useProfiles = createEditors<{ original: CreateBot; values: CreateBot }>();

export function BotEditor({ profile, close }: { profile?: BotProfile; close: () => void }) {
  const { t, api, apply, selectBot, team } = useCobo();
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const keys = useWriteKey();
  const { sessions, drafts } = useProfiles("team");
  const target = profile?.slug ?? "";
  const submission = drafts.get(target);
  const [original] = useState<CreateBot>(
    () =>
      submission?.value.original ??
      (profile
        ? {
            name: profile.name,
            slug: profile.slug,
            role: profile.role,
            instructions: profile.instructions,
            antiJobs: profile.antiJobs,
            avatar: profile.avatar,
          }
        : empty),
  );
  const [values, setValues] = useState(submission?.value.values ?? original);
  const busy = !!submission?.busy;
  const failure = submission?.failure;
  const conflict = !profile && failure instanceof CoboError && failure.code === "conflict";
  const error = submission && "failure" in submission && !conflict && actionError(failure, t);
  const [invalid, setInvalid] = useState<{ field: Field; message: string }>();
  const labels = {
    name: t("名称", "Name"),
    slug: t("成员标识", "Handle"),
    role: t("一句话角色", "Role"),
    instructions: t("工作指令", "Instructions"),
    antiJobs: t("反职责", "What not to do"),
  };
  const presets = {
    cos: t("琥珀", "Amber"),
    pm: t("天蓝", "Sky"),
    mint: t("薄荷", "Mint"),
    plum: t("梅紫", "Plum"),
    coral: t("珊瑚", "Coral"),
    indigo: t("靛蓝", "Indigo"),
  };
  const taken = t("标识已被使用，请换一个。", "Handle taken. Try another.");
  useLayoutEffect(() => {
    form.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
  }, []);
  const fieldError = conflict ? { field: "slug", message: taken } : invalid;
  useLayoutEffect(() => {
    if (invalid || conflict)
      form.current?.querySelector<HTMLElement>(".profile-field [aria-invalid=true]")?.focus();
  }, [invalid, conflict]);
  const wasBusy = useRef(false);
  useLayoutEffect(() => {
    if (wasBusy.current && !submission && form.current?.closest("dialog[open]")) {
      if (!profile) selectBot(values.slug);
      close();
    }
    wasBusy.current = busy;
  }, [busy, submission, profile, selectBot, values.slug, close]);

  function change(next: CreateBot) {
    if (submission) sessions.edit(target, { original, values: next });
    setValues(next);
  }

  function save() {
    if (busy) return;
    const parsed = CreateBot.safeParse(values);
    if (!parsed.success) {
      const field = fields.find((name) =>
        parsed.error.issues.some((issue) => issue.path[0] === name),
      )!;
      const message =
        field === "slug"
          ? t("请换个标识，如 research-2。", "Try a handle like research-2.")
          : values[field].length > limits[field]
            ? t(`最多 ${limits[field]} 字。`, `Limit: ${limits[field]} characters.`)
            : !values[field].trim()
              ? t("请填写此项。", "Required.")
              : t("请只写一行。", "Use a single line.");
      setInvalid({ field, message });
      return;
    }
    const data = parsed.data;
    if (!profile && !submission && team.some((bot) => bot.slug === data.slug)) {
      setInvalid({ field: "slug", message: taken });
      return;
    }
    const patch = profileChanges(original, data);
    if (profile && !Object.keys(patch).length) {
      sessions.cancel(target);
      return close();
    }
    setInvalid(undefined);
    void sessions.submit(target, { original, values }, keys, ({ keyFor }) =>
      apply(profile ? api.updateBot(original.slug, patch) : api.createBot(data, keyFor(data))),
    );
  }

  return (
    <form
      ref={form}
      className="bot-editor"
      aria-label={profile ? t("编辑成员", "Edit teammate") : t("新建成员", "New teammate")}
      method="post"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <fieldset disabled={busy} aria-busy={busy}>
        <legend>{profile ? t("内置头像", "Preset avatar") : t("头像", "Avatar")}</legend>
        <div className="portraits">
          {BotAvatarPreset.options.map((preset) => (
            <label key={preset} title={presets[preset]}>
              <input
                type="radio"
                name="avatar"
                aria-label={presets[preset]}
                value={preset}
                checked={values.avatar === preset}
                onChange={() => change({ ...values, avatar: preset })}
              />
              <BotAvatar preset={preset} size={36} />
            </label>
          ))}
        </div>
      </fieldset>
      {profile && <AvatarEditor profile={profile} />}
      {fields.map((field) => {
        const slug = field === "slug";
        const identifier = `${id}-${field}`;
        const warning = fieldError?.field === field ? fieldError.message : "";
        const props = {
          id: identifier,
          name: field,
          value: values[field],
          disabled: busy,
          required: true,
          "aria-invalid": !!warning,
          "aria-describedby": warning ? `${identifier}-error` : undefined,
          onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
            if (warning) setInvalid(undefined);
            change({ ...values, [field]: event.target.value });
          },
        };
        return (
          <div key={field} className="profile-field">
            <div className="row">
              <label htmlFor={identifier}>{labels[field]}</label>
              {warning ? (
                <span className="field-warning" id={`${identifier}-error`} role="alert">
                  {warning}
                </span>
              ) : (
                <span className="muted">
                  {slug && profile
                    ? t("不可更改", "Permanent")
                    : `${values[field].length}/${limits[field]}`}
                </span>
              )}
            </div>
            {field === "instructions" || field === "antiJobs" ? (
              <textarea {...props} rows={field === "instructions" ? 5 : 3} />
            ) : (
              <input
                {...props}
                type="text"
                readOnly={slug && !!profile}
                autoComplete="off"
                {...(slug && { autoCapitalize: "none", autoCorrect: "off", spellCheck: false })}
              />
            )}
          </div>
        );
      })}
      <div className="profile-submit">
        {error && <p role="alert">{error}</p>}
        {busy ? (
          <div className="profile-preview" role="status">
            {profile ? (
              <MemberAvatar bot={{ ...profile, avatar: values.avatar }} size={36} />
            ) : (
              <BotAvatar preset={values.avatar} size={36} />
            )}
            <div>
              <strong>
                <bdi>{values.name}</bdi>
              </strong>
              <bdi className="muted">{values.role}</bdi>
            </div>
            <span className="muted">
              {profile ? t("保存中…", "Saving…") : t("创建中…", "Creating…")}
            </span>
          </div>
        ) : (
          <Button type="submit" tone="primary">
            {profile ? t("保存", "Save") : t("创建", "Create")}
          </Button>
        )}
      </div>
    </form>
  );
}
