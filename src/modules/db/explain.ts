import type { DbValue, ExplainOutput } from "../../lib/ipc";

export interface PlanNode {
  label: string;
  /** Conditions, index, access type… */
  detail: string;
  cost: string;
  rows: string;
  children: PlanNode[];
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));

/** PostgreSQL `EXPLAIN (FORMAT JSON)`: [{ "Plan": { "Node Type", "Startup Cost", "Total Cost", "Plan Rows", "Plans": [...] } }] */
function pgNode(p: Json): PlanNode {
  const on = p["Relation Name"] ? ` on ${p["Relation Name"]}${p["Alias"] && p["Alias"] !== p["Relation Name"] ? ` ${p["Alias"]}` : ""}` : "";
  const using = p["Index Name"] ? ` using ${p["Index Name"]}` : "";
  const join = p["Join Type"] ? `${p["Join Type"]} ` : "";
  const detail = ["Index Cond", "Hash Cond", "Merge Cond", "Join Filter", "Filter", "Sort Key", "Group Key"]
    .filter((k) => p[k] !== undefined)
    .map((k) => `${k}: ${Array.isArray(p[k]) ? (p[k] as unknown[]).join(", ") : str(p[k])}`)
    .join("; ");
  return {
    label: `${join}${str(p["Node Type"])}${on}${using}`,
    detail,
    cost: p["Total Cost"] !== undefined ? `${str(p["Startup Cost"])}..${str(p["Total Cost"])}` : "",
    rows: str(p["Plan Rows"]),
    children: Array.isArray(p["Plans"]) ? (p["Plans"] as Json[]).map(pgNode) : [],
  };
}

/** MySQL `EXPLAIN FORMAT=JSON`: nested query_block / nested_loop / table / *_operation objects. */
function myNode(key: string, v: Json): PlanNode {
  const cost = isObj(v.cost_info) ? str(v.cost_info.query_cost ?? v.cost_info.prefix_cost ?? v.cost_info.sort_cost) : "";
  const children: PlanNode[] = [];
  for (const [k, c] of Object.entries(v)) {
    if (k === "cost_info") continue;
    if (isObj(c)) children.push(myNode(k, c));
    else if (Array.isArray(c) && c.some(isObj)) {
      // nested_loop: [{ table: {...} }, …] → one node for the loop, one child per table
      const items = c.filter(isObj).map((item) => {
        const keys = Object.keys(item);
        return keys.length === 1 && isObj(item[keys[0]]) ? myNode(keys[0], item[keys[0]] as Json) : myNode(k, item);
      });
      children.push({ label: k, detail: "", cost: "", rows: "", children: items });
    }
  }
  const isTable = key === "table";
  const detail = isTable
    ? [v.access_type && `access: ${v.access_type}`, v.key && `key: ${v.key}`, v.attached_condition && `condition: ${v.attached_condition}`].filter(Boolean).join("; ")
    : [v.using_filesort !== undefined && `filesort: ${v.using_filesort}`, v.using_temporary_table && "temporary table", v.message && String(v.message)].filter(Boolean).join("; ");
  return {
    label: isTable ? `table ${str(v.table_name)}` : key === "query_block" && v.select_id !== undefined ? `query_block #${v.select_id}` : key,
    detail,
    cost,
    rows: str(v.rows_examined_per_scan ?? ""),
    children,
  };
}

/** ClickHouse `EXPLAIN json = 1, indexes = 1, description = 1`: [{ "Plan": { "Node Type", "Description", "Indexes", "Plans" } }] (no costs). */
function chNode(p: Json): PlanNode {
  const idx = Array.isArray(p["Indexes"])
    ? (p["Indexes"] as Json[]).map((i) => `${str(i.Type)}${i.Name ? ` ${str(i.Name)}` : ""}${i.Keys ? ` (${(i.Keys as unknown[]).join(", ")})` : ""}: ${str(i["Selected Granules"])}/${str(i["Initial Granules"])} granules`)
    : [];
  return {
    label: `${str(p["Node Type"])}${p["Node Type"] === "ReadFromMergeTree" && p["Description"] ? ` ${str(p["Description"])}` : ""}`,
    detail: [p["Node Type"] === "ReadFromMergeTree" ? "" : str(p["Description"]), ...idx].filter(Boolean).join("; "),
    cost: "",
    rows: "",
    children: Array.isArray(p["Plans"]) ? (p["Plans"] as Json[]).map(chNode) : [],
  };
}

/** SQL Server `SET SHOWPLAN_XML ON`: nested <RelOp PhysicalOp LogicalOp EstimateRows EstimatedTotalSubtreeCost>. */
function msTree(xml: string): PlanNode[] {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) return [];
  /** Elements below `el` down to, but not into, the next RelOp. */
  const own = (el: Element, name: string): Element[] => {
    const out: Element[] = [];
    const walk = (e: Element) => {
      for (const c of Array.from(e.children)) {
        if (c.localName === name) out.push(c);
        if (c.localName !== "RelOp") walk(c);
      }
    };
    walk(el);
    return out;
  };
  const node = (op: Element): PlanNode => {
    const phys = op.getAttribute("PhysicalOp") ?? "";
    const logical = op.getAttribute("LogicalOp") ?? "";
    const obj = own(op, "Object")[0];
    const name = (a: string) => obj?.getAttribute(a)?.replace(/^\[|\]$/g, "") ?? "";
    const target = obj ? ` on ${name("Table")}${obj.getAttribute("Index") ? `.${name("Index")}` : ""}` : "";
    const pred = own(op, "Predicate")[0]?.getElementsByTagNameNS("*", "ScalarOperator")[0]?.getAttribute("ScalarString");
    const seek = own(op, "SeekPredicates")[0] ? "seek" : "";
    return {
      label: `${phys}${logical && logical !== phys ? ` (${logical})` : ""}${target}`,
      detail: [seek, pred && `predicate: ${pred}`].filter(Boolean).join("; "),
      cost: op.getAttribute("EstimatedTotalSubtreeCost") ?? "",
      rows: op.getAttribute("EstimateRows") ?? "",
      children: own(op, "RelOp").map(node),
    };
  };
  return Array.from(doc.getElementsByTagNameNS("*", "QueryPlan")).flatMap((qp) => own(qp, "RelOp").map(node));
}

/** SQLite `EXPLAIN QUERY PLAN` rows (id, parent, notused, detail). */
function liteTree(rows: DbValue[][]): PlanNode[] {
  const nodes = new Map<string, PlanNode>();
  const roots: PlanNode[] = [];
  for (const r of rows) {
    const n: PlanNode = { label: str(r[3]), detail: "", cost: "", rows: "", children: [] };
    nodes.set(str(r[0]), n);
    const parent = nodes.get(str(r[1]));
    if (parent) parent.children.push(n);
    else roots.push(n);
  }
  return roots;
}

export function parsePlan(out: ExplainOutput): PlanNode[] {
  if (out.format === "rows") return liteTree(out.rows);
  if (out.format === "xml") return msTree(out.raw);
  let doc: unknown;
  try {
    doc = JSON.parse(out.raw);
  } catch {
    return [];
  }
  if (Array.isArray(doc)) return doc.filter(isObj).filter((d) => isObj(d.Plan)).map((d) => ("Startup Cost" in (d.Plan as Json) ? pgNode : chNode)(d.Plan as Json));
  if (isObj(doc) && isObj(doc.query_block)) return [myNode("query_block", doc.query_block)];
  return [];
}
