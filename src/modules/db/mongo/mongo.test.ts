import { describe, expect, it } from "vitest";
import { cellText, docText, docsToCsv, flatten, leafText, parseShellValue, planEdit } from "./ejson";
import { parseShell, shellAt, splitShell } from "./shell";
import { parseMongoPlan } from "./plan";
import type { EJson } from "../../../lib/ipc";

describe("shell literals → Extended JSON", () => {
  it("accepts plain JSON unchanged", () => {
    expect(parseShellValue('{"a": [1, 2.5, "x", true, null], "b": {"c": -3}}')).toEqual({ a: [1, 2.5, "x", true, null], b: { c: -3 } });
  });
  it("accepts unquoted keys, single quotes, trailing commas and comments", () => {
    expect(parseShellValue("{ status: 'paid', 'total': { $gte: 10 }, /* note */ tags: ['a',], // end\n }")).toEqual({ status: "paid", total: { $gte: 10 }, tags: ["a"] });
  });
  it("turns constructors into their Extended JSON wrapper", () => {
    expect(parseShellValue('{_id: ObjectId("65F1A2B3C4D5E6F708192A3B")}')).toEqual({ _id: { $oid: "65f1a2b3c4d5e6f708192a3b" } });
    expect(parseShellValue('ISODate("2026-01-01")')).toEqual({ $date: "2026-01-01T00:00:00.000Z" });
    expect(parseShellValue("new Date(0)")).toEqual({ $date: "1970-01-01T00:00:00.000Z" });
    expect(parseShellValue('NumberLong("9007199254740993")')).toEqual({ $numberLong: "9007199254740993" });
    expect(parseShellValue("NumberInt(7)")).toEqual({ $numberInt: "7" });
    expect(parseShellValue('NumberDecimal("12.50")')).toEqual({ $numberDecimal: "12.50" });
    expect(parseShellValue('UUID("123e4567-e89b-12d3-a456-426614174000")')).toEqual({ $binary: { base64: "Ej5FZ+ibEtOkVkJmFBdAAA==", subType: "04" } });
    expect(parseShellValue("/^ada/mi")).toEqual({ $regularExpression: { pattern: "^ada", options: "im" } });
    expect(parseShellValue("[MinKey, MaxKey()]")).toEqual([{ $minKey: 1 }, { $maxKey: 1 }]);
    expect(parseShellValue("Timestamp(1700000000, 3)")).toEqual({ $timestamp: { t: 1700000000, i: 3 } });
  });
  it("keeps number types: 5 is an int, 5.0 a double, beyond 2^53 a long", () => {
    expect(parseShellValue("[5, 5.0, 1e3, 0.5, 9007199254740993]")).toEqual([5, { $numberDouble: "5.0" }, { $numberDouble: "1000.0" }, 0.5, { $numberLong: "9007199254740993" }]);
  });
  it("reports errors with a position, and refuses variables", () => {
    expect(() => parseShellValue("{a: 1")).toThrow(/expected "}"/);
    expect(() => parseShellValue("{a: x}")).toThrow(/unknown name "x"/);
    expect(() => parseShellValue('ObjectId("123")')).toThrow(/24 hex/);
    expect(() => docText("[1]", "filter")).toThrow(/filter: expected an object/);
    expect(docText("  ", "filter")).toBe("");
    expect(docText("{a: NumberLong(5)}", "filter")).toBe('{"a":{"$numberLong":"5"}}');
  });
});

