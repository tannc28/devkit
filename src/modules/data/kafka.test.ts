import { describe, expect, it } from "vitest";
import type { KGroup, KTopic } from "../../lib/ipc";
import { clusterTotals, filterTopics, groupRow, groupsOnTopic, leadersByBroker, messageMatches, nextSort, sortBy, topicRow } from "./kafka";

const part = (id: number, leader: number, replicas: number[], isr: number[], low: number, high: number) => ({ id, leader, replicas, isr, low, high });
const topics: KTopic[] = [
  { name: "orders", internal: false, messages: 30, partitions: [part(0, 1, [1, 2], [1, 2], 0, 10), part(1, 2, [2, 1], [2], 0, 20)] },
  { name: "Payments", internal: false, messages: 5, partitions: [part(0, 1, [1], [1], 0, 5)] },
  { name: "__consumer_offsets", internal: true, messages: 7, partitions: [part(0, 1, [1], [1], 0, 7)] },
];

describe("kafka topics", () => {
  it("derives replication and under-replicated partitions", () => {
    expect(topicRow(topics[0])).toMatchObject({ partitions: 2, replication: 2, underReplicated: 1, messages: 30 });
  });
  it("searches names case-insensitively and hides internal topics unless asked", () => {
    expect(filterTopics(topics, "PAY", false).map((t) => t.name)).toEqual(["Payments"]);
    expect(filterTopics(topics, "", false).map((t) => t.name)).toEqual(["orders", "Payments"]);
    expect(filterTopics(topics, "offsets", true).map((t) => t.name)).toEqual(["__consumer_offsets"]);
    expect(filterTopics(topics, "nothing", true)).toEqual([]);
  });
  it("sorts numbers numerically and toggles direction", () => {
    const rows = topics.map(topicRow);
    expect(sortBy(rows, { key: "messages", dir: 1 }, (r, k) => r[k as "messages"]).map((r) => r.messages)).toEqual([5, 7, 30]);
    expect(sortBy(rows, { key: "messages", dir: -1 }, (r, k) => r[k as "messages"]).map((r) => r.messages)).toEqual([30, 7, 5]);
    expect(nextSort(null, "name")).toEqual({ key: "name", dir: 1 });
    expect(nextSort({ key: "name", dir: 1 }, "name")).toEqual({ key: "name", dir: -1 });
    expect(nextSort({ key: "name", dir: -1 }, "messages")).toEqual({ key: "messages", dir: 1 });
  });
  it("totals the cluster and counts partition leaders per broker", () => {
    expect(clusterTotals(2, topics)).toEqual({ brokers: 2, topics: 3, partitions: 4, messages: 42, underReplicated: 1 });
    expect([...leadersByBroker(topics)]).toEqual([
      [1, 3],
      [2, 1],
    ]);
  });
});

describe("kafka messages", () => {
  const m = { key: "order-7", value: '{"sku":"SKU-3"}', headers: [["trace-id", "abc123"]] as [string, string][] };
  it("matches key, value and header text", () => {
    expect(messageMatches(m, "ORDER-7")).toBe(true);
    expect(messageMatches(m, "sku-3")).toBe(true);
    expect(messageMatches(m, "abc1")).toBe(true);
    expect(messageMatches(m, "trace")).toBe(true);
    expect(messageMatches(m, "nope")).toBe(false);
    expect(messageMatches({ key: null, value: null, headers: [] }, "")).toBe(true);
  });
});

describe("kafka groups", () => {
  const g: KGroup = {
    name: "billing",
    state: "Stable",
    protocol: "range",
    members: [["m1", "c1", "/10.0.0.1"]],
    offsets: [
      { topic: "orders", partition: 0, committed: 5, high: 10, lag: 5 },
      { topic: "orders", partition: 1, committed: 20, high: 20, lag: 0 },
      { topic: "payments", partition: 0, committed: 1, high: 4, lag: 3 },
    ],
    totalLag: 8,
  };
  it("summarises a group", () => {
    expect(groupRow(g)).toEqual({ name: "billing", state: "Stable", members: 1, topics: 2, lag: 8 });
  });
  it("narrows groups to one topic", () => {
    const on = groupsOnTopic([g], "orders");
    expect(on).toHaveLength(1);
    expect(on[0].totalLag).toBe(5);
    expect(on[0].offsets).toHaveLength(2);
    expect(groupsOnTopic([g], "missing")).toEqual([]);
  });
});
