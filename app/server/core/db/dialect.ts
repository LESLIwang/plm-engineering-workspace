 

/** 编译结果：sqlite 可执行的 SQL + 参数顺序（第 i 个 `?` 对应原 PG 的第几个 $n） */
export type CompiledSql = {
  /** SQLite 方言 SQL */
  sql: string;
  /** 位置参数映射：bindings[i] = 该 `?` 对应的 PG 占位符序号（1 起） */
  bindings: number[];
};

const SENTINEL = String.fromCharCode(0);
const SENTINEL_END = String.fromCharCode(1);

/* ------------------------------------------------------------------ *
 * 1. 字面量遮罩：把字符串 / 引号标识符 / 注释 / dollar-quote 换成哨兵，
 *    这样后续的正则只作用于"代码"，不会误改字面量内容。
 * ------------------------------------------------------------------ */

type Masked = { masked: string; literals: string[] };

function maskLiterals(sql: string): Masked {
  const literals: string[] = [];
  let masked = '';
  let i = 0;
  const push = (text: string) => {
    const index = literals.push(text) - 1;
    masked += `${SENTINEL}${index}${SENTINEL_END}`;
  };

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // 行注释
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length : end;
      push(sql.slice(i, stop));
      i = stop;
      continue;
    }
    // 块注释
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      const stop = end === -1 ? sql.length : end + 2;
      push(sql.slice(i, stop));
      i = stop;
      continue;
    }
    // 单引号字符串（'' 转义）
    if (ch === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") { j += 2; continue; }
        if (sql[j] === "'") { j += 1; break; }
        j += 1;
      }
      push(sql.slice(i, j));
      i = j;
      continue;
    }
    // 双引号标识符
    if (ch === '"') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === '"' && sql[j + 1] === '"') { j += 2; continue; }
        if (sql[j] === '"') { j += 1; break; }
        j += 1;
      }
      push(sql.slice(i, j));
      i = j;
      continue;
    }
    // dollar-quote：$$...$$ 或 $tag$...$tag$
    if (ch === '$') {
      const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (match) {
        const tag = match[0];
        const end = sql.indexOf(tag, i + tag.length);
        const stop = end === -1 ? sql.length : end + tag.length;
        push(sql.slice(i, stop));
        i = stop;
        continue;
      }
    }
    masked += ch;
    i += 1;
  }
  return { masked, literals };
}

function unmaskLiterals(masked: string, literals: string[]): string {
  return masked.replace(new RegExp(`${SENTINEL}(\\d+)${SENTINEL_END}`, 'g'), (_all, index: string) => literals[Number(index)] ?? '');
}

function literalOf(maskedText: string, literals: string[], index: number): string {
  return literals[index] ?? '';
}

/* ------------------------------------------------------------------ *
 * 2. PostgreSQL 触发器（plpgsql 函数 + CREATE TRIGGER）→ SQLite 触发器
 *    在遮罩之前做，因为需要读到 plpgsql 函数体里的字面量。
 * ------------------------------------------------------------------ */

const PG_TRIGGER_RE = new RegExp(
  'CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*\\(\\s*\\)\\s*RETURNS\\s+TRIGGER\\s+AS\\s+\\$\\$'
  + '([\\s\\S]*?)'
  + '\\$\\$\\s*LANGUAGE\\s+plpgsql\\s*;?',
  'gi',
);

const PG_CREATE_TRIGGER_RE = new RegExp(
  'CREATE\\s+TRIGGER\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?([A-Za-z_][A-Za-z0-9_]*)\\s+'
  + '(BEFORE|AFTER)\\s+(INSERT|UPDATE|DELETE)(?:\\s+OR\\s+(INSERT|UPDATE|DELETE))*\\s+ON\\s+([A-Za-z_][A-Za-z0-9_.]*)\\s+'
  + 'FOR\\s+EACH\\s+ROW\\s+EXECUTE\\s+(?:FUNCTION|PROCEDURE)\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*\\(\\s*\\)\\s*;?',
  'gi',
);

type ParsedGuard = { condition: string | null; message: string; returns: 'NEW' | 'OLD' };

/**
 * 解析 plpgsql 守卫函数体。只支持本仓库用到的两种形态：
 *
 *   BEGIN
 *     [IF <条件> THEN]
 *     RAISE EXCEPTION '<消息>';
 *     [END IF;]
 *     RETURN NEW;   -- 或 RETURN OLD;
 *   END;
 */
