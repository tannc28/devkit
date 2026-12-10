import { lazy, Suspense, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { Send, Database, Layers, Workflow, Wrench, RadioTower, Settings as SettingsIcon, Palette, Sun, Moon, Monitor, Command as CommandIcon, PanelLeftOpen, PanelLeftClose } from "lucide-react";
import { CommandPalette, DialogHost, Toaster, TooltipProvider, Tooltip, useRegisterCommands, Spinner, StatusBar, StatusItem, Kbd, type PaletteCommand } from "./ds";
import { applyTheme, useSettings } from "./lib/settings";
import { SettingsDialog } from "./shell/SettingsDialog";
import { app } from "./lib/ipc";
import { useStatus } from "./lib/status";

export type ModuleId = "api" | "db" | "redis" | "kafka" | "utils" | "mqtt" | "gallery";

/* Each module is its own chunk: the shell paints first, a module's code loads on first visit. */
const MODULES: Record<ModuleId, { title: string; icon: ComponentType<{ size?: number }>; load: () => Promise<{ default: ComponentType }> }> = {
  api: { title: "API client", icon: Send, load: () => import("./modules/api/ApiModule") },
  db: { title: "Database", icon: Database, load: () => import("./modules/db/DbModule") },
  redis: { title: "Redis", icon: Layers, load: () => import("./modules/data/RedisModule") },
  kafka: { title: "Kafka", icon: Workflow, load: () => import("./modules/data/KafkaModule") },
  utils: { title: "Utilities", icon: Wrench, load: () => import("./modules/utils/UtilsModule") },
  mqtt: { title: "MQTT", icon: RadioTower, load: () => import("./modules/data/MqttModule") },
  gallery: { title: "Design system", icon: Palette, load: () => import("./modules/gallery/Gallery") },
};
const LAZY = Object.fromEntries(Object.entries(MODULES).map(([k, m]) => [k, lazy(m.load)])) as unknown as Record<ModuleId, ComponentType>;
const ORDER: ModuleId[] = ["api", "db", "redis", "kafka", "mqtt", "utils"];

/** Lets modules and E2E scripts switch module without prop drilling. */
export const navigate = (m: ModuleId) => window.dispatchEvent(new CustomEvent("devkit:navigate", { detail: m }));

export default function App() {
  const [active, setActive] = useState<ModuleId>(() => {
    const saved = localStorage.getItem("devkit.module") as ModuleId | null;
    return saved && saved in MODULES ? saved : "api";
  });
  const [visited, setVisited] = useState<Set<ModuleId>>(() => new Set([active]));
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Expanded sidebar shows labels next to the icons (like VS Code's Ctrl+B), remembered between launches.
  const [expanded, setExpanded] = useState(() => localStorage.getItem("devkit.sidebar.expanded") === "1");
  const toggleSidebar = () =>
    setExpanded((v) => {
      localStorage.setItem("devkit.sidebar.expanded", v ? "0" : "1");
      return !v;
    });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [version, setVersion] = useState("");
  const { theme, accentHue, setTheme } = useSettings();

  const go = (m: ModuleId) => {
    setActive(m);
    setVisited((v) => (v.has(m) ? v : new Set(v).add(m)));
    localStorage.setItem("devkit.module", m);
  };

  useEffect(() => applyTheme(theme, accentHue), [theme, accentHue]);
  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: light)");
    const on = () => applyTheme(useSettings.getState().theme, useSettings.getState().accentHue);
    mq.addEventListener("change", on);
    const nav = (e: Event) => go((e as CustomEvent<ModuleId>).detail);
    window.addEventListener("devkit:navigate", nav);
    app.info().then((i) => setVersion(i.version)).catch(() => {});
    return () => {
      mq.removeEventListener("change", on);
      window.removeEventListener("devkit:navigate", nav);
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      } else if (mod && e.key === ",") {
        e.preventDefault();
        setSettingsOpen(true);
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        toggleSidebar();
      } else if (mod && !e.shiftKey && !e.altKey && /^[1-6]$/.test(e.key)) {
        e.preventDefault();
        go(ORDER[Number(e.key) - 1]);
      } else if (mod && e.shiftKey && e.altKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        go("gallery");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const shellCommands: PaletteCommand[] = [
    ...ORDER.map((m, i) => {
      const Icon = MODULES[m].icon;
      return { id: `go-${m}`, title: `Go to ${MODULES[m].title}`, group: "Navigate", icon: <Icon size={15} />, shortcut: `Mod+${i + 1}`, run: () => go(m) };
    }),
    { id: "go-gallery", title: "Open design system gallery", group: "Navigate", icon: <Palette size={15} />, keywords: ["components", "tokens"], run: () => go("gallery") },
    { id: "toggle-sidebar", title: "Toggle sidebar labels", group: "App", icon: <PanelLeftOpen size={15} />, shortcut: "Mod+B", run: () => toggleSidebar() },
    { id: "settings", title: "Open settings", group: "App", icon: <SettingsIcon size={15} />, shortcut: "Mod+,", run: () => setSettingsOpen(true) },
    { id: "theme-light", title: "Theme: light", group: "App", icon: <Sun size={15} />, run: () => setTheme("light") },
    { id: "theme-dark", title: "Theme: dark", group: "App", icon: <Moon size={15} />, run: () => setTheme("dark") },
    { id: "theme-system", title: "Theme: follow system", group: "App", icon: <Monitor size={15} />, run: () => setTheme("system") },
  ];
  useRegisterCommands("shell", shellCommands, []);

  const cycleTheme = () => setTheme(theme === "dark" ? "light" : theme === "light" ? "system" : "dark");
  const ThemeIcon = theme === "dark" ? Moon : theme === "light" ? Sun : Monitor;

  return (
    <TooltipProvider delayDuration={400}>
      <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
        <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
          <nav className="dk-sidebar" aria-label="Modules" data-expanded={expanded || undefined}>
            <div className="dk-sidebar-logo" aria-hidden>
              DK
            </div>
            {ORDER.map((m, i) => {
              const Icon = MODULES[m].icon;
              const item = (
                <button key={m} className="dk-sidebar-item" aria-label={MODULES[m].title} aria-current={active === m ? "page" : undefined} onClick={() => go(m)} data-module={m}>
                  <Icon size={19} />
                  <span className="dk-sidebar-label">{MODULES[m].title}</span>
                  <span className="dk-sidebar-hint">
                    <Kbd keys={`Mod+${i + 1}`} />
                  </span>
                </button>
              );
              return expanded ? (
                item
              ) : (
                <Tooltip key={m} content={MODULES[m].title} shortcut={`Mod+${i + 1}`} side="right">
                  {item}
                </Tooltip>
              );
            })}
            <div className="dk-sidebar-spacer" />
            <Tooltip content="Command palette" shortcut="Mod+K" side="right">
              <button className="dk-sidebar-item" aria-label="Command palette" onClick={() => setPaletteOpen(true)}>
                <CommandIcon size={18} />
                <span className="dk-sidebar-label">Commands</span>
              </button>
            </Tooltip>
            <Tooltip content={`Theme: ${theme}`} side="right">
              <button className="dk-sidebar-item" aria-label="Switch theme" onClick={cycleTheme}>
                <ThemeIcon size={18} />
                <span className="dk-sidebar-label">Theme: {theme}</span>
              </button>
            </Tooltip>
            <Tooltip content="Settings" shortcut="Mod+," side="right">
              <button className="dk-sidebar-item" aria-label="Settings" onClick={() => setSettingsOpen(true)}>
                <SettingsIcon size={18} />
                <span className="dk-sidebar-label">Settings</span>
              </button>
            </Tooltip>
            <Tooltip content={expanded ? "Collapse sidebar" : "Expand sidebar"} shortcut="Mod+B" side="right">
              <button className="dk-sidebar-item" aria-label={expanded ? "Collapse sidebar" : "Expand sidebar"} aria-expanded={expanded} onClick={toggleSidebar} data-testid="sidebar-toggle">
                {expanded ? <PanelLeftClose size={18} /> : <PanelLeftOpen size={18} />}
                <span className="dk-sidebar-label">Collapse</span>
              </button>
            </Tooltip>
          </nav>
          <main style={{ flex: 1, minWidth: 0, position: "relative" }}>
            {[...visited].map((m) => {
              const Mod = LAZY[m];
              return (
                <div key={m} style={{ position: "absolute", inset: 0, display: m === active ? "flex" : "none", flexDirection: "column" }} data-module-view={m}>
                  <Suspense
                    fallback={
                      <div className="dk-empty">
                        <Spinner size="lg" />
                      </div>
                    }
                  >
                    <Mod />
                  </Suspense>
                </div>
              );
            })}
          </main>
        </div>
        <ShellStatus module={active}>
          <StatusItem>
            <Kbd keys="Mod+K" /> commands
          </StatusItem>
          <StatusItem>DevKit {version}</StatusItem>
        </ShellStatus>
      </div>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
      <Toaster />
      <DialogHost />
    </TooltipProvider>
  );
}

/** Left: the active module's connection state (or its name). Right: its counters, then the shell's own items. */
function ShellStatus({ module, children }: { module: ModuleId; children: ReactNode }) {
  const status = useStatus((s) => s.modules[module]);
  const flash = useStatus((s) => s.flash);
  // A note belongs to the module that raised it: switching module drops it.
  useEffect(() => useStatus.setState({ flash: null }), [module]);
  return (
    <StatusBar>
      <span className="dk-statusbar-item" data-strong data-testid="status-left">
        {status?.left ?? MODULES[module].title}
      </span>
      {flash && (
        <span className="dk-statusbar-item dk-statusbar-flash" data-testid="status-flash">
          {flash.text}
        </span>
      )}
      <span className="grow" />
      {status?.right?.map((r, i) => (
        <span key={i} className="dk-statusbar-item" data-strong>
          {r}
        </span>
      ))}
      {!!status?.right?.length && <span className="dk-statusbar-sep" />}
      {children}
    </StatusBar>
  );
}
