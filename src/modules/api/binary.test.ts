import { describe, expect, it } from "vitest";
import { base64ToBytes, effectiveMime, hexDump, mediaType, previewKind, responseBytes, sniffMime, suggestedFileName, withBase } from "./binary";
import { newRequest, requestFromYaml, requestToYaml } from "./model";
import { parseCurl, toCurl } from "./curl";
import { importPostman } from "./importers";
import { resolveRequest } from "./resolve";

const bytes = (...xs: (number | string)[]) => new Uint8Array(xs.flatMap((x) => (typeof x === "string" ? [...x].map((c) => c.charCodeAt(0)) : [x])));

describe("binary response helpers", () => {
  it("sniffs common formats by magic number", () => {
    expect(sniffMime(bytes(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a, 0))).toBe("image/png");
    expect(sniffMime(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(sniffMime(bytes("%PDF-1.4\n"))).toBe("application/pdf");
    expect(sniffMime(bytes(0x1a, 0x45, 0xdf, 0xa3, 1))).toBe("video/webm");
    expect(sniffMime(bytes(0, 0, 0, 0x20, "ftypisom"))).toBe("video/mp4");
    expect(sniffMime(bytes("RIFF", 0, 0, 0, 0, "WAVEfmt "))).toBe("audio/wav");
    expect(sniffMime(bytes("RIFF", 0, 0, 0, 0, "WEBPVP8 "))).toBe("image/webp");
    expect(sniffMime(bytes("hello"))).toBeUndefined();
  });
  it("trusts a specific Content-Type and sniffs only vague ones", () => {
    const png = bytes(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a);
    expect(effectiveMime("application/octet-stream", png)).toBe("image/png");
    expect(effectiveMime("", png)).toBe("image/png");
    expect(effectiveMime("image/gif", png)).toBe("image/gif");
    expect(mediaType("Image/PNG; charset=binary")).toBe("image/png");
  });
  it("maps types to preview kinds", () => {
    expect(previewKind("image/svg+xml")).toBe("image");
    expect(previewKind("video/webm")).toBe("video");
    expect(previewKind("audio/wav")).toBe("audio");
    expect(previewKind("application/pdf")).toBe("pdf");
    expect(previewKind("text/html")).toBe("html");
    expect(previewKind("application/zip")).toBeUndefined();
  });
  it("decodes base64 and text bodies to the same bytes", () => {
    expect([...base64ToBytes("iVD/AA==")]).toEqual([0x89, 0x50, 0xff, 0]);
    expect([...responseBytes({ body: null, bodyBase64: "AAE=" })]).toEqual([0, 1]);
    expect([...responseBytes({ body: "é", bodyBase64: null })]).toEqual([0xc3, 0xa9]);
  });
  it("renders a hex dump with an ASCII gutter and a cut-off note", () => {
    const d = hexDump(bytes("ABCDEFGHIJKLMNOP", 0, 0xff), 17);
    expect(d.split("\n")[0]).toBe("00000000  41 42 43 44 45 46 47 48  49 4a 4b 4c 4d 4e 4f 50  |ABCDEFGHIJKLMNOP|");
    expect(d.split("\n")[1]).toMatch(/^00000010  00 +\|\.\|$/);
    expect(d).toContain("1 more bytes");
  });
  it("suggests a file name from Content-Disposition, then the URL, then the type", () => {
    expect(suggestedFileName({ headers: [["Content-Disposition", `attachment; filename*=UTF-8''b%C3%A1o-c%C3%A1o.pdf`]], finalUrl: "http://h/x" }, "application/pdf")).toBe("báo-cáo.pdf");
    expect(suggestedFileName({ headers: [["content-disposition", 'inline; filename="logo.png"']], finalUrl: "http://h/x" }, "image/png")).toBe("logo.png");
    expect(suggestedFileName({ headers: [], finalUrl: "http://h/files/clip.webm?x=1" }, "video/webm")).toBe("clip.webm");
    expect(suggestedFileName({ headers: [], finalUrl: "http://h/media/avatar" }, "image/png")).toBe("avatar.png");
    expect(suggestedFileName({ headers: [], finalUrl: "http://h/" }, "application/x-unknown")).toBe("response");
  });
  it("adds a <base> to HTML previews once", () => {
    expect(withBase("<html><head><title>t</title></head></html>", "http://h/a/")).toBe('<html><head><base href="http://h/a/"><title>t</title></head></html>');
    expect(withBase('<base href="/x"><p>', "http://h/")).toBe('<base href="/x"><p>');
  });
});

describe("file request bodies", () => {
  it("round-trips multipart file fields and a binary body through YAML", () => {
    const r = newRequest({
      method: "POST",
      url: "http://h/up",
      body: {
        type: "form",
        text: "",
        form: [
          { key: "title", value: "hi", enabled: true },
          { key: "file", value: "~/pics/a.png", enabled: true, file: true },
          { key: "old", value: "/tmp/b.bin", enabled: false, file: true },
        ],
      },
    });
    const y = requestToYaml(r);
    expect(y).toContain("    - file:\n        file: ~/pics/a.png\n");
    expect(requestFromYaml(y).body.form).toEqual(r.body.form);
    const bin = requestFromYaml(requestToYaml(newRequest({ method: "PUT", body: { type: "binary", text: "", form: [], file: "{{dir}}/blob.bin" } })));
    expect(bin.body).toEqual({ type: "binary", text: "", form: [], file: "{{dir}}/blob.bin" });
  });
  it("resolves multipart and binary bodies for the backend to read at send time", () => {
    const form = newRequest({ method: "POST", url: "http://h/up", body: { type: "form", text: "", form: [{ key: "n", value: "{{v}}", enabled: true }, { key: "f", value: "{{dir}}/a.png", enabled: true, file: true }] } });
    const { wire } = resolveRequest(form, { v: "1", dir: "/tmp" });
    expect(wire.body).toBeNull();
    expect(wire.multipart?.parts).toEqual([{ name: "n", value: "1" }, { name: "f", file: "/tmp/a.png" }]);
    expect(wire.headers.find(([k]) => k === "Content-Type")?.[1]).toBe(`multipart/form-data; boundary=${wire.multipart?.boundary}`);
    const bin = resolveRequest(newRequest({ method: "PUT", url: "http://h/b", body: { type: "binary", text: "", form: [], file: " /tmp/x.bin " } }), {});
    expect(bin.wire.bodyFile).toBe("/tmp/x.bin");
    expect(() => resolveRequest(newRequest({ body: { type: "binary", text: "", form: [] } }), {})).toThrow(/Pick a file/);
    expect(() => resolveRequest(newRequest({ body: { type: "form", text: "", form: [{ key: "f", value: "", enabled: true, file: true }] } }), {})).toThrow(/no file selected/);
  });
  it("parses and renders curl file uploads", () => {
    const r = parseCurl(`curl http://h/up -F 'meta={"a":1}' -F 'file=@/tmp/a b.png;type=image/png' --form-string 'note=@literal'`);
    expect(r.method).toBe("POST");
    expect(r.body.form).toEqual([
      { key: "meta", value: '{"a":1}', enabled: true },
      { key: "file", value: "/tmp/a b.png", enabled: true, file: true },
      { key: "note", value: "@literal", enabled: true },
    ]);
    const b = parseCurl("curl -X PUT http://h/blob --data-binary @./dump.bin");
    expect(b.body).toEqual({ type: "binary", text: "", form: [], file: "./dump.bin" });
    const c = toCurl(resolveRequest(r, {}).wire);
    expect(c).toContain(`--form-string 'meta={"a":1}'`);
    expect(c).toContain(`-F 'file=@/tmp/a b.png'`);
    expect(c).not.toContain("multipart/form-data; boundary");
    expect(toCurl(resolveRequest(b, {}).wire)).toContain("--data-binary '@./dump.bin'");
  });
  it("keeps Postman file fields and file bodies", () => {
    const pm = {
      info: { name: "Uploads" },
      item: [
        { name: "avatar", request: { method: "POST", url: "http://h/up", body: { mode: "formdata", formdata: [{ key: "name", value: "ada", type: "text" }, { key: "pic", type: "file", src: "/home/u/a.png" }, { key: "many", type: "file", src: ["/x/1.bin", "/x/2.bin"], disabled: true }] } } },
        { name: "blob", request: { method: "PUT", url: "http://h/b", body: { mode: "file", file: { src: "/x/blob.bin" } } } },
      ],
    };
    const c = importPostman(JSON.stringify(pm));
    expect(c.requests[0].request.body.form).toEqual([
      { key: "name", value: "ada", enabled: true },
      { key: "pic", value: "/home/u/a.png", enabled: true, file: true },
      { key: "many", value: "/x/1.bin", enabled: false, file: true },
    ]);
    expect(c.requests[1].request.body).toEqual({ type: "binary", text: "", form: [], file: "/x/blob.bin" });
  });
});