describe("display", () => {
  const doc = {
    _id: { $oid: "65f1a2b3c4d5e6f708192a3b" },
    at: { $date: "2026-01-01T00:00:00Z" },
    n: { $numberLong: "42" },
    d: { $numberDecimal: "12.50" },
    b: { $binary: { base64: "AQID", subType: "00" } },
    u: { $binary: { base64: "Ej5FZ+ibEtOkVkJmFBdAAA==", subType: "04" } },
    nested: { a: 1, list: [1, "x"] },
  };
  it("renders BSON types in shell notation", () => {
    expect(leafText(doc._id)).toBe("ObjectId('65f1a2b3c4d5e6f708192a3b')");
    expect(leafText(doc.at)).toBe("ISODate('2026-01-01T00:00:00Z')");
    expect(leafText(doc.n)).toBe("Long('42')");
    expect(leafText(doc.d)).toBe("Decimal128('12.50')");
    expect(leafText(doc.b)).toBe("Binary.createFromBase64('AQID', 0)");
    expect(leafText(doc.u)).toBe("UUID('123e4567-e89b-12d3-a456-426614174000')");
    expect(cellText(doc.nested)).toBe('{ a: 1, list: [1, "x"] }');
  });
  it("flattens top-level fields into columns, _id first, missing fields marked", () => {
    const t = flatten([{ name: "a", _id: 1 }, { _id: 2, extra: true }]);
    expect(t.columns).toEqual(["_id", "name", "extra"]);
    expect(t.rows).toEqual([[1, "a", null], [2, null, true]]);
    expect([...t.missing]).toEqual(["0:2", "1:1"]);
    expect(docsToCsv([{ _id: 1, s: 'a,"b"' }])).toBe('_id,s\r\n1,"a,""b"""\r\n');
  });
});

describe("saving an edited document", () => {
  const original = { _id: { $oid: "65f1a2b3c4d5e6f708192a3b" }, status: "paid", total: { $numberDecimal: "10.00" }, note: "x" };
  it("sets and unsets only what changed, pinning the old values", () => {
    const edited = { _id: original._id, status: "refunded", total: original.total, tag: "vip" };
    expect(planEdit(original, edited, "update")).toEqual({
      op: "updateOne",
      filter: { _id: original._id, status: "paid", tag: { $exists: false }, note: "x" },
      update: { $set: { status: "refunded", tag: "vip" }, $unset: { note: "" } },
    });
  });
  it("replaces whole documents on request, refuses an _id change, and skips no-ops", () => {
    expect(planEdit(original, { ...original, status: "x" }, "replace")).toEqual({ op: "replaceOne", filter: { _id: original._id }, replacement: { ...original, status: "x" } });
    expect(() => planEdit(original, { ...original, _id: 5 }, "update")).toThrow(/_id cannot be changed/);
    expect(planEdit(original, { ...original }, "update")).toEqual({ op: "none" });
  });
});

