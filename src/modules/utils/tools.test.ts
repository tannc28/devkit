import { describe, expect, it } from "vitest";
import { b64decode, b64encode, decodeJwt, formatJson, parseTimestamp, regexMatches, uuidInfo, uuidv7 } from "./tools";
import { toCsv } from "../db/export";

describe("utilities", () => {
  it("decodes a JWT and classifies exp/nbf", () => {
    // header {"alg":"HS256","typ":"JWT"}, payload {"sub":"42","name":"Ada","exp":1000,"nbf":5000,"iat":900}
    const t = `${b64encode('{"alg":"HS256","typ":"JWT"}', true)}.${b64encode('{"sub":"42","name":"Ada","exp":1000,"nbf":5000,"iat":900}', true)}.sig`;
    const d = decodeJwt(`Bearer ${t}`, 2000);
    expect(d.header.alg).toBe("HS256");
    expect(d.payload.name).toBe("Ada");
    expect(d.claims.find((c) => c.name === "exp")?.state).toBe("expired");
    expect(d.claims.find((c) => c.name === "nbf")?.state).toBe("future");
    expect(() => decodeJwt("nope")).toThrow();
  });
  it("base64 round-trips UTF-8 and url-safe", () => {
    expect(b64encode("Xin chào ✓")).toBe("WGluIGNow6BvIOKckw==");
    expect(b64decode("WGluIGNow6BvIOKckw==")).toBe("Xin chào ✓");
    expect(b64encode("??>", true)).toBe("Pz8-");
    expect(b64decode("Pz8-")).toBe("??>");
  });
  it("makes valid UUID v7 with the right timestamp", () => {
    const u = uuidv7(Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(uuidInfo(u)).toEqual({ version: 7, timestamp: "2026-01-02T03:04:05.000Z" });
    expect(uuidInfo(crypto.randomUUID())?.version).toBe(4);
    expect(uuidInfo("not-a-uuid")).toBeNull();
  });
  it("parses timestamps in s, ms, µs, ns and ISO", () => {
    const iso = "2026-12-10T00:00:00.000Z";
    for (const v of ["1796860800", "1796860800000", "1796860800000000", "1796860800000000000", iso]) expect(parseTimestamp(v)?.toISOString()).toBe(iso);
    expect(parseTimestamp("garbage")).toBeNull();
  });
  it("formats JSON and reports error positions", () => {
    expect(formatJson('{"b":1,"a":[1,2]}', 2, true)).toBe('{\n  "a": [\n    1,\n    2\n  ],\n  "b": 1\n}');
    expect(() => formatJson('{\n  "a": 1,\n  oops\n}')).toThrow(/line 3/);
  });
  it("finds regex matches with groups", () => {
    const m = regexMatches("(?<user>\\w+)@(\\w+)\\.com", "i", "a@x.com, B@y.COM");
    expect(m.map((x) => x.text)).toEqual(["a@x.com", "B@y.COM"]);
    expect(m[1].named).toEqual({ user: "B" });
  });
  it("writes RFC 4180 CSV", () => {
    expect(toCsv(["a", "b"], [["x,y", null], ['say "hi"', 3]])).toBe('a,b\r\n"x,y",\r\n"say ""hi""",3\r\n');
  });
});
