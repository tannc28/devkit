import type { HttpResponseWire } from "../../lib/ipc";

/** What the response pane can render natively. */
export type PreviewKind = "image" | "video" | "audio" | "pdf" | "html";

export function headerValue(headers: [string, string][], name: string): string | undefined {
  return headers.find(([k]) => k.toLowerCase() === name)?.[1];
}

/** The media type of a Content-Type header, lower-cased, without parameters. */
export function mediaType(contentType: string | undefined): string {
  return (contentType ?? "").split(";")[0].trim().toLowerCase();
}

/** The body as bytes, whichever form the backend returned it in. */
export function responseBytes(res: Pick<HttpResponseWire, "body" | "bodyBase64">): Uint8Array {
  if (res.bodyBase64 != null) return base64ToBytes(res.bodyBase64);
  return new TextEncoder().encode(res.body ?? "");
}

export function base64ToBytes(b64: string): Uint8Array {
  const native = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
  if (native) return native(b64);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const starts = (b: Uint8Array, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** Media type from the first bytes (magic numbers), for servers that send octet-stream or nothing. */
export function sniffMime(b: Uint8Array): string | undefined {
  if (starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts(b, ascii("GIF87a")) || starts(b, ascii("GIF89a"))) return "image/gif";
  if (starts(b, ascii("RIFF")) && starts(b, ascii("WEBP"), 8)) return "image/webp";
  if (starts(b, ascii("RIFF")) && starts(b, ascii("WAVE"), 8)) return "audio/wav";
  if (starts(b, ascii("BM"))) return "image/bmp";
  if (starts(b, ascii("%PDF-"))) return "application/pdf";
  if (starts(b, [0x1a, 0x45, 0xdf, 0xa3])) return "video/webm";
  if (starts(b, ascii("ftyp"), 4)) return "video/mp4";
  if (starts(b, ascii("OggS"))) return "audio/ogg";
  if (starts(b, ascii("ID3")) || starts(b, [0xff, 0xfb])) return "audio/mpeg";
  if (starts(b, ascii("fLaC"))) return "audio/flac";
  return undefined;
}

/** The type to preview with: the declared one, or the sniffed one when the server was vague. */
export function effectiveMime(declared: string, bytes: Uint8Array): string {
  if (declared && declared !== "application/octet-stream" && declared !== "binary/octet-stream") return declared;
  return sniffMime(bytes) ?? declared;
}

export function previewKind(mime: string): PreviewKind | undefined {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf") return "pdf";
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  return undefined;
}

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "application/pdf": "pdf",
  "video/webm": "webm",
  "video/mp4": "mp4",
  "audio/wav": "wav",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/flac": "flac",
  "application/json": "json",
  "application/xml": "xml",
  "text/xml": "xml",
  "text/html": "html",
  "text/plain": "txt",
  "text/csv": "csv",
  "application/zip": "zip",
};

/** A file name to suggest in the save dialog: Content-Disposition first, else the URL's last segment, else "response". */
export function suggestedFileName(res: Pick<HttpResponseWire, "headers" | "finalUrl">, mime: string): string {
  const cd = headerValue(res.headers, "content-disposition") ?? "";
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(cd);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch {
      /* fall through */
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/.exec(cd);
  if (plain) return plain[1].trim();
  const ext = EXT[mime];
  let last = "";
  try {
    last = decodeURIComponent(new URL(res.finalUrl).pathname.split("/").pop() ?? "");
  } catch {
    /* not a URL */
  }
  if (last && /\.[a-z0-9]{1,5}$/i.test(last)) return last;
  return `${last || "response"}${ext ? "." + ext : ""}`;
}

/** Classic 16-bytes-per-line hex dump with an ASCII gutter. */
export function hexDump(b: Uint8Array, max = 4096): string {
  const n = Math.min(b.length, max);
  const lines: string[] = [];
  for (let off = 0; off < n; off += 16) {
    const row = b.subarray(off, Math.min(off + 16, n));
    const hex = [...row].map((x) => x.toString(16).padStart(2, "0"));
    const left = hex.slice(0, 8).join(" ");
    const right = hex.slice(8).join(" ");
    const text = [...row].map((x) => (x >= 0x20 && x < 0x7f ? String.fromCharCode(x) : ".")).join("");
    lines.push(`${off.toString(16).padStart(8, "0")}  ${left.padEnd(23)}  ${right.padEnd(23)}  |${text}|`);
  }
  if (b.length > n) lines.push(`… ${b.length - n} more bytes (save the body to see all of it)`);
  return lines.join("\n");
}

/** Adds <base href> so relative links and images in an HTML preview resolve against the response URL. */
export function withBase(html: string, url: string): string {
  if (/<base\s/i.test(html)) return html;
  const tag = `<base href="${url.replace(/"/g, "&quot;")}">`;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + tag) : tag + html;
}
