/**
 * Template variables: {{name}} from the environment, plus built-ins
 * {{uuid}}, {{now}} (ISO-8601), {{timestamp}} (Unix seconds), {{timestampMs}}, {{randomInt}}.
 * Variables may reference other variables; resolution stops after 8 levels to break cycles.
 */
export type Vars = Record<string, string>;

const BUILTINS: Record<string, () => string> = {
  uuid: () => crypto.randomUUID(),
  now: () => new Date().toISOString(),
  timestamp: () => String(Math.floor(Date.now() / 1000)),
  timestampMs: () => String(Date.now()),
  randomInt: () => String(Math.floor(Math.random() * 1_000_000)),
};

export const BUILTIN_NAMES = Object.keys(BUILTINS);
const RE = /\{\{\s*([\w.$-]+)\s*\}\}/g;

export interface Rendered {
  text: string;
  missing: string[];
}

export function render(input: string, vars: Vars): Rendered {
  const missing = new Set<string>();
  let text = input;
  for (let depth = 0; depth < 8; depth++) {
    let changed = false;
    text = text.replace(RE, (whole, name: string) => {
      if (Object.prototype.hasOwnProperty.call(vars, name)) {
        changed = true;
        return vars[name];
      }
      if (BUILTINS[name]) {
        changed = true;
        return BUILTINS[name]();
      }
      missing.add(name);
      return whole;
    });
    if (!changed) break;
  }
  return { text, missing: [...missing] };
}

export function variablesIn(input: string): string[] {
  return [...new Set([...input.matchAll(RE)].map((m) => m[1]))];
}
