/**
 * SQLite 执行后端：把"PostgreSQL 方言 SQL"翻译成 SQLite 能跑的语句。
 *
 * 仓库里所有 SQL 都是 PG 方言（唯一正式源），这一层只做两件事：
 * 1. `prepare(sql)` → `toSqlite(sql)`，并按 bindings 重排参数；
 * 2. `exec(sql)`   → `toSqlite(sql)`（多语句 DDL 脚本，含触发器）。
 *
 * 为什么包一层而不是到处改调用点：456 处 prepare/exec，散落在 57 个文件里，
 * 逐个改既不安全也没必要 —— 翻译点收敛在一个地方，测试全绿就等于翻译器正确。
 */
import Database from 'better-sqlite3';
import { toSqlite, orderParams, type CompiledSql } from './dialect';

export type RunResult = { changes: number; lastInsertRowid: number | bigint };

export interface SqlStatement {
  run(...params: unknown[]): RunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  iterate(...params: unknown[]): IterableIterator<unknown>;
  columns(): Array<{ name: string; column: string | null; table: string | null; database: string | null; type: string | null }>;
  pluck(toggle?: boolean): SqlStatement;
  raw(toggle?: boolean): SqlStatement;
  expand(toggle?: boolean): SqlStatement;
  safeIntegers(toggle?: boolean): SqlStatement;
  bind(...params: unknown[]): SqlStatement;
  /** 原始 PG 方言 SQL（诊断用） */
  readonly source: string;
}

export type TransactionFunction<F extends (...args: any[]) => any> = F & {
  deferred: F;
  immediate: F;
  exclusive: F;
  default: F;
};

export interface SqlDatabase {
  /** 方言标识：仓储层的可移植内省据此分支 */
  readonly dialect: 'sqlite' | 'postgres';
  prepare(sql: string): SqlStatement;
  exec(sql: string): SqlDatabase;
  pragma(statement: string, options?: { simple?: boolean }): unknown;
  transaction<F extends (...args: any[]) => any>(fn: F): TransactionFunction<F>;
  close(): void;
  /** 连接是否处于打开状态（better-sqlite3 的 open 是属性，不是方法） */
  readonly isOpen: boolean;
  readonly inTransaction: boolean;
  /** 底层连接（备份、VACUUM INTO 等 SQLite 专属操作使用） */
  readonly raw: Database.Database;
  /** 翻译统计：便于冒烟脚本核对"确实走了方言层" */
  readonly stats: { prepared: number; compiled: number };
}

const COMPILE_CACHE_LIMIT = 4000;

/**
 * SQL 语句流水（诊断/导出用）。
 * 打开 `DSH_SQL_LOG=1` 后记录所有进入方言层的 PG 方言 SQL，
 * `npm run schema:pg` 用它把一个全新库的建库序列导出成纯 PG 脚本。
 */
const SQL_LOG: string[] = [];
function logSql(sql: string): void {
  if (process.env.DSH_SQL_LOG !== '1') return;
  SQL_LOG.push(sql);
}

/** 取出并清空流水（导出脚本用） */
export function takeSqlLog(): string[] {
  return SQL_LOG.splice(0, SQL_LOG.length);
}

function compileCached(cache: Map<string, CompiledSql>, sql: string): CompiledSql {
  const hit = cache.get(sql);
  if (hit) return hit;
  const compiled = toSqlite(sql);
  if (cache.size >= COMPILE_CACHE_LIMIT) cache.clear();
  cache.set(sql, compiled);
  return compiled;
}

/**
 * 参数重排。
 * - `$1..$n` 占位符：按 bindings 取第 n 个实参（支持 `$2` 先出现、同一参数复用）；
 * - 命名参数（历史写法 `@name`）：尚未转换的文件仍可用，原样透传；
 * - 无占位符：原样透传。
 */
function bindParams(compiled: CompiledSql, params: unknown[]): unknown[] {
  if (params.length === 0) return params;
  if (compiled.bindings.length === 0) return params; // 命名参数或纯 SQL
  return orderParams(compiled.bindings, params);
}

class WrappedStatement implements SqlStatement {
  private statement: Database.Statement;
  private compiled: CompiledSql;
  readonly source: string;

  constructor(statement: Database.Statement, compiled: CompiledSql, source: string) {
    this.statement = statement;
    this.compiled = compiled;
    this.source = source;
  }

  private use(): Database.Statement {
    return this.statement;
  }

  run(...params: unknown[]): RunResult {
    return this.use().run(...(bindParams(this.compiled, params) as any[])) as RunResult;
  }
  get(...params: unknown[]): unknown {
    return this.use().get(...(bindParams(this.compiled, params) as any[]));
  }
  all(...params: unknown[]): unknown[] {
    return this.use().all(...(bindParams(this.compiled, params) as any[])) as unknown[];
  }
  iterate(...params: unknown[]): IterableIterator<unknown> {
    return this.use().iterate(...(bindParams(this.compiled, params) as any[])) as IterableIterator<unknown>;
  }
  columns() { return this.use().columns(); }
  pluck(toggle = true): SqlStatement { this.use().pluck(toggle); return this; }
  raw(toggle = true): SqlStatement { this.use().raw(toggle); return this; }
  expand(toggle = true): SqlStatement { this.use().expand(toggle); return this; }
  safeIntegers(toggle = true): SqlStatement { this.use().safeIntegers(toggle); return this; }
  bind(...params: unknown[]): SqlStatement {
    this.use().bind(...(bindParams(this.compiled, params) as any[]));
    return this;
  }
}

export type OpenSqliteOptions = {
  /** 做 WAL / foreign_keys 等会话级设置；测试内存库保持默认即可 */
  file?: boolean;
  /**
   * 以只读方式打开：只影响 SQLite 的打开模式，不做任何 pragma 设置。
   * 给"盘点/影响评估"这类**必须不写库**的工具用（如 lifecycle-migration 的只读清单）。
   */
  readonly?: boolean;
};

export function openSqlite(databasePath: string, options: OpenSqliteOptions = {}): SqlDatabase {
  const raw = new Database(databasePath, options.readonly ? { readonly: true } : undefined);
  const cache = new Map<string, CompiledSql>();
  const stats = { prepared: 0, compiled: 0 };

  const db: SqlDatabase = {
    dialect: 'sqlite',
    get raw() { return raw; },
    get inTransaction() { return raw.inTransaction; },
    get stats() { return stats; },
    prepare(sql: string): SqlStatement {
      stats.prepared += 1;
      logSql(sql);
      const compiled = compileCached(cache, sql);
      if (compiled.sql !== sql) stats.compiled += 1;
      return new WrappedStatement(raw.prepare(compiled.sql), compiled, sql);
    },
    exec(sql: string): SqlDatabase {
      logSql(sql);
      const compiled = compileCached(cache, sql);
      raw.exec(compiled.sql);
      return db;
    },
    pragma(statement: string, pragmaOptions?: { simple?: boolean }): unknown {
      return pragmaOptions ? raw.pragma(statement, pragmaOptions) : raw.pragma(statement);
    },
    transaction<F extends (...args: any[]) => any>(fn: F): TransactionFunction<F> {
      return raw.transaction(fn) as TransactionFunction<F>;
    },
    close() { raw.close(); },
    get isOpen() { return raw.open; },
  };
  return db;
}