describe("console commands", () => {
  it("parses find with a chain", () => {
    expect(parseShell("db.orders.find({status: 'paid'}, {total: 1}).sort({total: -1}).skip(20).limit(10)")).toEqual({
      kind: "find",
      coll: "orders",
      filter: { status: "paid" },
      projection: { total: 1 },
      sort: { total: -1 },
      skip: 20,
      limit: 10,
      one: false,
      explain: false,
    });
    expect(parseShell("db.orders.find().explain();")).toMatchObject({ kind: "find", filter: {}, explain: true, limit: null });
    expect(parseShell('db.getCollection("order-items").findOne({_id: ObjectId("65f1a2b3c4d5e6f708192a3b")})')).toMatchObject({ coll: "order-items", one: true, limit: 1, filter: { _id: { $oid: "65f1a2b3c4d5e6f708192a3b" } } });
    expect(parseShell("db.system.views.find()")).toMatchObject({ coll: "system.views" });
  });
  it("parses aggregate, counts, distinct, indexes, runCommand, show and use", () => {
    expect(parseShell("db.orders.aggregate([{ $match: { status: 'paid' } }, { $group: { _id: '$status', n: { $sum: 1 } } }])")).toEqual({
      kind: "aggregate",
      coll: "orders",
      pipeline: [{ $match: { status: "paid" } }, { $group: { _id: "$status", n: { $sum: 1 } } }],
      explain: false,
    });
    expect(parseShell("db.orders.countDocuments({status: 'paid'})")).toEqual({ kind: "count", coll: "orders", filter: { status: "paid" } });
    expect(parseShell("db.orders.estimatedDocumentCount()")).toEqual({ kind: "estimatedCount", coll: "orders" });
    expect(parseShell('db.orders.distinct("status", {total: {$gt: 5}})')).toEqual({ kind: "distinct", coll: "orders", field: "status", filter: { total: { $gt: 5 } } });
    expect(parseShell("db.orders.getIndexes()")).toEqual({ kind: "indexes", coll: "orders" });
    expect(parseShell("db.runCommand({ collStats: 'orders' })")).toEqual({ kind: "runCommand", command: { collStats: "orders" } });
    expect(parseShell("show dbs")).toEqual({ kind: "show", what: "dbs" });
    expect(parseShell("show collections")).toEqual({ kind: "show", what: "collections" });
    expect(parseShell("use shop-2")).toEqual({ kind: "use", db: "shop-2" });
  });
  it("refuses what it does not support, with a reason", () => {
    expect(() => parseShell("db.orders.deleteMany({})")).toThrow(/collection view/);
    expect(() => parseShell("db.orders.find().toArray()")).toThrow(/toArray\(\) is not supported/);
    expect(() => parseShell("const x = 1")).toThrow(/unknown command "const"/);
    expect(() => parseShell("db.orders.aggregate([{ $match: {}, $limit: 1 }])")).toThrow(/exactly one operator/);
    expect(() => parseShell("db.orders.find().limit(-1)")).toThrow(/whole number/);
    expect(() => parseShell("db.orders.find() db.x.find()")).toThrow(/one command at a time/);
  });
  it("splits a script into commands and picks the one at the cursor", () => {
    const script = "// orders\ndb.orders.find({ a: ';' })\n  .limit(5)\n\nshow dbs; use shop\ndb.orders.aggregate([\n  { $match: {} }\n])";
    expect(splitShell(script).map((c) => c.text)).toEqual(["db.orders.find({ a: ';' })\n  .limit(5)", "show dbs", "use shop", "db.orders.aggregate([\n  { $match: {} }\n])"]);
    expect(shellAt(script, script.indexOf("limit"))).toContain("db.orders.find");
    expect(shellAt(script, script.indexOf("$match"))).toContain("aggregate");
    expect(shellAt("", 0)).toBeNull();
  });
});

describe("explain", () => {
  it("builds the classic plan tree with per-stage numbers", () => {
    const explain = {
      queryPlanner: { winningPlan: { stage: "FETCH", inputStage: { stage: "IXSCAN", indexName: "status_1", keyPattern: { status: 1 } } } },
      executionStats: {
        nReturned: 3,
        executionTimeMillis: 1,
        totalKeysExamined: 3,
        totalDocsExamined: 3,
        executionStages: { stage: "FETCH", nReturned: 3, docsExamined: 3, inputStage: { stage: "IXSCAN", nReturned: 3, keysExamined: 3, indexName: "status_1", keyPattern: { status: 1 } } },
      },
    };
    const p = parseMongoPlan(explain);
    expect(p.roots[0].stage).toBe("FETCH");
    expect(p.roots[0].children[0]).toMatchObject({ stage: "IXSCAN", detail: "index status_1 { status: 1 }", keysExamined: 3 });
    expect(p.summary).toEqual({ returned: 3, docsExamined: 3, keysExamined: 3, timeMs: 1, indexes: ["status_1"], collScan: false });
  });
  it("reads aggregate explains with a $cursor stage and SBE query plans", () => {
    const explain = {
      stages: [
        { $cursor: { queryPlanner: { winningPlan: { queryPlan: { stage: "COLLSCAN", filter: { s: { $eq: 1 } } }, slotBasedPlan: {} } }, executionStats: { nReturned: 7, totalDocsExamined: 100, executionStages: { stage: "filter" } } } },
        { $group: { _id: "$s" }, nReturned: 2 },
      ],
    };
    const p = parseMongoPlan(explain as unknown as EJson);
    expect(p.roots.map((r) => r.stage)).toEqual(["COLLSCAN", "$group"]);
    expect(p.roots[0]).toMatchObject({ detail: "filter { s: { $eq: 1 } }", returned: 7 });
    expect(p.roots[1].returned).toBe(2);
    expect(p.summary).toMatchObject({ docsExamined: 100, collScan: true, indexes: [] });
  });
});
