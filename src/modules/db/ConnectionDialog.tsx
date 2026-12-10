import { useState } from "react";
import { FolderOpen } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { Button, Dialog, Field, Input, Segmented, Select, toast, Toggle } from "../../ds";
import { db, errorText, mongo, secrets, uid, type DbConfigWire, type DbKind } from "../../lib/ipc";
import { persisted } from "../../lib/settings";

export interface SavedConn {
  id: string;
  name: string;
  config: DbConfigWire;
}

export const connStore = persisted<SavedConn[]>("devkit.db.connections", []);
const DEFAULT_PORT: Record<DbKind, number | undefined> = { postgres: 5432, mysql: 3306, sqlite: undefined, mssql: 1433, clickhouse: 8123, mongo: 27017 };
const DEFAULT_USER: Record<DbKind, string | undefined> = { postgres: "postgres", mysql: "root", sqlite: undefined, mssql: "sa", clickhouse: "default", mongo: "" };
const DEFAULT_DB: Record<DbKind, string | undefined> = { postgres: "postgres", mysql: undefined, sqlite: undefined, mssql: "master", clickhouse: "default", mongo: "test" };
/** ClickHouse's HTTP interface moves from 8123 to 8443 with TLS. */
const CH_TLS_PORT = 8443;

export const KIND_LABEL: Record<DbKind, string> = { postgres: "PostgreSQL", mysql: "MySQL", sqlite: "SQLite", mssql: "SQL Server", clickhouse: "ClickHouse", mongo: "MongoDB" };
export const KIND_BADGE: Record<DbKind, string> = { postgres: "PG", mysql: "MY", sqlite: "LITE", mssql: "MS", clickhouse: "CH", mongo: "MONGO" };

/** user:password@ in a MongoDB URI: the password moves to the keychain, the URI keeps the user. */
export function splitUriPassword(uri: string): { uri: string; password: string | null } {
  const m = /^(mongodb(?:\+srv)?:\/\/)([^:@/?]+):([^@/?]*)@/.exec(uri.trim());
  if (!m) return { uri, password: null };
  let password = m[3];
  try {
    password = decodeURIComponent(password);
  } catch {
    // keep it as typed
  }
  return { uri: `${m[1]}${m[2]}@${uri.trim().slice(m[0].length)}`, password };
}

export function newConn(): SavedConn {
  return { id: uid(), name: "New connection", config: { kind: "postgres", host: "127.0.0.1", port: 5432, user: "postgres", database: "postgres", ssl: "disable", ssh: null } };
}

