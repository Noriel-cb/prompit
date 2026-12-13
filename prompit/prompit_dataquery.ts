// prompit_dataquery.ts
// The media plan's Wave 3 (3E): the DATA QUERY child. It reads ONE staged copy of a .csv, .tsv, .jsonl or .ndjson file
// and answers one question about it: its shape (columns, kinds, counts, the first rows), or the rows that match up to
// three conditions, counted, summed, averaged, grouped and sorted. It prints one JSON line and nothing else.
//
// It is never imported by the server; prompit_inspect.ts starts it as its own process, with only what one query needs:
//
//   deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1 --v8-flags=--max-old-space-size=512
//            --allow-read=<the job's folder> prompit_dataquery.ts <the staged copy> <the ask, a JSON file beside it>
//
// The ask is {"kind": "csv" | "tsv" | "jsonl", "query": {...}}, written by the parent into the job's folder: a JSON text on
// a command line would be quoted another way on Windows.
//
// No write, net, run, env, ffi or sys access, and it imports nothing. The file is hostile input: every row is read one
// at a time, never held whole; every count, column, group, cell and answer has a cap below; a file that is not text, a
// row past the caps and a query that names a column the file does not have are said, never guessed around.

/** The caps. A test holds the parent's copies (prompit_inspect.ts) equal to these. */
export const DQ_MAX_BYTES = 64 * 1024 * 1024;
export const DQ_MAX_ROWS = 2_000_000;
export const DQ_MAX_COLUMNS = 200;
export const DQ_MAX_GROUPS = 10_000;
export const DQ_MAX_SHOWN_ROWS = 50;
export const DQ_MAX_SHOWN_GROUPS = 50;
export const DQ_MAX_CELL = 80;
export const DQ_MAX_DISTINCT = 1_000;
export const DQ_MAX_WHERE = 3;
export const DQ_MAX_AGGS = 4;
export const DQ_SCHEMA_ROWS = 5;
/** One field of a CSV row at most (a quote that never closes would otherwise swallow the file). */
export const DQ_MAX_FIELD = 1024 * 1024;

export type DqOp = "=" | "!=" | ">" | ">=" | "<" | "<=" | "~";
export interface DqQuery {
  where?: { col: string; op: DqOp; value: string }[];
  group?: string;
  aggs?: { fn: "sum" | "avg" | "min" | "max"; col: string }[];
  columns?: string[];
  rows?: number;
  sort?: { col: string; desc: boolean };
}

