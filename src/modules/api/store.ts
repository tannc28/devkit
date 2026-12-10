import { create } from "zustand";
import { files, secrets, type HttpResponseWire, type RtEvent } from "../../lib/ipc";
import { useSettings } from "../../lib/settings";
import { envFromYaml, envToYaml, valueFromFile, newRequest, requestFromYaml, requestToYaml, slug, type ApiRequest, type Environment } from "./model";
import type { Vars } from "./template";
import { DEFAULT_MAX_TABS, evictTabs, openTab } from "./tabs";
import { pickActiveEnv } from "./resolve";

export interface HistoryEntry {
  at: number;
  method: string;
  url: string;
  status: number | null;
  ms: number | null;
  request: ApiRequest;
}

export interface TabState {
  request: ApiRequest;
  dirty: boolean;
  response?: HttpResponseWire;
  error?: string;
  sending?: boolean;
  sentAt?: number;
  wire?: { method: string; url: string; headers: [string, string][]; body?: string | null };
  /** Realtime log (ws/sse) */
  log: (RtEvent & { t: number })[];
  connected?: boolean;
  /** Single-click tab: replaced by the next single click until it is edited or pinned. */
  preview?: boolean;
  /** Last opened or switched to (ms); least recently used tabs are closed first. */
  usedAt?: number;
}

interface ApiStore {
  root: string | null;
  fileList: { path: string; is_dir: boolean }[];
  requests: Record<string, ApiRequest>; // by file path
  envs: Environment[];
  activeEnv: string | null;
  runtime: Record<string, Vars>; // env name → runtime vars (from post-response actions)
  tabs: TabState[];
  activeTab: string | null;
  history: HistoryEntry[];

  load: () => Promise<void>;
  /** Single click opens in the preview slot; `pin` (double click) opens a permanent tab. */
  open: (r: ApiRequest, pin?: boolean) => void;
  newTab: (patch?: Partial<ApiRequest>) => void;
  activate: (id: string) => void;
  pin: (id: string) => void;
  closeTab: (id: string) => void;
  closeTabs: (ids: string[]) => void;
  update: (id: string, patch: Partial<ApiRequest>) => void;
  patchTab: (id: string, patch: Partial<TabState>) => void;
  save: (id: string, collection?: string) => Promise<string>;
  deleteFile: (path: string) => Promise<void>;
  saveEnv: (e: Environment) => Promise<void>;
  deleteEnv: (name: string) => Promise<void>;
  setActiveEnv: (name: string | null) => void;
  setRuntime: (name: string, value: string) => void;
  clearRuntime: () => void;
  vars: () => Promise<Vars>;
  pushHistory: (h: HistoryEntry) => void;
}

const LS_TABS = "devkit.api.tabs";
const LS_PREVIEW = "devkit.api.previewTab";
const LS_HISTORY = "devkit.api.history";
const LS_ENV = "devkit.api.activeEnv";
const LS_RUNTIME = "devkit.api.runtime";

const loadJson = <T,>(k: string, d: T): T => {
  try {
    return JSON.parse(localStorage.getItem(k) ?? "") as T;
  } catch {
    return d;
  }
};

