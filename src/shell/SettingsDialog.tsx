import { useEffect, useState } from "react";
import { FolderOpen } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { Dialog, Field, Segmented, Slider, Button, Input, Select, Chips } from "../ds";
import { useSettings, type ThemePref } from "../lib/settings";
import { files } from "../lib/ipc";

const HUES = [
  { value: "190", label: "Cyan" },
  { value: "150", label: "Green" },
  { value: "265", label: "Indigo" },
  { value: "300", label: "Violet" },
  { value: "25", label: "Coral" },
  { value: "75", label: "Amber" },
];

export function SettingsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const s = useSettings();
  const [root, setRoot] = useState(s.workspaceRoot ?? "");
  useEffect(() => {
    if (!s.workspaceRoot) files.defaultRoot().then((r) => s.set({ workspaceRoot: r })).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setRoot(s.workspaceRoot ?? ""), [s.workspaceRoot]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Settings" description="Stored on this machine. Secrets are never stored here: they live in the OS keychain." footer={<Button variant="primary" onClick={() => onOpenChange(false)}>Done</Button>}>
      <div className="col" style={{ gap: 18 }}>
        <Field label="Theme">
          <Segmented<ThemePref>
            value={s.theme}
            onChange={s.setTheme}
            options={[
              { value: "system", label: "System" },
              { value: "light", label: "Light" },
              { value: "dark", label: "Dark" },
            ]}
            ariaLabel="Theme"
          />
        </Field>
        <Field label="Accent colour">
          <Chips value={String(s.accentHue)} onChange={(v) => s.set({ accentHue: Number(v) })} options={HUES.map((h) => ({ ...h, icon: <span className="dk-chip-dot" style={{ background: `oklch(0.72 0.13 ${h.value})` }} /> }))} ariaLabel="Accent colour" />
        </Field>
        <Field label="Workspace folder" hint="API collections and environments are saved here as YAML files — put it in git to share them.">
          <div className="row">
            <Input value={root} onChange={(e) => setRoot(e.target.value)} onBlur={() => s.set({ workspaceRoot: root })} mono wrapperClassName="grow" aria-label="Workspace folder" />
            <Button
              icon={<FolderOpen size={14} />}
              onClick={async () => {
                const picked = await openDialog({ directory: true, defaultPath: root || undefined });
                if (typeof picked === "string") s.set({ workspaceRoot: picked });
              }}
            >
              Choose…
            </Button>
          </div>
        </Field>
        <div className="row" style={{ gap: 18, alignItems: "flex-start" }}>
          <div className="grow">
            <Field label={`Request timeout — ${s.requestTimeoutMs / 1000}s`}>
              <Slider value={s.requestTimeoutMs / 1000} min={1} max={120} onChange={(v) => s.set({ requestTimeoutMs: v * 1000 })} ariaLabel="Request timeout in seconds" />
            </Field>
            <Field label={`Open request tabs — ${s.maxApiTabs}`} hint="More than this, and the least recently used saved tab closes. Tabs with unsaved edits never close on their own.">
              <Slider value={s.maxApiTabs} min={3} max={20} onChange={(v) => s.set({ maxApiTabs: v })} ariaLabel="Maximum open request tabs" />
            </Field>
          </div>
          <div style={{ width: 180 }}>
            <Field label="Query row limit">
              <Select
                value={String(s.queryRowLimit)}
                onChange={(v) => s.set({ queryRowLimit: Number(v) })}
                options={["100", "500", "1000", "5000", "10000", "100000"].map((v) => ({ value: v, label: Number(v).toLocaleString() + " rows" }))}
                ariaLabel="Query row limit"
              />
            </Field>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
