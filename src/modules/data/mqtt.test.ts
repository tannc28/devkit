import { describe, expect, it } from "vitest";
import { appendCapped, filterError, formatBytes, jsonPayload, preview, topicMatches, topicQuery } from "./mqtt";
import { parseConnections } from "../../lib/connections";

describe("mqtt topic filters", () => {
  it("validates wildcards", () => {
    for (const ok of ["#", "+", "a/b", "a/+/c", "a/#", "+/+/#", "/a", "$SYS/#"]) expect(filterError(ok)).toBeNull();
    for (const bad of ["", "a/#/b", "a#", "a/b#", "a+/b", "+a"]) expect(filterError(bad)).not.toBeNull();
  });

  it("matches topics like a broker", () => {
    expect(topicMatches("#", "a/b/c")).toBe(true);
    expect(topicMatches("a/#", "a")).toBe(true);
    expect(topicMatches("a/#", "a/b/c")).toBe(true);
    expect(topicMatches("a/+/c", "a/b/c")).toBe(true);
    expect(topicMatches("a/+/c", "a/b/d")).toBe(false);
    expect(topicMatches("a/+", "a/b/c")).toBe(false);
    expect(topicMatches("a/b", "a/b")).toBe(true);
    expect(topicMatches("a/b/c", "a/b")).toBe(false);
    expect(topicMatches("+/+", "/x")).toBe(true);
    expect(topicMatches("#", "$SYS/broker/uptime")).toBe(false);
    expect(topicMatches("$SYS/#", "$SYS/broker/uptime")).toBe(true);
  });

  it("reads the filter box as a wildcard filter or a substring", () => {
    const wild = topicQuery("devices/+/events");
    expect(wild("devices/42/events")).toBe(true);
    expect(wild("devices/42/state")).toBe(false);
    const sub = topicQuery("EVENTS");
    expect(sub("devices/42/events/v1")).toBe(true);
    expect(sub("devices/42/state")).toBe(false);
    expect(topicQuery("  ")("anything")).toBe(true);
  });
});

describe("mqtt message helpers", () => {
  it("keeps the newest items under the cap", () => {
    expect(appendCapped([1, 2, 3], [4, 5], 4)).toEqual([2, 3, 4, 5]);
    expect(appendCapped([1], [2], 10)).toEqual([1, 2]);
  });

  it("detects JSON payloads only", () => {
    expect(jsonPayload({ payload: '{"a":1}', binary: false })).toEqual({ a: 1 });
    expect(jsonPayload({ payload: "[1,2]", binary: false })).toEqual([1, 2]);
    expect(jsonPayload({ payload: "42", binary: false })).toBeUndefined();
    expect(jsonPayload({ payload: "{broken", binary: false })).toBeUndefined();
    expect(jsonPayload({ payload: "e30=", binary: true })).toBeUndefined();
  });

  it("formats sizes and previews", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KiB");
    expect(preview({ payload: '{\n  "a": 1\n}', binary: false })).toBe('{ "a": 1 }');
    expect(preview({ payload: "x".repeat(10), binary: false }, 4)).toBe("xxxx…");
  });
});

describe("connections.yaml", () => {
  const text = `
db:
  - id: pg
    config: { kind: postgres, host: localhost }
mqtt:
  - id: broker-sit
    name: SIT broker
    config:
      host: 10.0.0.8
      port: 1883
      username: svc
      passwordSecret: devkit/sit/mqtt-password
      readOnly: true
      ssh: { host: bastion.example.com, user: ops, auth: key, keyPath: ~/.ssh/id_ed25519 }
  - id: no-config
  - name: no-id
    config: { host: x }
`;
  it("reads the mqtt section and skips incomplete entries", () => {
    const list = parseConnections<{ host: string; port: number; readOnly: boolean; ssh: { host: string } }>(text, "mqtt");
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "broker-sit", name: "SIT broker", fromFile: true, config: { host: "10.0.0.8", port: 1883, readOnly: true, ssh: { host: "bastion.example.com" } } });
    expect(parseConnections(text, "kafka")).toEqual([]);
    expect(parseConnections(text, "db")[0].name).toBe("pg");
    expect(parseConnections("", "mqtt")).toEqual([]);
  });
});
