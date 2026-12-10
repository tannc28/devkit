import { invoke, Channel } from "@tauri-apps/api/core";
import { inTauri } from "../lib/ipc";

/**
 * Test harness bridge. Only a binary built with the `e2e` cargo feature exposes `e2e_script`;
 * in normal builds the invoke fails and nothing happens.
 */
export async function runE2eIfRequested() {
  if (!inTauri) return;
  let script: string | null = null;
  try {
    script = await invoke<string | null>("e2e_script");
  } catch {
    return;
  }
  if (!script) return;
  const api = {
    log: (msg: string) => invoke("e2e_log", { msg }),
    snap: (path: string) => invoke("e2e_snapshot", { path }),
    exit: (code: number) => invoke("e2e_exit", { code }),
    invoke,
    /** For commands that stream (mqtt_connect, kafka_tail, ws_connect). */
    Channel,
  };
  try {
    // eslint-disable-next-line no-new-func
    const fn = new Function("e2e", `return (async () => {\n${script}\n})()`);
    await fn(api);
  } catch (e) {
    await api.log(`FAILED: ${e instanceof Error ? e.message : String(e)}`);
    const out = /const E2E_OUT = (".*?");/.exec(script)?.[1];
    if (out) await api.snap(`${JSON.parse(out)}/zz-failure.png`).catch(() => {});
    await api.exit(1);
  }
}
