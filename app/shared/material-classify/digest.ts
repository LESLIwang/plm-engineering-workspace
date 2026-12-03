 
import { createHash } from 'node:crypto';

/** 归一化 JSON：对象键按字典序递归排序；数组保持顺序；undefined 不参与。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

/** 计算规则对象摘要；入参不得带 `digest` 字段（避免自引用）。 */
export function computeRulesDigest(value: unknown): string {
  const hex = createHash('sha256').update(stableStringify(value), 'utf8').digest('hex');
  return `sha256:${hex}`;
}
