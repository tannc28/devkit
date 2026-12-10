import { useEffect, useRef, type MutableRefObject } from "react";
import { EditorState, Compartment, type Extension } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, placeholder as cmPlaceholder, MatchDecorator, ViewPlugin, Decoration, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { syntaxHighlighting, HighlightStyle, bracketMatching, foldGutter, indentOnInput, foldKeymap } from "@codemirror/language";
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, completeFromList } from "@codemirror/autocomplete";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { tags as t } from "@lezer/highlight";
import { json } from "@codemirror/lang-json";
import { sql, PostgreSQL, MySQL, SQLite, MSSQL, SQLDialect, type SQLNamespace } from "@codemirror/lang-sql";
import { javascript } from "@codemirror/lang-javascript";
import { yaml } from "@codemirror/lang-yaml";
import { xml } from "@codemirror/lang-xml";
import { html } from "@codemirror/lang-html";
import { MergeView } from "@codemirror/merge";

export type CodeLang = "json" | "sql" | "javascript" | "graphql" | "yaml" | "xml" | "html" | "text";

export interface SqlOptions {
  dialect?: "postgres" | "mysql" | "sqlite" | "mssql" | "clickhouse";
  schema?: SQLNamespace;
  defaultSchema?: string;
  /** Function names offered by autocomplete (built-ins and the schema's routines). */
  functions?: string[];
}

/** Theme built only from CSS variables, so light/dark switch without rebuilding editors. */
const theme = EditorView.theme({
  "&": { color: "var(--text-primary)", backgroundColor: "transparent" },
  ".cm-content": { caretColor: "var(--accent)" },
  ".cm-cursor": { borderLeftColor: "var(--accent)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--accent-subtle) !important" },
  ".cm-gutters": { backgroundColor: "transparent", color: "var(--text-disabled)", border: "none" },
  ".cm-activeLine": { backgroundColor: "color-mix(in oklch, var(--bg-hover) 50%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--text-secondary)" },
  ".cm-tooltip": { backgroundColor: "var(--bg-raised)", border: "1px solid var(--border-default)", borderRadius: "6px", boxShadow: "var(--shadow-md)" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--accent-subtle)", color: "var(--text-primary)" },
  ".cm-panels": { backgroundColor: "var(--bg-raised)", color: "var(--text-primary)" },
  ".cm-searchMatch": { backgroundColor: "var(--warning-subtle)" },
  ".cm-matchingBracket": { backgroundColor: "var(--accent-subtle)", outline: "none" },
  ".cm-foldPlaceholder": { backgroundColor: "var(--bg-active)", border: "none", color: "var(--text-muted)" },
  ".cm-template-var": { color: "var(--accent-text)", backgroundColor: "var(--accent-subtle)", borderRadius: "3px" },
});

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier], color: "var(--syntax-keyword)" },
  { tag: [t.propertyName, t.attributeName], color: "var(--syntax-key)" },
  { tag: [t.string, t.special(t.string)], color: "var(--syntax-string)" },
  { tag: [t.number, t.integer, t.float], color: "var(--syntax-number)" },
  { tag: [t.bool, t.null, t.atom], color: "var(--syntax-null)" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--syntax-comment)", fontStyle: "italic" },
  { tag: [t.typeName, t.className, t.tagName], color: "var(--syntax-key)" },
  { tag: [t.function(t.variableName)], color: "var(--syntax-function)" },
]);

/** Highlights {{var}} template placeholders in any language. */
const templateVars = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    matcher = new MatchDecorator({ regexp: /\{\{\s*[\w.$-]+\s*\}\}/g, decoration: Decoration.mark({ class: "cm-template-var" }) });
    constructor(view: EditorView) {
      this.decorations = this.matcher.createDeco(view);
    }
    update(u: ViewUpdate) {
      this.decorations = this.matcher.updateDeco(u, this.decorations);
    }
  },
  { decorations: (v) => v.decorations },
);

/** ClickHouse: backtick or double-quote identifiers, backslash escapes in strings, its own clauses and types. */
const ClickHouse = SQLDialect.define({
  keywords:
    "select from where prewhere group by having order limit offset by with totals rollup cube join array left right inner outer full cross any all asof global semi anti on using as distinct union except intersect insert into values format settings create table view materialized database dictionary if not exists engine partition primary key sample ttl alter add drop modify column comment update delete optimize final deduplicate rename exchange truncate attach detach show describe desc explain use set system kill query mutation and or not in like ilike between is null case when then else end interval to over window qualify fill step",
  types:
    "uint8 uint16 uint32 uint64 uint128 uint256 int8 int16 int32 int64 int128 int256 float32 float64 decimal decimal32 decimal64 decimal128 decimal256 bool boolean string fixedstring uuid date date32 datetime datetime64 enum enum8 enum16 array tuple map nullable lowcardinality nested json ipv4 ipv6 nothing",
  builtin: "count sum avg min max uniq uniqexact any anylast argmin argmax groupArray toDate toDateTime now today",
  identifierQuotes: '`"',
  backslashEscapes: true,
  hashComments: true,
  caseInsensitiveIdentifiers: false,
});

const SQL_DIALECTS: Record<NonNullable<SqlOptions["dialect"]>, SQLDialect> = { postgres: PostgreSQL, mysql: MySQL, sqlite: SQLite, mssql: MSSQL, clickhouse: ClickHouse };

