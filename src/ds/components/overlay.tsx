import { useSyncExternalStore, type ReactNode } from "react";
import { Dialog as RDialog, ContextMenu as RContextMenu, DropdownMenu, Popover as RPopover } from "radix-ui";
import { X, CheckCircle2, AlertTriangle, Info, XCircle } from "lucide-react";
import { Kbd } from "./basic";

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  size,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  size?: "md" | "lg";
}) {
  return (
    <RDialog.Root open={open} onOpenChange={onOpenChange}>
      <RDialog.Portal>
        <RDialog.Overlay className="dk-overlay" />
        <RDialog.Content className="dk-dialog" data-size={size} aria-describedby={description ? undefined : undefined}>
          <div className="dk-dialog-header">
            <RDialog.Title className="dk-dialog-title grow">{title}</RDialog.Title>
            <RDialog.Close className="dk-btn" data-variant="ghost" data-size="sm" data-icon-only aria-label="Close">
              <X size={14} />
            </RDialog.Close>
          </div>
          {description ? <RDialog.Description className="dk-dialog-desc">{description}</RDialog.Description> : <RDialog.Description className="sr-only">{title}</RDialog.Description>}
          {children && <div className="dk-dialog-body">{children}</div>}
          {footer && <div className="dk-dialog-footer">{footer}</div>}
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}

export function Drawer({ open, onOpenChange, title, children, side = "right", width }: { open: boolean; onOpenChange: (v: boolean) => void; title: ReactNode; children: ReactNode; side?: "left" | "right"; width?: number }) {
  return (
    <RDialog.Root open={open} onOpenChange={onOpenChange}>
      <RDialog.Portal>
        <RDialog.Overlay className="dk-overlay" />
        <RDialog.Content className="dk-drawer" data-side={side} style={{ width }}>
          <div className="dk-dialog-header" style={{ borderBottom: "1px solid var(--border-subtle)", paddingBottom: 12 }}>
            <RDialog.Title className="dk-dialog-title grow">{title}</RDialog.Title>
            <RDialog.Close className="dk-btn" data-variant="ghost" data-size="sm" data-icon-only aria-label="Close">
              <X size={14} />
            </RDialog.Close>
          </div>
          <RDialog.Description className="sr-only">{title}</RDialog.Description>
          <div className="dk-dialog-body grow">{children}</div>
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}

export interface MenuItem {
  label: ReactNode;
  icon?: ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect?: () => void;
  separator?: boolean;
}

export function ContextMenu({ items, children }: { items: MenuItem[]; children: ReactNode }) {
  return (
    <RContextMenu.Root>
      <RContextMenu.Trigger asChild>{children}</RContextMenu.Trigger>
      <RContextMenu.Portal>
        <RContextMenu.Content className="dk-menu">
          {items.map((it, i) =>
            it.separator ? (
              <RContextMenu.Separator key={i} className="dk-menu-sep" />
            ) : (
              <RContextMenu.Item key={i} className="dk-menu-item" data-danger={it.danger || undefined} disabled={it.disabled} onSelect={it.onSelect}>
                {it.icon}
                {it.label}
                {it.shortcut && <Kbd keys={it.shortcut} />}
              </RContextMenu.Item>
            ),
          )}
        </RContextMenu.Content>
      </RContextMenu.Portal>
    </RContextMenu.Root>
  );
}

export function Menu({ items, trigger, align = "start" }: { items: MenuItem[]; trigger: ReactNode; align?: "start" | "end" }) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="dk-menu" align={align} sideOffset={4}>
          {items.map((it, i) =>
            it.separator ? (
              <DropdownMenu.Separator key={i} className="dk-menu-sep" />
            ) : (
              <DropdownMenu.Item key={i} className="dk-menu-item" data-danger={it.danger || undefined} disabled={it.disabled} onSelect={it.onSelect}>
                {it.icon}
                {it.label}
                {it.shortcut && <Kbd keys={it.shortcut} />}
              </DropdownMenu.Item>
            ),
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function Popover({ trigger, children, align = "start", open, onOpenChange }: { trigger: ReactNode; children: ReactNode; align?: "start" | "center" | "end"; open?: boolean; onOpenChange?: (v: boolean) => void }) {
  return (
    <RPopover.Root open={open} onOpenChange={onOpenChange}>
      <RPopover.Trigger asChild>{trigger}</RPopover.Trigger>
      <RPopover.Portal>
        <RPopover.Content className="dk-popover" align={align} sideOffset={6} style={{ padding: 12 }}>
          {children}
        </RPopover.Content>
      </RPopover.Portal>
    </RPopover.Root>
  );
}

/* ---------------- Toasts: a tiny external store so any module can call toast() ---------------- */
export type ToastTone = "info" | "success" | "warning" | "danger";
interface ToastItem {
  id: number;
  title: string;
  description?: string;
  tone: ToastTone;
}
let toasts: ToastItem[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function toast(title: string, opts: { description?: string; tone?: ToastTone; durationMs?: number } = {}) {
  const item: ToastItem = { id: nextId++, title, description: opts.description, tone: opts.tone ?? "info" };
  toasts = [...toasts.slice(-4), item];
  emit();
  // Errors and warnings stay long enough to read; routine confirmations go quickly.
  const ms = opts.durationMs ?? (item.tone === "danger" || item.tone === "warning" ? 6000 : 3000);
  setTimeout(() => dismissToast(item.id), ms);
  return item.id;
}
toast.success = (title: string, description?: string) => toast(title, { description, tone: "success" });
toast.error = (title: string, description?: string) => toast(title, { description, tone: "danger" });

export function dismissToast(id: number) {
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

const ICONS = { info: Info, success: CheckCircle2, warning: AlertTriangle, danger: XCircle };

export function Toaster() {
  const list = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => toasts,
  );
  return (
    <div className="dk-toasts" aria-live="polite">
      {list.map((t) => {
        const Icon = ICONS[t.tone];
        return (
          <div key={t.id} className="dk-toast" data-tone={t.tone} role={t.tone === "danger" ? "alert" : "status"} title={t.description ? `${t.title}\n${t.description}` : t.title}>
            <Icon size={14} style={{ color: `var(--${t.tone === "info" ? "info" : t.tone})`, flex: "none" }} />
            <div className="dk-toast-text">
              <div className="dk-toast-title">{t.title}</div>
              {t.description && <div className="dk-toast-desc">{t.description}</div>}
            </div>
            <button className="dk-btn" data-variant="ghost" data-size="sm" data-icon-only aria-label="Dismiss" onClick={() => dismissToast(t.id)}>
              <X size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/* ---------------- Imperative confirm / prompt (in-app, keyboard friendly) ---------------- */
interface AskState {
  kind: "confirm" | "prompt";
  title: string;
  description?: string;
  confirmLabel?: string;
  danger?: boolean;
  secret?: boolean;
  initial?: string;
  resolve: (v: string | boolean | null) => void;
}
let ask: AskState | null = null;
const askSubs = new Set<() => void>();
const setAsk = (a: AskState | null) => {
  ask = a;
  askSubs.forEach((s) => s());
};

export function confirmDialog(o: { title: string; description?: string; confirmLabel?: string; danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => setAsk({ kind: "confirm", ...o, resolve: (v) => resolve(v === true) }));
}

export function promptDialog(o: { title: string; description?: string; confirmLabel?: string; secret?: boolean; initial?: string }): Promise<string | null> {
  return new Promise((resolve) => setAsk({ kind: "prompt", ...o, resolve: (v) => resolve(typeof v === "string" ? v : null) }));
}

export function DialogHost() {
  const a = useSyncExternalStore(
    (l) => {
      askSubs.add(l);
      return () => askSubs.delete(l);
    },
    () => ask,
  );
  const close = (v: string | boolean | null) => {
    a?.resolve(v);
    setAsk(null);
  };
  if (!a) return null;
  const submit = (form: HTMLFormElement | null) => close(a.kind === "prompt" ? ((form?.elements.namedItem("value") as HTMLInputElement)?.value ?? "") : true);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && close(a.kind === "confirm" ? false : null)}
      title={a.title}
      description={a.description}
      footer={
        <>
          <button className="dk-btn" onClick={() => close(a.kind === "confirm" ? false : null)}>
            Cancel
          </button>
          <button className="dk-btn" data-variant={a.danger ? "danger" : "primary"} onClick={() => submit(document.getElementById("dk-ask-form") as HTMLFormElement)} data-testid="ask-confirm" autoFocus={a.kind === "confirm"}>
            {a.confirmLabel ?? (a.kind === "confirm" ? "Confirm" : "OK")}
          </button>
        </>
      }
    >
      {a.kind === "prompt" && (
        <form
          id="dk-ask-form"
          onSubmit={(e) => {
            e.preventDefault();
            submit(e.currentTarget);
          }}
        >
          <div className="dk-input">
            <input name="value" type={a.secret ? "password" : "text"} defaultValue={a.initial} autoFocus aria-label={a.title} spellCheck={false} autoComplete="off" />
          </div>
        </form>
      )}
    </Dialog>
  );
}
