import type { EJson } from "../../../lib/ipc";

/* ======================================================================================================
 * Values arrive from the backend as MongoDB Extended JSON v2 (relaxed), except that 64-bit integers keep
 * {"$numberLong"} and whole-number doubles keep {"$numberDouble"}: a JavaScript number cannot tell 5 from
 * 5.0 or from a long, so without the wrapper an edited document would come back with other types.
 * Users may type JSON or shell literals (unquoted keys, 'single quotes', ObjectId("…"), ISODate("…"), …);
 * `parseShellValue` turns either into Extended JSON, which is what the backend accepts.
 * ==================================================================================================== */

export type EObj = { [k: string]: EJson };

export class ShellSyntaxError extends Error {
  constructor(
    message: string,
    public pos: number,
  ) {
    super(message);
  }
}

const isObj = (v: EJson | undefined): v is EObj => v !== null && typeof v === "object" && !Array.isArray(v);

/** Recursive-descent reader for JSON / mongo shell literals. Used by the console parser as well. */
export class Reader {
  pos = 0;
  constructor(public src: string) {}

  fail(msg: string): never {
    const near = this.src.slice(this.pos, this.pos + 20).split("\n")[0];
    throw new ShellSyntaxError(`${msg} at position ${this.pos + 1}${near ? ` (near "${near}")` : ""}`, this.pos);
  }
  ws() {
    for (;;) {
      const c = this.src[this.pos];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") this.pos++;
      else if (c === "/" && this.src[this.pos + 1] === "/") {
        while (this.pos < this.src.length && this.src[this.pos] !== "\n") this.pos++;
      } else if (c === "/" && this.src[this.pos + 1] === "*") {
        const end = this.src.indexOf("*/", this.pos + 2);
        this.pos = end < 0 ? this.src.length : end + 2;
      } else return;
    }
  }
  peek(): string {
    this.ws();
    return this.src[this.pos] ?? "";
  }
  eat(ch: string): boolean {
    if (this.peek() === ch) {
      this.pos++;
      return true;
    }
    return false;
  }
  expect(ch: string) {
    if (!this.eat(ch)) this.fail(`expected "${ch}"`);
  }
  atEnd(): boolean {
    this.ws();
    return this.pos >= this.src.length;
  }
  ident(): string {
    this.ws();
    const m = /^[A-Za-z_$][\w$]*/.exec(this.src.slice(this.pos));
    if (!m) this.fail("expected a name");
    this.pos += m[0].length;
    return m[0];
  }
  string(): string {
    const q = this.peek();
    if (q !== '"' && q !== "'") this.fail("expected a string");
    this.pos++;
    let out = "";
    while (this.pos < this.src.length) {
      const c = this.src[this.pos++];
      if (c === q) return out;
      if (c === "\n") break;
      if (c !== "\\") {
        out += c;
        continue;
      }
      const e = this.src[this.pos++];
      const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };
      if (e === "u") {
        const hex = this.src.slice(this.pos, this.pos + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail("bad \\u escape");
        out += String.fromCharCode(parseInt(hex, 16));
        this.pos += 4;
      } else out += simple[e] ?? e;
    }
    this.fail("unterminated string");
  }
  /** Number literal; whole numbers written with a dot or exponent stay doubles ({"$numberDouble"}). */
  number(): EJson {
    this.ws();
    const m = /^-?(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(this.src.slice(this.pos));
    if (!m) this.fail("expected a number");
    this.pos += m[0].length;
    const text = m[0];
    const n = Number(text);
    if (/^-?\d+$/.test(text) && !Number.isSafeInteger(n)) return { $numberLong: text };
    if (/[.eE]/.test(text) && !/^-?0[xX]/.test(text) && Number.isInteger(n)) return { $numberDouble: Number.isFinite(n) ? n.toFixed(1) : String(n) };
    return n;
  }

  value(): EJson {
    const c = this.peek();
    if (c === "{") return this.object();
    if (c === "[") return this.array();
    if (c === '"' || c === "'") return this.string();
    if (c === "-" || c === "." || /\d/.test(c)) return this.number();
    if (c === "/") return this.regex();
    if (/[A-Za-z_$]/.test(c)) return this.word();
    this.fail(c ? `unexpected "${c}"` : "unexpected end of input");
  }
  object(): EObj {
    this.expect("{");
    const out: EObj = {};
    while (!this.eat("}")) {
      const c = this.peek();
      const key = c === '"' || c === "'" ? this.string() : /[\d-]/.test(c) ? String(this.number()) : this.ident();
      this.expect(":");
      out[key] = this.value();
      if (!this.eat(",")) {
        this.expect("}");
        break;
      }
    }
    return out;
  }
  array(): EJson[] {
    this.expect("[");
    const out: EJson[] = [];
    while (!this.eat("]")) {
      out.push(this.value());
      if (!this.eat(",")) {
        this.expect("]");
        break;
      }
    }
    return out;
  }
  regex(): EJson {
    this.expect("/");
    let pattern = "";
    let inClass = false;
    while (this.pos < this.src.length) {
      const c = this.src[this.pos++];
      if (c === "\\") {
        pattern += c + (this.src[this.pos++] ?? "");
        continue;
      }
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) {
        const flags = /^[a-z]*/.exec(this.src.slice(this.pos))![0];
        this.pos += flags.length;
        return { $regularExpression: { pattern, options: [...flags].sort().join("") } };
      } else if (c === "\n") break;
      pattern += c;
    }
    this.fail("unterminated regular expression");
  }
  /** Arguments of a constructor call: `(` value, value… `)`. */
  args(): EJson[] {
    this.expect("(");
    const out: EJson[] = [];
    while (!this.eat(")")) {
      out.push(this.value());
      if (!this.eat(",")) {
        this.expect(")");
        break;
      }
    }
    return out;
  }
  word(): EJson {
    const start = this.pos;
    let name = this.ident();
    if (name === "true") return true;
    if (name === "false") return false;
    if (name === "null" || name === "undefined") return null;
    if (name === "Infinity" || name === "NaN") return { $numberDouble: name };
    if (name === "new") name = this.ident();
    if ((name === "MinKey" || name === "MaxKey") && this.peek() !== "(") return { [name === "MinKey" ? "$minKey" : "$maxKey"]: 1 };
    if (this.peek() !== "(") {
      this.pos = start;
      this.fail(`unknown name "${name}" (variables are not supported)`);
    }
    const args = this.args();
    const str = (i = 0): string => {
      const a = args[i];
      if (typeof a === "string") return a;
      if (typeof a === "number") return String(a);
      if (isObj(a) && typeof Object.values(a)[0] === "string") return Object.values(a)[0] as string;
      this.pos = start;
      this.fail(`${name}() expects a string or number`);
    };
    switch (name) {
      case "ObjectId": {
        if (!args.length) this.fail("ObjectId() needs the 24-character hex id: the console does not generate ids");
        const id = str();
        if (!/^[0-9a-fA-F]{24}$/.test(id)) this.fail(`ObjectId("${id}"): expected 24 hex characters`);
        return { $oid: id.toLowerCase() };
      }
      case "ISODate":
      case "Date": {
        if (!args.length) return { $date: new Date().toISOString() };
        const a = args[0];
        const d = typeof a === "number" ? new Date(a) : new Date(str());
        if (Number.isNaN(d.getTime())) this.fail(`${name}(${JSON.stringify(a)}): not a date`);
        return { $date: d.toISOString() };
      }
      case "NumberLong":
      case "Long":
        return { $numberLong: BigInt(str()).toString() };
      case "NumberInt":
      case "Int32":
        return { $numberInt: String(Math.trunc(Number(str()))) };
      case "NumberDecimal":
      case "Decimal128":
        return { $numberDecimal: str() };
      case "Double":
        return { $numberDouble: Number.isInteger(Number(str())) ? Number(str()).toFixed(1) : String(Number(str())) };
      case "UUID": {
        const hex = str().replace(/-/g, "");
        if (!/^[0-9a-fA-F]{32}$/.test(hex)) this.fail("UUID(): expected 32 hex digits");
        return { $binary: { base64: hexToBase64(hex), subType: "04" } };
      }
      case "BinData":
        return { $binary: { base64: str(1), subType: Number(str(0)).toString(16).padStart(2, "0") } };
      case "Timestamp": {
        const a = args[0];
        if (isObj(a)) return { $timestamp: { t: Number(a.t), i: Number(a.i) } };
        return { $timestamp: { t: Number(str(0)), i: Number(str(1)) } };
      }
      case "RegExp":
        return { $regularExpression: { pattern: str(0), options: args.length > 1 ? [...str(1)].sort().join("") : "" } };
      case "MinKey":
        return { $minKey: 1 };
      case "MaxKey":
        return { $maxKey: 1 };
      default:
        this.pos = start;
        this.fail(`${name}() is not supported`);
    }
  }
}

