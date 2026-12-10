import type { EJson } from "../../../lib/ipc";
import { Reader, ShellSyntaxError, type EObj } from "./ejson";

/**
 * The console understands a small, fixed set of mongosh commands and parses them here; no JavaScript runs.
 * Keep SHELL_HELP in step with the parser.
 */
export type ShellCommand =
  | { kind: "find"; coll: string; filter: EObj; projection: EObj; sort: EObj; skip: number; limit: number | null; one: boolean; explain: boolean }
  | { kind: "aggregate"; coll: string; pipeline: EObj[]; explain: boolean }
  | { kind: "count"; coll: string; filter: EObj }
  | { kind: "estimatedCount"; coll: string }
  | { kind: "distinct"; coll: string; field: string; filter: EObj }
  | { kind: "indexes"; coll: string }
  | { kind: "runCommand"; command: EObj }
  | { kind: "show"; what: "dbs" | "collections" }
  | { kind: "use"; db: string };

export const SHELL_HELP: [string, string][] = [
  ["db.<coll>.find(filter?, projection?)", "then any of .sort({…}) .skip(n) .limit(n) .projection({…}) .explain()"],
  ["db.<coll>.findOne(filter?, projection?)", "first matching document"],
  ["db.<coll>.aggregate([ stage, … ])", "optionally .explain()"],
  ["db.<coll>.countDocuments(filter?)", "exact count"],
  ["db.<coll>.estimatedDocumentCount()", "count from collection metadata"],
  ["db.<coll>.distinct(\"field\", filter?)", "distinct values of a field"],
  ["db.<coll>.getIndexes()", "index specs"],
  ["db.getCollection(\"name\").…", "for names with dots, dashes or spaces"],
  ["db.runCommand({ … })", "any database command (read commands only on read-only connections)"],
  ["show dbs · show collections · use <db>", ""],
  ["Values", "JSON or shell literals: unquoted keys, 'single quotes', ObjectId(\"…\"), ISODate(\"…\"), new Date(\"…\"), NumberLong(…), NumberInt(…), NumberDecimal(\"…\"), UUID(\"…\"), /regex/i, MinKey, MaxKey"],
  ["Not supported", "variables, functions, loops, writes (edit documents in the collection view)"],
];

function asObj(v: EJson | undefined, what: string, r: Reader): EObj {
  if (v === undefined) return {};
  if (v === null || typeof v !== "object" || Array.isArray(v)) r.fail(`${what} must be an object { … }`);
  return v as EObj;
}

function asInt(v: EJson | undefined, what: string, r: Reader): number {
  const n = typeof v === "number" ? v : v && typeof v === "object" && !Array.isArray(v) ? Number(Object.values(v)[0]) : NaN;
  if (!Number.isInteger(n) || n < 0) r.fail(`${what} expects a whole number ≥ 0`);
  return n;
}

function callArgs(r: Reader, max: number, method: string): EJson[] {
  const args = r.args();
  if (args.length > max) r.fail(`${method}() takes at most ${max} argument${max === 1 ? "" : "s"}`);
  return args;
}