function parseGuardBody(body: string, triggerName: string): ParsedGuard {
  const raiseMatch = /RAISE\s+EXCEPTION\s+'((?:[^']|'')*)'\s*;/i.exec(body);
  if (!raiseMatch) {
    throw new Error(`[dialect] 触发器 ${triggerName} 的函数体缺少 RAISE EXCEPTION`);
  }
  const message = raiseMatch[1].replace(/''/g, "'");
  const returnMatch = /RETURN\s+(NEW|OLD)\s*;/i.exec(body);
  const returns = (returnMatch?.[1]?.toUpperCase() === 'OLD' ? 'OLD' : 'NEW') as 'NEW' | 'OLD';

  const ifMatch = /IF\s+([\s\S]*?)\s+THEN/i.exec(body);
  const condition = ifMatch ? ifMatch[1].trim() : null;
  // 条件里混进语句说明函数体解析错位了（反编译出来必定是坏 SQL），提前报错
  if (condition && /RAISE\s+EXCEPTION/i.test(condition)) {
    throw new Error(`[dialect] 触发器 ${triggerName} 的条件里混进了语句，无法反编译：${condition}`);
  }
  return { condition, message, returns };
}

function convertTriggers(sql: string): string {
  type Guard = { fn: string; parsed: ParsedGuard };
  const guards = new Map<string, Guard>();

  let out = sql.replace(PG_TRIGGER_RE, (_all, fnName: string, body: string) => {
    guards.set(fnName.toLowerCase(), { fn: fnName, parsed: parseGuardBody(body, fnName) });
    return ''; // 函数定义在 SQLite 里不存在，整段丢弃
  });

  out = out.replace(PG_CREATE_TRIGGER_RE, (all, name: string, timing: string, event: string, _extra: string | undefined, table: string, fnRef: string) => {
    const guard = guards.get(fnRef.toLowerCase());
    if (!guard) {
      throw new Error(`[dialect] 触发器 ${name} 找不到配对的函数 ${fnRef}（PG 触发器必须先定义函数再建触发器）`);
    }
    const condition = guard.parsed.condition ? ` WHEN (${guard.parsed.condition})` : '';
    const message = guard.parsed.message.replace(/'/g, "''");
    return `CREATE TRIGGER IF NOT EXISTS ${name} ${timing.toUpperCase()} ${event.toUpperCase()} ON ${table}${condition} BEGIN SELECT RAISE(ABORT, '${message}'); END;`;
  });

  // DROP TRIGGER IF EXISTS x ON t → SQLite 的 DROP TRIGGER 不带 ON 子句
  out = out.replace(
    /DROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)\s+ON\s+[A-Za-z_][A-Za-z0-9_.]*\s*;?/gi,
    'DROP TRIGGER IF EXISTS $1;',
  );

  // 残留的 PG 触发器写法说明有未配对的定义，直接报错，别让错误 SQL 流到 SQLite。
  //
  // 检查必须在**遮罩后**的代码上做：注释或字符串里出现 "EXECUTE FUNCTION" 只是文字，
  // 不是语法。此前用原始文本判断，DDL 头注释写一句说明就会让整份编译失败（R-2）。
  const codeOnly = maskLiterals(out).masked;
  if (/EXECUTE\s+(FUNCTION|PROCEDURE)/i.test(codeOnly)) {
    throw new Error('[dialect] 存在未配对的 PostgreSQL 触发器定义（函数与 CREATE TRIGGER 必须成对出现）');
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 3. 类型 / 函数 / 语句级替换规则（只在遮罩后的"代码"上生效）
 * ------------------------------------------------------------------ */

/** 类型映射：PG → SQLite。顺序有讲究（先长后短、先去括号）。 */
const TYPE_RULES: Array<[RegExp, string]> = [
  [/\bBIGSERIAL\s+PRIMARY\s+KEY\b/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT'],
  [/\bSERIAL\s+PRIMARY\s+KEY\b/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT'],
  [/\bBIGSERIAL\b/gi, 'INTEGER'],
  [/\bSERIAL\b/gi, 'INTEGER'],
  [/\bNUMERIC\s*\(\s*\d+\s*(?:,\s*\d+\s*)?\)/gi, 'REAL'],
  [/\bDECIMAL\s*\(\s*\d+\s*(?:,\s*\d+\s*)?\)/gi, 'REAL'],
  [/\bNUMERIC\b/gi, 'REAL'],
  [/\bDECIMAL\b/gi, 'REAL'],
  [/\bDOUBLE\s+PRECISION\b/gi, 'REAL'],
  [/\bTIMESTAMPTZ\b/gi, 'TEXT'],
  [/\bTIMESTAMP\s+WITH\s+TIME\s+ZONE\b/gi, 'TEXT'],
  [/\bTIMESTAMP\s+WITHOUT\s+TIME\s+ZONE\b/gi, 'TEXT'],
  [/\bTIMESTAMP\b/gi, 'TEXT'],
  [/\bJSONB\b/gi, 'TEXT'],
  [/\bJSON\b/gi, 'TEXT'],
  [/\bBIGINT\b/gi, 'INTEGER'],
  [/\bSMALLINT\b/gi, 'INTEGER'],
  [/\bINT8\b/gi, 'INTEGER'],
  [/\bINT4\b/gi, 'INTEGER'],
  [/\bBOOLEAN\b/gi, 'INTEGER'],
  [/\bBOOL\b/gi, 'INTEGER'],
  [/\bUUID\b/gi, 'TEXT'],
  [/\bCITEXT\b/gi, 'TEXT'],
  [/\bVARCHAR\s*\(\s*\d+\s*\)/gi, 'TEXT'],
  [/\bCHARACTER\s+VARYING\s*\(\s*\d+\s*\)/gi, 'TEXT'],
  [/\bBYTEA\b/gi, 'BLOB'],
];

/** SQLite 缺的函数 / 关键字，按 PG 写法反编译 */
function convertFunctions(masked: string, literals: string[]): string {
  let out = masked;

  // now() ± interval 'N unit' → datetime('now','±N unit')
  out = out.replace(
    new RegExp(`\\b(now\\(\\)|current_timestamp)\\s*([+-])\\s*interval\\s*${SENTINEL}(\\d+)${SENTINEL_END}`, 'gi'),
    (_all, _fn: string, sign: string, index: string) => {
      const raw = literalOf(out, literals, Number(index)).replace(/^'|'$/g, '');
      return `datetime('now','${sign}${raw}')`;
    },
  );
  // now() - interval 写在参数后（$1 - interval '1 day'）不常见，规范里禁用，这里兜底报错
  if (/\binterval\s*'/i.test(out) || new RegExp(`\\binterval\\s*${SENTINEL}`).test(out)) {
    throw new Error("[dialect] 只支持 now()/current_timestamp ± interval 的形式；其他 interval 运算请改写为 datetime()/date() 组合");
  }

  out = out.replace(/\bnow\s*\(\s*\)/gi, "datetime('now')");
  out = out.replace(/\bcurrent_timestamp\b/gi, "datetime('now')");
  out = out.replace(/\bcurrent_date\b/gi, "date('now')");

  // md5(random()::text) → lower(hex(randomblob(16)))
  out = out.replace(/md5\s*\(\s*random\s*\(\s*\)\s*::\s*text\s*\)/gi, 'lower(hex(randomblob(16)))');

  // 其余显式类型转换去掉即可：SQLite 是弱类型，::int / ::text 之类的存在反而报语法错
  out = out.replace(/::\s*(?:int|integer|bigint|smallint|text|varchar|numeric|decimal|boolean|bool|date|timestamptz|timestamp)\b/gi, '');

  // ILIKE：SQLite 的 LIKE 默认对 ASCII 不区分大小写，语义等价
  out = out.replace(/\bilike\b/gi, 'LIKE');

  // STRING_AGG(x, ',') → GROUP_CONCAT(x, ',')
  out = out.replace(/\bstring_agg\s*\(\s*([^(),]+?)\s*,\s*([^()]+?)\s*\)/gi, 'GROUP_CONCAT($1, $2)');
  // ARRAY_AGG 不支持
  if (/\barray_agg\s*\(/i.test(out)) throw new Error('[dialect] 不支持 array_agg，请改用 GROUP_CONCAT(julianday…) 之外的形式');

  // substring(x from a for b) → substr(x, a, b)
  out = out.replace(/\bsubstring\s*\(\s*([^()]+?)\s+from\s+([^()]+?)\s+for\s+([^()]+?)\s*\)/gi, 'substr($1, $2, $3)');
  out = out.replace(/\bsubstring\s*\(\s*([^()]+?)\s+from\s+([^()]+?)\s*\)/gi, 'substr($1, $2)');

  // TRUE / FALSE 字面量
  out = out.replace(/\btrue\b/gi, '1').replace(/\bfalse\b/gi, '0');

  // 严格模式（STRICT）表在 SQLite 里可用，但 PG 不支持，规范里禁用
  if (/\bSTRICT\s*;/i.test(out)) throw new Error('[dialect] 不支持 STRICT 表');

  return out;
}

/** INSERT ... ON CONFLICT DO NOTHING → INSERT OR IGNORE（PG 的 UPSERT 其它形态 SQLite 3.24+ 原生支持） */
function convertConflictClauses(masked: string): string {
  if (!/\bon\s+conflict\b/i.test(masked)) return masked;
  let out = masked;

  // ON CONFLICT DO NOTHING（可带 (cols)）
  const doNothing = /\s+on\s+conflict\s*(?:\(\s*[^)]*\)\s*)?do\s+nothing\b/gi;
  if (doNothing.test(out)) {
    doNothing.lastIndex = 0;
    out = out.replace(doNothing, '');
    out = out.replace(/^(\s*)insert\s+into\b/i, '$1INSERT OR IGNORE INTO');
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 4. 占位符：$1..$n → ?，并记录参数顺序
 * ------------------------------------------------------------------ */

function convertPlaceholders(masked: string): { masked: string; bindings: number[] } {
  const bindings: number[] = [];
  const out = masked.replace(/\$(\d+)/g, (_all, index: string) => {
    bindings.push(Number(index));
    return '?';
  });
  return { masked: out, bindings };
}

/* ------------------------------------------------------------------ *
 * 5. 对外入口
 * ------------------------------------------------------------------ */

/** PostgreSQL 方言 SQL → SQLite 方言 SQL + 参数顺序 */
export function toSqlite(pgSql: string): CompiledSql {
  // 触发器要在遮罩前处理（需要读到 plpgsql 函数体）
  const withSqliteTriggers = convertTriggers(pgSql);

  const { masked, literals } = maskLiterals(withSqliteTriggers);

  let sql = convertConflictClauses(masked);
  const placeholders = convertPlaceholders(sql);
  sql = placeholders.masked;
  sql = convertFunctions(sql, literals);
  for (const [pattern, replacement] of TYPE_RULES) sql = sql.replace(pattern, replacement);

  // COLLATE：PG 源只允许两种写法。
  //  - NOCASE：SQLite 原生大小写不敏感（PG 侧没有同名规则，仅历史语句在用）；
  //  - "C"：PG 的二进制逐字比较；SQLite 没有名为 C 的排序规则，映射为 BINARY（memcmp）。
  //
  // 逐字比较**不得**改写成 lower()/NOCASE：那会把 'a' 与 'A'、'a' 与 'a ' 折叠，
  // 破坏"名称+规格完全一致才算重复"的业务口径（B3A 已定，B3B 内核依赖）。
  // 其它排序规则继续报错，避免"PG 里跑不了、SQLite 里却被悄悄接受"的漂移；
  // PG 源也不允许直接写 SQLite 专有的 BINARY。
  //
  // 引号标识符在遮罩阶段已变成哨兵（`\x00N\x01`），所以这里必须同时处理哨兵与裸标识符。
  const collateRe = new RegExp(
    `\\bcollate\\s+(?:(?:${SENTINEL}(\\d+)${SENTINEL_END})|([A-Za-z_][A-Za-z0-9_]*))`,
    'gi',
  );
  sql = sql.replace(collateRe, (_all, indexText: string | undefined, bareName: string | undefined) => {
    const raw = indexText !== undefined ? literalOf(sql, literals, Number(indexText)) : String(bareName ?? '');
    const name = raw.replace(/^"|"$/g, '').trim().toUpperCase();
    if (name === 'NOCASE') return 'COLLATE NOCASE';
    if (name === 'C') return 'COLLATE BINARY';
    throw new Error(
      `[dialect] 不支持的排序规则 COLLATE ${raw}：只允许 NOCASE 与 "C"（二进制逐字）；`
      + 'PG 源不得写 SQLite 专有的 BINARY，其他排序规则请改用 lower(x) 比较或表达式索引',
    );
  });

  sql = unmaskLiterals(sql, literals);
  return { sql, bindings: placeholders.bindings };
}

/** 仅用于诊断/报告：判断一段 SQL 是否已经是 PG 方言（含 $n 或 PG 专有构造） */
export function looksLikePostgres(sql: string): boolean {
  if (/\$\d+/.test(sql)) return true;
  return /\b(BIGSERIAL|JSONB|TIMESTAMPTZ|ON\s+CONFLICT|current_date|now\s*\(\s*\))\b/i.test(sql);
}

/** 按 bindings 重排参数：SQLite 按 `?` 出现顺序吃参数 */
export function orderParams(bindings: number[], params: unknown[]): unknown[] {
  if (bindings.length === 0) return params;
  return bindings.map((position) => params[position - 1]);
}
