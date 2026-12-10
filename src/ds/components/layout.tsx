import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Tabs as RTabs } from "radix-ui";
import { Group, Panel as RPanel, Separator, useDefaultLayout } from "react-resizable-panels";
import { ChevronRight, X, Plus, Trash2 } from "lucide-react";
import { Checkbox } from "./choice";

/* ---------------- Tabs ---------------- */
export interface TabDef {
  value: string;
  label: ReactNode;
  icon?: ReactNode;
  count?: number;
  closable?: boolean;
  content?: ReactNode;
}

export function Tabs({
  tabs,
  value,
  onChange,
  onClose,
  actions,
  className,
  keepMounted,
  variant,
}: {
  tabs: TabDef[];
  value: string;
  onChange: (v: string) => void;
  onClose?: (v: string) => void;
  actions?: ReactNode;
  className?: string;
  keepMounted?: boolean;
  /** "header": the tab row is a 36 px panel header; "compact": smaller tabs for narrow panes. */
  variant?: "header" | "compact";
}) {
  const listRef = useRef<HTMLDivElement>(null);
  // A tab opened or selected off-screen scrolls into view, so the strip always shows where you are.
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[role="tab"][data-state="active"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [value, tabs.length]);
  return (
    <RTabs.Root className={"dk-tabs " + (className ?? "")} data-variant={variant} value={value} onValueChange={onChange} style={{ height: "100%" }}>
      <div className="row dk-tabs-row" style={{ gap: 0, borderBottom: "1px solid var(--border-subtle)" }}>
        {/* Shrink and scroll inside the row: `.dk-tablist` is flex: none so it keeps its height in column layouts. */}
        <RTabs.List ref={listRef} className="dk-tablist grow" style={{ borderBottom: 0, flex: "1 1 auto", minWidth: 0 }}>
          {tabs.map((t) => (
            <RTabs.Trigger
              key={t.value}
              value={t.value}
              className="dk-tab"
              onMouseDown={(e) => {
                if (e.button === 1 && t.closable && onClose) {
                  e.preventDefault();
                  onClose(t.value);
                }
              }}
            >
              {t.icon}
              {t.label}
              {t.count !== undefined && t.count > 0 && <span className="dk-tab-count">{t.count}</span>}
              {t.closable && onClose && (
                <span
                  className="dk-tab-close"
                  role="button"
                  aria-label="Close tab"
                  onClick={(e) => {
                    e.stopPropagation();
                    onClose(t.value);
                  }}
                >
                  <X size={11} />
                </span>
              )}
            </RTabs.Trigger>
          ))}
        </RTabs.List>
        {actions && <div className="row dk-tabs-actions" style={{ padding: "0 8px", gap: 4 }}>{actions}</div>}
      </div>
      {tabs
        .filter((t) => t.content !== undefined)
        .map((t) => (
          // Panels are always mounted as elements and hidden explicitly; their content is kept alive only with keepMounted.
          <RTabs.Content key={t.value} value={t.value} className="dk-tabpanel" forceMount hidden={t.value !== value}>
            {keepMounted || t.value === value ? t.content : null}
          </RTabs.Content>
        ))}
    </RTabs.Root>
  );
}

/* ---------------- Split panes (resizable, layout remembered per id) ---------------- */
export function Split({
  id,
  orientation = "horizontal",
  children,
  sizes,
  minSizes,
}: {
  id: string;
  orientation?: "horizontal" | "vertical";
  children: ReactNode[];
  sizes?: (number | string)[];
  minSizes?: (number | string)[];
}) {
  const panelIds = children.map((_, i) => `${id}-${i}`);
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id: `dk-split-${id}`, storage: localStorage, onlySaveAfterUserInteractions: true });
  return (
    <Group id={id} orientation={orientation} defaultLayout={defaultLayout} onLayoutChanged={onLayoutChanged} style={{ height: "100%", width: "100%" }}>
      {children.flatMap((child, i) => {
        const panel = (
          <RPanel key={panelIds[i]} id={panelIds[i]} defaultSize={sizes?.[i] !== undefined ? String(sizes[i]) : undefined} minSize={minSizes?.[i] !== undefined ? String(minSizes[i]) : "8%"} style={{ minHeight: 0, minWidth: 0 }}>
            {child}
          </RPanel>
        );
        return i === 0 ? [panel] : [<Separator key={`sep-${i}`} className="dk-split-handle" />, panel];
      })}
    </Group>
  );
}

/* ---------------- Tree (keyboard: ↑ ↓ ← → Enter) ---------------- */
export interface TreeNode {
  id: string;
  label: ReactNode;
  icon?: ReactNode;
  meta?: ReactNode;
  children?: TreeNode[];
  /** Lazy children: show a twisty even before `children` is loaded. */
  hasChildren?: boolean;
  data?: unknown;
}

interface FlatRow {
  node: TreeNode;
  depth: number;
  parentId?: string;
}

