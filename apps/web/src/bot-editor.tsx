import { BotAvatarPreset, CreateBot, type BotProfile } from "@cobo/protocol";
import { CoboError } from "@cobo/sdk";
import { BotAvatar, Button } from "@cobo/ui";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { actionError, useCobo } from "./connection";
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

export function BotEditor({ profile, close }: { profile?: BotProfile; close: () => void }) {
  const { t, api, apply, selectBot, team } = useCobo();
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const [original] = useState<CreateBot>(() =>
    profile
      ? {
          name: profile.name,
          slug: profile.slug,
          role: profile.role,
          instructions: profile.instructions,
          antiJobs: profile.antiJobs,
          avatar: profile.avatar,
        }
      : empty,
  );
  const [values, setValues] = useState(original);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [invalid, setInvalid] = useState<{ field: Field; message: string }>();
  const labels = {
    name: t("名称", "Name"),
    slug: t("成员标识", "Handle"),
    role: t("一句话角色", "Role"),
    instructions: t("工作指令", "Instructions"),
    antiJobs: t("反职责", "What not to do"),
  };
  const hints: Partial<Record<Field, string>> = {
    slug: profile
      ? undefined
      : t(
          "2–32 位，小写字母开头，可含数字和短横线，不能以短横线结尾。创建后不可改。",
          "2–32 lowercase letters, digits or hyphens. Start with a letter, end with a letter or digit. Permanent.",
        ),
    role: t(
      "主要负责什么？例如：校对文稿。",
      "What do they own? For example, proofreading drafts.",
    ),
    antiJobs: t(
      "不做什么，该转给谁？例如：不排期，交给 PM。",
      "What should they hand off, and to whom? For example, leave scheduling to PM.",
    ),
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
  useLayoutEffect(() => {
    if (invalid) form.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus();
  }, [invalid]);

  async function save() {
    if (busy) return;
    setError("");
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
    if (!profile && team.some((bot) => bot.slug === data.slug)) {
      setInvalid({ field: "slug", message: taken });
      return;
    }
    const patch = profileChanges(original, data);
    if (profile && !Object.keys(patch).length) return close();
    setBusy(true);
    try {
      await apply(profile ? api.updateBot(original.slug, patch) : api.createBot(data));
      if (form.current?.closest("dialog[open]")) {
        if (!profile) selectBot(data.slug);
        close();
      }
    } catch (cause) {
      if (!profile && cause instanceof CoboError && cause.code === "conflict")
        setInvalid({ field: "slug", message: taken });
      else setError(actionError(cause, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      ref={form}
      className="bot-editor"
      aria-label={profile ? t("编辑成员", "Edit teammate") : t("新建成员", "New teammate")}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <fieldset disabled={busy}>
        <legend>{t("头像", "Avatar")}</legend>
        <div className="portraits">
          {BotAvatarPreset.options.map((preset) => (
            <label key={preset} title={presets[preset]}>
              <input
                type="radio"
                name="avatar"
                aria-label={presets[preset]}
                value={preset}
                checked={values.avatar === preset}
                onChange={() => setValues({ ...values, avatar: preset })}
              />
              <BotAvatar preset={preset} size={36} />
            </label>
          ))}
        </div>
      </fieldset>
      {fields.map((field) => {
        const slug = field === "slug";
        const identifier = `${id}-${field}`;
        const warning = invalid?.field === field ? invalid.message : "";
        const hint = hints[field];
        const props = {
          id: identifier,
          name: field,
          value: values[field],
          disabled: busy,
          required: true,
          "aria-invalid": !!warning,
          "aria-describedby":
            [hint && `${identifier}-hint`, warning && `${identifier}-error`]
              .filter(Boolean)
              .join(" ") || undefined,
          onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
            if (warning) setInvalid(undefined);
            setValues({ ...values, [field]: event.target.value });
          },
        };
        return (
          <div key={field} className="profile-field">
            <div className="row">
              <label htmlFor={identifier}>{labels[field]}</label>
              {warning ? (
                <span className="field-warning" id={`${identifier}-error`}>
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
            {hint && (
              <p id={`${identifier}-hint`} className="muted">
                {hint}
              </p>
            )}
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
        <Button type="submit" tone="primary" disabled={busy} aria-busy={busy}>
          {profile ? t("保存", "Save") : t("创建", "Create")}
        </Button>
      </div>
    </form>
  );
}
