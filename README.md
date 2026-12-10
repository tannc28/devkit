<img src="assets/icon.png" width="96" alt="DevKit icon">

# DevKit

A light, fast, open-source desktop toolbox for developers: **API client**, **database client**, **Redis**, **Kafka** and **MQTT** browsers, and everyday **utilities**, all in one window. Built with Tauri 2 (Rust) and React. Licensed under Apache-2.0.

![API client](docs/screenshots/04-api-chained-bearer.png)

## What it does

| Module | Features |
|---|---|
| API client | REST, GraphQL, WebSocket, SSE. All network I/O runs in Rust, so there are no CORS limits and the timing is real: DNS, TCP connect, TLS, TTFB and download per request. Collections are YAML files in a folder you can put in git. Environments are picked with chips. Secrets live in the OS keychain; environment files store only the secret's name. Variables can also be read from a dotenv file at send time, for tokens that rotate. Template vars: `{{var}}`, `{{uuid}}`, `{{now}}`, `{{timestamp}}`, `{{timestampMs}}`, `{{randomInt}}`. Chaining: set variables before sending, and extract values from the response (JSON path, header, status, regex) into the environment. Import cURL, Postman v2.1 and OpenAPI 3; copy any request as cURL. History. |
| Database | PostgreSQL, MySQL/MariaDB, SQLite. Saved connections, with passwords in the keychain. Schema tree, and a SQL editor with schema-aware autocomplete. Virtualized result grid with sort, resize, keyboard navigation and copy. Row edits and deletes are reviewed as SQL first, then applied in one transaction that requires exactly one row per statement. Export to CSV/JSON. SSH tunnel with password or key; host keys are checked against `~/.ssh/known_hosts`. Read-only session mode for shared environments. |
| Redis | Key browser built on `SCAN` (never `KEYS`), with pattern and type filters and TTLs. Type-aware viewers for string (JSON rendered as a tree), hash, list, set, zset and stream. Set or remove a TTL, delete keys, and a command console with history. Works over an SSH tunnel. |
| Kafka | Topics with partitions and watermarks. Consume from Last N, earliest, latest or a given offset, per partition. Live tail, produce (key, headers, partition), consumer groups with per-partition lag, and create/delete topics. |
| MQTT | MQTT 3.1.1 over TCP or TLS (CA file, certificate verification switch, server-name/SNI override for brokers reached through a tunnel), username and password from the keychain, optional SSH tunnel. Subscribe to topic filters (`+`, `#`, QoS 0/1) and watch a live, virtualized message stream (time, topic, QoS, retained, size); JSON payloads open in a tree viewer. Pause, clear, and filter by topic text or by a wildcard filter. Publish with QoS and retain. A read-only connection refuses to publish, in the backend, for shared brokers where a publish fires real events. A random `devkit-…` client id is used unless you set one, so DevKit never takes over another client's session. |
| Utilities | JWT decoder, Base64 (URL-safe), URL encode/parse, UUID v4/v7, timestamp converter (s/ms/µs/ns), JSON format/minify/sort, JSON/text diff, regex tester, cron explainer with next runs, hashes (MD5, SHA-1/256/384/512, HMAC). |

The shell has a `Ctrl+K` command palette, `Ctrl+1…6` to switch modules, `Ctrl+,` for settings, and light, dark and system themes with a choice of accent colour. Modules are lazy-loaded, so the shell paints first. A hidden design-system gallery shows every token and component (`Ctrl+Shift+Alt+D`, or "design system" in the palette).

## Architecture

DevKit is two halves joined by Tauri's IPC bridge. The **React UI** draws everything and keeps only UI state; the **Rust core** owns every network connection, file and secret. The UI never opens a socket itself, which is why there are no CORS limits and why timings are real.