function langExt(lang: CodeLang, sqlOpts?: SqlOptions): Extension {
  switch (lang) {
    case "json":
      return json();
    case "sql": {
      const dialect = SQL_DIALECTS[sqlOpts?.dialect ?? "postgres"];
      const support = sql({ dialect, schema: sqlOpts?.schema, defaultSchema: sqlOpts?.defaultSchema, upperCaseKeywords: true });
      if (!sqlOpts?.functions?.length) return support;
      const fns = completeFromList([...new Set(sqlOpts.functions)].map((f) => ({ label: f, type: "function", apply: `${f}(`, boost: -1 })));
      return [support, support.language.data.of({ autocomplete: fns })];
    }
    case "javascript":
    case "graphql":
      return javascript();
    case "yaml":
      return yaml();
    case "xml":
      return xml();
    case "html":
      return html();
    default:
      return [];
  }
}

export interface CodeEditorProps {
  value: string;
  onChange?: (v: string) => void;
  language?: CodeLang;
  readOnly?: boolean;
  placeholder?: string;
  lineNumbers?: boolean;
  sql?: SqlOptions;
  /** Extra key bindings, e.g. Mod-Enter to run. */
  onRun?: (selectionOrAll: string) => void;
  /** Replaces `onRun` for Mod-Enter with the raw document and selection, so the caller can pick the statement under the cursor. */
  onRunAt?: (doc: string, from: number, to: number) => void;
  /** Mod-Shift-Enter. */
  onRunAll?: (doc: string) => void;
  /** Gives the caller the editor (cursor, selection) for toolbar actions. */
  viewRef?: MutableRefObject<EditorView | null>;
  flat?: boolean;
  minimal?: boolean;
  ariaLabel?: string;
}

export function CodeEditor({ value, onChange, language = "text", readOnly, placeholder, lineNumbers: showLines = true, sql: sqlOpts, onRun, onRunAt, onRunAll, viewRef, flat, minimal, ariaLabel }: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const langComp = useRef(new Compartment());
  const roComp = useRef(new Compartment());
  const cbs = useRef({ onChange, onRun, onRunAt, onRunAll });
  cbs.current = { onChange, onRun, onRunAt, onRunAll };

  useEffect(() => {
    const runKey = keymap.of([
      {
        key: "Mod-Shift-Enter",
        run: (v) => {
          cbs.current.onRunAll?.(v.state.doc.toString());
          return !!cbs.current.onRunAll;
        },
      },
      {
        key: "Mod-Enter",
        run: (v) => {
          if (cbs.current.onRunAt) {
            cbs.current.onRunAt(v.state.doc.toString(), v.state.selection.main.from, v.state.selection.main.to);
            return true;
          }
          const sel = v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to);
          cbs.current.onRun?.(sel.trim() ? sel : v.state.doc.toString());
          return !!cbs.current.onRun;
        },
      },
    ]);
    const exts: Extension[] = [
      runKey,
      history(),
      drawSelection(),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      autocompletion(),
      highlightSelectionMatches(),
      syntaxHighlighting(highlight),
      theme,
      templateVars,
      EditorView.lineWrapping,
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, indentWithTab]),
      langComp.current.of(langExt(language, sqlOpts)),
      roComp.current.of([EditorState.readOnly.of(!!readOnly), EditorView.editable.of(!readOnly)]),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) cbs.current.onChange?.(u.state.doc.toString());
      }),
      EditorView.contentAttributes.of({ "aria-label": ariaLabel ?? "Code editor" }),
    ];
    if (showLines && !minimal) exts.push(lineNumbers(), foldGutter(), highlightActiveLineGutter(), highlightActiveLine());
    if (placeholder) exts.push(cmPlaceholder(placeholder));
    view.current = new EditorView({ state: EditorState.create({ doc: value, extensions: exts }), parent: host.current! });
    if (viewRef) viewRef.current = view.current;
    return () => {
      view.current?.destroy();
      if (viewRef) viewRef.current = null;
    };
    // The editor is created once; later prop changes are applied through compartments below.
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const v = view.current;
    if (v && value !== v.state.doc.toString()) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
  }, [value]);

  useEffect(() => {
    view.current?.dispatch({ effects: langComp.current.reconfigure(langExt(language, sqlOpts)) });
  }, [language, sqlOpts]);

  useEffect(() => {
    view.current?.dispatch({ effects: roComp.current.reconfigure([EditorState.readOnly.of(!!readOnly), EditorView.editable.of(!readOnly)]) });
  }, [readOnly]);

  return <div ref={host} className="dk-code" data-flat={flat || undefined} />;
}

/** Side-by-side diff of two texts (read-only), powered by @codemirror/merge. */
export function DiffViewer({ original, modified, language = "text" }: { original: string; modified: string; language?: CodeLang }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const base: Extension[] = [lineNumbers(), syntaxHighlighting(highlight), theme, langExt(language), EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.lineWrapping];
    const mv = new MergeView({ a: { doc: original, extensions: base }, b: { doc: modified, extensions: base }, parent: host.current!, gutter: true, highlightChanges: true });
    return () => mv.destroy();
  }, [original, modified, language]);
  return <div ref={host} className="dk-code dk-diff" />;
}
