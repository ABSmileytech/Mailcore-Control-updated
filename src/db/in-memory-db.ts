import { getTableColumns, getTableName, is, SQL, type Column, type Table } from 'drizzle-orm';
import { getTableConfig, type PgColumn, type PgTable } from 'drizzle-orm/pg-core';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

type Row = Record<string, unknown>;
type JoinedRow = Map<string, Row>;

interface ColumnMeta {
  jsKey: string;
  sqlName: string;
  column: PgColumn;
}

interface TableMeta {
  name: string;
  columns: ColumnMeta[];
  jsKeyBySqlName: Map<string, string>;
  serialKeys: string[];
  uniqueKeys: string[];
  compositePks: string[][];
}

function getTableMeta(table: Table): TableMeta {
  const name = getTableName(table);
  const colsMap = getTableColumns(table) as Record<string, PgColumn>;
  const cfg = getTableConfig(table as PgTable);

  const columns: ColumnMeta[] = [];
  const jsKeyBySqlName = new Map<string, string>();
  const serialKeys: string[] = [];
  const uniqueKeys: string[] = [];

  for (const [jsKey, col] of Object.entries(colsMap)) {
    columns.push({ jsKey, sqlName: col.name, column: col });
    jsKeyBySqlName.set(col.name, jsKey);
    if (col.columnType === 'PgSerial' || col.columnType === 'PgBigSerial53' || col.columnType === 'PgBigSerial64') {
      serialKeys.push(jsKey);
    }
    if (col.primary || col.isUnique) {
      uniqueKeys.push(jsKey);
    }
  }

  const compositePks = cfg.primaryKeys.map((pk) =>
    pk.columns.map((c) => jsKeyBySqlName.get(c.name) || c.name),
  );

  return { name, columns, jsKeyBySqlName, serialKeys, uniqueKeys, compositePks };
}

function cloneValue<T>(v: T): T {
  if (v instanceof Date) return new Date(v.getTime()) as unknown as T;
  if (Array.isArray(v)) return v.map(cloneValue) as unknown as T;
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = cloneValue(val);
    }
    return out as T;
  }
  return v;
}

function normalizeComparable(v: unknown): unknown {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v)) {
    const ms = Date.parse(v);
    if (!Number.isNaN(ms)) return ms;
  }
  return v;
}

function isColumnObj(x: unknown): x is Column {
  return Boolean(x && typeof x === 'object' && 'name' in x && 'table' in x && 'columnType' in x);
}

function isStringChunk(x: unknown): x is { value: string[] } {
  return Boolean(x && typeof x === 'object' && 'value' in x && Array.isArray((x as { value: unknown }).value));
}

function isParamChunk(x: unknown): x is { value: unknown; encoder?: unknown } {
  return Boolean(x && typeof x === 'object' && 'value' in x && !Array.isArray((x as { value: unknown }).value));
}

function isSqlObj(x: unknown): x is SQL {
  return is(x, SQL) || Boolean(x && typeof x === 'object' && 'queryChunks' in x && Array.isArray((x as { queryChunks: unknown }).queryChunks));
}

function resolveColumnValue(col: Column, ctx: JoinedRow, metas: Map<string, TableMeta>): unknown {
  const table = col.table as Table;
  const tableName = getTableName(table);
  const row = ctx.get(tableName);
  if (!row) return undefined;
  const meta = metas.get(tableName);
  const jsKey = meta?.jsKeyBySqlName.get(col.name) || col.name;
  return row[jsKey];
}

function sqlToText(expr: SQL): string {
  let out = '';
  for (const chunk of expr.queryChunks) {
    if (isStringChunk(chunk)) out += chunk.value.join('');
    else if (isSqlObj(chunk)) out += sqlToText(chunk);
    else if (isColumnObj(chunk)) out += chunk.name;
  }
  return out.trim().toLowerCase();
}

