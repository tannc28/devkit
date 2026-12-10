import { useState, type ReactNode } from "react";
import { Bell, Plus, Search, Settings, Trash2, Copy, Folder, FileText, Inbox, Star } from "lucide-react";
import { Badge, Button, Callout, Checkbox, Chips, ChipToggles, ContextMenu, DataGrid, Dialog, Drawer, EmptyState, Field, IconButton, Input, JsonViewer, Kbd, KeyValueEditor, Menu, MethodBadge, Panel, Popover, Progress, Segmented, Select, Skeleton, Slider, Spinner, Split, StatusBar, StatusItem, Tabs, Textarea, toast, Toggle, Toolbar, ToolbarSeparator, Tooltip, Tree, confirmDialog, promptDialog, type KV, type TreeNode } from "../../ds";
import { CodeEditor, DiffViewer } from "../../ds/components/code";

function Section({ title, children, id }: { title: string; children: ReactNode; id: string }) {
  return (
    <section id={id} className="dk-card col" style={{ gap: 12 }}>
      <h3 style={{ fontSize: "var(--text-lg)", fontWeight: 600 }}>{title}</h3>
      {children}
    </section>
  );
}

const COLOR_TOKENS = ["bg-app", "bg-surface", "bg-raised", "bg-sunken", "bg-hover", "border-default", "text-primary", "text-secondary", "text-muted", "accent", "accent-subtle", "success", "warning", "danger", "info", "method-get", "method-post", "method-put", "method-patch", "method-delete", "syntax-key", "syntax-string", "syntax-number", "syntax-keyword"];

const TREE: TreeNode[] = [
  { id: "a", label: "collections", icon: <Folder size={13} />, children: [{ id: "a1", label: "Create order", icon: <MethodBadge method="POST" /> }, { id: "a2", label: "List orders", icon: <MethodBadge method="GET" />, meta: "200" }, { id: "a3", label: "Delete order", icon: <MethodBadge method="DELETE" /> }] },
  { id: "b", label: "README.md", icon: <FileText size={13} /> },
];