export function ConnectionDialog({ conn, onClose, onSave }: { conn: SavedConn; onClose: () => void; onSave: (c: SavedConn) => void }) {
  const [c, setC] = useState<SavedConn>(structuredClone(conn));
  const [password, setPassword] = useState("");
  const [sshPassword, setSshPassword] = useState("");
  const [testing, setTesting] = useState(false);
  const cfg = c.config;
  const set = (p: Partial<DbConfigWire>) => setC({ ...c, config: { ...cfg, ...p } });
  const ssh = cfg.ssh;

  /** Writes typed passwords to the keychain and keeps only their names in the config. */
  const persistSecrets = async (): Promise<SavedConn> => {
    const out = structuredClone(c);
    let pw = password;
    if (out.config.kind === "mongo" && out.config.uri) {
      const split = splitUriPassword(out.config.uri);
      out.config.uri = split.uri;
      if (split.password && !pw) pw = split.password;
    }
    if (pw) {
      const name = out.config.passwordSecret || `db/${out.id}/password`;
      await secrets.set(name, pw);
      out.config.passwordSecret = name;
    }
    if (out.config.ssh && out.config.ssh.auth === "password" && sshPassword) {
      const name = out.config.ssh.passwordSecret || `db/${out.id}/ssh-password`;
      await secrets.set(name, sshPassword);
      out.config.ssh.passwordSecret = name;
    }
    return out;
  };

  const test = async () => {
    setTesting(true);
    try {
      const saved = await persistSecrets();
      setC(saved);
      const id = `test-${uid()}`;
      const api = saved.config.kind === "mongo" ? mongo : db;
      const info = await api.connect(id, saved.config);
      await api.disconnect(id);
      toast.success("Connection works", info.viaSsh ? `${info.serverVersion.slice(0, 60)} — via ${info.viaSsh}` : info.serverVersion.slice(0, 90));
    } catch (e) {
      toast.error("Connection failed", errorText(e));
    } finally {
      setTesting(false);
    }
  };

  const sessionOptions = (
    <>
      <Toggle checked={!!cfg.readOnly} onChange={(readOnly) => set({ readOnly })} label="Read-only session (recommended for shared environments)" />
      <Toggle checked={!!ssh} onChange={(on) => set({ ssh: on ? { host: "", port: 22, user: "", auth: "password" } : null })} label="Connect through an SSH tunnel" />
      {ssh && (
        <div className="dk-card col" style={{ gap: 12, padding: 14 }}>
          <div className="row" style={{ alignItems: "flex-start" }}>
            <div className="grow">
              <Field label="SSH host">
                <Input mono value={ssh.host} onChange={(e) => set({ ssh: { ...ssh, host: e.target.value } })} aria-label="SSH host" />
              </Field>
            </div>
            <div style={{ width: 90 }}>
              <Field label="Port">
                <Input mono value={String(ssh.port ?? 22)} onChange={(e) => set({ ssh: { ...ssh, port: Number(e.target.value) || 22 } })} aria-label="SSH port" />
              </Field>
            </div>
            <div className="grow">
              <Field label="SSH user">
                <Input mono value={ssh.user} onChange={(e) => set({ ssh: { ...ssh, user: e.target.value } })} aria-label="SSH user" />
              </Field>
            </div>
          </div>
          <div className="row" style={{ alignItems: "flex-end" }}>
            <Segmented
              value={ssh.auth}
              onChange={(auth) => set({ ssh: { ...ssh, auth } })}
              options={[
                { value: "password", label: "Password" },
                { value: "key", label: "Private key" },
              ]}
              ariaLabel="SSH auth"
            />
            <div className="grow">
              {ssh.auth === "password" ? (
                <Field label="SSH password" hint={ssh.passwordSecret ? `In keychain as ${ssh.passwordSecret}` : undefined}>
                  <Input type="password" value={sshPassword} onChange={(e) => setSshPassword(e.target.value)} aria-label="SSH password" />
                </Field>
              ) : (
                <Field label="Key file">
                  <Input mono value={ssh.keyPath ?? ""} placeholder="~/.ssh/id_ed25519" onChange={(e) => set({ ssh: { ...ssh, keyPath: e.target.value } })} aria-label="SSH key path" />
                </Field>
              )}
            </div>
          </div>
          <span className="small muted">The database host and port above are resolved from the SSH server, as with ssh -L.</span>
        </div>
      )}
    </>
  );

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      size="lg"
      title={conn.name === "New connection" ? "New connection" : `Edit ${conn.name}`}
      description="Passwords go to the OS keychain; this app stores only the keychain entry name."
      footer={
        <>
          <Button onClick={test} loading={testing}>
            Test
          </Button>
          <span className="grow" />
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={async () => onSave(await persistSecrets())} data-testid="conn-save">
            Save
          </Button>
        </>
      }
    >
      <div className="col" style={{ gap: 14 }}>
        <div className="row" style={{ alignItems: "flex-end" }}>
          <div className="grow">
            <Field label="Name">
              <Input value={c.name} onChange={(e) => setC({ ...c, name: e.target.value })} aria-label="Connection name" />
            </Field>
          </div>
          <Segmented<DbKind>
            value={cfg.kind}
            onChange={(kind) => set({ kind, port: kind === "clickhouse" && cfg.ssl && cfg.ssl !== "disable" ? CH_TLS_PORT : DEFAULT_PORT[kind], user: DEFAULT_USER[kind], database: DEFAULT_DB[kind] ?? cfg.database })}
            options={(Object.keys(KIND_LABEL) as DbKind[]).map((k) => ({ value: k, label: KIND_LABEL[k] }))}
            ariaLabel="Database type"
          />
        </div>
        {cfg.kind === "mongo" ? (
          <>
            <MongoFields cfg={cfg} set={set} password={password} setPassword={setPassword} />
            {sessionOptions}
          </>
        ) : cfg.kind === "sqlite" ? (
          <Field label="Database file">
            <div className="row">
              <Input mono value={cfg.path ?? ""} onChange={(e) => set({ path: e.target.value })} placeholder="/path/to/app.db or :memory:" wrapperClassName="grow" aria-label="SQLite file" />
              <Button
                icon={<FolderOpen size={14} />}
                onClick={async () => {
                  const p = await openDialog({});
                  if (typeof p === "string") set({ path: p });
                }}
              >
                Browse…
              </Button>
            </div>
          </Field>
        ) : (
          <>
            <div className="row" style={{ alignItems: "flex-start" }}>
              <div className="grow">
                <Field label="Host">
                  <Input mono value={cfg.host ?? ""} onChange={(e) => set({ host: e.target.value })} aria-label="Host" />
                </Field>
              </div>
              <div style={{ width: 110 }}>
                <Field label="Port">
                  <Input mono value={String(cfg.port ?? "")} onChange={(e) => set({ port: Number(e.target.value) || undefined })} aria-label="Port" />
                </Field>
              </div>
              <div className="grow">
                <Field label="Database">
                  <Input mono value={cfg.database ?? ""} onChange={(e) => set({ database: e.target.value })} aria-label="Database" />
                </Field>
              </div>
            </div>
            <div className="row" style={{ alignItems: "flex-start" }}>
              <div className="grow">
                <Field label="User">
                  <Input mono value={cfg.user ?? ""} onChange={(e) => set({ user: e.target.value })} aria-label="User" />
                </Field>
              </div>
              <div className="grow">
                <Field label="Password" hint={cfg.passwordSecret ? `In keychain as ${cfg.passwordSecret}. Leave empty to keep it.` : "Saved to the OS keychain."}>
                  <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} aria-label="Password" />
                </Field>
              </div>
              <div style={{ width: 190 }}>
                <Field label="TLS">
                  {cfg.kind === "mssql" ? (
                    <Select
                      value={cfg.ssl && cfg.ssl !== "disable" ? "require" : "disable"}
                      onChange={(ssl) => set({ ssl })}
                      options={[
                        { value: "disable", label: "Off" },
                        { value: "require", label: "Encrypt" },
                      ]}
                      ariaLabel="TLS mode"
                    />
                  ) : (
                    <Select
                      value={cfg.ssl ?? "disable"}
                      onChange={(ssl) => {
                        // ClickHouse serves HTTPS on another port: follow it while the port is a default one.
                        const chPort = cfg.kind === "clickhouse" && (cfg.port === DEFAULT_PORT.clickhouse || cfg.port === CH_TLS_PORT || !cfg.port) ? (ssl === "disable" ? DEFAULT_PORT.clickhouse : CH_TLS_PORT) : cfg.port;
                        set({ ssl, port: chPort });
                      }}
                      options={[
                        { value: "disable", label: "Off" },
                        { value: "require", label: "Require (no verify)" },
                        { value: "verify-full", label: "Verify certificate" },
                      ]}
                      ariaLabel="TLS mode"
                    />
                  )}
                </Field>
              </div>
            </div>
            {cfg.kind === "mssql" && cfg.ssl && cfg.ssl !== "disable" && (
              <Toggle checked={!!cfg.trustServerCert} onChange={(trustServerCert) => set({ trustServerCert })} label="Trust server certificate (skip validation, for self-signed certificates)" />
            )}
            {cfg.kind === "clickhouse" && <span className="small muted">ClickHouse is reached over its HTTP interface (8123, or 8443 with TLS). It has no transactions, so tables open read-only.</span>}
            {sessionOptions}
          </>
        )}
      </div>
    </Dialog>
  );
}

