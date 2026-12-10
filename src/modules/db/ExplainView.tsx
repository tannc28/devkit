import { useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { Segmented } from "../../ds";
import { CodeEditor } from "../../ds/components/code";
import type { ExplainOutput } from "../../lib/ipc";
import { parsePlan, type PlanNode } from "./explain";

/** Query plan as a tree table (operation · cost · rows · details), with the engine's raw plan one click away. */
export function ExplainView({ out }: { out: ExplainOutput }) {
  const [view, setView] = useState<"tree" | "raw">("tree");
  const roots = useMemo(() => parsePlan(out), [out]);
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const rows: { node: PlanNode; depth: number; path: string }[] = [];
  const walk = (list: PlanNode[], depth: number, prefix: string) =>
    list.forEach((n, i) => {
      const path = `${prefix}${i}`;
      rows.push({ node: n, depth, path });
      if (!closed.has(path)) walk(n.children, depth + 1, `${path}.`);
    });
  walk(roots, 0, "");
  const maxCost = Math.max(0, ...rows.map((r) => Number(r.node.cost.split("..").pop()) || 0));

  return (
    <div className="col fill" style={{ gap: 0 }} data-testid="db-explain-view">
      <div className="row dk-explain-head">
        <b className="small" style={{ whiteSpace: "nowrap" }}>Query plan</b>
        <span className="small muted mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {out.statement}
        </span>
        <span className="grow" />
        <Segmented
          size="sm"
          ariaLabel="Plan view"
          value={view}
          onChange={setView}
          options={[
            { value: "tree", label: "Tree" },
            { value: "raw", label: "Raw" },
          ]}
        />
      </div>
      <div className="grow" style={{ minHeight: 0, overflow: "auto" }}>
        {view === "raw" || !roots.length ? (
          <CodeEditor value={out.raw} language={out.format === "json" ? "json" : "text"} readOnly ariaLabel="Raw plan" />
        ) : (
          <table className="dk-plan">
            <thead>
              <tr>
                <th>Operation</th>
                <th style={{ width: 140 }}>Cost</th>
                <th style={{ width: 90 }}>Rows</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ node, depth, path }) => {
                const total = Number(node.cost.split("..").pop()) || 0;
                return (
                  <tr key={path} data-plan-node={node.label}>
                    <td style={{ paddingLeft: 8 + depth * 16 }}>
                      <span className="row" style={{ gap: 4 }}>
                        {node.children.length ? (
                          <button className="dk-plan-twisty" data-open={!closed.has(path)} aria-label="Toggle" onClick={() => setClosed((s) => (s.has(path) ? new Set([...s].filter((x) => x !== path)) : new Set(s).add(path)))}>
                            <ChevronRight size={12} />
                          </button>
                        ) : (
                          <span style={{ width: 16 }} />
                        )}
                        <span className="mono">{node.label}</span>
                      </span>
                    </td>
                    <td className="mono">
                      {node.cost}
                      {maxCost > 0 && total > 0 && <span className="dk-plan-bar" style={{ width: `${Math.max(2, (total / maxCost) * 100)}%` }} />}
                    </td>
                    <td className="mono">{node.rows}</td>
                    <td className="small muted dk-selectable">{node.detail}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
