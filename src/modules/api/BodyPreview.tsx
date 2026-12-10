import { looksScriptRendered } from "./preview-hints";
import { useEffect, useState, type ReactNode } from "react";
import { Callout } from "../../ds";
import { withBase, type PreviewKind } from "./binary";
import { fmtBytes } from "./format";

/** An object URL for `bytes`, revoked when the bytes change or the view unmounts. */
function useBlobUrl(bytes: Uint8Array | undefined, mime: string): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!bytes) return setUrl(undefined);
    const u = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime || "application/octet-stream" }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [bytes, mime]);
  return url;
}

const MEDIA_ERRORS: Record<number, string> = {
  1: "loading was aborted",
  2: "a network error interrupted loading",
  3: "the data could not be decoded",
  4: "this format is not supported here",
};

const fmtDuration = (s: number) => (Number.isFinite(s) ? (s < 60 ? `${s.toFixed(2)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`) : "live");

/**
 * Native preview of a response body: images, video and audio from a blob URL, PDF in the webview's
 * own viewer, HTML in a sandboxed iframe (no scripts, no same-origin access).
 */
export function BodyPreview({ kind, mime, bytes, html, baseUrl }: { kind: PreviewKind; mime: string; bytes?: Uint8Array; html?: string; baseUrl: string }) {
  const url = useBlobUrl(kind === "html" ? undefined : bytes, mime);
  const [info, setInfo] = useState<string>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    setInfo(undefined);
    setError(undefined);
  }, [url, html]);

  const facts = [mime || "unknown type", bytes ? fmtBytes(bytes.length) : html !== undefined ? fmtBytes(new TextEncoder().encode(html).length) : "", info].filter(Boolean).join(" · ");
  const mediaError = (e: { currentTarget: HTMLMediaElement }) => {
    const code = e.currentTarget.error?.code ?? 0;
    setError(`The ${kind} could not be played: ${MEDIA_ERRORS[code] ?? "unknown error"}. Playback uses the system media stack (GStreamer); a missing codec plugin is the usual cause. Save the body to open it in another player.`);
  };

  let view: ReactNode = null;
  if (kind === "image" && url)
    view = (
      <img
        src={url}
        alt="Response body"
        data-testid="preview-image"
        style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain", imageRendering: "auto" }}
        onLoad={(e) => setInfo(`${e.currentTarget.naturalWidth}×${e.currentTarget.naturalHeight} px`)}
        onError={() => setError("The image could not be decoded by the webview. Save the body to inspect it with another tool.")}
      />
    );
  else if (kind === "video" && url)
    view = (
      <video
        src={url}
        controls
        data-testid="preview-video"
        style={{ maxWidth: "100%", maxHeight: "100%" }}
        onLoadedMetadata={(e) => setInfo(`${e.currentTarget.videoWidth}×${e.currentTarget.videoHeight} px · ${fmtDuration(e.currentTarget.duration)}`)}
        onError={mediaError}
      />
    );
  else if (kind === "audio" && url)
    view = <audio src={url} controls data-testid="preview-audio" style={{ width: "min(480px, 100%)" }} onLoadedMetadata={(e) => setInfo(fmtDuration(e.currentTarget.duration))} onError={mediaError} />;
  else if (kind === "pdf" && url) view = <iframe src={url} title="PDF preview" data-testid="preview-pdf" style={{ border: 0, width: "100%", height: "100%", background: "white", colorScheme: "light" }} />;
  else if (kind === "html" && html !== undefined)
    view = <iframe sandbox="" srcDoc={withBase(html, baseUrl)} title="HTML preview" data-testid="preview-html" style={{ border: 0, width: "100%", height: "100%", background: "white", colorScheme: "light" }} />;

  const fill = kind === "pdf" || kind === "html";
  return (
    <div className="col fill" style={{ gap: 0, height: "100%" }} data-testid="body-preview" data-kind={kind}>
      {error && (
        <div style={{ padding: 10 }}>
          <Callout tone="warning">{error}</Callout>
        </div>
      )}
      {kind === "html" && html !== undefined && looksScriptRendered(html) && (
        <div style={{ padding: 10 }}>
          <Callout tone="info">
            This page builds its content with JavaScript (a single-page app), so the preview is empty: scripts are blocked here for safety. Use <b>Pretty</b> or <b>Raw</b> to read the HTML. An API endpoint usually returns JSON instead: check the URL and environment.
          </Callout>
        </div>
      )}
      <div className="grow" style={{ minHeight: 0, display: "flex", alignItems: "center", justifyContent: "center", padding: fill ? 0 : 12, background: "var(--bg-sunken)", overflow: "auto" }}>
        {view}
      </div>
      <div className="row small muted mono" style={{ padding: "5px 12px", borderTop: "1px solid var(--border-subtle)" }} data-testid="preview-facts">
        {facts}
      </div>
    </div>
  );
}
