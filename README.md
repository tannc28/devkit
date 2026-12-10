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
- No Windows or macOS build has been made yet (the code avoids Linux-only APIs, apart from the optional `e2e` snapshot hook).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
