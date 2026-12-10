// Local echo server for E2E checks: HTTP echo, redirects, gzip, SSE, WebSocket, binary media and
// uploads — Node built-ins only.
// Usage: node e2e/echo-server.mjs [port]   (default 58080, binds 127.0.0.1)
import http from "node:http";
import crypto from "node:crypto";
import zlib from "node:zlib";
import fs from "node:fs";

const port = Number(process.argv[2] ?? 58080);

/* ---------- binary fixtures, built in memory (the WebM clip is a file: no encoder in Node) ---------- */

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
/** 64×40 RGB gradient PNG. */
function makePng(w = 64, h = 40) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) raw.set([Math.round((x / (w - 1)) * 255), Math.round((y / (h - 1)) * 255), 160], y * (1 + w * 3) + 1 + x * 3);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
/** One-page PDF with a line of text; the xref offsets are computed, so it is a valid file. */
function makePdf(text = "DevKit PDF preview") {
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = `BT /F1 24 Tf 40 100 Td (${text}) Tj ET`;
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
/** 1 s, 8 kHz, 16-bit mono 440 Hz sine. */
function makeWav(seconds = 1, rate = 8000) {
  const n = seconds * rate;
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), 44 + i * 2);
  return b;
}
const PNG = makePng();
const PDF = makePdf();
const WAV = makeWav();
const WEBM = fs.readFileSync(new URL("./fixtures/clip.webm", import.meta.url));
const HTML = `<!doctype html><html><head><title>Preview</title><style>body{font:16px sans-serif;margin:24px;color:#222}h1{color:#0a7}</style></head><body><h1>Hello from HTML</h1><p>Rendered in a sandboxed iframe.</p><script>document.body.dataset.scripts = "ran"</script></body></html>`;

const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
/** Splits a multipart/form-data body into parts: { name, filename, contentType, size, sha256, value? }. */
function parseMultipart(buf, boundary) {
  const delim = Buffer.from(`--${boundary}`);
  const parts = [];
  let pos = buf.indexOf(delim);
  while (pos >= 0) {
    const start = pos + delim.length;
    if (buf.subarray(start, start + 2).toString() === "--") break;
    const next = buf.indexOf(delim, start);
    if (next < 0) break;
    const part = buf.subarray(start + 2, next - 2); // skip CRLF after the delimiter and before the next one
    const headEnd = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, headEnd).toString();
    const data = part.subarray(headEnd + 4);
    const name = /name="([^"]*)"/.exec(head)?.[1];
    const filename = /filename="([^"]*)"/.exec(head)?.[1];
    const contentType = /content-type:\s*(.+)/i.exec(head)?.[1]?.trim();
    parts.push(filename !== undefined ? { name, filename, contentType, size: data.length, sha256: sha256(data) } : { name, value: data.toString() });
    pos = next;
  }
  return parts;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks);
    const body = raw.toString();
    const media = { "/media/png": ["image/png", PNG], "/media/octet": ["application/octet-stream", PNG], "/media/pdf": ["application/pdf", PDF], "/media/wav": ["audio/wav", WAV], "/media/webm": ["video/webm", WEBM], "/media/html": ["text/html; charset=utf-8", Buffer.from(HTML)] }[url.pathname];
    if (media) {
      res.writeHead(200, { "content-type": media[0], "content-length": media[1].length });
      return res.end(media[1]);
    }
    if (url.pathname === "/media/big") {
      // More than the client's 64 MiB cap, so the response arrives truncated.
      const mb = Number(url.searchParams.get("mb") ?? 65);
      const block = Buffer.alloc(1024 * 1024, 0xff);
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": mb * block.length });
      let sent = 0;
      const pump = () => {
        while (sent < mb) {
          sent++;
          if (!res.write(block)) return res.once("drain", pump);
        }
        res.end();
      };
      res.on("error", () => {});
      return pump();
    }
    if (url.pathname === "/upload") {
      const ct = req.headers["content-type"] ?? "";
      const boundary = /boundary=([^;]+)/.exec(ct)?.[1];
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(boundary ? { kind: "multipart", parts: parseMultipart(raw, boundary) } : { kind: "raw", contentType: ct, size: raw.length, sha256: sha256(raw) }, null, 2));
    }
    if (url.pathname === "/redirect") {
      res.writeHead(302, { location: "/echo?from=redirect" });
      return res.end();
    }
    if (url.pathname === "/status") {
      const code = Number(url.searchParams.get("code") ?? 200);
      res.writeHead(code, { "content-type": "application/json" });
      return res.end(JSON.stringify({ status: code }));
    }
    if (url.pathname === "/login" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json", "x-request-id": crypto.randomUUID() });
      return res.end(JSON.stringify({ data: { token: "tok_" + crypto.randomBytes(6).toString("hex"), user: { id: 42 } } }));
    }
    if (url.pathname === "/me") {
      const ok = req.headers.authorization?.startsWith("Bearer tok_");
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      return res.end(JSON.stringify(ok ? { id: 42, name: "Ada", authorization: req.headers.authorization } : { error: "missing or bad token" }));
    }
    if (url.pathname === "/gzip") {
      const z = zlib.gzipSync(JSON.stringify({ compressed: true, items: Array.from({ length: 50 }, (_, i) => ({ i })) }));
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      return res.end(z);
    }
    if (url.pathname === "/graphql") {
      let q = {};
      try {
        q = JSON.parse(body);
      } catch {}
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: { echo: q.query ?? null, variables: q.variables ?? null } }));
    }
    if (url.pathname === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      let n = 0;
      res.write(": hello\n\n");
      const t = setInterval(() => {
        n++;
        res.write(`event: tick\nid: ${n}\ndata: {"n":${n},"at":"${new Date().toISOString()}"}\n\n`);
        if (n >= 5) {
          clearInterval(t);
          res.end();
        }
      }, 300);
      res.on("close", () => clearInterval(t));
      return;
    }
    // Default: echo the request back.
    res.writeHead(200, { "content-type": "application/json", "x-echo": "devkit" });
    res.end(JSON.stringify({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body }, null, 2));
  });
});

// Minimal RFC 6455 server: text frames echoed back, close handled.
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const send = (text, op = 1) => {
    const p = Buffer.from(text);
    const head = p.length < 126 ? Buffer.from([0x80 | op, p.length]) : Buffer.from([0x80 | op, 126, p.length >> 8, p.length & 255]);
    socket.write(Buffer.concat([head, p]));
  };
  send(JSON.stringify({ hello: "devkit echo", at: new Date().toISOString() }));
  let buf = Buffer.alloc(0);
  socket.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const op = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const masked = buf[1] & 0x80;
      const mask = masked ? buf.subarray(off, off + 4) : null;
      off += masked ? 4 : 0;
      if (buf.length < off + len) return;
      const payload = Buffer.from(buf.subarray(off, off + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      buf = buf.subarray(off + len);
      if (op === 8) {
        socket.write(Buffer.from([0x88, 0]));
        socket.end();
        return;
      }
      if (op === 9) send(payload.toString(), 10);
      if (op === 1) send(JSON.stringify({ echo: payload.toString() }));
    }
  });
  socket.on("error", () => {});
});

server.listen(port, "127.0.0.1", () => console.log(`echo server ready on http://127.0.0.1:${port}`));