```mermaid
flowchart LR
  subgraph UI["WebView · React + TypeScript"]
    direction TB
    Shell["Shell<br/>sidebar · Ctrl+K palette · settings · toasts"]
    DS["Design system src/ds<br/>tokens · 30+ components · CodeMirror 6 · virtual grid"]
    subgraph Mods["Modules (one lazy chunk each)"]
      API["API client"]
      DBM["Database"]
      RM["Redis"]
      KM["Kafka"]
      MM["MQTT"]
      UM["Utilities"]
    end
    Shell --> Mods
    Mods --> DS
  end

  subgraph IPC["Tauri IPC"]
    INV["invoke()<br/>request → response"]
    CH["Channel<br/>Rust → UI stream"]
  end

  subgraph Core["Rust core · src-tauri/src"]
    direction TB
    HTTP["net/http.rs<br/>hyper + rustls, phase timing"]
    RT["net/realtime.rs<br/>WebSocket · SSE"]
    DB["db/<br/>tokio-postgres · mysql_async · rusqlite"]
    RD["redis_mod.rs<br/>redis-rs, SCAN"]
    KF["kafka.rs<br/>librdkafka + OpenSSL"]
    MQ["mqtt.rs<br/>rumqttc + TLS forwarder"]
    SSH["ssh.rs<br/>russh -L tunnel"]
    SEC["secrets.rs<br/>keyring"]
    FS["files.rs<br/>workspace YAML"]
    DB & RD & MQ -. optional .-> SSH
  end

  Mods --> INV --> Core
  Core --> CH --> Mods

  subgraph Local["This machine"]
    KC[("OS keychain<br/>Secret Service · Keychain · Credential Manager")]
    WS[("Workspace folder<br/>collections · environments · connections.yaml")]
    LS[("WebView storage<br/>tabs · history · settings")]
  end
  SEC --- KC
  FS --- WS
  UI --- LS

  subgraph Remote["Services"]
    EXT["HTTP / GraphQL / WS / SSE APIs"]
    SQL[("PostgreSQL · MySQL · SQLite file")]
    RDS[("Redis")]
    KFK[("Kafka cluster")]
    MQT[("MQTT broker")]
    BAS["SSH bastion"]
  end
  HTTP & RT --> EXT
  DB --> SQL
  RD --> RDS
  KF --> KFK
  MQ --> MQT
  SSH --> BAS
```

Where each kind of data lives:

| Data | Stored in | Why there |
|---|---|---|
| Passwords, API keys | OS keychain, by name (`db/<id>/password`, `kafka/<id>/sasl-password` …) | never on disk in plain text, never in a file you might commit |
| Collections, environments, `connections.yaml` | workspace folder, YAML | readable diffs, can live in git; they hold secret *names* only |
| Open tabs, history, UI settings | WebView local storage | per machine, not worth sharing |
| Tokens that rotate daily | your own dotenv file, read at send time | you keep updating one file; DevKit always sends the current value |

### 1 · Startup: the shell paints first

```mermaid
sequenceDiagram
  autonumber
  participant OS as Process
  participant WV as WebView
  participant Shell as React shell
  participant Mod as Module chunk
  OS->>WV: start Tauri, load index.html (theme applied before first paint)
  WV->>Shell: render sidebar + status bar only
  Shell-->>OS: report_first_paint (two animation frames later)
  Shell->>Mod: import() the active module when it is first opened
  Mod-->>Shell: module mounted, stays mounted when you switch away
```

1. The saved theme is set by a tiny inline script, so the window never flashes the wrong colours.
2. Only the shell and the design-system primitives are in the startup bundle.
3. This is the moment `e2e/measure.py` times (541 ms median on the test machine).
4. CodeMirror, the grid and each module load on demand, as separate chunks.
5. Switching modules keeps state: modules visited once are hidden, not unmounted.

### 2 · Sending an HTTP request (with chaining)

