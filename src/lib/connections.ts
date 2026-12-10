import YAML from "yaml";
import { files } from "./ipc";
import { useSettings } from "./settings";

/**
 * Optional `connections.yaml` in the workspace folder: database, Redis, Kafka and MQTT connections kept as a file
 * (shareable, git-friendly). Secrets are referenced by keychain name only, exactly like the in-app dialogs.
 *
 *   db:    [{ id, name, config: { kind, host, port, user, passwordSecret, database, ssh: {...} } }]
 *   redis: [{ id, name, config: { host, port, db, passwordSecret, ssh: {...} } }]
 *   kafka: [{ id, name, config: { bootstrap } }]
 *   mqtt:  [{ id, name, config: { host, port, username, passwordSecret, tls, caFile, verifyCert, serverName, readOnly, ssh: {...} } }]
 */
export interface FileConnection<C> {
  id: string;
  name: string;
  config: C;
  fromFile?: boolean;
}

export type ConnectionKind = "db" | "redis" | "kafka" | "mqtt";

/** The entries of one kind in a `connections.yaml` text; entries without an id or config are skipped. */
export function parseConnections<C>(text: string, kind: ConnectionKind): FileConnection<C>[] {
  const doc = (YAML.parse(text) ?? {}) as Record<string, unknown>;
  const list = Array.isArray(doc[kind]) ? (doc[kind] as FileConnection<C>[]) : [];
  return list.filter((c) => c && c.id && c.config).map((c) => ({ ...c, id: String(c.id), name: c.name ?? String(c.id), fromFile: true }));
}

export async function loadWorkspaceConnections<C>(kind: ConnectionKind): Promise<FileConnection<C>[]> {
  try {
    const root = useSettings.getState().workspaceRoot ?? (await files.defaultRoot());
    return parseConnections<C>(await files.read(root, "connections.yaml"), kind);
  } catch {
    return []; // no file, or not readable: the in-app list is enough
  }
}

/** Saved (in-app) connections win over file entries with the same id. */
export function mergeConnections<T extends { id: string }>(saved: T[], fromFile: T[]): T[] {
  const ids = new Set(saved.map((c) => c.id));
  return [...saved, ...fromFile.filter((c) => !ids.has(c.id))];
}