/** Parses one console command. Throws ShellSyntaxError (with a position) when it is not one of SHELL_HELP. */
export function parseShell(text: string): ShellCommand {
  // Annotated so that r.fail() (returns never) narrows like a throw.
  const r: Reader = new Reader(text);
  const done = <T extends ShellCommand>(c: T): T => {
    r.eat(";");
    if (!r.atEnd()) r.fail("unexpected text after the command (run one command at a time)");
    return c;
  };
  const head = r.ident();
  if (head === "show") {
    const what = r.ident();
    if (what === "dbs" || what === "databases") return done({ kind: "show", what: "dbs" });
    if (what === "collections" || what === "tables") return done({ kind: "show", what: "collections" });
    r.fail(`show ${what}: only "show dbs" and "show collections"`);
  }
  if (head === "use") {
    r.ws();
    const m = /^[^\s;]+/.exec(r.src.slice(r.pos));
    if (!m) r.fail("use <database>");
    r.pos += m[0].length;
    return done({ kind: "use", db: m[0] });
  }
  if (head !== "db") r.fail(`unknown command "${head}"`);
  r.expect(".");
  let name = r.ident();
  if (name === "runCommand" || name === "adminCommand") {
    const [cmd] = callArgs(r, 1, name);
    return done({ kind: "runCommand", command: asObj(cmd, "runCommand", r) });
  }
  let coll: string;
  if (name === "getCollection") {
    const [n] = callArgs(r, 1, name);
    if (typeof n !== "string" || !n) r.fail("getCollection() needs the collection name as a string");
    coll = n;
  } else if (r.peek() === "(") {
    r.fail(`db.${name}() is not supported`);
  } else {
    coll = name;
    // db.system.views style names: keep reading dotted parts until the method call.
  }
  r.expect(".");
  name = r.ident();
  while (r.peek() === ".") {
    coll += `.${name}`;
    r.pos++;
    name = r.ident();
  }
  if (r.peek() !== "(") r.fail(`expected a method call after db.${coll}.${name}`);
  switch (name) {
    case "find":
    case "findOne": {
      const [f, p] = callArgs(r, 2, name);
      const c: Extract<ShellCommand, { kind: "find" }> = { kind: "find", coll, filter: asObj(f, "filter", r), projection: asObj(p, "projection", r), sort: {}, skip: 0, limit: name === "findOne" ? 1 : null, one: name === "findOne", explain: false };
      while (!c.one && r.eat(".")) {
        const m = r.ident();
        const [a] = callArgs(r, 1, m);
        if (m === "sort") c.sort = asObj(a, "sort", r);
        else if (m === "limit") c.limit = asInt(a, "limit", r);
        else if (m === "skip") c.skip = asInt(a, "skip", r);
        else if (m === "projection" || m === "project") c.projection = asObj(a, "projection", r);
        else if (m === "explain") c.explain = true;
        else r.fail(`.${m}() is not supported after find (use sort, skip, limit, projection, explain)`);
      }
      return done(c);
    }
    case "aggregate": {
      const [p] = callArgs(r, 2, name);
      if (!Array.isArray(p)) r.fail("aggregate() needs the pipeline as an array [ … ]");
      const pipeline = p.map((s, i) => {
        const o = asObj(s, `stage ${i + 1}`, r);
        if (Object.keys(o).length !== 1) r.fail(`stage ${i + 1} must have exactly one operator, e.g. { $match: { … } }`);
        return o;
      });
      let explain = false;
      if (r.eat(".")) {
        const m = r.ident();
        callArgs(r, 1, m);
        if (m !== "explain") r.fail(`.${m}() is not supported after aggregate (only .explain())`);
        explain = true;
      }
      return done({ kind: "aggregate", coll, pipeline, explain });
    }
    case "countDocuments": {
      const [f] = callArgs(r, 2, name);
      return done({ kind: "count", coll, filter: asObj(f, "filter", r) });
    }
    case "estimatedDocumentCount":
      callArgs(r, 1, name);
      return done({ kind: "estimatedCount", coll });
    case "distinct": {
      const [field, f] = callArgs(r, 2, name);
      if (typeof field !== "string" || !field) r.fail('distinct() needs the field name as a string, e.g. distinct("status")');
      return done({ kind: "distinct", coll, field, filter: asObj(f, "filter", r) });
    }
    case "getIndexes":
      callArgs(r, 0, name);
      return done({ kind: "indexes", coll });
    case "insertOne":
    case "insertMany":
    case "updateOne":
    case "updateMany":
    case "replaceOne":
    case "deleteOne":
    case "deleteMany":
    case "drop":
      r.fail(`${name}() is not run from the console: edit documents in the collection view, where every write is previewed first`);
    // falls through (fail throws)
    default:
      r.fail(`${name}() is not supported`);
  }
}

/** Commands of a console script: split at top-level `;` and at line breaks that start a new command. */
export function splitShell(text: string): { from: number; to: number; text: string }[] {
  const out: { from: number; to: number; text: string }[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  const push = (end: number) => {
    const raw = text.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    const t = raw.trim();
    if (t && !/^\/\//.test(t)) out.push({ from: start + lead, to: start + lead + t.length, text: t });
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      // A whole-line comment between commands is skipped; one after code ends at the line break.
      i = (nl < 0 ? text.length : nl) - 1;
    } else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
    else if (c === ";" && depth === 0) {
      push(i);
      start = i + 1;
    } else if (c === "\n" && depth === 0) {
      const next = text.slice(i + 1).trimStart();
      if (next && !next.startsWith(".")) {
        push(i);
        start = i + 1;
      }
    }
  }
  push(text.length);
  return out.filter((c) => !c.text.startsWith("//"));
}

/** The command under the cursor (or the last one before it). */
export function shellAt(text: string, pos: number): string | null {
  const list = splitShell(text);
  let prev: string | null = null;
  for (const c of list) {
    if (pos >= c.from && pos <= c.to + 1) return c.text;
    if (c.to < pos) prev = c.text;
  }
  return prev ?? list[0]?.text ?? null;
}

export { ShellSyntaxError };