```mermaid
sequenceDiagram
  autonumber
  participant U as Request tab
  participant V as Variables
  participant R as Rust http_send
  participant S as Server
  U->>V: run "before" actions (e.g. requestId = {{uuid}})
  V-->>U: env + keychain + file + runtime values
  U->>U: resolve {{vars}}, auth, body → wire request
  U->>R: invoke http_send(id, request)
  R->>S: DNS lookup → TCP connect → TLS handshake (ALPN h2/http1.1)
  R->>S: send request, wait for first byte
  S-->>R: status + headers (TTFB), then body
  R-->>U: response + timing {dns, connect, tls, ttfb, download}
  U->>V: run "after" actions: JSON path / header / regex → runtime variable
  U->>U: show body (pretty / tree / media preview), timeline, history entry
```

1. "Before" actions write runtime variables, so later templates in the same request can use them.
2. See flow 3 for the order in which variable sources win.
3. Multipart and binary file bodies are assembled in Rust at send time, so files are read from disk, not copied through the UI.
4. Every request has an id; `http_cancel(id)` aborts it.
5–7. Each phase is timed separately with `Instant`; redirects are followed hop by hop and listed in the timeline; gzip/deflate are decoded.
8. Bodies that are not UTF-8 come back as base64, so images, video and PDF can be previewed.
9. Extracted values go to the active environment's runtime layer (this machine only), never into the YAML file.

### 3 · Where a `{{variable}}` comes from

```mermaid
flowchart LR
  A["{{token}} in a request"] --> B{"runtime value?<br/>(set by chaining)"}
  B -- yes --> Z["use it"]
  B -- no --> C{"keychain secret<br/>named in env file?"}
  C -- yes --> Z
  C -- no --> D{"file variable?<br/>files: token → path + KEY"}
  D -- yes --> Z
  D -- no --> E{"plain env variable?"}
  E -- yes --> Z
  E -- no --> F{"built-in?<br/>uuid · now · timestamp · randomInt"}
  F -- yes --> Z
  F -- no --> W["left as {{token}}<br/>+ warning toast"]
```

Values may reference other variables (`baseUrl: "{{proto}}://api"`); resolution repeats up to 8 levels, which also stops cycles.

### 4 · Editing rows in a database (review first, one transaction)

```mermaid
sequenceDiagram
  autonumber
  participant G as Result grid
  participant D as Confirm dialog
  participant R as Rust db_apply_edits
  participant DB as Database
  G->>G: open table from schema tree (needs a primary key)
  G->>G: edit cells / mark rows for delete (kept as pending)
  G->>R: db_apply_edits(edits, dryRun = true)
  R-->>D: exact SQL text (quoted identifiers and literals)
  D->>R: Apply → db_apply_edits(edits, dryRun = false)
  R->>DB: BEGIN
  loop each statement
    R->>DB: UPDATE / DELETE … WHERE pk = …
    DB-->>R: rows affected
    R->>R: must be exactly 1, else ROLLBACK and report
  end
  R->>DB: COMMIT
  R-->>G: re-run query, show new values
```

1. Only results opened from a table with a primary key are editable; other results are read-only.
3–4. The SQL you review is generated by the same function that later runs it, so what you see is what runs.
6–10. A statement that touches 0 or several rows rolls back the whole batch.
- Read-only connections (`readOnly: true`) refuse this flow in Rust, and the server session is read-only too (`default_transaction_read_only`, `SET SESSION TRANSACTION READ ONLY`, SQLite read-only open).

### 5 · Reaching a private server through SSH

```mermaid
sequenceDiagram
  autonumber
  participant C as Driver (Postgres / MySQL / Redis / MQTT)
  participant T as Local tunnel 127.0.0.1:random
  participant B as SSH bastion
  participant S as Target host:port
  C->>B: connect + check host key against ~/.ssh/known_hosts
  C->>B: authenticate (key file or keychain password)
  C->>T: bind a free local port
  C->>T: driver connects to 127.0.0.1:port
  T->>B: open direct-tcpip channel to target
  B->>S: TCP to host:port (resolved on the bastion)
  S-->>C: bytes flow both ways until the connection closes
```

