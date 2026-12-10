import { create } from "zustand";
import { persist } from "zustand/middleware";

export type ThemePref = "system" | "light" | "dark";

interface Settings {
  theme: ThemePref;
  accentHue: number;
  density: "comfortable" | "compact";
  workspaceRoot: string | null;
  requestTimeoutMs: number;
  /** API client: permanent request tabs kept open before the least recently used saved one is closed. */
  maxApiTabs: number;
  queryRowLimit: number;
  setTheme: (t: ThemePref) => void;
  set: (patch: Partial<Omit<Settings, "set" | "setTheme">>) => void;
}

export function resolveTheme(t: ThemePref): "light" | "dark" {
  if (t === "system") return matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  return t;
}

export function applyTheme(t: ThemePref, hue: number) {
  document.documentElement.dataset.theme = resolveTheme(t);
  document.documentElement.style.setProperty("--accent-h", String(hue));
  try {
    localStorage.setItem("devkit.theme", t);
  } catch {
    /* storage can be unavailable in tests */
  }
}

export const useSettings = create<Settings>()(
  persist(
    (set) => ({
      theme: "system",
      accentHue: 190,
      density: "comfortable",
      workspaceRoot: null,
      requestTimeoutMs: 30000,
      maxApiTabs: 8,
      queryRowLimit: 1000,
      setTheme: (theme) => set({ theme }),
      set: (patch) => set(patch),
    }),
    { name: "devkit.settings" },
  ),
);

/** Small helper for module-level persisted state (connections, last-open tabs…). */
export function persisted<T>(key: string, initial: T) {
  return {
    load(): T {
      try {
        const raw = localStorage.getItem(key);
        return raw ? (JSON.parse(raw) as T) : initial;
      } catch {
        return initial;
      }
    },
    save(v: T) {
      localStorage.setItem(key, JSON.stringify(v));
    },
  };
}