const NUM_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
/** A cell as a number, or null when it is not one (an empty cell is not zero). */
export function dqNumber(v: string): number | null {
  const t = v.trim();
  if (!t || t.length > 40 || !NUM_RE.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

const cut = (s: string, n = DQ_MAX_CELL) => {
  const t = s.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ");
  return t.length > n ? t.slice(0, n).replace(/[\uD800-\uDBFF]$/, "") + "…" : t;
};

/** The rows of a CSV (or a TSV, with a tab) one at a time: RFC 4180 quotes, "" inside them, CRLF or LF, a BOM taken off.
 *  A field over DQ_MAX_FIELD throws (a quote that never closes). */
export function* dqDelimitedRows(text: string, sep: "," | "\t"): Generator<string[]> {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = text.length;
  while (i < n) {
    const row: string[] = [];
    for (;;) {
      let field = "";
      if (text[i] === "\"") {
        i++;
        let start = i;
        for (;;) {
          const q = text.indexOf("\"", i);
          if (q < 0) throw new Error(`a quoted field never closes (from character ${start})`);
          if (q - start + field.length > DQ_MAX_FIELD) throw new Error(`a field is over ${DQ_MAX_FIELD} characters`);
          if (text[q + 1] === "\"") { field += text.slice(start, q + 1); i = q + 2; start = i; continue; }
          field += text.slice(start, q);
          i = q + 1;
          break;
        }
        // Anything between the closing quote and the separator is kept, as spreadsheets do (bounded by DQ_MAX_FIELD).
        while (i < n && text[i] !== sep && text[i] !== "\n" && text[i] !== "\r") {
          if (field.length >= DQ_MAX_FIELD) throw new Error(`a field is over ${DQ_MAX_FIELD} characters`);
          field += text[i]; i++;
        }
      } else {
        const start = i;
        while (i < n && text[i] !== sep && text[i] !== "\n" && text[i] !== "\r") i++;
        if (i - start > DQ_MAX_FIELD) throw new Error(`a field is over ${DQ_MAX_FIELD} characters`);
        field = text.slice(start, i);
      }
      row.push(field);
      if (i < n && text[i] === sep) { i++; continue; }
      if (text[i] === "\r") i++;
      if (text[i] === "\n") i++;
      break;
    }
    // A blank line is no row.
    if (row.length === 1 && row[0] === "") continue;
    yield row;
  }
}

/** A JSON value as a cell's text: an object or a list as its JSON, null as empty. */
const cellOf = (v: unknown): string => v === null || v === undefined ? "" : typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v) ?? "";

export interface DqTable { columns: string[]; rows: Generator<string[]>; bad: { count: number; lines: number[] } }

/** The table a file holds: its header row and its other rows (CSV, TSV), or its objects' keys, in first-seen order from
 *  the first 1,000 objects, and one row per line (JSONL; a line that is not an object is counted and named). */
export function dqTable(text: string, kind: "csv" | "tsv" | "jsonl"): DqTable {
  const bad = { count: 0, lines: [] as number[] };
  if (kind !== "jsonl") {
    const it = dqDelimitedRows(text, kind === "tsv" ? "\t" : ",");
    const head = it.next();
    if (head.done) return { columns: [], rows: (function* () {})(), bad };
    const columns = head.value.map((c, k) => c.trim() || `column ${k + 1}`);
    if (columns.length > DQ_MAX_COLUMNS) throw new Error(`${columns.length} columns; a query reads at most ${DQ_MAX_COLUMNS}`);
    return { columns, rows: it, bad };
  }
  const lines = text.split(/\r?\n/);
  const columns: string[] = [];
  const seen = new Set<string>();
  let looked = 0;
  for (const line of lines) {
    if (looked >= 1000) break;
    const t = line.trim();
    if (!t) continue;
    looked++;
    let o: unknown;
    try { o = JSON.parse(t); } catch { continue; }
    if (!o || typeof o !== "object" || Array.isArray(o)) continue;
    for (const k of Object.keys(o)) {
      if (seen.has(k)) continue;
      if (columns.length >= DQ_MAX_COLUMNS) throw new Error(`over ${DQ_MAX_COLUMNS} keys; a query reads at most ${DQ_MAX_COLUMNS}`);
      seen.add(k); columns.push(k);
    }
  }
  const rows = (function* () {
    for (let li = 0; li < lines.length; li++) {
      const t = lines[li].trim();
      if (!t) continue;
      let o: unknown;
      try { o = JSON.parse(t); } catch { o = null; }
      if (!o || typeof o !== "object" || Array.isArray(o)) { bad.count++; if (bad.lines.length < 3) bad.lines.push(li + 1); continue; }
      const r = o as Record<string, unknown>;
      yield columns.map((c) => Object.hasOwn(r, c) ? cellOf(r[c]) : "");
    }
  })();
  return { columns, rows, bad };
}

/** Does one cell meet one condition? A comparison of two numbers is numeric; otherwise text, case-insensitive for = and
 *  != and ~ (contains), and by code points for the order operators. */
export function dqMatch(cell: string, op: DqOp, value: string): boolean {
  if (op === "~") return cell.toLowerCase().includes(value.toLowerCase());
  const a = dqNumber(cell), b = dqNumber(value);
  if (a !== null && b !== null) {
    switch (op) { case "=": return a === b; case "!=": return a !== b; case ">": return a > b; case ">=": return a >= b; case "<": return a < b; default: return a <= b; }
  }
  const x = cell.trim().toLowerCase(), y = value.trim().toLowerCase();
  switch (op) { case "=": return x === y; case "!=": return x !== y; case ">": return x > y; case ">=": return x >= y; case "<": return x < y; default: return x <= y; }
}

type Agg = { n: number; sum: number; min: number | null; max: number | null };
const newAgg = (): Agg => ({ n: 0, sum: 0, min: null, max: null });
const feed = (a: Agg, v: string) => {
  const x = dqNumber(v);
  if (x === null) return;
  a.n++; a.sum += x;
  a.min = a.min === null || x < a.min ? x : a.min;
  a.max = a.max === null || x > a.max ? x : a.max;
};
/** Twelve significant digits: enough to read, and no float noise (0.1 + 0.2 reads 0.3). */
const round = (x: number) => Number.isInteger(x) || !Number.isFinite(x) ? x : Number(x.toPrecision(12));
const aggValue = (a: Agg, fn: "sum" | "avg" | "min" | "max"): number | null =>
  !a.n ? null : fn === "sum" ? round(a.sum) : fn === "avg" ? round(a.sum / a.n) : fn === "min" ? a.min : a.max;

/** The answer to one query, a plain object the parent checks and words. */
export function dqRun(text: string, kind: "csv" | "tsv" | "jsonl", q: DqQuery): Record<string, unknown> {
  const t = dqTable(text, kind);
  const { columns } = t;
  const idx = (c: string): number => {
    const k = columns.indexOf(c);
    if (k >= 0) return k;
    const lower = columns.findIndex((x) => x.toLowerCase() === c.toLowerCase());
    if (lower >= 0) return lower;
    throw new Error(`no column "${cut(c, 60)}"; the columns are ${columns.slice(0, 30).map((x) => `"${cut(x, 40)}"`).join(", ")}${columns.length > 30 ? " …" : ""}`);
  };
  const isQuery = !!(q.where?.length || q.group || q.aggs?.length || q.columns?.length || q.sort || q.rows !== undefined);
  let total = 0, ragged = 0;
  const width = columns.length;
  const fit = (r: string[]) => { if (r.length !== width) ragged++; return r.length === width ? r : r.length > width ? r.slice(0, width) : [...r, ...Array(width - r.length).fill("")]; };
  if (!isQuery) {
    // The shape: each column's kind, filled and distinct counts, a number column's range and mean, and the first rows.
    const stats = columns.map(() => ({ filled: 0, nums: newAgg(), distinct: new Set<string>(), over: false }));
    const first: string[][] = [];
    for (const raw of t.rows) {
      if (++total > DQ_MAX_ROWS) throw new Error(`over ${DQ_MAX_ROWS.toLocaleString("en-US")} rows`);
      const r = fit(raw);
      if (first.length < DQ_SCHEMA_ROWS) first.push(r.map((c) => cut(c)));
      r.forEach((c, k) => {
        const s = stats[k];
        if (c.trim() === "") return;
        s.filled++;
        feed(s.nums, c);
        if (!s.over) { s.distinct.add(c.length > 200 ? c.slice(0, 200) : c); if (s.distinct.size > DQ_MAX_DISTINCT) { s.over = true; s.distinct.clear(); } }
      });
    }
    return {
      ok: true, op: "schema", rows: total, ragged, bad: t.bad.count, badLines: t.bad.lines,
      columns: columns.map((c, k) => {
        const s = stats[k];
        const kind = !s.filled ? "empty" : s.nums.n === s.filled ? "number" : s.nums.n ? "mixed" : "text";
        return {
          name: cut(c, 60), kind, filled: s.filled, distinct: s.over ? `${DQ_MAX_DISTINCT}+` : s.distinct.size,
          ...(s.nums.n ? { min: s.nums.min, max: s.nums.max, mean: round(s.nums.sum / s.nums.n) } : {}),
        };
      }),
      first,
    };
  }
  const where = (q.where ?? []).map((w) => ({ k: idx(w.col), op: w.op, value: w.value }));
  const aggs = (q.aggs ?? []).map((a) => ({ fn: a.fn, k: idx(a.col), col: columns[idx(a.col)] }));
  const g = q.group !== undefined ? idx(q.group) : -1;
  const show = (q.columns?.length ? q.columns : columns).map(idx);
  const want = Math.min(Math.max(0, q.rows ?? 10), DQ_MAX_SHOWN_ROWS);
  const s = q.sort ? { k: idx(q.sort.col), desc: q.sort.desc } : null;
  let matched = 0;
  const all = aggs.map(newAgg);
  const groups = new Map<string, { n: number; aggs: Agg[] }>();
  // The rows kept to show: the first `want`, or with a sort the best `want` so far (a bounded insertion, never all rows).
  const kept: string[][] = [];
  // Numbers before text and text before empty cells, whichever way the sort runs; the order is within each.
  const rank = (v: string) => v.trim() === "" ? 2 : dqNumber(v) !== null ? 0 : 1;
  const before = (a: string[], b: string[]): boolean => {
    const x = a[s!.k], y = b[s!.k], rx = rank(x), ry = rank(y);
    if (rx !== ry) return rx < ry;
    const c = rx === 0 ? dqNumber(x)! - dqNumber(y)! : x < y ? -1 : x > y ? 1 : 0;
    return s!.desc ? c > 0 : c < 0;
  };
  for (const raw of t.rows) {
    if (++total > DQ_MAX_ROWS) throw new Error(`over ${DQ_MAX_ROWS.toLocaleString("en-US")} rows`);
    const r = fit(raw);
    if (!where.every((w) => dqMatch(r[w.k], w.op, w.value))) continue;
    matched++;
    aggs.forEach((a, j) => feed(all[j], r[a.k]));
    if (g >= 0) {
      const key = cut(r[g].trim(), 200);
      let e = groups.get(key);
      if (!e) {
        if (groups.size >= DQ_MAX_GROUPS) throw new Error(`over ${DQ_MAX_GROUPS.toLocaleString("en-US")} groups in "${cut(columns[g], 60)}"`);
        e = { n: 0, aggs: aggs.map(newAgg) };
        groups.set(key, e);
      }
      e.n++;
      aggs.forEach((a, j) => feed(e!.aggs[j], r[a.k]));
      continue;
    }
    if (!want) continue;
    if (!s) { if (kept.length < want) kept.push(r); continue; }
    let at = kept.length;
    while (at > 0 && before(r, kept[at - 1])) at--;
    if (at < want) { kept.splice(at, 0, r); if (kept.length > want) kept.pop(); }
  }
  const aggOut = (list: Agg[]) => aggs.map((a, j) => ({ fn: a.fn, col: cut(a.col, 60), value: aggValue(list[j], a.fn) }));
  const base = { ok: true, op: "query", rows: total, matched, ragged, bad: t.bad.count, badLines: t.bad.lines, aggs: aggOut(all) };
  if (g >= 0) {
    // Groups by their count, most first, or by the sort's aggregate or column when it names one.
    const list = [...groups.entries()].map(([key, e]) => ({ key, n: e.n, aggs: e.aggs }));
    const sj = s ? aggs.findIndex((a) => a.k === s.k) : -1;
    list.sort((a, b) => {
      if (s && s.k === g) { const c = a.key < b.key ? -1 : a.key > b.key ? 1 : 0; return s.desc ? -c : c; }
      if (sj >= 0) { const x = aggValue(a.aggs[sj], aggs[sj].fn) ?? -Infinity, y = aggValue(b.aggs[sj], aggs[sj].fn) ?? -Infinity; return s!.desc ? y - x : x - y; }
      return b.n - a.n || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    });
    return {
      ...base, group: cut(columns[g], 60), groups: groups.size,
      shown: list.slice(0, DQ_MAX_SHOWN_GROUPS).map((e) => ({ key: cut(e.key), n: e.n, aggs: aggOut(e.aggs) })),
    };
  }
  return { ...base, columns: show.map((k) => cut(columns[k], 60)), shown: kept.map((r) => show.map((k) => cut(r[k]))) };
}

/** The query as it arrives (argv), checked: anything else is refused, not repaired. The parent judged it already; this is
 *  the child's own wall. */
export function dqQueryOf(raw: unknown): DqQuery {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the query is not an object");
  const o = raw as Record<string, unknown>;
  const str = (v: unknown, what: string, max = 200): string => {
    if (typeof v !== "string" || !v || v.length > max) throw new Error(`${what} is not a short text`);
    return v;
  };
  const q: DqQuery = {};
  if (o.where !== undefined) {
    if (!Array.isArray(o.where) || o.where.length > DQ_MAX_WHERE) throw new Error(`at most ${DQ_MAX_WHERE} conditions`);
    q.where = o.where.map((w) => {
      const x = (w ?? {}) as Record<string, unknown>;
      if (!["=", "!=", ">", ">=", "<", "<=", "~"].includes(x.op as string)) throw new Error("a condition's operator is not one a query takes");
      if (typeof x.value !== "string" || x.value.length > 200) throw new Error("a condition's value is not a short text");
      return { col: str(x.col, "a condition's column"), op: x.op as DqOp, value: x.value };
    });
  }
  if (o.group !== undefined) q.group = str(o.group, "the group column");
  if (o.aggs !== undefined) {
    if (!Array.isArray(o.aggs) || o.aggs.length > DQ_MAX_AGGS) throw new Error(`at most ${DQ_MAX_AGGS} sums, averages, minimums and maximums`);
    q.aggs = o.aggs.map((a) => {
      const x = (a ?? {}) as Record<string, unknown>;
      if (!["sum", "avg", "min", "max"].includes(x.fn as string)) throw new Error("an aggregate is not sum, avg, min or max");
      return { fn: x.fn as "sum" | "avg" | "min" | "max", col: str(x.col, "an aggregate's column") };
    });
  }
  if (o.columns !== undefined) {
    if (!Array.isArray(o.columns) || !o.columns.length || o.columns.length > 20) throw new Error("columns lists 1 to 20 columns");
    q.columns = o.columns.map((c) => str(c, "a column"));
  }
  if (o.rows !== undefined) {
    if (!Number.isSafeInteger(o.rows) || (o.rows as number) < 0 || (o.rows as number) > DQ_MAX_SHOWN_ROWS) throw new Error(`rows is 0 to ${DQ_MAX_SHOWN_ROWS}`);
    q.rows = o.rows as number;
  }
  if (o.sort !== undefined) {
    const x = (o.sort ?? {}) as Record<string, unknown>;
    if (typeof x.desc !== "boolean") throw new Error("the sort's order is not given");
    q.sort = { col: str(x.col, "the sort column"), desc: x.desc };
  }
  for (const k of Object.keys(o)) if (!["where", "group", "aggs", "columns", "rows", "sort"].includes(k)) throw new Error(`the query holds "${cut(k, 30)}"`);
  return q;
}

/** Read the staged copy, strict UTF-8, under the byte cap, and answer. */
export function dqMain(file: string, askFile: string): Record<string, unknown> {
  let ask: { kind?: unknown; query?: unknown };
  try { ask = JSON.parse(Deno.readTextFileSync(askFile)); } catch { return { ok: false, error: "the ask could not be read" }; }
  const kind = ask?.kind;
  if (kind !== "csv" && kind !== "tsv" && kind !== "jsonl") return { ok: false, error: "not a kind of file a query reads" };
  let q: DqQuery;
  try { q = dqQueryOf(ask.query); } catch (e) { return { ok: false, error: (e as Error).message }; }
  let bytes: Uint8Array;
  try { bytes = Deno.readFileSync(file); } catch (e) { return { ok: false, error: `the copy could not be read (${(e as Error).name})` }; }
  if (bytes.length > DQ_MAX_BYTES) return { ok: false, error: `the file is over ${DQ_MAX_BYTES / 1048576} MB` };
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return { ok: false, error: "the file is not UTF-8 text" }; }
  if (text.includes("\u0000")) return { ok: false, error: "the file holds NUL bytes, so it is not text" };
  try { return dqRun(text, kind, q); } catch (e) { return { ok: false, error: (e as Error).message }; }
}

if (import.meta.main) {
  const [file, askFile] = Deno.args;
  let out: Record<string, unknown>;
  try { out = dqMain(file ?? "", askFile ?? ""); } catch (e) { out = { ok: false, error: `the query failed (${(e as Error).name})` }; }
  console.log(JSON.stringify(out));
}