1. A known key is accepted, an unknown key is accepted and its fingerprint shown, a **changed** key is refused.
5–6. The target name is resolved on the bastion, so container names and private IPs work, like `ssh -L`.
- The tunnel lives exactly as long as the connection that opened it.

### 6 · Live streams: WebSocket, SSE, Kafka tail, MQTT

```mermaid
sequenceDiagram
  autonumber
  participant UI as Module
  participant R as Rust task
  participant X as Server / broker
  UI->>R: invoke *_connect / kafka_tail(…, Channel)
  R->>X: open connection (TLS, SASL, SSH as configured)
  loop until closed
    X-->>R: message / event / record
    R-->>UI: Channel.send (MQTT: batched every ~80 ms)
  end
  UI->>R: rt_close / kafka_stop_tail / mqtt_disconnect
  R->>X: close
```

1. Each stream gets an id chosen by the UI, so several can run at once.
3–4. WebSocket and SSE forward every frame; Kafka tail polls in a blocking thread; MQTT batches messages so a busy broker cannot flood the bridge.
- Kafka TLS uses OpenSSL inside librdkafka (system OpenSSL on Linux, built-in on macOS and Windows); MQTT TLS terminates in a small local forwarder so the SNI name can differ from the dialled address (needed behind an SSH tunnel).
- Read-only MQTT connections refuse to publish; Kafka reads never commit offsets and never join a real consumer group.

### Source map

| Path | What is inside |
|---|---|
| `src/App.tsx`, `src/shell/` | shell, routing between modules, settings, E2E bridge |
| `src/ds/` | design tokens (`tokens.css`), component styles, components (`components/*.tsx`) |
| `src/modules/<name>/` | one folder per module; pure logic (`model.ts`, `curl.ts`, `importers.ts` …) is unit-tested |
| `src/lib/ipc.ts` | typed wrappers for every Rust command |
| `src-tauri/src/lib.rs` | command registration, app start, `devkit secret` CLI |
| `src-tauri/src/net/` | HTTP engine, WebSocket/SSE, shared TLS config |
| `src-tauri/src/db/` | Postgres, MySQL, SQLite drivers, statement splitter, row-edit SQL |
| `src-tauri/src/{redis_mod,kafka,mqtt,ssh,secrets,files,hashing}.rs` | the remaining services |
| `e2e/` | test services, in-app scenario, startup/memory benchmark |
| `.github/workflows/release.yml` | builds Linux, macOS and Windows installers on a `v*` tag |

## Measured on Ubuntu 24.04 (x86_64, 14 cores, 30 GB RAM)

| What | Result | How it was measured |
|---|---|---|
| `.deb` size | **6.82 MiB** (7,156,106 bytes) | file size of `bundle/deb/DevKit_0.1.0_amd64.deb` |
| AppImage size | **83.41 MiB** (87,460,344 bytes) | file size; the AppImage bundles WebKitGTK itself, the `.deb` uses the system's |
| Release binary | 14.82 MiB | `src-tauri/target/release/devkit` |
| Spawn → first paint | **541 ms median** (first run 529 ms, range 529–892 ms, 5 runs) | `e2e/measure.py`: the time from just before `exec` until the app prints `devkit:first-paint`. The UI reports it two animation frames after React's first render. The OS file cache was warm: dropping it needs root. |
| Idle memory, 10 s after first paint | **PSS 235.5 MiB** in total (RSS 458.6 MiB) | sum over the app and its WebKit child processes from `/proc/<pid>/smaps_rollup`. PSS counts shared pages once, so it is the fairer number. Main process: RSS 168.0 MiB. |

Run `python3 e2e/measure.py` after a release build to reproduce.

## Install