export const useApi = create<ApiStore>((set, get) => ({
  root: null,
  fileList: [],
  requests: {},
  envs: [],
  // An empty string stored under LS_ENV means "No environment" was picked on purpose.
  activeEnv: localStorage.getItem(LS_ENV) || null,
  runtime: loadJson(LS_RUNTIME, {}),
  tabs: loadJson<ApiRequest[]>(LS_TABS, []).map((request) => ({ request, dirty: false, log: [], preview: request.id === localStorage.getItem(LS_PREVIEW) })),
  activeTab: null,
  history: loadJson(LS_HISTORY, []),

  async load() {
    let root = useSettings.getState().workspaceRoot;
    if (!root) {
      root = await files.defaultRoot();
      useSettings.getState().set({ workspaceRoot: root });
    }
    const list = await files.list(root);
    const requests: Record<string, ApiRequest> = {};
    const envs: Environment[] = [];
    for (const f of list.filter((x) => !x.is_dir)) {
      try {
        const text = await files.read(root, f.path);
        if (f.path.startsWith("environments/")) envs.push(envFromYaml(text, f.path));
        else if (f.path.startsWith("collections/")) requests[f.path] = requestFromYaml(text, f.path);
      } catch {
        /* a broken file should not hide the rest */
      }
    }
    const tabs = get().tabs.length ? get().tabs : [{ request: newRequest(), dirty: false, log: [] }];
    set({ root, fileList: list, requests, envs, tabs, activeTab: get().activeTab ?? tabs[0].request.id, activeEnv: pickActiveEnv(get().activeEnv, envs.map((e) => e.name), localStorage.getItem(LS_ENV) === "") });
  },

  open(r, pin = false) {
    const make = (request: ApiRequest): TabState => ({ request, dirty: false, log: [] });
    set((s) => openTab(s.tabs, r, { pin, now: Date.now(), limit: maxTabs(), make }));
    persistTabs();
  },
  newTab(patch) {
    const r = newRequest(patch);
    set((s) => ({ tabs: evictTabs([...s.tabs, { request: r, dirty: !!patch, log: [], usedAt: Date.now() }], r.id, maxTabs()), activeTab: r.id }));
    persistTabs();
  },
  activate(id) {
    set((s) => ({ activeTab: id, tabs: s.tabs.map((t) => (t.request.id === id ? { ...t, usedAt: Date.now() } : t)) }));
  },
  pin(id) {
    set((s) => ({ tabs: evictTabs(s.tabs.map((t) => (t.request.id === id ? { ...t, preview: false } : t)), s.activeTab, maxTabs()) }));
    persistTabs();
  },
  closeTab(id) {
    set((s) => {
      const i = s.tabs.findIndex((t) => t.request.id === id);
      const tabs = s.tabs.filter((t) => t.request.id !== id);
      const fallback = tabs[Math.max(0, i - 1)]?.request.id ?? null;
      return { tabs: tabs.length ? tabs : [{ request: newRequest(), dirty: false, log: [] }], activeTab: s.activeTab === id ? fallback : s.activeTab };
    });
    if (!get().activeTab) set({ activeTab: get().tabs[0].request.id });
    persistTabs();
  },
  closeTabs(ids) {
    for (const id of ids) get().closeTab(id);
  },
  update(id, patch) {
    // Editing a preview tab keeps it: it becomes a permanent tab.
    set((s) => ({ tabs: evictTabs(s.tabs.map((t) => (t.request.id === id ? { ...t, request: { ...t.request, ...patch }, dirty: true, preview: false } : t)), s.activeTab, maxTabs()) }));
    persistTabs();
  },
  patchTab(id, patch) {
    set((s) => ({ tabs: s.tabs.map((t) => (t.request.id === id ? { ...t, ...patch } : t)) }));
  },
  async save(id, collection) {
    const { root } = get();
    const tab = get().tabs.find((t) => t.request.id === id);
    if (!root || !tab) throw new Error("nothing to save");
    let file = tab.request.file;
    if (!file) {
      const col = slug(collection || "default");
      file = `collections/${col}/${slug(tab.request.name)}.yaml`;
      let n = 2;
      while (get().requests[file]) file = `collections/${col}/${slug(tab.request.name)}-${n++}.yaml`;
    }
    const req = { ...tab.request, file };
    await files.write(root, file, requestToYaml(req));
    set((s) => ({ tabs: s.tabs.map((t) => (t.request.id === id ? { ...t, request: req, dirty: false } : t)), requests: { ...s.requests, [file!]: req } }));
    set({ fileList: await files.list(root) });
    persistTabs();
    return file;
  },
  async deleteFile(path) {
    const { root } = get();
    if (!root) return;
    await files.remove(root, path);
    await get().load();
  },
  async saveEnv(e) {
    const { root } = get();
    if (!root) return;
    const file = e.file ?? `environments/${slug(e.name)}.yaml`;
    await files.write(root, file, envToYaml(e));
    await get().load();
  },
  async deleteEnv(name) {
    const e = get().envs.find((x) => x.name === name);
    if (e?.file && get().root) await files.remove(get().root!, e.file);
    await get().load();
  },
  setActiveEnv(name) {
    set({ activeEnv: name });
    localStorage.setItem(LS_ENV, name ?? "");
  },
  setRuntime(name, value) {
    const env = get().activeEnv ?? "__none__";
    const runtime = { ...get().runtime, [env]: { ...(get().runtime[env] ?? {}), [name]: value } };
    set({ runtime });
    localStorage.setItem(LS_RUNTIME, JSON.stringify(runtime));
  },
  clearRuntime() {
    const env = get().activeEnv ?? "__none__";
    const runtime = { ...get().runtime, [env]: {} };
    set({ runtime });
    localStorage.setItem(LS_RUNTIME, JSON.stringify(runtime));
  },
  /** Resolution order: runtime (chained) > keychain secrets > environment file. */
  async vars() {
    const { envs, activeEnv, runtime } = get();
    const env = envs.find((e) => e.name === activeEnv);
    const out: Vars = {};
    if (env) {
      for (const v of env.variables) if (v.enabled && v.key && !env.secrets[v.key]) out[v.key] = v.value;
      for (const [k, src] of Object.entries(env.files ?? {})) {
        const text = await files.readAny(src.path).catch(() => null);
        const val = text === null ? undefined : valueFromFile(text, src.key);
        if (val !== undefined) out[k] = val;
      }
      for (const [k, name] of Object.entries(env.secrets)) {
        const val = await secrets.get(name).catch(() => null);
        if (val !== null) out[k] = val;
      }
    }
    Object.assign(out, runtime[activeEnv ?? "__none__"] ?? {});
    return out;
  },
  pushHistory(h) {
    const history = [h, ...get().history].slice(0, 200);
    set({ history });
    localStorage.setItem(LS_HISTORY, JSON.stringify(history));
  },
}));

function persistTabs() {
  const tabs = useApi.getState().tabs;
  localStorage.setItem(LS_TABS, JSON.stringify(tabs.map((t) => t.request)));
  const preview = tabs.find((t) => t.preview);
  if (preview) localStorage.setItem(LS_PREVIEW, preview.request.id);
  else localStorage.removeItem(LS_PREVIEW);
}

const maxTabs = () => useSettings.getState().maxApiTabs ?? DEFAULT_MAX_TABS;
