import { useEffect, useMemo, useRef, useState } from "react";
import { KeyRound, Maximize2, ZoomIn, ZoomOut } from "lucide-react";
import { Callout, EmptyState, IconButton, Spinner } from "../../ds";
import { db, errorText, type DbSchema, type ForeignKey } from "../../lib/ipc";
import { ER, layoutEr } from "./er-layout";

/** Entity-relationship diagram of one schema: tables with columns, foreign-key edges, drag to pan, wheel to zoom. */
export function ErDiagram({ connId, schema, snapshot }: { connId: string; schema: string; snapshot: DbSchema }) {
  const [fks, setFks] = useState<ForeignKey[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const [hover, setHover] = useState<string | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null);

  useEffect(() => {
    setFks(null);
    db.foreignKeys(connId, schema).then(setFks, (e) => setError(errorText(e)));
  }, [connId, schema, snapshot]);

  const tables = useMemo(() => (snapshot.schemas.find((s) => s.name === schema)?.tables ?? []).filter((t) => t.kind === "table").map((t) => ({ name: t.name, columns: t.columns.map((c) => ({ name: c.name, type: c.dataType, pk: c.pk })) })), [snapshot, schema]);
  const layout = useMemo(() => (fks ? layoutEr(tables, fks) : null), [tables, fks]);
  const fkCols = useMemo(() => new Set((fks ?? []).flatMap((f) => f.columns.map((c) => `${f.table}.${c}`))), [fks]);

  const fit = () => {
    const el = host.current;
    if (!el || !layout) return;
    const k = Math.min(1.5, Math.max(0.2, Math.min(el.clientWidth / (layout.width + 20), el.clientHeight / (layout.height + 20))));
    setView({ x: 10, y: 10, k });
  };
  useEffect(fit, [layout]); // eslint-disable-line react-hooks/exhaustive-deps
  const zoom = (f: number) => setView((v) => ({ ...v, k: Math.min(3, Math.max(0.15, v.k * f)) }));

  if (error) return <div style={{ padding: 12 }}><Callout tone="danger">{error}</Callout></div>;
  if (!layout) return <EmptyState size="sm" icon={<Spinner />} title="Reading foreign keys…" />;
  if (!layout.boxes.length) return <EmptyState size="sm" title={`No tables in ${schema}`} />;

  return (
    <div className="col fill" style={{ gap: 0 }}>
      <div className="row dk-explain-head">
        <b className="small">ER diagram · {schema}</b>
        <span className="small muted" data-testid="db-er-summary">
          {layout.boxes.length} tables · {layout.edges.length} relationships
        </span>
        <span className="grow" />
        <IconButton label="Zoom out" size="sm" onClick={() => zoom(1 / 1.2)}>
          <ZoomOut size={13} />
        </IconButton>
        <span className="small muted" style={{ width: 40, textAlign: "center" }}>
          {Math.round(view.k * 100)}%
        </span>
        <IconButton label="Zoom in" size="sm" onClick={() => zoom(1.2)}>
          <ZoomIn size={13} />
        </IconButton>
        <IconButton label="Fit to view" size="sm" onClick={fit}>
          <Maximize2 size={13} />
        </IconButton>
      </div>
      <div
        ref={host}
        className="grow dk-er"
        data-testid="db-er"
        onWheel={(e) => {
          const r = host.current!.getBoundingClientRect();
          const f = e.deltaY < 0 ? 1.1 : 1 / 1.1;
          const px = e.clientX - r.left;
          const py = e.clientY - r.top;
          setView((v) => {
            const k = Math.min(3, Math.max(0.15, v.k * f));
            return { k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k };
          });
        }}
        onMouseDown={(e) => {
          drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
        }}
        onMouseMove={(e) => {
          const d = drag.current;
          if (d) setView((v) => ({ ...v, x: d.vx + e.clientX - d.x, y: d.vy + e.clientY - d.y }));
        }}
        onMouseUp={() => (drag.current = null)}
        onMouseLeave={() => (drag.current = null)}
      >
        <svg width="100%" height="100%" role="img" aria-label={`ER diagram of ${schema}`}>
          <defs>
            <marker id="er-one" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
              <path d="M9 0 V10 M6 0 V10" stroke="var(--text-muted)" fill="none" />
            </marker>
          </defs>
          <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
            {layout.edges.map((e, i) => {
              const dx = Math.max(40, Math.abs(e.to.x - e.from.x) / 2);
              const dir = e.to.x < e.from.x ? -1 : 1;
              const hot = hover === e.from.table || hover === e.to.table;
              return (
                <path
                  key={i}
                  className="dk-er-edge"
                  data-hot={hot || undefined}
                  d={`M${e.from.x},${e.from.y} C${e.from.x + dir * dx},${e.from.y} ${e.to.x - dir * dx},${e.to.y} ${e.to.x},${e.to.y}`}
                  markerEnd="url(#er-one)"
                >
                  <title>{e.name}</title>
                </path>
              );
            })}
            {layout.boxes.map((b) => (
              <g key={b.name} transform={`translate(${b.x},${b.y})`} className="dk-er-table" data-table={b.name} onMouseEnter={() => setHover(b.name)} onMouseLeave={() => setHover(null)}>
                <rect width={b.w} height={b.h} rx={6} className="dk-er-box" />
                <path d={`M0,${ER.header} H${b.w}`} className="dk-er-sep" />
                <text x={ER.pad} y={19} className="dk-er-title">
                  {b.name}
                </text>
                {b.columns.map((c, i) => (
                  <g key={c.name} transform={`translate(0,${ER.header + i * ER.row})`}>
                    {c.pk && (
                      <foreignObject x={4} y={3} width={14} height={14}>
                        <KeyRound size={11} style={{ color: "var(--warning)" }} />
                      </foreignObject>
                    )}
                    <text x={ER.pad + 10} y={14} className="dk-er-col" data-fk={fkCols.has(`${b.name}.${c.name}`) || undefined}>
                      {c.name}
                    </text>
                    <text x={b.w - ER.pad} y={14} textAnchor="end" className="dk-er-type">
                      {c.type}
                    </text>
                  </g>
                ))}
              </g>
            ))}
          </g>
        </svg>
      </div>
    </div>
  );
}
