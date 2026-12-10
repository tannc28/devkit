import { describe, expect, it } from "vitest";
import { statementAt, statementRanges, formatSql } from "./sql-text";
import { parsePlan } from "./explain";
import { toCsv, toMarkdown, toTsv, toJson } from "./export";
import { layoutEr } from "./er-layout";

describe("statement under cursor", () => {
  const sql = "select 1;\nselect 'a;b' from t; -- x;y\n\nupdate t set a = 2";
  it("splits like the backend", () => {
    expect(statementRanges(sql).map((r) => r.text)).toEqual(["select 1", "select 'a;b' from t", "-- x;y\n\nupdate t set a = 2"]);
    expect(statementRanges("create trigger t after insert on a begin select 1; end; select 2").length).toBe(2);
    expect(statementRanges("create function f() returns int as $$ begin return 1; end $$ language plpgsql; select 2").length).toBe(2);
  });
  it("picks the statement at the cursor, or the one just before it", () => {
    expect(statementAt(sql, 3)?.text).toBe("select 1");
    expect(statementAt(sql, 9)?.text).toBe("select 1"); // right after the ';'
    expect(statementAt(sql, sql.indexOf("from"))?.text).toBe("select 'a;b' from t");
    expect(statementAt(sql, sql.length)?.text).toContain("update t");
    expect(statementAt("", 0)).toBeNull();
  });
  it("formats SQL", () => {
    expect(formatSql("select a,b from t where x=1", "postgres")).toBe("SELECT\n  a,\n  b\nFROM\n  t\nWHERE\n  x = 1");
    expect(formatSql("select top 5 [a] from [t]", "mssql")).toBe("SELECT\n  TOP 5 [a]\nFROM\n  [t]");
    expect(formatSql("select a from t final prewhere x=1", "clickhouse")).toContain("PREWHERE");
  });
});

