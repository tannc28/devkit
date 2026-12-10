import { describe, expect, it } from "vitest";
import { newRequest, type ApiRequest } from "./model";
import { evictTabs, openTab, tabsToClose, type TabLike } from "./tabs";

const make = (request: ApiRequest): TabLike => ({ request, dirty: false });
const req = (name: string, file?: string) => newRequest({ name, file });
const names = (tabs: TabLike[]) => tabs.map((t) => `${t.request.name}${t.preview ? "*" : ""}${t.dirty ? "!" : ""}`);

describe("request tabs", () => {
  it("single clicks reuse one preview slot; a double click keeps the tab", () => {
    let tabs: TabLike[] = [];
    const open = (r: ApiRequest, pin = false, now = 1) => (tabs = openTab(tabs, r, { pin, now, limit: 8, make }).tabs);
    open(req("a", "c/a.yaml"));
    open(req("b", "c/b.yaml"));
    open(req("c", "c/c.yaml"));
    expect(names(tabs)).toEqual(["c*"]);
    open(req("c", "c/c.yaml"), true);
    expect(names(tabs)).toEqual(["c"]);
    open(req("d", "c/d.yaml"));
    expect(names(tabs)).toEqual(["c", "d*"]);
    open(req("e", "c/e.yaml"), true);
    expect(names(tabs)).toEqual(["c", "d*", "e"]);
  });

  it("reopening a file activates its tab instead of adding one", () => {
    const first = openTab([], req("a", "c/a.yaml"), { pin: true, now: 1, limit: 8, make });
    const again = openTab(first.tabs, req("a", "c/a.yaml"), { pin: false, now: 2, limit: 8, make });
    expect(again.tabs).toHaveLength(1);
    expect(again.activeTab).toBe(first.activeTab);
    expect(again.tabs[0].usedAt).toBe(2);
  });

  it("an edited preview is never replaced", () => {
    const first = openTab([], req("a", "c/a.yaml"), { pin: false, now: 1, limit: 8, make });
    const edited = first.tabs.map((t) => ({ ...t, dirty: true }));
    expect(names(openTab(edited, req("b", "c/b.yaml"), { pin: false, now: 2, limit: 8, make }).tabs)).toEqual(["a*!", "b*"]);
  });

  it("closes the least recently used clean tab past the limit, never dirty, busy or active ones", () => {
    const t = (name: string, usedAt: number, extra: Partial<TabLike> = {}): TabLike => ({ request: req(name), dirty: false, usedAt, ...extra });
    const tabs = [t("old-dirty", 1, { dirty: true }), t("old-sending", 2, { sending: true }), t("old", 3), t("mid", 4), t("new", 5), t("preview", 0, { preview: true })];
    expect(names(evictTabs(tabs, tabs[3].request.id, 3))).toEqual(["old-dirty!", "old-sending", "mid", "preview*"]);
    // Nothing closable left: stays over the limit rather than closing work.
    expect(names(evictTabs(tabs.slice(0, 2), null, 1))).toEqual(["old-dirty!", "old-sending"]);
  });

  it("bulk close keeps tabs with unsaved edits", () => {
    const tabs: TabLike[] = [make(req("a")), { ...make(req("b")), dirty: true }, make(req("c")), make(req("d"))];
    const ids = (xs: TabLike[]) => xs.map((x) => x.request.name);
    expect(ids(tabsToClose(tabs, tabs[2].request.id, "others"))).toEqual(["a", "d"]);
    expect(ids(tabsToClose(tabs, tabs[0].request.id, "right"))).toEqual(["c", "d"]);
    expect(ids(tabsToClose(tabs, tabs[0].request.id, "saved"))).toEqual(["a", "c", "d"]);
  });
});