/** MongoDB: host/port or a connection string, auth database, TLS (with an optional CA file). */
function MongoFields({ cfg, set, password, setPassword }: { cfg: DbConfigWire; set: (p: Partial<DbConfigWire>) => void; password: string; setPassword: (v: string) => void }) {
  const uriMode = cfg.uri !== undefined && cfg.uri !== null;
  return (
    <>
      <span data-testid="mongo-conn-mode">
        <Segmented
          size="sm"
          ariaLabel="MongoDB connection"
          value={uriMode ? "uri" : "host"}
          onChange={(m) => set({ uri: m === "uri" ? "" : undefined })}
          options={[
            { value: "host", label: "Host and port" },
            { value: "uri", label: "Connection string" },
          ]}
        />
      </span>
      {uriMode ? (
        <Field label="Connection string" hint="mongodb://user@host:27017/db?replicaSet=rs0 or mongodb+srv://…  A password typed in the URI is moved to the keychain on save.">
          <Input mono value={cfg.uri ?? ""} onChange={(e) => set({ uri: e.target.value })} placeholder="mongodb://localhost:27017/test" aria-label="Connection string" />
        </Field>
      ) : (
        <div className="row" style={{ alignItems: "flex-start" }}>
          <div className="grow">
            <Field label="Host">
              <Input mono value={cfg.host ?? ""} onChange={(e) => set({ host: e.target.value })} aria-label="Host" />
            </Field>
          </div>
          <div style={{ width: 110 }}>
            <Field label="Port">
              <Input mono value={String(cfg.port ?? "")} onChange={(e) => set({ port: Number(e.target.value) || undefined })} aria-label="Port" />
            </Field>
          </div>
          <div className="grow">
            <Field label="Database">
              <Input mono value={cfg.database ?? ""} onChange={(e) => set({ database: e.target.value })} placeholder="test" aria-label="Database" />
            </Field>
          </div>
        </div>
      )}
      <div className="row" style={{ alignItems: "flex-start" }}>
        <div className="grow">
          <Field label="User" hint={uriMode ? "Overrides the user in the URI." : undefined}>
            <Input mono value={cfg.user ?? ""} onChange={(e) => set({ user: e.target.value })} aria-label="User" />
          </Field>
        </div>
        <div className="grow">
          <Field label="Password" hint={cfg.passwordSecret ? `In keychain as ${cfg.passwordSecret}. Leave empty to keep it.` : "Saved to the OS keychain."}>
            <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} aria-label="Password" />
          </Field>
        </div>
        <div style={{ width: 140 }}>
          <Field label="Auth database">
            <Input mono value={cfg.authSource ?? ""} onChange={(e) => set({ authSource: e.target.value })} placeholder="admin" aria-label="Auth database" />
          </Field>
        </div>
      </div>
      <div className="row" style={{ alignItems: "flex-start" }}>
        <div style={{ width: 200 }}>
          <Field label="TLS">
            <Select
              value={cfg.ssl ?? "disable"}
              onChange={(ssl) => set({ ssl })}
              options={[
                { value: "disable", label: uriMode ? "As in the URI" : "Off" },
                { value: "require", label: "On (no verify)" },
                { value: "verify-full", label: "Verify certificate" },
              ]}
              ariaLabel="TLS mode"
            />
          </Field>
        </div>
        {cfg.ssl && cfg.ssl !== "disable" && (
          <div className="grow">
            <Field label="CA file (PEM)" hint="Empty: the bundled Mozilla root certificates.">
              <Input mono value={cfg.caFile ?? ""} onChange={(e) => set({ caFile: e.target.value })} placeholder="/path/to/ca.pem" aria-label="CA file" />
            </Field>
          </div>
        )}
      </div>
      <span className="small muted">Read-only refuses every write in DevKit (edits, inserts, deletes, index changes, $out / $merge, write commands). An SSH tunnel reaches one server: replica sets and mongodb+srv:// do not work through it, and TLS through a tunnel needs "On (no verify)".</span>
    </>
  );
}
