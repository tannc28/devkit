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

import { buildTopicTree, formatPayload, inSubtree, messageQuery, nextSubColor, SUB_COLORS, visibleTopicRows, type Received } from "./mqtt";
const rx = (topic: string, payload: string, seq: number, binary = false): Received => ({ topic, payload, binary, truncated: false, qos: 0, retain: false, dup: false, size: payload.length, atMs: seq, seq });

describe("mqtt topic tree", () => {
  const msgs = [rx("home/kitchen/temp", "21", 1), rx("home/kitchen/temp", "22", 2), rx("home/hall/door", "open", 3), rx("garage", "x", 4)];
  const root = buildTopicTree(msgs);
  it("counts messages per node and keeps each topic's newest message", () => {
    const home = root.children.get("home")!;
    expect(root.count).toBe(4);
    expect(home.count).toBe(3);
    expect(home.own).toBe(0);
    const temp = home.children.get("kitchen")!.children.get("temp")!;
    expect(temp.path).toBe("home/kitchen/temp");
    expect(temp.own).toBe(2);
    expect(temp.last?.payload).toBe("22");
  });
  it("lists open nodes depth-first in name order", () => {
    expect(visibleTopicRows(root, "", () => false).map((n) => n.path)).toEqual(["garage", "home"]);
    expect(visibleTopicRows(root, "", (_, d) => d < 1).map((n) => n.path)).toEqual(["garage", "home", "home/hall", "home/kitchen"]);
  });
  it("search keeps matches and their ancestors, expanded", () => {
    expect(visibleTopicRows(root, "TEMP", () => false).map((n) => n.path)).toEqual(["home", "home/kitchen", "home/kitchen/temp"]);
    expect(visibleTopicRows(root, "nothing", () => true)).toEqual([]);
  });
  it("knows a subtree", () => {
    expect(inSubtree("home", "home/hall/door")).toBe(true);
    expect(inSubtree("home", "home")).toBe(true);
    expect(inSubtree("home", "homework/x")).toBe(false);
  });
});

describe("mqtt message search and payload formats", () => {
  it("searches topic and payload; wildcards match topics only", () => {
    const m = { topic: "a/b/c", payload: '{"celsius":21}' };
    expect(messageQuery("CELSIUS")(m)).toBe(true);
    expect(messageQuery("b/c")(m)).toBe(true);
    expect(messageQuery("a/+/c")(m)).toBe(true);
    expect(messageQuery("x/+")(m)).toBe(false);
    expect(messageQuery("nope")(m)).toBe(false);
  });
  it("formats payloads", () => {
    const t = { payload: '{"a":1}', binary: false };
    expect(formatPayload(t, "auto").json).toEqual({ a: 1 });
    expect(formatPayload(t, "hex").text).toBe("7b 22 61 22 3a 31 7d");
    expect(formatPayload(t, "base64").text).toBe(btoa('{"a":1}'));
    expect(formatPayload({ payload: "hi", binary: false }, "json").error).toBeTruthy();
    const b = { payload: btoa("\x00\xffok"), binary: true };
    expect(formatPayload(b, "hex").text).toBe("00 ff 6f 6b");
    expect(formatPayload(b, "base64").text).toBe(b.payload);
  });
  it("hands out unused subscription colours first", () => {
    expect(nextSubColor([])).toBe(SUB_COLORS[0]);
    expect(nextSubColor([SUB_COLORS[0]])).toBe(SUB_COLORS[1]);
  });
});