describe("explain plan", () => {
  it("parses PostgreSQL JSON", () => {
    const raw = JSON.stringify([{ Plan: { "Node Type": "Hash Join", "Join Type": "Inner", "Startup Cost": 1, "Total Cost": 9.5, "Plan Rows": 40, "Hash Cond": "(o.c = c.id)", Plans: [{ "Node Type": "Seq Scan", "Relation Name": "orders", Alias: "o", "Total Cost": 5, "Startup Cost": 0, "Plan Rows": 40 }] } }]);
    const [root] = parsePlan({ format: "json", raw, rows: [], statement: "" });
    expect(root.label).toBe("Inner Hash Join");
    expect(root.cost).toBe("1..9.5");
    expect(root.detail).toContain("Hash Cond");
    expect(root.children[0].label).toBe("Seq Scan on orders o");
  });
  it("parses MySQL JSON", () => {
    const raw = JSON.stringify({ query_block: { select_id: 1, cost_info: { query_cost: "0.65" }, nested_loop: [{ table: { table_name: "a", access_type: "ALL", rows_examined_per_scan: 4 } }, { table: { table_name: "b", access_type: "ref", key: "fk" } }] } });
    const [root] = parsePlan({ format: "json", raw, rows: [], statement: "" });
    expect(root.label).toBe("query_block #1");
    expect(root.cost).toBe("0.65");
    expect(root.children[0].label).toBe("nested_loop");
    expect(root.children[0].children.map((c) => c.label)).toEqual(["table a", "table b"]);
    expect(root.children[0].children[1].detail).toContain("key: fk");
  });
  it("parses ClickHouse JSON (no costs, index usage in details)", () => {
    const raw = JSON.stringify([{ Plan: { "Node Type": "Expression", Description: "Project names", Plans: [{ "Node Type": "ReadFromMergeTree", Description: "shop.events", Indexes: [{ Type: "PrimaryKey", Keys: ["kind"], "Initial Granules": 4, "Selected Granules": 1 }] }] } }]);
    const [root] = parsePlan({ format: "json", raw, rows: [], statement: "" });
    expect(root.label).toBe("Expression");
    expect(root.detail).toBe("Project names");
    expect(root.children[0].label).toBe("ReadFromMergeTree shop.events");
    expect(root.children[0].detail).toBe("PrimaryKey (kind): 1/4 granules");
  });
  it("parses SQL Server showplan XML", () => {
    const raw = `<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><BatchSequence><Batch><Statements><StmtSimple><QueryPlan>
      <RelOp NodeId="0" PhysicalOp="Nested Loops" LogicalOp="Inner Join" EstimateRows="2" EstimatedTotalSubtreeCost="0.0067"><OutputList/><NestedLoops>
        <RelOp NodeId="1" PhysicalOp="Index Seek" LogicalOp="Index Seek" EstimateRows="3" EstimatedTotalSubtreeCost="0.0032"><IndexScan><Object Database="[d]" Schema="[dbo]" Table="[lines]" Index="[ix_lines_head]"/><SeekPredicates/></IndexScan></RelOp>
        <RelOp NodeId="2" PhysicalOp="Clustered Index Scan" LogicalOp="Clustered Index Scan" EstimateRows="1" EstimatedTotalSubtreeCost="0.0031"><IndexScan><Object Table="[heads]" Index="[pk_heads]"/><Predicate><ScalarOperator ScalarString="[h].[id]=(1)"/></Predicate></IndexScan></RelOp>
      </NestedLoops></RelOp></QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>`;
    const [root] = parsePlan({ format: "xml", raw, rows: [], statement: "" });
    expect(root.label).toBe("Nested Loops (Inner Join)");
    expect([root.cost, root.rows]).toEqual(["0.0067", "2"]);
    expect(root.children.map((c) => c.label)).toEqual(["Index Seek on lines.ix_lines_head", "Clustered Index Scan on heads.pk_heads"]);
    expect(root.children[0].detail).toBe("seek");
    expect(root.children[1].detail).toBe("predicate: [h].[id]=(1)");
  });
  it("builds SQLite's tree from parent ids", () => {
    const nodes = parsePlan({ format: "rows", raw: "", statement: "", rows: [[2, 0, 0, "SCAN a"], [4, 0, 0, "SEARCH b"], [5, 4, 0, "USING INDEX"]] });
    expect(nodes.map((n) => n.label)).toEqual(["SCAN a", "SEARCH b"]);
    expect(nodes[1].children[0].label).toBe("USING INDEX");
  });
});

describe("export formats", () => {
  const h = ["id", "note"];
  const rows = [[1, "a|b\nc"], [2, null]];
  it("markdown escapes pipes and newlines", () => {
    expect(toMarkdown(h, rows)).toBe("| id | note |\n| --- | --- |\n| 1 | a\\|b<br>c |\n| 2 | NULL |\n");
  });
  it("tsv, csv and json", () => {
    expect(toTsv(h, rows, false)).toBe("1\ta|b c\n2\t");
    expect(toCsv(h, rows)).toBe('id,note\r\n1,"a|b\nc"\r\n2,\r\n');
    expect(JSON.parse(toJson(h, rows))).toEqual([{ id: 1, note: "a|b\nc" }, { id: 2, note: null }]);
  });
});

describe("ER layout", () => {
  it("puts referenced tables left of their children and links the columns", () => {
    const col = (name: string, pk = false) => ({ name, type: "int", pk });
    const l = layoutEr(
      [{ name: "orders", columns: [col("id", true), col("customer_id")] }, { name: "customers", columns: [col("id", true)] }, { name: "items", columns: [col("order_id")] }],
      [
        { name: "o_c", table: "orders", columns: ["customer_id"], refSchema: "public", refTable: "customers", refColumns: ["id"] },
        { name: "i_o", table: "items", columns: ["order_id"], refSchema: "public", refTable: "orders", refColumns: ["id"] },
      ],
    );
    const x = (n: string) => l.boxes.find((b) => b.name === n)!.x;
    expect(x("customers")).toBeLessThan(x("orders"));
    expect(x("orders")).toBeLessThan(x("items"));
    expect(l.edges).toHaveLength(2);
    expect(l.edges[0].from.x).toBe(x("orders"));
  });
});
