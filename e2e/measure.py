#!/usr/bin/env python3
"""Measures the release build: package sizes, spawn -> first paint, idle memory.

First paint: the app prints `devkit:first-paint` (only when DEVKIT_PAINT_LOG=1) from the UI two
animation frames after React's first render. We time from just before spawn to reading that line.
Idle memory: 10 s after first paint, sum RSS and PSS over the app and all its child processes
(WebKitWebProcess, WebKitNetworkProcess, ...). PSS splits shared pages fairly between processes.

Usage: python3 e2e/measure.py [binary] [runs]
"""
import glob, os, statistics, subprocess, sys, tempfile, time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "src-tauri/target/release/devkit")
RUNS = int(sys.argv[2]) if len(sys.argv) > 2 else 5


def children(pid):
    out = []
    for stat in glob.glob("/proc/[0-9]*/stat"):
        try:
            with open(stat) as f:
                parts = f.read().rsplit(")", 1)[1].split()
            if int(parts[1]) == pid:
                c = int(stat.split("/")[2])
                out += [c] + children(c)
        except (OSError, ValueError, IndexError):
            pass
    return out


def mem_kb(pid, field):
    try:
        with open(f"/proc/{pid}/smaps_rollup") as f:
            for line in f:
                if line.startswith(field + ":"):
                    return int(line.split()[1])
    except OSError:
        pass
    return 0


def name(pid):
    try:
        with open(f"/proc/{pid}/comm") as f:
            return f.read().strip()
    except OSError:
        return "?"


def launch():
    env = dict(os.environ, DEVKIT_PAINT_LOG="1")
    tmp = tempfile.mkdtemp(prefix="devkit-measure-")
    env.update(XDG_DATA_HOME=f"{tmp}/data", XDG_CACHE_HOME=f"{tmp}/cache", DEVKIT_WORKSPACE=f"{tmp}/ws")
    t0 = time.perf_counter()
    p = subprocess.Popen([BIN], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, text=True)
    nav = None
    for line in p.stdout:
        if line.startswith("devkit:first-paint"):
            nav = float(line.split("nav_ms=")[1])
            break
    return p, (time.perf_counter() - t0) * 1000, nav


def sizes():
    print("== package sizes")
    for pat in ["src-tauri/target/release/bundle/deb/*.deb", "src-tauri/target/release/bundle/appimage/*.AppImage", "src-tauri/target/release/devkit"]:
        for f in glob.glob(os.path.join(ROOT, pat)):
            n = os.path.getsize(f)
            print(f"{os.path.relpath(f, ROOT)}: {n} bytes ({n / 1048576:.2f} MiB)")


def main():
    sizes()
    print(f"\n== spawn -> first paint ({RUNS} runs, {BIN})")
    times = []
    for i in range(RUNS):
        p, ms, nav = launch()
        times.append(ms)
        print(f"run {i + 1}: {ms:.0f} ms (inside webview: {nav:.0f} ms after navigation start)")
        if i < RUNS - 1:
            p.terminate()
            p.wait()
            time.sleep(1)
    print(f"first run {times[0]:.0f} ms, median {statistics.median(times):.0f} ms, min {min(times):.0f} ms, max {max(times):.0f} ms")

    print("\n== idle memory, 10 s after first paint (last run)")
    time.sleep(10)
    pids = [p.pid] + children(p.pid)
    rss = pss = 0
    for pid in pids:
        r, s = mem_kb(pid, "Rss"), mem_kb(pid, "Pss")
        rss += r
        pss += s
        print(f"  {name(pid):<22} pid {pid:<8} RSS {r / 1024:7.1f} MiB  PSS {s / 1024:7.1f} MiB")
    print(f"total over {len(pids)} processes: RSS {rss / 1024:.1f} MiB, PSS {pss / 1024:.1f} MiB")
    print(f"main process alone: RSS {mem_kb(p.pid, 'Rss') / 1024:.1f} MiB")
    p.terminate()
    p.wait()


if __name__ == "__main__":
    main()
