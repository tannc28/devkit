import { forwardRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from "react";
import { Tooltip as RTooltip } from "radix-ui";

type Size = "sm" | "md" | "lg";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "default" | "primary" | "ghost" | "danger";
  size?: Size;
  icon?: ReactNode;
  loading?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "default", size = "md", icon, loading, children, disabled, ...rest },
  ref,
) {
  return (
    <button ref={ref} className="dk-btn" data-variant={variant} data-size={size} disabled={disabled || loading} {...rest}>
      {loading ? <Spinner /> : icon}
      {children}
    </button>
  );
});

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  shortcut?: string;
  variant?: ButtonProps["variant"];
  size?: Size;
}

/** Square icon-only button; `label` becomes the accessible name and the tooltip. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, shortcut, variant = "ghost", size = "md", children, ...rest },
  ref,
) {
  return (
    <Tooltip content={label} shortcut={shortcut}>
      <button ref={ref} className="dk-btn" data-variant={variant} data-size={size} data-icon-only aria-label={label} {...rest}>
        {children}
      </button>
    </Tooltip>
  );
});

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  icon?: ReactNode;
  suffix?: ReactNode;
  mono?: boolean;
  invalid?: boolean;
  size?: "sm" | "md";
  wrapperClassName?: string;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { icon, suffix, mono, invalid, size = "md", wrapperClassName, style, ...rest },
  ref,
) {
  return (
    <div
      className={"dk-input " + (wrapperClassName ?? "")}
      data-mono={mono || undefined}
      data-invalid={invalid || undefined}
      data-size={size}
      style={style}
    >
      {icon}
      <input ref={ref} spellCheck={false} autoComplete="off" aria-invalid={invalid || undefined} {...rest} />
      {suffix}
    </div>
  );
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea(props, ref) {
  return <textarea ref={ref} className="dk-textarea" spellCheck={false} {...props} />;
});

export function Field({ label, hint, error, children, htmlFor }: { label: string; hint?: ReactNode; error?: string; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="dk-field">
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {error ? <span className="dk-field-error">{error}</span> : hint ? <span className="dk-field-hint">{hint}</span> : null}
    </div>
  );
}

export type Tone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";

export function Badge({ tone = "neutral", children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return (
    <span className="dk-badge" data-tone={tone} title={title}>
      {children}
    </span>
  );
}

const METHOD_VAR: Record<string, string> = {
  GET: "--method-get",
  POST: "--method-post",
  PUT: "--method-put",
  PATCH: "--method-patch",
  DELETE: "--method-delete",
};

export function MethodBadge({ method }: { method: string }) {
  const m = method.toUpperCase();
  return (
    <span className="dk-method" style={{ color: `var(${METHOD_VAR[m] ?? "--method-other"})` }}>
      {m === "DELETE" ? "DEL" : m === "OPTIONS" ? "OPT" : m}
    </span>
  );
}

const isMac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);

/** Renders "Mod+K" as ⌘ K on macOS and Ctrl K elsewhere. */
export function Kbd({ keys }: { keys: string }) {
  const parts = keys.split("+").map((k) => (k === "Mod" ? (isMac ? "⌘" : "Ctrl") : k === "Shift" ? "⇧" : k === "Enter" ? "↵" : k === "Alt" ? (isMac ? "⌥" : "Alt") : k));
  return (
    <span className="dk-kbd-group" aria-label={keys}>
      {parts.map((p, i) => (
        <kbd key={i} className="dk-kbd">
          {p}
        </kbd>
      ))}
    </span>
  );
}

export function Spinner({ size }: { size?: "sm" | "lg" }) {
  return <span className="dk-spinner" data-size={size} role="status" aria-label="Loading" />;
}

export function Skeleton({ width = "100%", height = 14, radius }: { width?: number | string; height?: number | string; radius?: number }) {
  return <div className="dk-skeleton" style={{ width, height, borderRadius: radius }} aria-hidden />;
}

export function Progress({ value }: { value: number }) {
  return (
    <div className="dk-progress" role="progressbar" aria-valuenow={Math.round(value)} aria-valuemin={0} aria-valuemax={100}>
      <div style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
    </div>
  );
}

export function EmptyState({ icon, title, description, action, size }: { icon?: ReactNode; title: ReactNode; description?: ReactNode; action?: ReactNode; size?: "sm" }) {
  if (size === "sm")
    return (
      <div className="dk-empty" data-size="sm">
        {icon}
        <div>{title}</div>
        {action}
      </div>
    );
  return (
    <div className="dk-empty">
      {icon && <div className="dk-empty-icon">{icon}</div>}
      <div className="dk-empty-title">{title}</div>
      {description && <div className="dk-empty-desc">{description}</div>}
      {action}
    </div>
  );
}

export function Callout({ tone = "info", icon, children }: { tone?: "info" | "success" | "warning" | "danger"; icon?: ReactNode; children: ReactNode }) {
  return (
    <div className="dk-callout" data-tone={tone} role={tone === "danger" ? "alert" : "note"}>
      {icon}
      <div>{children}</div>
    </div>
  );
}

export function Tooltip({ content, shortcut, children, side = "top" }: { content: ReactNode; shortcut?: string; children: ReactNode; side?: "top" | "right" | "bottom" | "left" }) {
  return (
    <RTooltip.Root>
      <RTooltip.Trigger asChild>{children}</RTooltip.Trigger>
      <RTooltip.Portal>
        <RTooltip.Content className="dk-tooltip" side={side} sideOffset={6}>
          {content}
          {shortcut && <Kbd keys={shortcut} />}
        </RTooltip.Content>
      </RTooltip.Portal>
    </RTooltip.Root>
  );
}

export const TooltipProvider = RTooltip.Provider;

export function Toolbar({ children, title }: { children?: ReactNode; title?: ReactNode }) {
  return (
    <div className="dk-toolbar" role="toolbar">
      {title && <div className="dk-toolbar-title">{title}</div>}
      {children}
    </div>
  );
}

export function ToolbarSeparator() {
  return <div className="dk-toolbar-sep" role="separator" />;
}

export function Panel({ title, actions, children, className }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={"dk-panel " + (className ?? "")}>
      {(title || actions) && <PanelHeader title={title} actions={actions} />}
      <div className="dk-panel-body">{children}</div>
    </section>
  );
}

/** The one header row every left panel starts with: 36 px, title on the left, actions on the right. */
export function PanelHeader({ title, actions, children }: { title?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <header className="dk-panel-header">
      {title !== undefined && <span className="dk-panel-title grow">{title}</span>}
      {children}
      {actions}
    </header>
  );
}

/** A small coloured dot for connection state in lists and the status bar. */
export function StatusDot({ tone = "neutral" }: { tone?: "neutral" | "success" | "warning" | "danger" }) {
  return <span className="dk-dot" data-tone={tone} aria-hidden />;
}

export function StatusBar({ children }: { children: ReactNode }) {
  return (
    <footer className="dk-statusbar" role="status">
      {children}
    </footer>
  );
}

export function StatusItem({ icon, children, title }: { icon?: ReactNode; children: ReactNode; title?: string }) {
  return (
    <span className="dk-statusbar-item" title={title}>
      {icon}
      {children}
    </span>
  );
}