Download the installer for your system from the [latest release](https://github.com/tannc28/devkit/releases/latest).

| System | File | Notes |
|---|---|---|
| Ubuntu / Debian | `DevKit_<version>_amd64.deb` | `sudo apt install ./DevKit_<version>_amd64.deb` |
| Any Linux | `DevKit_<version>_amd64.AppImage` | `chmod +x` it, then run it |
| macOS (Apple Silicon / Intel) | `DevKit_<version>_aarch64.dmg` / `DevKit_<version>_x64.dmg` | see below |
| Windows | `DevKit_<version>_x64_en-US.msi` or `DevKit_<version>_x64-setup.exe` | see below |

The macOS and Windows builds are **not code-signed** yet, so the system warns on first launch:

- **macOS:** after dragging DevKit to Applications, run `xattr -dr com.apple.quarantine /Applications/DevKit.app` once, or open it with right-click → Open → Open.
- **Windows:** SmartScreen shows "Windows protected your PC": click **More info** → **Run anyway**.

## Build and run

Prerequisites: Rust (stable), Node 20+, and the Tauri Linux dependencies (`libwebkit2gtk-4.1-dev build-essential libssl-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev`).

```bash
npm install
npm run tauri dev        # development, with hot reload
npm run tauri build      # release: .deb + AppImage in src-tauri/target/release/bundle/
```

## Tests

```bash
npm test                                  # frontend unit tests (vitest)
cd src-tauri && cargo test                # Rust unit tests
./e2e/services.sh                         # start throw-away Postgres, MySQL, Redis, Kafka, MQTT and SSH containers (devkit-test-*)
npm run tauri build -- --debug --no-bundle --features e2e
./e2e/run.sh                              # drive the real app against them; screenshots go to e2e/screenshots/
./e2e/services.sh down                    # remove the containers
```

The `e2e` cargo feature compiles a test hook that runs `e2e/scenario.js` inside the webview and snapshots it with WebKit's own API (this also works on Wayland). Release builds do not contain it.

## Workspace files

DevKit keeps your work in a folder (default `~/Documents/DevKit`, override with `DEVKIT_WORKSPACE` or in Settings):

```
collections/<collection>/<request>.yaml
environments/<name>.yaml        # variables; secrets: {var: keychain-name}; files: {var: {path, key}}
connections.yaml                # optional: db / redis / kafka / mqtt connections, secrets by keychain name
```

`devkit secret set <name>` stores a keychain entry from stdin, for scripted setup.

## Screenshots

| | |
|---|---|
| ![timeline](docs/screenshots/03-api-timeline.png) | ![websocket](docs/screenshots/06-api-websocket.png) |
| ![postgres](docs/screenshots/10-db-postgres-query.png) | ![edit confirm](docs/screenshots/12-db-edit-confirm.png) |
| ![redis](docs/screenshots/16-redis-hash-console.png) | ![kafka lag](docs/screenshots/20-kafka-groups-lag.png) |
| ![mqtt](docs/screenshots/35-mqtt-messages.png) | ![mqtt tls via ssh](docs/screenshots/37-mqtt-tls-ssh-readonly.png) |
| ![jwt](docs/screenshots/22-utils-jwt.png) | ![gallery light](docs/screenshots/31-gallery-light-top.png) |

## Design

The tokens follow the research in [docs/ui-research.md](docs/ui-research.md): neutral OKLCH greys on Radix-like lightness steps, one accent used sparingly, Vitesse syntax colours, 13 px UI type, 28 px controls and 24 px rows.

## Known gaps

- MQTT 5 and client certificates (mutual TLS) are not supported yet; MQTT over WebSocket neither.

- Kafka over TLS/SASL: librdkafka is built without SSL/SASL, so only plaintext clusters work.
- The SSH tunnel for Redis is configured through `connections.yaml`; the in-app Redis dialog has no SSH fields yet.
- macOS and Windows builds are unsigned (see Install).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
