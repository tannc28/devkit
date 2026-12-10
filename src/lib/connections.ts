import YAML from "yaml";
import { files } from "./ipc";
import { useSettings } from "./settings";

/**
 * Optional `connections.yaml` in the workspace folder: database, Redis and Kafka connections kept as a file
 * (shareable, git-friendly). Secrets are referenced by keychain name only, exactly like the in-app dialogs.
 *
 *   db:    [{ id, name, config: { kind, host, port, user, passwordSecret, database, ssh: {...} } }]
 *   redis: [{ id, name, config: { host, port, db, passwordSecret, ssh: {...} } }]
 *   kafka: [{ id, name, config: { bootstrap } }]
 */
export interface FileConnection<C> {
  id: string;
  name: string;
  config: C;
  fromFile?: boolean;
}

export async function loadWorkspaceConnections<C>(kind: "db" | "redis" | "kafka"): Promise<FileConnection<C>[]> {
  try {
    const root = useSettings.getState().workspaceRoot ?? (await files.defaultRoot());
    const doc = (YAML.parse(await files.read(root, "connections.yaml")) ?? {}) as Record<string, FileConnection<C>[]>;
    return (doc[kind] ?? []).filter((c) => c && c.id && c.config).map((c) => ({ ...c, name: c.name ?? c.id, fromFile: true }));
  } catch {
    return []; // no file, or not readable: the in-app list is enough
  }
}

/** Saved (in-app) connections win over file entries with the same id. */
export function mergeConnections<T extends { id: string }>(saved: T[], fromFile: T[]): T[] {
  const ids = new Set(saved.map((c) => c.id));
  return [...saved, ...fromFile.filter((c) => !ids.has(c.id))];
}
