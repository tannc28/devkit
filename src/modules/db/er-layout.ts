import type { ForeignKey } from "../../lib/ipc";

export interface ErTable {
  name: string;
  columns: { name: string; type: string; pk: boolean }[];
}
export interface ErBox extends ErTable {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface ErEdge {
  name: string;
  from: { table: string; x: number; y: number };
  to: { table: string; x: number; y: number };
}

export const ER = { header: 28, row: 20, gapX: 90, gapY: 28, pad: 10 };

/**
 * Layered layout: a table sits one column to the right of every table it references, so foreign keys
 * point leftwards to their parents. Inside a column, tables are ordered by the mean row of their
 * neighbours (one barycenter pass) to shorten edges.
 */
export function layoutEr(tables: ErTable[], fks: ForeignKey[]): { boxes: ErBox[]; edges: ErEdge[]; width: number; height: number } {
  const names = new Set(tables.map((t) => t.name));
  const refs = new Map<string, Set<string>>();
  for (const fk of fks) if (names.has(fk.table) && names.has(fk.refTable) && fk.table !== fk.refTable) (refs.get(fk.table) ?? refs.set(fk.table, new Set()).get(fk.table)!).add(fk.refTable);
  const rank = new Map<string, number>();
  const visit = (t: string, stack: Set<string>): number => {
    if (rank.has(t)) return rank.get(t)!;
    if (stack.has(t)) return 0; // cycle: break it here
    stack.add(t);
    let r = 0;
    for (const p of refs.get(t) ?? []) r = Math.max(r, visit(p, stack) + 1);
    stack.delete(t);
    rank.set(t, r);
    return r;
  };
  for (const t of tables) visit(t.name, new Set());

  const size = (t: ErTable) => {
    const chars = Math.max(t.name.length + 2, ...t.columns.map((c) => c.name.length + c.type.length + 4));
    return { w: Math.round(Math.min(380, Math.max(160, chars * 7.6 + ER.pad * 2))), h: ER.header + Math.max(1, t.columns.length) * ER.row + 6 };
  };
  const layers: ErTable[][] = [];
  for (const t of [...tables].sort((a, b) => a.name.localeCompare(b.name))) (layers[rank.get(t.name)!] ??= []).push(t);
  const order = new Map<string, number>();
  layers.forEach((l) => l.forEach((t, i) => order.set(t.name, i)));
  for (let li = 1; li < layers.length; li++) {
    const bary = (t: ErTable) => {
      const ps = [...(refs.get(t.name) ?? [])].map((p) => order.get(p) ?? 0);
      return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : order.get(t.name)!;
    };
    layers[li] = (layers[li] ?? []).sort((a, b) => bary(a) - bary(b) || a.name.localeCompare(b.name));
    layers[li].forEach((t, i) => order.set(t.name, i));
  }

  const boxes: ErBox[] = [];
  let x = 20;
  let height = 0;
  for (const layer of layers) {
    if (!layer?.length) continue;
    const sized = layer.map((t) => ({ ...t, ...size(t) }));
    const w = Math.max(...sized.map((s) => s.w));
    let y = 20;
    for (const s of sized) {
      boxes.push({ ...s, x, y, w });
      y += s.h + ER.gapY;
    }
    height = Math.max(height, y);
    x += w + ER.gapX;
  }
  const byName = new Map(boxes.map((b) => [b.name, b]));
  const rowY = (b: ErBox, col: string) => {
    const i = b.columns.findIndex((c) => c.name === col);
    return b.y + ER.header + (i < 0 ? 0 : i) * ER.row + ER.row / 2;
  };
  const edges: ErEdge[] = [];
  for (const fk of fks) {
    const a = byName.get(fk.table);
    const b = byName.get(fk.refTable);
    if (!a || !b) continue;
    const leftward = b.x + b.w <= a.x;
    edges.push({
      name: fk.name,
      from: { table: a.name, x: leftward || a === b ? a.x : a.x + a.w, y: rowY(a, fk.columns[0]) },
      to: { table: b.name, x: leftward ? b.x + b.w : a === b ? b.x : b.x, y: rowY(b, fk.refColumns[0] ?? "") },
    });
  }
  return { boxes, edges, width: x, height };
}
