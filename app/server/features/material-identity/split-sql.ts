/**
 * 语句切分：按分号切，但**不能切进 `$$ ... $$` 的 plpgsql 函数体**。
 *
 * 为什么不用简单的 split(';')：函数体里有 `END;`、`RAISE ...;`、`RETURN ...;`，
 * 按分号切会把一个函数拆成几段，方言层拿不到完整函数体就无法还原触发器。
 * 这里用"行级 + dollar-quote 状态"判断：只有不在 $$ 内、且行尾是分号才结束一条语句。
 *
 * 限制（明确写出来）：只适用于本仓库的 DDL 形态——dollar-quote 只在函数体出现，
 * 且不会跨行嵌套。注释行整行跳过；行内注释保留（不影响执行）。
 */
export function splitPgStatements(sql: string): string[] {
  const lines = sql.split(/\r?\n/);
  const statements: string[] = [];
  let buffer: string[] = [];
  let inDollar = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('--')) continue;
    buffer.push(line);

    // `$$` 成对出现才算开/关；一行里出现奇数个就切换状态
    const dollars = (line.match(/\$\$/g) ?? []).length;
    if (dollars % 2 === 1) inDollar = !inDollar;

    if (!inDollar && trimmed.endsWith(';')) {
      statements.push(buffer.join('\n'));
      buffer = [];
    }
  }

  if (buffer.length) statements.push(buffer.join('\n'));
  return statements;
}
