import type { EJson } from "../../../lib/ipc";
import { compact, type EObj } from "./ejson";

export interface PlanNode {
  stage: string;
  detail: string;
  /** Per-stage numbers, present with executionStats verbosity. */
  returned: number | null;
  docsExamined: number | null;
  keysExamined: number | null;
  children: PlanNode[];
}

export interface PlanSummary {
  returned: number | null;
  docsExamined: number | null;
  keysExamined: number | null;
  timeMs: number | null;
  /** Index names the winning plan scans; empty with a collection scan. */
  indexes: string[];
  collScan: boolean;
}

const obj = (v: EJson | undefined): EObj | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as EObj) : null);
const num = (v: EJson | undefined): number | null => {
  if (typeof v === "number") return v;
  const o = obj(v);
  const inner = o && (o.$numberLong ?? o.$numberInt ?? o.$numberDouble);
  return inner !== undefined && inner !== null ? Number(inner) : null;
};

function detailOf(s: EObj): string {
  const parts: string[] = [];
  if (typeof s.indexName === "string") parts.push(`index ${s.indexName}${s.keyPattern ? ` ${compact(s.keyPattern)}` : ""}`);
  if (s.direction && s.direction !== "forward") parts.push(String(s.direction));
  if (s.filter && Object.keys(obj(s.filter) ?? {}).length) parts.push(`filter ${compact(s.filter)}`);
  if (s.sortPattern) parts.push(`sort ${compact(s.sortPattern)}`);
  if (s.limitAmount !== undefined) parts.push(`limit ${num(s.limitAmount)}`);
  if (s.skipAmount !== undefined) parts.push(`skip ${num(s.skipAmount)}`);
  if (s.transformBy) parts.push(`project ${compact(s.transformBy)}`);
  return parts.join(" · ");
}

/** Classic plan tree: { stage, inputStage | inputStages, … }. */
function stageTree(s: EObj): PlanNode {
  const kids = [...(obj(s.inputStage) ? [obj(s.inputStage)!] : []), ...(Array.isArray(s.inputStages) ? s.inputStages.map(obj).filter((x): x is EObj => !!x) : [])];
  return {
    stage: String(s.stage ?? "?"),
    detail: detailOf(s),
    returned: num(s.nReturned),
    docsExamined: num(s.docsExamined),
    keysExamined: num(s.keysExamined),
    children: kids.map(stageTree),
  };
}

/** queryPlanner + executionStats of one find (or of an aggregate's $cursor stage). */
function cursorTree(qp: EObj | null, es: EObj | null): PlanNode | null {
  const exec = obj(es?.executionStages);
  // Classic engine: executionStages is the winning plan with numbers on every stage.
  if (exec && typeof exec.stage === "string" && !obj(obj(qp?.winningPlan)?.slotBasedPlan)) return stageTree(exec);
  const wp = obj(qp?.winningPlan);
  const tree = obj(wp?.queryPlan) ?? wp;
  if (!tree) return null;
  const root = stageTree(tree);
  if (es) root.returned = num(es.nReturned);
  return root;
}

function walk(n: PlanNode, f: (n: PlanNode) => void) {
  f(n);
  n.children.forEach((c) => walk(c, f));
}

/** Winning plan of a find or aggregate explain as a tree, plus the numbers Compass shows above it. */
export function parseMongoPlan(explain: EJson): { roots: PlanNode[]; summary: PlanSummary } {
  const e = obj(explain) ?? {};
  const roots: PlanNode[] = [];
  let es = obj(e.executionStats);
  const top = cursorTree(obj(e.queryPlanner), es);
  if (top) roots.push(top);
  if (Array.isArray(e.stages)) {
    for (const st of e.stages.map(obj)) {
      if (!st) continue;
      const [name, body] = Object.entries(st)[0] ?? ["?", null];
      if (name === "$cursor") {
        const c = obj(body);
        es = obj(c?.executionStats) ?? es;
        const t = cursorTree(obj(c?.queryPlanner), obj(c?.executionStats));
        if (t) roots.push(t);
        continue;
      }
      roots.push({ stage: name, detail: body === null || body === undefined ? "" : compact(body), returned: num(st.nReturned), docsExamined: null, keysExamined: null, children: [] });
    }
  }
  const indexes = new Set<string>();
  let collScan = false;
  roots.forEach((r) =>
    walk(r, (n) => {
      if (n.stage === "COLLSCAN") collScan = true;
      const m = /^index (\S+)/.exec(n.detail);
      if (m) indexes.add(m[1]);
    }),
  );
  return {
    roots,
    summary: {
      returned: num(es?.nReturned),
      docsExamined: num(es?.totalDocsExamined),
      keysExamined: num(es?.totalKeysExamined),
      timeMs: num(es?.executionTimeMillis),
      indexes: [...indexes],
      collScan,
    },
  };
}
