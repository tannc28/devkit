import type { ApiRequest } from "./model";

/** The part of a tab the open/close rules need. */
export interface TabLike {
  request: ApiRequest;
  dirty: boolean;
  /** Opened by a single click to look at; replaced by the next single click until it is edited or pinned. */
  preview?: boolean;
  /** Last time the tab was opened or switched to (ms); the eviction order. */
  usedAt?: number;
  sending?: boolean;
  connected?: boolean;
}

export const DEFAULT_MAX_TABS = 8;

/**
 * Closes least-recently-used tabs while more than `limit` permanent tabs are open. Only tabs that can be
 * closed without losing anything go: saved state unchanged (not dirty), not the active one, nothing in flight.
 * The preview tab does not count against the limit.
 */
export function evictTabs<T extends TabLike>(tabs: T[], activeId: string | null, limit: number): T[] {
  let out = tabs;
  while (out.filter((t) => !t.preview).length > limit) {
    const victim = out
      .filter((t) => !t.preview && !t.dirty && !t.sending && !t.connected && t.request.id !== activeId)
      .reduce<T | undefined>((a, t) => (!a || (t.usedAt ?? 0) < (a.usedAt ?? 0) ? t : a), undefined);
    if (!victim) break;
    out = out.filter((t) => t !== victim);
  }
  return out;
}

/**
 * Opens `r`: an already-open tab for the same file is reused; otherwise a single click (`pin` false) fills the
 * one preview slot, replacing whatever it showed, and a double click (`pin` true) opens a permanent tab.
 */
export function openTab<T extends TabLike>(tabs: T[], r: ApiRequest, opts: { pin: boolean; now: number; limit: number; make: (r: ApiRequest) => T }): { tabs: T[]; activeTab: string } {
  const existing = r.file ? tabs.find((t) => t.request.file === r.file) : undefined;
  if (existing) {
    const next = tabs.map((t) => (t === existing ? { ...t, usedAt: opts.now, preview: t.preview && !opts.pin } : t));
    return { tabs: evictTabs(next, existing.request.id, opts.limit), activeTab: existing.request.id };
  }
  const tab: T = { ...opts.make({ ...structuredClone(r), id: crypto.randomUUID() }), preview: !opts.pin, usedAt: opts.now };
  const slot = opts.pin ? -1 : tabs.findIndex((t) => t.preview && !t.dirty && !t.sending && !t.connected);
  const next = slot >= 0 ? tabs.map((t, i) => (i === slot ? tab : t)) : [...tabs, tab];
  return { tabs: evictTabs(next, tab.request.id, opts.limit), activeTab: tab.request.id };
}

/** Which tabs a bulk close removes. Tabs with unsaved edits always stay, so nothing is lost by accident. */
export function tabsToClose<T extends TabLike>(tabs: T[], targetId: string, mode: "others" | "saved" | "right"): T[] {
  const i = tabs.findIndex((t) => t.request.id === targetId);
  if (mode === "saved") return tabs.filter((t) => !t.dirty && !t.sending && !t.connected);
  if (mode === "others") return tabs.filter((t) => t.request.id !== targetId && !t.dirty);
  return tabs.slice(i + 1).filter((t) => !t.dirty);
}
