/**
 * 时间显示统一口径。
 *
 * 系统面向国内制造现场，对外落表（飞书多维表格 / 资料库文档 / 导出）一律按北京时间
 * （Asia/Shanghai，UTC+8）呈现，格式 `YYYY-MM-DD HH:mm`。
 *
 * 为什么固定时区而不是跟机器本地时区走：
 * - 服务器时区可能是 UTC，直接用 getHours() 会让表里的时间比现场墙上时钟少 8 小时，
 *   现场核对"几点发布的"会直接对不上；
 * - 固定时区也让测试与部署环境无关，断言不会因为换了机器就飘。
 *
 * 数据库里仍存 ISO 字符串（UTC），只在"给人看"的那一刻转换。
 */

const TIME_ZONE = 'Asia/Shanghai';

const FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/**
 * 把任意可解析的时间值格式化成北京时间 `YYYY-MM-DD HH:mm`。
 *
 * @param value 时间值（ISO 字符串 / Date / 数字）
 * @param fallback 空值时的占位，飞书表用 ''，人读文档用 '—'
 * @returns 格式化结果；无法解析时原样返回，避免把错误数据吞成占位符
 */
export function formatBeijingTime(value: unknown, fallback = ''): string {
  if (value == null || value === '') return fallback;
  const text = String(value);
  // 数字按毫秒时间戳解释；若走 String() 再 new Date()，13 位数字会被当成非法日期
  const date =
    value instanceof Date
      ? value
      : typeof value === 'number'
        ? new Date(value)
        : new Date(text);
  if (Number.isNaN(date.getTime())) return text;

  const parts = FORMATTER.formatToParts(date);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('year')}-${pick('month')}-${pick('day')} ${pick('hour')}:${pick('minute')}`;
}