export function Tree({
  nodes,
  selectedId,
  onSelect,
  onActivate,
  onExpand,
  expanded: expandedProp,
  onExpandedChange,
  renderContextMenu,
  ariaLabel,
}: {
  nodes: TreeNode[];
  selectedId?: string;
  onSelect?: (n: TreeNode) => void;
  onActivate?: (n: TreeNode) => void;
  onExpand?: (n: TreeNode) => void;
  expanded?: Set<string>;
  onExpandedChange?: (s: Set<string>) => void;
  renderContextMenu?: (n: TreeNode, row: ReactNode) => ReactNode;
  ariaLabel?: string;
}) {
  const [innerExpanded, setInnerExpanded] = useState<Set<string>>(new Set());
  const expanded = expandedProp ?? innerExpanded;
  const setExpanded = onExpandedChange ?? setInnerExpanded;
  const [focusId, setFocusId] = useState<string | undefined>(selectedId);

  const flat = useMemo(() => {
    const out: FlatRow[] = [];
    const walk = (list: TreeNode[], depth: number, parentId?: string) => {
      for (const n of list) {
        out.push({ node: n, depth, parentId });
        if (expanded.has(n.id) && n.children) walk(n.children, depth + 1, n.id);
      }
    };
    walk(nodes, 0);
    return out;
  }, [nodes, expanded]);

  const toggle = (n: TreeNode, open?: boolean) => {
    const next = new Set(expanded);
    const willOpen = open ?? !next.has(n.id);
    if (willOpen) {
      next.add(n.id);
      onExpand?.(n);
    } else next.delete(n.id);
    setExpanded(next);
  };

  const onKey = (e: KeyboardEvent) => {
    const idx = flat.findIndex((r) => r.node.id === focusId);
    const row = flat[idx];
    const go = (i: number) => {
      const r = flat[Math.max(0, Math.min(flat.length - 1, i))];
      if (r) {
        setFocusId(r.node.id);
        onSelect?.(r.node);
      }
    };
    if (e.key === "ArrowDown") go(idx + 1);
    else if (e.key === "ArrowUp") go(idx - 1);
    else if (e.key === "ArrowRight" && row) {
      const expandable = row.node.children?.length || row.node.hasChildren;
      if (expandable && !expanded.has(row.node.id)) toggle(row.node, true);
      else go(idx + 1);
    } else if (e.key === "ArrowLeft" && row) {
      if (expanded.has(row.node.id)) toggle(row.node, false);
      else if (row.parentId) go(flat.findIndex((r) => r.node.id === row.parentId));
    } else if (e.key === "Enter" && row) onActivate?.(row.node);
    else return;
    e.preventDefault();
  };

  return (
    <div className="dk-tree" role="tree" aria-label={ariaLabel} tabIndex={0} onKeyDown={onKey}>
      {flat.map(({ node, depth }) => {
        const expandable = !!(node.children?.length || node.hasChildren);
        const open = expanded.has(node.id);
        const row = (
          <div
            key={node.id}
            className="dk-tree-row"
            role="treeitem"
            aria-level={depth + 1}
            aria-expanded={expandable ? open : undefined}
            aria-selected={node.id === selectedId}
            data-focused={node.id === focusId}
            style={{ paddingLeft: 4 + depth * 14 }}
            onClick={() => {
              setFocusId(node.id);
              onSelect?.(node);
              if (expandable) toggle(node);
            }}
            onDoubleClick={() => onActivate?.(node)}
          >
            <span className="dk-tree-twisty" data-open={open}>
              {expandable && <ChevronRight size={12} />}
            </span>
            {node.icon && <span className="dk-tree-icon">{node.icon}</span>}
            <span className="dk-tree-label">{node.label}</span>
            {node.meta !== undefined && <span className="dk-tree-meta">{node.meta}</span>}
          </div>
        );
        return renderContextMenu ? <div key={node.id}>{renderContextMenu(node, row)}</div> : row;
      })}
    </div>
  );
}

/* ---------------- Key/value editor (headers, params, env vars) ---------------- */
export interface KV {
  key: string;
  value: string;
  enabled: boolean;
  secret?: boolean;
}

export function KeyValueEditor({
  rows,
  onChange,
  keyPlaceholder = "Key",
  valuePlaceholder = "Value",
  renderValue,
}: {
  rows: KV[];
  onChange: (rows: KV[]) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  renderValue?: (row: KV, i: number, set: (patch: Partial<KV>) => void) => ReactNode;
}) {
  // Always keep one blank row at the end so typing creates new entries.
  const display = rows.length && !rows[rows.length - 1].key && !rows[rows.length - 1].value ? rows : [...rows, { key: "", value: "", enabled: true }];
  const set = (i: number, patch: Partial<KV>) => {
    const next = display.map((r, j) => (j === i ? { ...r, ...patch } : r));
    onChange(next.filter((r, j) => j < next.length - 1 || r.key || r.value));
  };
  return (
    <div className="dk-kv">
      <span />
      <span className="dk-kv-head">{keyPlaceholder}</span>
      <span className="dk-kv-head">{valuePlaceholder}</span>
      <span />
      {display.map((r, i) => {
        const blank = i === display.length - 1 && !r.key && !r.value;
        return [
          <span key={`c${i}`} style={{ justifyContent: "center" }}>
            {!blank && <Checkbox checked={r.enabled} onChange={(v) => set(i, { enabled: v })} ariaLabel="Enabled" />}
          </span>,
          <span key={`k${i}`} data-disabled={!r.enabled}>
            <input value={r.key} placeholder={blank ? keyPlaceholder : ""} onChange={(e) => set(i, { key: e.target.value })} aria-label={`${keyPlaceholder} ${i + 1}`} />
          </span>,
          <span key={`v${i}`} data-disabled={!r.enabled}>
            {renderValue ? renderValue(r, i, (p) => set(i, p)) : <input value={r.value} placeholder={blank ? valuePlaceholder : ""} onChange={(e) => set(i, { value: e.target.value })} aria-label={`${valuePlaceholder} ${i + 1}`} />}
          </span>,
          <span key={`d${i}`} style={{ justifyContent: "center" }}>
            {blank ? (
              <Plus size={12} className="muted" />
            ) : (
              <button className="dk-btn" data-variant="ghost" data-size="sm" data-icon-only aria-label="Remove row" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
                <Trash2 size={12} />
              </button>
            )}
          </span>,
        ];
      })}
    </div>
  );
}
