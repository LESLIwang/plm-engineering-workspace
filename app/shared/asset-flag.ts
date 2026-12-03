/**
 * 「是否为固定资产」的**唯一**输入解析口径。
 *
 * 为什么单独一个文件：这个字段有多条入口（台账新建、台账编辑、目录建料、变更单、批量导入），
 * 每条入口都会收到五花八门的写法：表单给 `'0'/'1'` 字符串、接口调用方给布尔或数字、
 * 人手填可能写 `是/否`。以前各处用 `value ? 1 : 0` 草草了事，`'0'` 是**真值**，
 * 于是"选否"被存成"是"—— 这种错不会报错，只会安静地把物资记成资产。
 *
 * 三条硬约束：
 * 1. **不做真值判断**。只认白名单：`true/false`、`1/0`、`'1'/'0'`、`'是'/'否'`。
 * 2. **不认识就报错**，不兜底成 0。空串、`'yes'`、`2`、数组、对象、`null` 全部拒绝。
 * 3. **`null` 不是"否"**。数据库里的 NULL 表示"历史数据未确认"，不是用户说过否；
 *    要写 NULL 只能由迁移/治理流程做，业务入口不得用 null 表达任何意思。
 *    因此显式传 `null` 在这里直接拒绝，提示"不填就不要带这个字段"——
 *    省略（undefined/键不存在）才是"不改/用默认"的唯一表达方式。
 */

export type AssetFlag = 0 | 1;

export type AssetParseCode = 'bool' | 'number' | 'text' | 'code';

export type AssetParseResult =
  | { ok: true; value: AssetFlag; via: AssetParseCode }
  | { ok: false; code: 'null' | 'empty' | 'unknown' | 'type'; reason: string };

const TEXT_TRUE = new Set(['是', '1', 'true']);
const TEXT_FALSE = new Set(['否', '0', 'false']);

/** 把入口拿到的任意写法解析成 0/1；失败给出可读原因（直接进 400 响应）。 */
export function parseAssetFlag(input: unknown): AssetParseResult {
  if (input === null) {
    return {
      ok: false,
      code: 'null',
      reason: '「是否为固定资产」不接受 null：null 表示"历史未确认"，不能被当成"否"。'
        + '新增请明确给 是/否；编辑时不想改就不要带这个字段。',
    };
  }

  if (typeof input === 'boolean') {
    return { ok: true, value: input ? 1 : 0, via: 'bool' };
  }

  if (typeof input === 'number') {
    if (input === 1) return { ok: true, value: 1, via: 'number' };
    if (input === 0) return { ok: true, value: 0, via: 'number' };
    return {
      ok: false,
      code: 'unknown',
      reason: `「是否为固定资产」只接受 0 或 1（收到数字 ${input}）。`,
    };
  }

  if (typeof input === 'string') {
    const text = input.trim();
    if (!text) {
      return {
        ok: false,
        code: 'empty',
        reason: '「是否为固定资产」不能是空字符串；新增请明确给 是/否，编辑时不想改就不要带这个字段。',
      };
    }
    if (TEXT_TRUE.has(text)) {
      return { ok: true, value: 1, via: text === '是' ? 'text' : 'code' };
    }
    if (TEXT_FALSE.has(text)) {
      return { ok: true, value: 0, via: text === '否' ? 'text' : 'code' };
    }
    return {
      ok: false,
      code: 'unknown',
      reason: `「是否为固定资产」只能是 是 / 否（或 1 / 0），收到「${text}」。`,
    };
  }

  return {
    ok: false,
    code: 'type',
    reason: `「是否为固定资产」只接受 是/否、true/false、1/0，收到 ${Object.prototype.toString.call(input)}。`,
  };
}

/** 写给人看的三种状态：**未确认不等于否**，别在界面上把它显示成「否」 */
export function assetFlagLabel(value: number | null | undefined): '是' | '否' | '未确认' {
  if (value === 1) return '是';
  if (value === 0) return '否';
  return '未确认';
}

/** 表单/接口传出时的标准文本（服务端派生、导出、界面共用） */
export function assetFlagText(value: AssetFlag): '是' | '否' {
  return value === 1 ? '是' : '否';
}