function hexToBase64(hex: string): string {
  let bin = "";
  for (let i = 0; i < hex.length; i += 2) bin += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return btoa(bin);
}

/** JSON or a shell literal → Extended JSON. Throws ShellSyntaxError with the position. */
export function parseShellValue(text: string): EJson {
  const r = new Reader(text);
  const v = r.value();
  r.eat(";");
  if (!r.atEnd()) r.fail("unexpected text after the value");
  return v;
}

/** Filter / projection / sort box: empty means {}; the result is Extended JSON text for the backend. */
export function docText(text: string, what: string): string {
  if (!text.trim()) return "";
  let v: EJson;
  try {
    v = parseShellValue(text);
  } catch (e) {
    throw new Error(`${what}: ${(e as Error).message}`);
  }
  if (!isObj(v)) throw new Error(`${what}: expected an object { … }`);
  return JSON.stringify(v);
}

/* ---------------- Display ---------------- */

/** The BSON type an Extended JSON value stands for. */
export function bsonType(v: EJson | undefined): string {
  if (v === undefined) return "missing";
  if (v === null) return "null";
  if (typeof v === "string") return "string";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "double";
  if (Array.isArray(v)) return "array";
  const keys = Object.keys(v);
  if (keys.length === 1 || (keys.length === 2 && "$code" in v)) {
    const k = keys[0];
    const map: Record<string, string> = {
      $oid: "objectId",
      $date: "date",
      $numberLong: "long",
      $numberInt: "int",
      $numberDouble: "double",
      $numberDecimal: "decimal",
      $binary: "binData",
      $timestamp: "timestamp",
      $regularExpression: "regex",
      $minKey: "minKey",
      $maxKey: "maxKey",
      $symbol: "symbol",
      $code: "javascript",
      $undefined: "undefined",
      $dbPointer: "dbPointer",
    };
    if (map[k]) return map[k];
  }
  return "object";
}

