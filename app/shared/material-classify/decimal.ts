/**
 * 金额文本的十进制处理（纯函数，无 I/O）。
 *
 * 为什么不用 Number：`3000.000000000000000001` 转成双精度会等于 3000，
 * 于是"大于 3000 应提醒复核"的规则被浮点误差悄悄绕过。这里把金额当字符串，
 * 按整数位长度 + 逐位比较判大小，小数位不设上限、不四舍五入。
 */

export type AmountParse =
  | { ok: true; text: string | null }          // text=null 表示空白=未知
  | { ok: false; reason: 'EMPTY_BODY' | 'FORMAT' };

/**
 * 解析用户输入的价格文本。
 * 允许：可选币符（¥/￥ + 可选空格）、纯整数、正确千分位（1,200）、任意位小数。
 * 拒绝：只有币符、错误千分位（1,20 / 1234,567）、负号、科学计数法、其它字符。
 * 规范形式：去千分位、去前导零、去尾随小数零；`0` 仍是已知价格。
 */
export function parseAmountText(raw: string | null | undefined): AmountParse {
  const text = String(raw ?? '').trim();
  if (text === '') return { ok: true, text: null };

  const body = text.replace(/^[¥￥]\s*/, '');
  if (body === '') return { ok: false, reason: 'EMPTY_BODY' };

  const grouped = /^\d{1,3}(,\d{3})+(\.\d+)?$/;
  const plain = /^\d+(\.\d+)?$/;
  if (!grouped.test(body) && !plain.test(body)) return { ok: false, reason: 'FORMAT' };

  const parts = body.replace(/,/g, '').split('.');
  const intPart = parts[0].replace(/^0+(?=\d)/, '');
  const fracPart = (parts[1] ?? '').replace(/0+$/, '');
  return { ok: true, text: fracPart ? `${intPart}.${fracPart}` : intPart };
}

/** 把规范十进制字符串转成 {int, frac}，供比较使用。 */
function split(text: string): { int: string; frac: string } {
  const [intRaw, fracRaw = ''] = String(text).split('.');
  return { int: intRaw.replace(/^0+(?=\d)/, ''), frac: fracRaw.replace(/0+$/, '') };
}

/** 比较两个非负规范十进制字符串：a>b 返回 1，相等 0，小于 -1。 */
export function compareDecimal(a: string, b: string): -1 | 0 | 1 {
  const left = split(a);
  const right = split(b);
  if (left.int.length !== right.int.length) return left.int.length > right.int.length ? 1 : -1;
  if (left.int !== right.int) return left.int > right.int ? 1 : -1;

  const width = Math.max(left.frac.length, right.frac.length);
  if (width === 0) return 0;
  const lf = left.frac.padEnd(width, '0');
  const rf = right.frac.padEnd(width, '0');
  if (lf === rf) return 0;
  return lf > rf ? 1 : -1;
}

/** 便捷判定：amount 是否严格大于阈值。 */
export function isGreaterThan(amount: string, threshold: string): boolean {
  return compareDecimal(amount, threshold) > 0;
}
