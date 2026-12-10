import type { KGroup, KMessage, KTopic } from "../../lib/ipc";

/** One row of the topics table, derived from the topic metadata. */
export interface TopicRow {
  name: string;
  internal: boolean;
  partitions: number;
  /** Replication factor: the largest replica list across partitions. */
  replication: number;
  messages: number;
  /** Partitions whose in-sync replica set is smaller than their replica set. */
  underReplicated: number;
}

export function topicRow(t: KTopic): TopicRow {
  return {
    name: t.name,
    internal: t.internal,
    partitions: t.partitions.length,
    replication: Math.max(0, ...t.partitions.map((p) => p.replicas.length)),
    messages: t.messages,
    underReplicated: t.partitions.filter((p) => p.isr.length < p.replicas.length).length,
  };
}

/** Case-insensitive substring search over topic names; internal topics only when asked for. */
export function filterTopics<T extends { name: string; internal: boolean }>(topics: T[], query: string, showInternal: boolean): T[] {
  const q = query.trim().toLowerCase();
  return topics.filter((t) => (showInternal || !t.internal) && (!q || t.name.toLowerCase().includes(q)));
}

export type SortDir = 1 | -1;
export interface SortState<K extends string> {
  key: K;
  dir: SortDir;
}

/** Stable sort by one field: numbers numerically, everything else with localeCompare. */
export function sortBy<T, K extends string>(rows: T[], sort: SortState<K> | null, get: (row: T, key: K) => string | number): T[] {
  if (!sort) return rows;
  return rows
    .map((r, i) => [r, i] as const)
    .sort(([a, ia], [b, ib]) => {
      const x = get(a, sort.key);
      const y = get(b, sort.key);
      const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
      return c * sort.dir || ia - ib;
    })
    .map(([r]) => r);
}

/** Next state when a header is clicked: ascending, then descending, then back to ascending. */
export function nextSort<K extends string>(cur: SortState<K> | null, key: K): SortState<K> {
  return cur?.key === key ? { key, dir: (cur.dir * -1) as SortDir } : { key, dir: 1 };
}

export interface ClusterTotals {
  brokers: number;
  topics: number;
  partitions: number;
  messages: number;
  underReplicated: number;
}

export function clusterTotals(brokers: number, topics: KTopic[]): ClusterTotals {
  const rows = topics.map(topicRow);
  return {
    brokers,
    topics: rows.length,
    partitions: rows.reduce((n, r) => n + r.partitions, 0),
    messages: rows.reduce((n, r) => n + r.messages, 0),
    underReplicated: rows.reduce((n, r) => n + r.underReplicated, 0),
  };
}

/** Partitions each broker leads, so the brokers table shows how leadership is spread. */
export function leadersByBroker(topics: KTopic[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const t of topics) for (const p of t.partitions) out.set(p.leader, (out.get(p.leader) ?? 0) + 1);
  return out;
}

/** Does a message contain the search text in its key, value or any header name or value? */
export function messageMatches(m: Pick<KMessage, "key" | "value" | "headers">, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if ((m.key ?? "").toLowerCase().includes(q) || (m.value ?? "").toLowerCase().includes(q)) return true;
  return m.headers.some(([k, v]) => k.toLowerCase().includes(q) || v.toLowerCase().includes(q));
}

/** A consumer group as one table row. */
export interface GroupRow {
  name: string;
  state: string;
  members: number;
  topics: number;
  lag: number;
}

export function groupRow(g: KGroup): GroupRow {
  return { name: g.name, state: g.state, members: g.members.length, topics: new Set(g.offsets.map((o) => o.topic)).size, lag: g.totalLag };
}

/** The groups that have committed offsets on `topic`, with their offsets and lag narrowed to that topic. */
export function groupsOnTopic(groups: KGroup[], topic: string): KGroup[] {
  return groups
    .map((g) => {
      const offsets = g.offsets.filter((o) => o.topic === topic);
      return { ...g, offsets, totalLag: offsets.reduce((n, o) => n + o.lag, 0) };
    })
    .filter((g) => g.offsets.length > 0);
}