/** A leaf value in shell notation (ObjectId('…'), ISODate('…'), …); null for objects and arrays. */
export function leafText(v: EJson): string | null {
  const t = bsonType(v);
  const o = v as EObj;
  switch (t) {
    case "null":
      return "null";
    case "string":
      return JSON.stringify(v);
    case "bool":
    case "int":
    case "double":
      return typeof v === "number" || typeof v === "boolean" ? String(v) : String(Object.values(o)[0]);
    case "objectId":
      return `ObjectId('${o.$oid}')`;
    case "date": {
      const d = o.$date;
      const iso = typeof d === "string" ? d : isObj(d) ? new Date(Number(d.$numberLong)).toISOString() : String(d);
      return `ISODate('${iso}')`;
    }
    case "long":
      return `Long('${o.$numberLong}')`;
    case "decimal":
      return `Decimal128('${o.$numberDecimal}')`;
    case "binData": {
      const b = o.$binary as EObj;
      return b.subType === "04" ? `UUID('${base64ToUuid(String(b.base64))}')` : `Binary.createFromBase64('${b.base64}', ${parseInt(String(b.subType), 16)})`;
    }
    case "timestamp": {
      const ts = o.$timestamp as EObj;
      return `Timestamp({ t: ${ts.t}, i: ${ts.i} })`;
    }
    case "regex": {
      const r = o.$regularExpression as EObj;
      return `/${r.pattern}/${r.options}`;
    }
    case "minKey":
      return "MinKey()";
    case "maxKey":
      return "MaxKey()";
    case "object":
    case "array":
      return null;
    default:
      return JSON.stringify(v);
  }
}

