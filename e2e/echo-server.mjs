// Local echo server for E2E checks: HTTP echo, redirects, gzip, SSE and WebSocket — Node built-ins only.
// Usage: node e2e/echo-server.mjs [port]   (default 58080, binds 127.0.0.1)
import http from "node:http";
import crypto from "node:crypto";
import zlib from "node:zlib";

const port = Number(process.argv[2] ?? 58080);

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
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
