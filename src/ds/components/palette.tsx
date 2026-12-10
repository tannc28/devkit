import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { Command } from "cmdk";
import { Dialog as RDialog } from "radix-ui";
import { Kbd } from "./basic";

export interface PaletteCommand {
  id: string;
  title: string;
  group: string;
  icon?: ReactNode;
  shortcut?: string;
  keywords?: string[];
  run: () => void;
}

/* A global registry: modules register their commands while mounted. */
const registry = new Map<string, PaletteCommand[]>();
let snapshot: PaletteCommand[] = [];
const subs = new Set<() => void>();
function publish() {
  snapshot = [...registry.values()].flat();
  subs.forEach((s) => s());
}

export function registerCommands(owner: string, cmds: PaletteCommand[]) {
  registry.set(owner, cmds);
  publish();
  return () => {
    registry.delete(owner);
    publish();
  };
}

export function useRegisterCommands(owner: string, cmds: PaletteCommand[], deps: unknown[] = []) {
  useEffect(() => registerCommands(owner, cmds), deps); // eslint-disable-line react-hooks/exhaustive-deps
}

export function useCommands() {
  return useSyncExternalStore(
    (s) => {
      subs.add(s);
      return () => subs.delete(s);
    },
    () => snapshot,
  );
}

export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const cmds = useCommands();
  const groups = [...new Set(cmds.map((c) => c.group))];
  return (
    <RDialog.Root open={open} onOpenChange={onOpenChange}>
      <RDialog.Portal>
        <RDialog.Overlay className="dk-overlay" />
        <RDialog.Content className="dk-palette" aria-label="Command palette">
          <RDialog.Title className="sr-only">Command palette</RDialog.Title>
          <RDialog.Description className="sr-only">Search commands and jump anywhere</RDialog.Description>
          <Command loop>
            <Command.Input placeholder="Type a command or search…" autoFocus />
            <Command.List>
              <Command.Empty>No results</Command.Empty>
              {groups.map((g) => (
                <Command.Group key={g} heading={g}>
                  {cmds
                    .filter((c) => c.group === g)
                    .map((c) => (
                      <Command.Item
                        key={c.id}
                        value={`${c.group} ${c.title} ${(c.keywords ?? []).join(" ")}`}
                        onSelect={() => {
                          onOpenChange(false);
                          // Run after the dialog closes so focus lands in the target view.
                          setTimeout(c.run, 0);
                        }}
                      >
                        {c.icon}
                        <span className="grow">{c.title}</span>
                        {c.shortcut && <Kbd keys={c.shortcut} />}
                      </Command.Item>
                    ))}
                </Command.Group>
              ))}
            </Command.List>
          </Command>
          <div className="dk-palette-footer">
            <span className="row" style={{ gap: 4 }}>
              <Kbd keys="↑" />
              <Kbd keys="↓" /> navigate
            </span>
            <span className="row" style={{ gap: 4 }}>
              <Kbd keys="Enter" /> run
            </span>
            <span className="row" style={{ gap: 4 }}>
              <Kbd keys="Esc" /> close
            </span>
          </div>
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}
