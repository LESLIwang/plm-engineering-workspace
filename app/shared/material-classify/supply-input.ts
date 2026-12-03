/**
 * 供应能力的**输入适配**（B3D-FIX1）。
 *
 * 为什么单独一个模块：同一个词在不同入口出现（单建下拉、批量粘贴、将来的导入），
 * 别名归一与"该类别允许哪些供应"必须是**同一套判断**，不能每个入口各写一份。
 *
 * 三条边界（不得扩大）：
 *  1. `外协` / `外协件` 是**已确认的写法**，归一到 `委外`；其它未确认写法一律拒绝，不猜。
 *  2. 不改既有映射：10 类「外购 → 委外」仍由规则包的 `convert` 完成，
 *     `自制 + 委外` 仍是独立取值（物料属性为自制）。
 *  3. 只做"输入词 → 允许值"的归一与校验；能否落库仍由解析器/服务端判定。
 */
import type { Supply } from './contract';

/** 允许的取值（与 SupplySchema 一致；这里列出是为了给出可读的报错） */
export const SUPPLY_CANONICAL: readonly Supply[] = ['外购', '自制', '委外', '自制+委外'];

/**
 * 已确认的输入别名。只收录经过确认的写法：
 * 「外协」「外协件」= 委外。
 */
export const SUPPLY_INPUT_ALIASES: Readonly<Record<string, Supply>> = {
  外协: '委外',
  外协件: '委外',
};

export type SupplyRuleLike = {
  /** 允许的取值；用 string 接收，便于直接消费规则包/选项接口（取值仍由 SupplySchema 约束） */
  allowed: readonly string[];
  /** 规则包给的类别内归一，例如 10 类：外购 → 委外 */
  convert?: Readonly<Record<string, string>>;
};

export type SupplyResolution =
  | { ok: true; value: string; input: string; via: 'canonical' | 'alias' | 'convert'; note?: string }
  | { ok: false; input: string; message: string; allowed: string[] };

/**
 * 把用户输入归一为"该类别最终会采用的供应能力"，并判断是否被允许。
 *
 * 顺序刻意固定：别名 → 类别归一 → 允许校验。
 * 因此「外协」在允许委外的类别里可通过，在不允许委外的类别里仍被拒绝（并说明原因），
 * 不会出现"把外协一律当非法"或"一律放过"。
 */
export function resolveSupplyInput(raw: string, rule: SupplyRuleLike | null): SupplyResolution {
  const input = String(raw ?? '').trim();
  const allowed = [...(rule?.allowed ?? SUPPLY_CANONICAL)];

  if (!input) {
    return { ok: false, input, message: '缺少供应能力', allowed };
  }

  let via: 'canonical' | 'alias' = 'canonical';
  let value: Supply | null = SUPPLY_CANONICAL.includes(input as Supply) ? (input as Supply) : null;
  if (!value) {
    const alias = SUPPLY_INPUT_ALIASES[input];
    if (alias) { value = alias; via = 'alias'; }
  }
  if (!value) {
    return {
      ok: false,
      input,
      message: `无法识别的供应能力「${input}」，可用：${allowed.join(' / ')}（「外协」「外协件」会按委外处理）`,
      allowed,
    };
  }

  const converted = rule?.convert?.[value] ?? null;
  const effective = converted ?? value;

  if (!allowed.includes(effective)) {
    return {
      ok: false,
      input,
      message: `供应能力「${input}」不适用于该类型（该类型允许：${allowed.join(' / ')}）`,
      allowed,
    };
  }

  const noteParts: string[] = [];
  if (via === 'alias') noteParts.push(`「${input}」按已确认口径归为「${effective}」`);
  if (converted && converted !== value) noteParts.push(`该类别按规则把「${value}」归为「${converted}」`);

  return {
    ok: true,
    value: effective,
    input,
    via: converted && converted !== value ? 'convert' : via,
    note: noteParts.length ? noteParts.join('；') : undefined,
  };
}