function isCountSql(expr: unknown): boolean {
  if (!isSqlObj(expr)) return false;
  const text = sqlToText(expr);
  return /^count\s*\(\s*(\*|1|[a-z0-9_."]+)\s*\)(::int|::integer|::bigint)?$/.test(text);
}

function isDescSql(expr: unknown): { isDesc: boolean; column?: Column } {
  if (isColumnObj(expr)) return { isDesc: false, column: expr };
  if (!isSqlObj(expr)) return { isDesc: false };
  let col: Column | undefined;
  let isDesc = false;
  for (const chunk of expr.queryChunks) {
    if (isColumnObj(chunk)) col = chunk;
    if (isStringChunk(chunk) && chunk.value.join('').toLowerCase().includes('desc')) {
      isDesc = true;
    }
  }
  return { isDesc, column: col };
}

function evalPredicate(expr: unknown, ctx: JoinedRow, metas: Map<string, TableMeta>): boolean {
  if (!expr) return true;
  if (!isSqlObj(expr)) return Boolean(expr);

  const chunks = expr.queryChunks.filter((c) => {
    if (isStringChunk(c) && c.value.every((s) => s === '')) return false;
    return true;
  });

  if (chunks.length === 0) return true;

  // Unwrap single parenthesized SQL expression: ["(" , inner, ")"]
  if (
    chunks.length === 3 &&
    isStringChunk(chunks[0]) &&
    chunks[0].value.join('').trim() === '(' &&
    isStringChunk(chunks[2]) &&
    chunks[2].value.join('').trim() === ')'
  ) {
    return evalPredicate(chunks[1], ctx, metas);
  }

  // Handle nested SQL joined by " and " / " or "
  const hasAndOr = chunks.some(
    (c) => isStringChunk(c) && /^\s*(and|or)\s*$/i.test(c.value.join('')),
  );
  if (hasAndOr) {
    // Evaluate "and" tighter than "or"
    const orGroups: unknown[][] = [[]];
    for (const c of chunks) {
      if (isStringChunk(c)) {
        const op = c.value.join('').trim().toLowerCase();
        if (op === 'or') {
          orGroups.push([]);
          continue;
        }
        if (op === 'and') {
          continue;
        }
      }
      orGroups[orGroups.length - 1].push(c);
    }
    return orGroups.some((group) => group.every((part) => evalPredicate(part, ctx, metas)));
  }

  // Unwrap single nested SQL
  if (chunks.length === 1 && isSqlObj(chunks[0])) {
    return evalPredicate(chunks[0], ctx, metas);
  }

  // Binary null checks: col is null / col is not null
  if (chunks.length === 2 && isColumnObj(chunks[0]) && isStringChunk(chunks[1])) {
    const val = resolveColumnValue(chunks[0], ctx, metas);
    const op = chunks[1].value.join('').trim().toLowerCase();
    if (op === 'is null') return val === null || val === undefined;
    if (op === 'is not null') return val !== null && val !== undefined;
  }

  // Binary comparison: col <op> (param | col)
  if (chunks.length === 3 && isColumnObj(chunks[0]) && isStringChunk(chunks[1])) {
    const leftRaw = resolveColumnValue(chunks[0], ctx, metas);
    const op = chunks[1].value.join('').trim().toLowerCase();
    const rightNode = chunks[2];
    const rightRaw = isColumnObj(rightNode)
      ? resolveColumnValue(rightNode, ctx, metas)
      : isParamChunk(rightNode)
        ? rightNode.value
        : rightNode;

    if (op === '=') {
      if (leftRaw === null || leftRaw === undefined || rightRaw === null || rightRaw === undefined) {
        return leftRaw === rightRaw;
      }
      return normalizeComparable(leftRaw) === normalizeComparable(rightRaw);
    }
    if (op === '!=' || op === '<>') {
      return normalizeComparable(leftRaw) !== normalizeComparable(rightRaw);
    }
    const left = normalizeComparable(leftRaw);
    const right = normalizeComparable(rightRaw);
    if (left === null || left === undefined || right === null || right === undefined) return false;
    if (op === '>') return (left as number | string) > (right as number | string);
    if (op === '>=') return (left as number | string) >= (right as number | string);
    if (op === '<') return (left as number | string) < (right as number | string);
    if (op === '<=') return (left as number | string) <= (right as number | string);
  }

  // Fallback for unknown SQL predicate
  return true;
}

function projectRow(
  projection: Record<string, unknown> | undefined,
  ctx: JoinedRow,
  primaryTable: string,
  metas: Map<string, TableMeta>,
  groupRows?: JoinedRow[],
): Row {
  if (!projection) {
    return cloneValue(ctx.get(primaryTable) || {});
  }
  const out: Row = {};
  for (const [key, expr] of Object.entries(projection)) {
    if (isColumnObj(expr)) {
      out[key] = cloneValue(resolveColumnValue(expr, ctx, metas));
    } else if (isCountSql(expr)) {
      out[key] = groupRows ? groupRows.length : 1;
    } else if (isSqlObj(expr)) {
      out[key] = null;
    } else {
      out[key] = cloneValue(expr);
    }
  }
  return out;
}

function applyDefaults(row: Row, meta: TableMeta, counters: Map<string, number>): Row {
  const result: Row = {};
  for (const colMeta of meta.columns) {
    const { jsKey, column } = colMeta;
    const provided = row[jsKey];
    if (provided !== undefined) {
      result[jsKey] = cloneValue(provided);
    } else if (meta.serialKeys.includes(jsKey)) {
      const next = (counters.get(meta.name) ?? 0) + 1;
      counters.set(meta.name, next);
      result[jsKey] = next;
    } else if (column.defaultFn) {
      result[jsKey] = cloneValue(column.defaultFn());
    } else if (column.default !== undefined) {
      if (isSqlObj(column.default)) {
        const text = sqlToText(column.default);
        result[jsKey] = text.includes('now') ? new Date() : null;
      } else {
        result[jsKey] = cloneValue(column.default);
      }
    } else {
      result[jsKey] = null;
    }
  }
  return result;
}

function findConflictIndex(
  rows: Row[],
  candidate: Row,
  meta: TableMeta,
  target?: Column | Column[],
): number {
  const targetKeys: string[] = [];
  if (target) {
    const list = Array.isArray(target) ? target : [target];
    for (const c of list) {
      targetKeys.push(meta.jsKeyBySqlName.get(c.name) || c.name);
    }
    return rows.findIndex((r) =>
      targetKeys.every((k) => r[k] !== null && r[k] !== undefined && normalizeComparable(r[k]) === normalizeComparable(candidate[k])),
    );
  }

  for (const k of meta.uniqueKeys) {
    const val = candidate[k];
    if (val === null || val === undefined) continue;
    const idx = rows.findIndex((r) => normalizeComparable(r[k]) === normalizeComparable(val));
    if (idx !== -1) return idx;
  }

  for (const pk of meta.compositePks) {
    const idx = rows.findIndex((r) =>
      pk.every((k) => r[k] !== null && r[k] !== undefined && normalizeComparable(r[k]) === normalizeComparable(candidate[k])),
    );
    if (idx !== -1) return idx;
  }

  return -1;
}

export function createInMemoryDb<TSchema extends Record<string, unknown>>(
  schema: TSchema,
): NodePgDatabase<TSchema> {
  const store = new Map<string, Row[]>();
  const counters = new Map<string, number>();
  const metas = new Map<string, TableMeta>();

  for (const val of Object.values(schema)) {
    if (val && typeof val === 'object') {
      try {
        const meta = getTableMeta(val as Table);
        if (meta.name && meta.columns.length > 0) {
          metas.set(meta.name, meta);
          store.set(meta.name, []);
          counters.set(meta.name, 0);
        }
      } catch {
        // non-table export (interfaces, types, etc.)
      }
    }
  }

  function ensureMeta(table: Table): TableMeta {
    const name = getTableName(table);
    let meta = metas.get(name);
    if (!meta) {
      meta = getTableMeta(table);
      metas.set(name, meta);
      store.set(name, []);
      counters.set(name, 0);
    }
    return meta;
  }

  function getRows(tableName: string): Row[] {
    let rows = store.get(tableName);
    if (!rows) {
      rows = [];
      store.set(tableName, rows);
    }
    return rows;
  }

  function makeSelectBuilder(projection?: Record<string, unknown>) {
    let baseTable: Table | null = null;
    const joins: Array<{ table: Table; on: unknown; type: 'inner' | 'left' }> = [];
    let whereExpr: unknown = null;
    let groupCols: Column[] = [];
    let orderExprs: unknown[] = [];
    let limitCount: number | null = null;
    let offsetCount = 0;

    const execute = (): Row[] => {
      if (!baseTable) return [];
      const baseMeta = ensureMeta(baseTable);
      const baseRows = getRows(baseMeta.name);
      let joined: JoinedRow[] = baseRows.map((r) => new Map([[baseMeta.name, r]]));

      for (const j of joins) {
        const joinMeta = ensureMeta(j.table);
        const joinRows = getRows(joinMeta.name);
        const next: JoinedRow[] = [];
        for (const ctx of joined) {
          let matched = false;
          for (const jr of joinRows) {
            const candidate = new Map(ctx);
            candidate.set(joinMeta.name, jr);
            if (evalPredicate(j.on, candidate, metas)) {
              next.push(candidate);
              matched = true;
            }
          }
          if (!matched && j.type === 'left') {
            const candidate = new Map(ctx);
            candidate.set(joinMeta.name, {});
            next.push(candidate);
          }
        }
        joined = next;
      }

      if (whereExpr) {
        joined = joined.filter((ctx) => evalPredicate(whereExpr, ctx, metas));
      }

      // Aggregation without groupBy (e.g. select({ total: count() }).from(table))
      const hasAggregate = projection
        ? Object.values(projection).some((v) => isCountSql(v))
        : false;

      let results: Row[];
      if (groupCols.length > 0) {
        const groups = new Map<string, JoinedRow[]>();
        for (const ctx of joined) {
          const keyParts = groupCols.map((c) => JSON.stringify(resolveColumnValue(c, ctx, metas)));
          const gKey = keyParts.join('|');
          let arr = groups.get(gKey);
          if (!arr) {
            arr = [];
            groups.set(gKey, arr);
          }
          arr.push(ctx);
        }
        results = [];
        for (const groupRows of groups.values()) {
          results.push(projectRow(projection, groupRows[0], baseMeta.name, metas, groupRows));
        }
      } else if (hasAggregate && projection) {
        const single: Row = {};
        for (const [k, expr] of Object.entries(projection)) {
          if (isCountSql(expr)) {
            single[k] = joined.length;
          } else if (isColumnObj(expr) && joined[0]) {
            single[k] = cloneValue(resolveColumnValue(expr, joined[0], metas));
          } else {
            single[k] = null;
          }
        }
        results = [single];
      } else {
        if (orderExprs.length > 0) {
          const parsedOrders = orderExprs.map(isDescSql).filter((o) => o.column);
          joined.sort((a, b) => {
            for (const o of parsedOrders) {
              const av = normalizeComparable(resolveColumnValue(o.column!, a, metas));
              const bv = normalizeComparable(resolveColumnValue(o.column!, b, metas));
              if (av === bv) continue;
              if (av === null || av === undefined) return o.isDesc ? 1 : -1;
              if (bv === null || bv === undefined) return o.isDesc ? -1 : 1;
              const cmp = (av as number | string) < (bv as number | string) ? -1 : 1;
              return o.isDesc ? -cmp : cmp;
            }
            return 0;
          });
        }
        results = joined.map((ctx) => projectRow(projection, ctx, baseMeta.name, metas));
      }

      if (offsetCount > 0) results = results.slice(offsetCount);
      if (limitCount !== null) results = results.slice(0, limitCount);
      return results;
    };

    const builder: Record<string, unknown> = {
      from(table: Table) {
        baseTable = table;
        return builder;
      },
      innerJoin(table: Table, on: unknown) {
        joins.push({ table, on, type: 'inner' });
        return builder;
      },
      leftJoin(table: Table, on: unknown) {
        joins.push({ table, on, type: 'left' });
        return builder;
      },
      where(expr: unknown) {
        whereExpr = expr;
        return builder;
      },
      groupBy(...cols: Column[]) {
        groupCols = cols;
        return builder;
      },
      orderBy(...exprs: unknown[]) {
        orderExprs = exprs;
        return builder;
      },
      limit(n: number) {
        limitCount = n;
        return builder;
      },
      offset(n: number) {
        offsetCount = n;
        return builder;
      },
      then<TResult1 = Row[], TResult2 = never>(
        onfulfilled?: ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ) {
        return Promise.resolve().then(execute).then(onfulfilled, onrejected);
      },
    };

    return builder;
  }

  function makeInsertBuilder(table: Table) {
    const meta = ensureMeta(table);
    let pendingValues: Row[] = [];
    let conflictMode: 'throw' | 'nothing' | 'update' = 'throw';
    let conflictTarget: Column | Column[] | undefined;
    let conflictSet: Row | null = null;
    let wantReturning = false;
    let returningProjection: Record<string, unknown> | undefined;

    const execute = (): Row[] => {
      const rows = getRows(meta.name);
      const affected: Row[] = [];

      for (const raw of pendingValues) {
        const idx = findConflictIndex(rows, raw, meta, conflictTarget);
        if (idx !== -1) {
          if (conflictMode === 'nothing') continue;
          if (conflictMode === 'update' && conflictSet) {
            const updated: Row = { ...rows[idx] };
            for (const [k, v] of Object.entries(conflictSet)) {
              if (v !== undefined) updated[k] = cloneValue(v);
            }
            rows[idx] = updated;
            affected.push(updated);
            continue;
          }
          const err = new Error(`duplicate key value violates unique constraint on "${meta.name}"`) as Error & {
            code: string;
          };
          err.code = '23505';
          throw err;
        }

        const inserted = applyDefaults(raw, meta, counters);
        rows.push(inserted);
        affected.push(inserted);
      }

      if (!wantReturning) return [];
      return affected.map((r) => projectRow(returningProjection, new Map([[meta.name, r]]), meta.name, metas));
    };

    const builder: Record<string, unknown> = {
      values(vals: Row | Row[]) {
        pendingValues = Array.isArray(vals) ? vals : [vals];
        return builder;
      },
      onConflictDoNothing(opts?: { target?: Column | Column[] }) {
        conflictMode = 'nothing';
        conflictTarget = opts?.target;
        return builder;
      },
      onConflictDoUpdate(opts: { target: Column | Column[]; set: Row }) {
        conflictMode = 'update';
        conflictTarget = opts.target;
        conflictSet = opts.set;
        return builder;
      },
      returning(projection?: Record<string, unknown>) {
        wantReturning = true;
        returningProjection = projection;
        return builder;
      },
      then<TResult1 = Row[], TResult2 = never>(
        onfulfilled?: ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ) {
        return Promise.resolve().then(execute).then(onfulfilled, onrejected);
      },
    };

    return builder;
  }

  function makeUpdateBuilder(table: Table) {
    const meta = ensureMeta(table);
    let setValues: Row = {};
    let whereExpr: unknown = null;
    let wantReturning = false;
    let returningProjection: Record<string, unknown> | undefined;

    const execute = (): Row[] => {
      const rows = getRows(meta.name);
      const affected: Row[] = [];
      for (let i = 0; i < rows.length; i++) {
        const ctx = new Map([[meta.name, rows[i]]]);
        if (!whereExpr || evalPredicate(whereExpr, ctx, metas)) {
          const next: Row = { ...rows[i] };
          for (const [k, v] of Object.entries(setValues)) {
            if (v !== undefined) next[k] = cloneValue(v);
          }
          rows[i] = next;
          affected.push(next);
        }
      }
      if (!wantReturning) return [];
      return affected.map((r) => projectRow(returningProjection, new Map([[meta.name, r]]), meta.name, metas));
    };

    const builder: Record<string, unknown> = {
      set(vals: Row) {
        setValues = vals;
        return builder;
      },
      where(expr: unknown) {
        whereExpr = expr;
        return builder;
      },
      returning(projection?: Record<string, unknown>) {
        wantReturning = true;
        returningProjection = projection;
        return builder;
      },
      then<TResult1 = Row[], TResult2 = never>(
        onfulfilled?: ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ) {
        return Promise.resolve().then(execute).then(onfulfilled, onrejected);
      },
    };

    return builder;
  }

  function makeDeleteBuilder(table: Table) {
    const meta = ensureMeta(table);
    let whereExpr: unknown = null;
    let wantReturning = false;
    let returningProjection: Record<string, unknown> | undefined;

    const execute = (): Row[] => {
      const rows = getRows(meta.name);
      const kept: Row[] = [];
      const removed: Row[] = [];
      for (const row of rows) {
        const ctx = new Map([[meta.name, row]]);
        if (!whereExpr || evalPredicate(whereExpr, ctx, metas)) {
          removed.push(row);
        } else {
          kept.push(row);
        }
      }
      store.set(meta.name, kept);
      if (!wantReturning) return [];
      return removed.map((r) => projectRow(returningProjection, new Map([[meta.name, r]]), meta.name, metas));
    };

    const builder: Record<string, unknown> = {
      where(expr: unknown) {
        whereExpr = expr;
        return builder;
      },
      returning(projection?: Record<string, unknown>) {
        wantReturning = true;
        returningProjection = projection;
        return builder;
      },
      then<TResult1 = Row[], TResult2 = never>(
        onfulfilled?: ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ) {
        return Promise.resolve().then(execute).then(onfulfilled, onrejected);
      },
    };

    return builder;
  }

  const fakeDb: {
    select: (projection?: Record<string, unknown>) => Record<string, unknown>;
    insert: (table: Table) => Record<string, unknown>;
    update: (table: Table) => Record<string, unknown>;
    delete: (table: Table) => Record<string, unknown>;
    transaction: <T>(fn: (tx: unknown) => Promise<T>) => Promise<T>;
    execute: () => Promise<{ rows: Row[] }>;
  } = {
    select: (projection?: Record<string, unknown>) => makeSelectBuilder(projection),
    insert: (table: Table) => makeInsertBuilder(table),
    update: (table: Table) => makeUpdateBuilder(table),
    delete: (table: Table) => makeDeleteBuilder(table),
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(fakeDb),
    execute: async () => ({ rows: [] }),
  };

  return fakeDb as unknown as NodePgDatabase<TSchema>;
}