function base64ToUuid(b64: string): string {
  const hex = [...atob(b64)].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Short text for a table cell: leaves in shell notation (strings unquoted), objects and arrays as compact JSON. */
export function cellText(v: EJson | undefined): string | number | boolean | null {
  if (v === undefined) return null;
  if (typeof v === "number" || typeof v === "boolean" || v === null) return v;
  if (typeof v === "string") return v;
  const leaf = leafText(v);
  if (leaf !== null) return leaf;
  const s = compact(v);
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

/** One-line shell-ish rendering (used in cells and plan details). */
export function compact(v: EJson): string {
  const leaf = leafText(v);
  if (leaf !== null) return leaf;
  if (Array.isArray(v)) return `[${v.map(compact).join(", ")}]`;
  return `{ ${Object.entries(v as EObj)
    .map(([k, x]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${compact(x)}`)
    .join(", ")} }`.replace("{  }", "{}");
}

/** Table view: top-level fields of every document as columns (_id first, then in order of appearance). */
export function flatten(docs: EJson[]): { columns: string[]; rows: (string | number | boolean | null)[][]; missing: Set<string> } {
  const cols: string[] = [];
  const seen = new Set<string>();
  for (const d of docs) if (isObj(d)) for (const k of Object.keys(d)) if (!seen.has(k)) seen.add(k), cols.push(k);
  const idx = cols.indexOf("_id");
  if (idx > 0) cols.unshift(...cols.splice(idx, 1));
  const missing = new Set<string>();
  const rows = docs.map((d, ri) =>
    cols.map((c, ci) => {
      const v = isObj(d) ? d[c] : undefined;
      if (v === undefined) missing.add(`${ri}:${ci}`);
      return cellText(v);
    }),
  );
  return { columns: cols, rows, missing };
}

/* ---------------- Editing ---------------- */

function same(a: EJson | undefined, b: EJson | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export type EditPlan = { op: "updateOne"; filter: EObj; update: EObj } | { op: "replaceOne"; filter: EObj; replacement: EObj } | { op: "none" };

/**
 * How to save an edited document. `updateOne` sets / unsets only the top-level fields that changed, and its filter
 * also pins their old values, so a document changed elsewhere in the meantime is not overwritten silently.
 * Field names with dots or a leading $ cannot be addressed by $set, so those documents are replaced whole.
 */
export function planEdit(original: EObj, edited: EObj, mode: "update" | "replace"): EditPlan {
  if (!("_id" in original)) throw new Error("the document has no _id: it cannot be addressed");
  if (!same(original._id, edited._id)) throw new Error("_id cannot be changed (insert a new document instead)");
  const id = original._id;
  if (mode === "replace" || [...Object.keys(original), ...Object.keys(edited)].some((k) => k.includes(".") || k.startsWith("$"))) {
    if (same(original, edited)) return { op: "none" };
    return { op: "replaceOne", filter: { _id: id }, replacement: edited };
  }
  const set: EObj = {};
  const unset: EObj = {};
  const filter: EObj = { _id: id };
  for (const [k, v] of Object.entries(edited)) {
    if (same(original[k], v)) continue;
    set[k] = v;
    filter[k] = k in original ? original[k] : { $exists: false };
  }
  for (const k of Object.keys(original)) {
    if (!(k in edited)) {
      unset[k] = "";
      filter[k] = original[k];
    }
  }
  const update: EObj = {};
  if (Object.keys(set).length) update.$set = set;
  if (Object.keys(unset).length) update.$unset = unset;
  if (!Object.keys(update).length) return { op: "none" };
  // A value that is itself an object with $-keys would read as an operator in the filter: pin only _id then.
  if (Object.values(filter).some((v, i) => i > 0 && isObj(v) && Object.keys(v).some((k) => k.startsWith("$")) && bsonType(v) === "object" && !("$exists" in v))) {
    return { op: "updateOne", filter: { _id: id }, update };
  }
  return { op: "updateOne", filter, update };
}

/* ---------------- Export ---------------- */

export function docsToJson(docs: EJson[]): string {
  return JSON.stringify(docs, null, 2) + "\n";
}

/** CSV of the table view (top-level fields; nested values as compact JSON, BSON types in shell notation). */
export function docsToCsv(docs: EJson[]): string {
  const { columns, rows } = flatten(docs);
  const cell = (v: string | number | boolean | null) => {
    if (v === null) return "";
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let x = n;
  while (x >= 1024 && i < u.length - 1) {
    x /= 1024;
    i++;
  }
  return `${i ? x.toFixed(x < 10 ? 1 : 0) : x} ${u[i]}`;
}