export default function Gallery() {
  const [seg, setSeg] = useState("one");
  const [chip, setChip] = useState("dev");
  const [multi, setMulti] = useState<string[]>(["json"]);
  const [sel, setSel] = useState<string | undefined>("postgres");
  const [on, setOn] = useState(true);
  const [check, setCheck] = useState(true);
  const [slider, setSlider] = useState(40);
  const [tab, setTab] = useState("a");
  const [dialog, setDialog] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [kv, setKv] = useState<KV[]>([{ key: "Authorization", value: "Bearer {{token}}", enabled: true }, { key: "X-Debug", value: "1", enabled: false }]);
  const [code, setCode] = useState('{\n  "url": "{{baseUrl}}/orders",\n  "retries": 3\n}');
  const rows = Array.from({ length: 10000 }, (_, i) => [i + 1, `user${i + 1}@example.com`, i % 7 === 0 ? null : Math.round(Math.sin(i) * 1000) / 10, i % 2 === 0]);

  return (
    <div className="fill" style={{ overflow: "auto", background: "var(--bg-app)" }} data-testid="gallery">
      <Toolbar title="DevKit design system">
        <span className="muted small">Every token and component, in the current theme.</span>
        <span className="grow" />
        <Kbd keys="Mod+Shift+Alt+D" />
      </Toolbar>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(460px, 1fr))", gap: 16, padding: 16 }}>
        <Section title="Colour tokens" id="colors">
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 8 }}>
            {COLOR_TOKENS.map((t) => (
              <div key={t} className="col" style={{ gap: 4 }}>
                <div style={{ height: 30, borderRadius: 6, background: `var(--${t})`, border: "1px solid var(--border-subtle)" }} />
                <span className="mono" style={{ fontSize: 10 }}>{t}</span>
              </div>
            ))}
          </div>
        </Section>
        <Section title="Type, spacing, radius, shadow, motion" id="scales">
          <div className="col" style={{ gap: 2 }}>
            {["3xl", "2xl", "xl", "lg", "md", "sm", "xs"].map((s) => (
              <span key={s} style={{ fontSize: `var(--text-${s})` }}>
                text-{s} — The quick brown fox
              </span>
            ))}
            <span className="mono">font-mono — const x = 42;</span>
          </div>
          <div className="row" style={{ alignItems: "flex-end" }}>
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
              <div key={n} title={`space-${n}`} style={{ width: `var(--space-${n})`, height: `var(--space-${n})`, background: "var(--accent)", borderRadius: 2 }} />
            ))}
          </div>
          <div className="row">
            {["xs", "sm", "md", "lg", "xl", "full"].map((r) => (
              <div key={r} style={{ width: 44, height: 44, borderRadius: `var(--radius-${r})`, background: "var(--bg-raised)", border: "1px solid var(--border-default)", display: "grid", placeItems: "center", fontSize: 10 }}>
                {r}
              </div>
            ))}
            {["sm", "md", "lg"].map((s) => (
              <div key={s} style={{ width: 60, height: 44, borderRadius: 8, background: "var(--bg-raised)", boxShadow: `var(--shadow-${s})`, display: "grid", placeItems: "center", fontSize: 10 }}>
                shadow-{s}
              </div>
            ))}
          </div>
          <div className="row small muted">motion: fast 90ms · base 160ms · slow 260ms · ease-out cubic-bezier(0.16,1,0.3,1) · respects prefers-reduced-motion</div>
        </Section>
        <Section title="Buttons" id="buttons">
          <div className="row" style={{ flexWrap: "wrap" }}>
            <Button variant="primary" icon={<Plus size={14} />}>Primary</Button>
            <Button>Default</Button>
            <Button variant="ghost">Ghost</Button>
            <Button variant="danger" icon={<Trash2 size={14} />}>Danger</Button>
            <Button loading>Loading</Button>
            <Button disabled>Disabled</Button>
            <Button size="sm">Small</Button>
            <Button size="lg" variant="primary">Large</Button>
          </div>
          <div className="row">
            <IconButton label="Search" shortcut="Mod+F"><Search size={15} /></IconButton>
            <IconButton label="Settings" variant="default"><Settings size={15} /></IconButton>
            <IconButton label="Notifications"><Bell size={15} /></IconButton>
            <Tooltip content="Tooltips show shortcuts" shortcut="Mod+K"><Button size="sm">Hover me</Button></Tooltip>
          </div>
        </Section>
        <Section title="Inputs" id="inputs">
          <Field label="Input with icon" hint="Hints sit under the field.">
            <Input icon={<Search size={13} />} placeholder="Search…" />
          </Field>
          <div className="row" style={{ alignItems: "flex-start" }}>
            <Field label="Mono"><Input mono defaultValue="{{baseUrl}}/v1" /></Field>
            <Field label="Invalid" error="Port must be a number"><Input invalid defaultValue="80a" /></Field>
          </div>
          <Textarea placeholder="Textarea (mono)" rows={2} />
        </Section>
        <Section title="Choice controls" id="choice">
          <div className="row" style={{ flexWrap: "wrap" }}>
            <Select value={sel} onChange={setSel} options={[{ value: "postgres", label: "PostgreSQL", hint: "5432" }, { value: "mysql", label: "MySQL", hint: "3306" }, { value: "sqlite", label: "SQLite" }]} width={180} ariaLabel="Database" />
            <Select value={sel} onChange={setSel} searchable options={["postgres", "mysql", "sqlite", "redis", "kafka", "mongodb", "clickhouse", "cassandra"].map((v) => ({ value: v, label: v }))} width={180} ariaLabel="Searchable" />
            <Segmented value={seg} onChange={setSeg} options={[{ value: "one", label: "Pretty" }, { value: "two", label: "Raw" }, { value: "three", label: "Tree" }]} />
          </div>
          <Chips value={chip} onChange={setChip} options={[{ value: "dev", label: "dev" }, { value: "staging", label: "staging" }, { value: "prod", label: "prod", icon: <span className="dk-chip-dot" style={{ color: "var(--danger)" }} /> }]} />
          <ChipToggles value={multi} onChange={setMulti} options={["json", "xml", "yaml", "csv"].map((v) => ({ value: v, label: v }))} />
          <div className="row">
            <Toggle checked={on} onChange={setOn} label="Toggle" />
            <Checkbox checked={check} onChange={setCheck} label="Checkbox" />
            <Checkbox checked="indeterminate" onChange={() => {}} label="Indeterminate" />
          </div>
          <Field label={`Slider — ${slider}`}><Slider value={slider} onChange={setSlider} ariaLabel="Slider" /></Field>
        </Section>
        <Section title="Badges, kbd, status" id="badges">
          <div className="row" style={{ flexWrap: "wrap" }}>
            {(["neutral", "accent", "success", "warning", "danger", "info"] as const).map((t) => <Badge key={t} tone={t}>{t}</Badge>)}
            {["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].map((m) => <MethodBadge key={m} method={m} />)}
          </div>
          <div className="row"><Kbd keys="Mod+K" /><Kbd keys="Mod+Shift+P" /><Kbd keys="Enter" /><Kbd keys="Esc" /></div>
          <div className="row"><Spinner /><Spinner size="lg" /><div className="grow"><Progress value={slider} /></div></div>
          <div className="col"><Skeleton width="70%" /><Skeleton width="40%" /><Skeleton height={40} /></div>
        </Section>
        <Section title="Feedback" id="feedback">
          <Callout>Info callout — something worth knowing.</Callout>
          <Callout tone="success">Success callout.</Callout>
          <Callout tone="warning">Warning callout.</Callout>
          <Callout tone="danger">Danger callout.</Callout>
          <div className="row" style={{ flexWrap: "wrap" }}>
            <Button onClick={() => toast("Info toast", { description: "Something happened" })}>Toast</Button>
            <Button onClick={() => toast.success("Saved", "collections/orders/create.yaml")}>Success toast</Button>
            <Button onClick={() => toast.error("Request failed", "connect to 127.0.0.1:1 refused")}>Error toast</Button>
            <Button onClick={() => setDialog(true)}>Dialog</Button>
            <Button onClick={() => setDrawer(true)}>Drawer</Button>
            <Button onClick={async () => toast(`confirm → ${await confirmDialog({ title: "Delete 3 rows?", danger: true, confirmLabel: "Delete" })}`)}>Confirm</Button>
            <Button onClick={async () => toast(`prompt → ${await promptDialog({ title: "Secret value", secret: true })}`)}>Prompt</Button>
          </div>
        </Section>
        <Section title="Menus" id="menus">
          <div className="row">
            <Menu trigger={<Button>Dropdown menu</Button>} items={[{ label: "Duplicate", icon: <Copy size={13} />, shortcut: "Mod+D" }, { label: "Favourite", icon: <Star size={13} /> }, { separator: true, label: "" }, { label: "Delete", danger: true, icon: <Trash2 size={13} /> }]} />
            <Popover trigger={<Button>Popover</Button>}><div className="col" style={{ width: 220 }}><b>Popover</b><span className="small muted">Any content, anchored to its trigger.</span></div></Popover>
            <ContextMenu items={[{ label: "Open" }, { label: "Rename", shortcut: "F2" }, { separator: true, label: "" }, { label: "Delete", danger: true }]}>
              <div className="dk-card small muted" style={{ padding: 12 }}>Right-click here (context menu)</div>
            </ContextMenu>
          </div>
        </Section>
        <Section title="Tabs, tree, key/value" id="nav">
          <div style={{ height: 120, border: "1px solid var(--border-subtle)", borderRadius: 8 }}>
            <Tabs value={tab} onChange={setTab} onClose={() => toast("close tab")} tabs={[{ value: "a", label: "Params", count: 2, content: <div style={{ padding: 10 }}>Params panel</div> }, { value: "b", label: "Headers", content: <div style={{ padding: 10 }}>Headers panel</div> }, { value: "c", label: "Closable", closable: true, content: <div style={{ padding: 10 }}>Middle-click or × closes</div> }]} />
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "200px 1fr", gap: 12 }}>
            <Tree nodes={TREE} ariaLabel="Demo tree" />
            <KeyValueEditor rows={kv} onChange={setKv} keyPlaceholder="Header" />
          </div>
        </Section>
        <Section title="Split panes, toolbar, status bar, panel" id="layout">
          <div style={{ height: 160, border: "1px solid var(--border-subtle)", borderRadius: 8, overflow: "hidden" }}>
            <Split id="gallery-demo" sizes={["35%", "65%"]}>
              <Panel title="Panel" actions={<IconButton label="Add" size="sm"><Plus size={12} /></IconButton>}><div style={{ padding: 10 }} className="small muted">Drag the divider →</div></Panel>
              <div className="col fill" style={{ gap: 0 }}>
                <Toolbar title="Toolbar"><ToolbarSeparator /><Button size="sm">Action</Button></Toolbar>
                <div className="grow" />
                <StatusBar><StatusItem>Ready</StatusItem><span className="grow" /><StatusItem>UTF-8</StatusItem></StatusBar>
              </div>
            </Split>
          </div>
        </Section>
        <Section title="Empty state" id="empty">
          <EmptyState icon={<Inbox size={20} />} title="No messages" description="Produce one or change the start offset." action={<Button size="sm" variant="primary">Produce</Button>} />
        </Section>
        <Section title="Code editor (CodeMirror 6) + JSON viewer" id="code">
          <div style={{ height: 120 }}><CodeEditor value={code} onChange={setCode} language="json" ariaLabel="Demo editor" /></div>
          <div className="dk-card" style={{ padding: 0, maxHeight: 160, overflow: "auto" }}><JsonViewer value={{ id: 42, name: "Ada", tags: ["admin", "ops"], active: true, manager: null, meta: { created: "2026-12-10T00:00:00Z", logins: 1234 } }} /></div>
        </Section>
        <Section title="Diff viewer" id="diff">
          <div style={{ height: 150 }}><DiffViewer original={'{\n  "version": "0.1.0",\n  "light": false\n}'} modified={'{\n  "version": "0.2.0",\n  "light": true,\n  "fast": true\n}'} language="json" /></div>
        </Section>
        <Section title="Virtualized data grid — 10,000 rows" id="grid">
          <div style={{ height: 240, border: "1px solid var(--border-subtle)", borderRadius: 8, overflow: "hidden" }}>
            <DataGrid columns={[{ name: "id", type: "int8" }, { name: "email", type: "text" }, { name: "score", type: "float8" }, { name: "active", type: "bool" }]} rows={rows} onEdit={(r, c, v) => toast(`edit row ${r + 1} col ${c + 1} → ${v}`)} ariaLabel="Demo grid" />
          </div>
          <span className="small muted">Click a header to sort, drag its edge to resize, arrows to move, Enter/F2 or double-click to edit, Mod+C to copy a cell.</span>
        </Section>
      </div>
      <Dialog open={dialog} onOpenChange={setDialog} title="Dialog" description="Focus is trapped; Esc closes." footer={<><Button onClick={() => setDialog(false)}>Cancel</Button><Button variant="primary" onClick={() => setDialog(false)}>OK</Button></>}>
        <Field label="Name"><Input autoFocus /></Field>
      </Dialog>
      <Drawer open={drawer} onOpenChange={setDrawer} title="Drawer">
        <span className="muted">Side panel for secondary work (environments, details).</span>
      </Drawer>
    </div>
  );
}
