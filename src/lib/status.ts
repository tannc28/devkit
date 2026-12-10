import { useEffect, type ReactNode } from "react";
import { create } from "zustand";

/**
 * What the shell status bar shows for a module: `left` is the connection state of the module
 * ("● Shop (PostgreSQL)"), `right` holds counters (rows · time, msg/s, key counts). Only the active
 * module's entry is shown. `flash` is a short-lived note for routine successes that do not deserve a toast.
 */
export interface ModuleStatus {
  left?: ReactNode;
  right?: ReactNode[];
}

interface StatusState {
  modules: Record<string, ModuleStatus>;
  flash: { text: string; tone: "success" | "info"; id: number } | null;
  setStatus: (module: string, status: ModuleStatus | null) => void;
}

export const useStatus = create<StatusState>((set) => ({
  modules: {},
  flash: null,
  setStatus: (module, status) =>
    set((s) => {
      const next = { ...s.modules };
      if (status) next[module] = status;
      else delete next[module];
      return { modules: next };
    }),
}));

export const setStatus = (module: string, status: ModuleStatus | null) => useStatus.getState().setStatus(module, status);

let flashTimer: ReturnType<typeof setTimeout> | undefined;
let flashId = 0;
/** A routine success ("Connected to X", "Copied") shown in the status bar for 3 s instead of a toast. */
export function flashStatus(text: string, tone: "success" | "info" = "success") {
  const id = ++flashId;
  useStatus.setState({ flash: { text, tone, id } });
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => useStatus.getState().flash?.id === id && useStatus.setState({ flash: null }), 3000);
}

/** Publishes a module's status while it is mounted; `deps` decide when it is rebuilt. */
export function useModuleStatus(module: string, build: () => ModuleStatus, deps: unknown[]) {
  useEffect(() => {
    setStatus(module, build());
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => setStatus(module, null), [module]);
}
