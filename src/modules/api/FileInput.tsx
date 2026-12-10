import { useEffect, useState } from "react";
import { FolderOpen } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { Badge, Button, IconButton, Input, toast } from "../../ds";
import { errorText, http, inTauri } from "../../lib/ipc";
import { fmtBytes } from "./format";

type Meta = { size: number; contentType: string } | "missing" | undefined;

/** Size and guessed type of the file at `path`; undefined while the path is empty or still has {{variables}}. */
function useFileMeta(path: string): Meta {
  const [meta, setMeta] = useState<Meta>();
  useEffect(() => {
    const p = path.trim();
    if (!p || p.includes("{{") || !inTauri) return setMeta(undefined);
    let live = true;
    const t = setTimeout(() => {
      http
        .fileMeta(p)
        .then((m) => live && setMeta(m))
        .catch(() => live && setMeta("missing"));
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [path]);
  return meta;
}

/**
 * A file path (typed, or picked with the native dialog) plus what the backend will find there at send time.
 * `cell` renders a bare input for a key/value grid row; `field` a standalone design-system input.
 */
export function FileInput({ value, onChange, ariaLabel, variant = "cell" }: { value: string; onChange: (path: string) => void; ariaLabel: string; variant?: "cell" | "field" }) {
  const meta = useFileMeta(value);
  const browse = async () => {
    try {
      const p = await openDialog({ multiple: false, directory: false });
      if (typeof p === "string") onChange(p);
    } catch (e) {
      toast.error("Cannot open the file picker", errorText(e));
    }
  };
  return (
    <span className="row" style={{ gap: 6, width: "100%", minWidth: 0 }} data-testid="file-input">
      {variant === "cell" ? (
        <input value={value} onChange={(e) => onChange(e.target.value)} placeholder="/path/to/file or {{variable}}" aria-label={ariaLabel} spellCheck={false} style={{ flex: 1, minWidth: 0 }} />
      ) : (
        <Input mono wrapperClassName="grow" value={value} onChange={(e) => onChange(e.target.value)} placeholder="/path/to/file or {{variable}}" aria-label={ariaLabel} spellCheck={false} />
      )}
      {meta && meta !== "missing" && (
        <span className="small muted mono" style={{ whiteSpace: "nowrap" }} title={meta.contentType} data-testid="file-size">
          {fmtBytes(meta.size)}
        </span>
      )}
      {meta === "missing" && <Badge tone="danger">not found</Badge>}
      {variant === "cell" ? (
        <IconButton label="Browse…" size="sm" onClick={browse}>
          <FolderOpen size={12} />
        </IconButton>
      ) : (
        <Button size="sm" variant="ghost" icon={<FolderOpen size={12} />} onClick={browse} style={{ flex: "none" }}>
          Browse…
        </Button>
      )}
    </span>
  );
}
