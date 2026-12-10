import { describe, expect, it } from "vitest";
import { looksScriptRendered } from "./preview-hints";

describe("looksScriptRendered", () => {
  it("flags an empty SPA shell", () => {
    expect(looksScriptRendered('<!doctype html><html><head><title>App</title><script src="/a.js"></script></head><body><div id="root"></div><script>var g = window;</script></body></html>')).toBe(true);
  });
  it("does not flag pages with real content or no scripts", () => {
    expect(looksScriptRendered("<html><body><h1>Hello</h1><p>This page has plenty of readable text in it.</p><script>x()</script></body></html>")).toBe(false);
    expect(looksScriptRendered("<html><body><div></div></body></html>")).toBe(false);
  });
});
