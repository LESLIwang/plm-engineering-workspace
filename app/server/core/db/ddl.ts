/**
 * 触发器 DDL 构造器。
 *
 * PostgreSQL 的 CREATE TRIGGER 里 `WHEN` 只能写"行级比较"，不能带子查询；
 * 而本仓库的冻结规则恰恰是子查询（查所属版本是否已发布）。
 * 所以统一用 plpgsql 函数体承载判断，由 {@link guardTrigger} 生成，
 * 方言层（dialect.ts convertTriggers）再反向编译回 SQLite 的 `WHEN (…)` 触发器。
 *
 * 生成的格式是固定契约，改动前先看 dialect.ts 里的 PG_TRIGGER_RE / PG_CREATE_TRIGGER_RE。
 */
export type GuardTriggerConfig = {
  /** 触发器名，函数名自动为 `<name>_guard` */
  name: string;
  /** 监听的表 */
  table: string;
  /** 触发时机的事件 */
  event: 'INSERT' | 'UPDATE' | 'DELETE';
  /** 阻断条件（plpgsql / SQLite 通用表达式，可引用 NEW./OLD.）；不传则无条件阻断 */
  when?: string;
  /** 阻断时抛出的消息 */
  message: string;
};

/** 生成 PostgreSQL 方言的"只读/冻结"守卫触发器（函数 + 触发器） */
export function guardTrigger(config: GuardTriggerConfig): string {
  const fn = `${config.name}_guard`;
  const message = config.message.replace(/'/g, "''");
  const returns = config.event === 'DELETE' ? 'OLD' : 'NEW';
  const body = config.when
    ? `BEGIN
  IF ${config.when} THEN
    RAISE EXCEPTION '${message}';
  END IF;
  RETURN ${returns};
END;`
    : `BEGIN
  RAISE EXCEPTION '${message}';
END;`;
  return [
    `CREATE OR REPLACE FUNCTION ${fn}() RETURNS TRIGGER AS $$`,
    body,
    '$$ LANGUAGE plpgsql;',
    // PostgreSQL 不支持 CREATE TRIGGER IF NOT EXISTS：先删再建，保证 migrate 可重复执行
    `DROP TRIGGER IF EXISTS ${config.name} ON ${config.table};`,
    `CREATE TRIGGER ${config.name} BEFORE ${config.event} ON ${config.table} FOR EACH ROW EXECUTE FUNCTION ${fn}();`,
  ].join('\n');
}
