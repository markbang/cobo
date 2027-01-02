import * as stylex from "@stylexjs/stylex";
import type { SwitchOptions } from "@ui-sdk/core/switch";
import { Button as Control } from "@ui-sdk/react/button";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import { X } from "lucide-react";
import { useId, useLayoutEffect, useRef, type ComponentProps, type ReactNode } from "react";
import { tokens } from "./tokens.stylex";

export { BotAvatar } from "./bot-avatar";

const styles = stylex.create({
  button: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: { default: 8, "@media (max-width:640px)": 6 },
    paddingInline: { default: 14, "@media (max-width:640px)": 10 },
    minHeight: { default: 40, "@media (pointer:coarse)": 44 },
    borderRadius: tokens["--radius"],
    fontSize: 14,
    fontWeight: 550,
    transition: "background-color 140ms, color 140ms",
  },
  quiet: { backgroundColor: { default: "transparent", ":hover": tokens["--soft"] } },
  choice: {
    backgroundColor: { default: tokens["--surface"], ":hover": tokens["--accent"] },
    color: { default: tokens["--accent"], ":hover": tokens["--on-accent"] },
  },
  soft: { backgroundColor: { default: tokens["--soft"], ":hover": tokens["--line"] } },
  primary: { backgroundColor: tokens["--accent"], color: tokens["--on-accent"] },
  danger: { backgroundColor: tokens["--danger"], color: tokens["--on-accent"] },
  icon: { paddingInline: 0, minWidth: { default: 40, "@media (pointer:coarse)": 44 } },
});

type ButtonProps = ComponentProps<typeof Control> & {
  tone?: "quiet" | "soft" | "primary" | "danger" | "choice";
  icon?: boolean;
};

export function Button({ tone = "quiet", icon, ...props }: ButtonProps) {
  return <Control {...stylex.props(styles.button, styles[tone], icon && styles.icon)} {...props} />;
}

export function Toggle({
  label,
  ...props
}: Pick<SwitchOptions, "checked" | "onCheckedChange" | "disabled"> & { label: string }) {
  return (
    <Switch className="toggle" aria-label={label} {...props}>
      <SwitchThumb />
    </Switch>
  );
}

export function Drawer({
  title,
  open,
  closeLabel,
  onClose,
  className,
  modal = true,
  children,
}: {
  open: boolean;
  title: string;
  closeLabel: string;
  onClose: () => void;
  className?: string;
  modal?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const opening = open && !wasOpen.current;
    wasOpen.current = open;
    if (!open) {
      dialog.close();
      return;
    }
    if (modal === dialog.matches(":modal") && dialog.open) return;
    function show() {
      // A native dismissal removes `open` before the queued close event reaches React.
      if (!opening && !dialog.open) return;
      const focused = document.activeElement;
      dialog.close();
      if (modal) dialog.showModal();
      else dialog.show();
      if (focused instanceof HTMLElement && dialog.contains(focused))
        focused.focus({ preventScroll: true });
    }
    // On rotation, don't put a parent drawer above an open preview.
    const preview = dialog.querySelector("dialog:modal");
    if (preview) {
      preview.addEventListener("close", show, { once: true });
      return () => preview.removeEventListener("close", show);
    }
    show();
  }, [open, modal]);
  useLayoutEffect(() => {
    if (!open || modal || "closedBy" in HTMLDialogElement.prototype) return;
    function escape(event: KeyboardEvent) {
      if (
        event.key !== "Escape" ||
        event.isComposing ||
        event.defaultPrevented ||
        document.querySelector("dialog:modal")
      )
        return;
      event.preventDefault();
      ref.current?.close();
    }
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [open, modal]);
  return (
    <dialog
      ref={ref}
      className={className}
      inert={!open}
      aria-hidden={!open || undefined}
      closedby={modal ? "any" : "closerequest"}
      aria-labelledby={heading}
      onClose={(event) => {
        if (event.target === event.currentTarget && !event.currentTarget.open && open) onClose();
      }}
    >
      <header>
        <h1 id={heading}>{title}</h1>
        <form method="dialog">
          <Button icon type="submit" aria-label={closeLabel}>
            <X size={20} />
          </Button>
        </form>
      </header>
      <div className="drawer-content">{children}</div>
    </dialog>
  );
}

export function CoboMark({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 40 40" aria-hidden="true">
      <path
        fill="var(--brand)"
        d="M2 14Q5 25 11 29Q20 36 29 29Q33 26 34 19L40 16L34 14C31 7 24 7 20 13L15 20Z"
      />
      <path fill="var(--wing)" d="M23 24Q16 8 5 5Q6 22 15 26Q19 28 23 24Z" />
      <circle fill="var(--paper)" cx="28.5" cy="14.5" r="1.8" />
    </svg>
  );
}
