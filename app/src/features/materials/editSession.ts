import { ApiError } from '../../api';
import type { MaterialFormValues } from './MaterialFormFields';
import { buildMaterialCorePayload } from './payload';
import { diffForm, toMaterialForm, type FormConflictRow, type MaterialFormSource } from './form';
import { materialStatusLabel } from './status';

 

export type EditableMaterial = MaterialFormSource & {
  id: number;
  mat_code: string | null;
  status: string;
  current_version: string | null;
  updated_at: string;
};

/** 服务端允许改业务字段的唯一状态（`service.ts#updateMaterial`：仅草稿态可修改） */
export const EDITABLE_STATUS = 'draft';

export type EditConflict = {
  /** 同一次读取返回的快照：既是"载入最新"后的表单值，也是新的对比基准 */
  latest: MaterialFormValues;
  /** 同一次读取的版本戳：**载入后就是这个作为提交凭据** */
  latestStamp: string;
  rows: FormConflictRow[];
};

export type MaterialEditState = {
  materialId: number | null;
  form: MaterialFormValues | null;
  baseline: MaterialFormValues | null;
  /** 乐观锁凭据。只来自 baseline 那一次读取，**永远不来自 props** */
  baseStamp: string | null;
  conflict: EditConflict | null;
  /** 非空 = 禁编辑；内容即原因（最新已离开草稿态 / 权限已收回） */
  locked: string | null;
  /** 中性提示（下一步怎么做），不是错误 */
  notice: string;
  /** 需要用户正视的错误（冲突、保存失败） */
  errorText: string;
};

export const initialEditState: MaterialEditState = {
  materialId: null,
  form: null,
  baseline: null,
  baseStamp: null,
  conflict: null,
  locked: null,
  notice: '',
  errorText: '',
};

export type MaterialEditAction =
  /** 打开弹窗 / 切换到另一条物料：三件套一起重建，上一条的残留一律不带 */
  | { type: 'open'; material: EditableMaterial }
  | { type: 'change'; form: MaterialFormValues }
  /** 保存被 409 拒绝后，把"刚刚读到的最新对象"交进来做对比 */
  | { type: 'conflict'; latest: EditableMaterial }
  | { type: 'loadLatest' }
  | { type: 'keepMine' }
  /** 读最新时 403/404：权限被收回或对象已不可见 */
  | { type: 'accessLost' }
  | { type: 'notice'; text: string }
  | { type: 'error'; text: string }
  | { type: 'reset' };

export function editReducer(state: MaterialEditState, action: MaterialEditAction): MaterialEditState {
  switch (action.type) {
    case 'open': {
      const snapshot = toMaterialForm(action.material);
      return {
        materialId: action.material.id,
        form: snapshot,
        baseline: snapshot,
        baseStamp: action.material.updated_at,
        conflict: null,
        locked: null,
        notice: '',
        errorText: '',
      };
    }

    case 'change':
      // 改表单永远不动 baseStamp / baseline——否则"基准"就不是基准了
      return { ...state, form: action.form };

    case 'conflict': {
      if (!state.form) return state;
      const latest = action.latest;
      if (latest.status !== EDITABLE_STATUS) {
        return {
          ...state,
          conflict: null,
          locked: `这条物料在你编辑期间已被推进为「${materialStatusLabel(latest.status)}」，主档不能再修改；`
            + '本次输入未保存。请关闭窗口后查看最新内容（需要改内容请走变更流程）。',
          notice: '',
          errorText: '',
        };
      }
      const latestForm = toMaterialForm(latest);
      return {
        ...state,
        // 表单与凭据都**不动**：用户还在编辑，不能替他决定用哪一版
        conflict: {
          latest: latestForm,
          latestStamp: latest.updated_at,
          rows: diffForm(state.form, latestForm, state.baseline ?? undefined),
        },
        notice: '',
        errorText: '这条物料在你编辑期间已被别人修改，本次保存未生效。你的输入仍然保留在下面。',
      };
    }

    case 'loadLatest': {
      if (!state.conflict || state.locked) return state;
      const { latest, latestStamp } = state.conflict;
      // 三件套全部取自**同一次读取**：表单值、对比基准、提交凭据
      return {
        ...state,
        form: latest,
        baseline: latest,
        baseStamp: latestStamp,
        conflict: null,
        errorText: '',
        notice: '已载入最新内容，提交基准也同步为这一版。改完再点「保存」即以它为起点提交。',
      };
    }

    case 'keepMine': {
      if (!state.conflict || state.locked) return state;
       
      return {
        ...state,
        conflict: null,
        errorText: '',
        notice: '已保留你的输入。提交基准仍是打开时那一版：如果这期间又有人改过，保存会再次被拒绝——'
          + '系统不会用你的输入静默覆盖对方的修改。',
      };
    }

    case 'accessLost':
      return {
        ...state,
        conflict: null,
        locked: '你的编辑权限已被收回（或这条物料已不在你的可见范围），本次输入无法保存。'
          + '请关闭窗口后刷新确认权限，再决定是否重新编辑。',
        notice: '',
        errorText: '',
      };

    case 'notice':
      return { ...state, notice: action.text };

    case 'error':
      return { ...state, errorText: action.text, notice: '' };

    case 'reset':
      return initialEditState;

    default:
      return state;
  }
}

/** 允许提交 = 有表单 + 有基准戳 + 未被锁 */
export function canSave(state: MaterialEditState): boolean {
  return Boolean(state.form && state.baseStamp) && !state.locked;
}

 
export function buildSavePayload(state: MaterialEditState): Record<string, unknown> {
  if (!state.form) throw new Error('编辑会话没有表单，不能生成载荷');
  if (!state.baseStamp) throw new Error('编辑会话缺少基准版本戳，不能生成载荷');
  if (state.locked) throw new Error(`编辑会话已锁定（${state.locked}），不能生成载荷`);
  const payload: Record<string, unknown> = { ...buildMaterialCorePayload(state.form) };
  if (state.form.reason.trim()) payload.reason = state.form.reason.trim();
  payload.expected_updated_at = state.baseStamp;
  return payload;
}

export type EditDeps = {
  save: (payload: Record<string, unknown>) => Promise<EditableMaterial>;
  read: () => Promise<EditableMaterial>;
};

export type SubmitResult =
  | { kind: 'saved'; latest: EditableMaterial }
  | { kind: 'conflict'; action: MaterialEditAction }
  | { kind: 'locked'; action: MaterialEditAction }
  | { kind: 'accessLost'; action: MaterialEditAction }
  | { kind: 'failed'; action: MaterialEditAction };

/** 二次读取最新失败时的兜底文案：输入还在，但当前提交不了 */
const READ_FAILED = '这条物料在你编辑期间已被别人修改，本次保存未生效；读取最新内容也失败了，'
  + '请关闭后刷新重试。（你的输入仍在表单里，但当前无法提交。）';

/**
 * 提交编辑（**组件唯一入口**，也是这条连线唯一被测的地方）。
 *
 * 把"保存 → 409 → 重读最新 → 分流"整条链路集中在这里，是为了让测试能覆盖真正的连线，
 * 而不是只测 `diffForm` 这种纯函数。组件只负责：校验 → 调它 → 按结果 dispatch / 关窗。
 *
 * 分流规则（服务端机器码说了算，不看文案）：
 * - `MATERIAL_VERSION_CONFLICT` → 重读一次最新再做对比；重读拿到的最新若已离开草稿态，
 *   或者重读本身 403/404（撤权/不可见），一律走 `locked`，**不给换戳继续写的出口**；
 * - 其它 409（BUSINESS_CONFLICT 等）→ 普通错误，不弹对比面板；
 * - 403 → 权限可能被收回，提示关闭后刷新。
 */
export async function submitEdit(state: MaterialEditState, deps: EditDeps): Promise<SubmitResult> {
  if (!canSave(state)) {
    return {
      kind: 'failed',
      action: { type: 'error', text: '本次编辑缺少可提交的基准版本（会话已锁定或未初始化），请关闭后重新打开再改。' },
    };
  }

  let payload: Record<string, unknown>;
  try {
    payload = buildSavePayload(state);
  } catch {
    return {
      kind: 'failed',
      action: { type: 'error', text: '本次编辑缺少基准版本（弹窗状态异常），请关闭后重新打开再改。' },
    };
  }

  try {
    const latest = await deps.save(payload);
    return { kind: 'saved', latest };
  } catch (cause) {
    const error = cause instanceof ApiError ? cause : null;

    if (error?.status === 409 && error.code === 'MATERIAL_VERSION_CONFLICT') {
      let latest: EditableMaterial;
      try {
        latest = await deps.read();
      } catch (readCause) {
        const readError = readCause instanceof ApiError ? readCause : null;
        if (readError?.status === 403 || readError?.status === 404) {
          return { kind: 'accessLost', action: { type: 'accessLost' } };
        }
        return { kind: 'failed', action: { type: 'error', text: READ_FAILED } };
      }
      // 最新已不是草稿：主档只读，任何"换戳继续写"都会再撞一次墙 → 交给 reducer 锁死
      const locked = latest.status !== EDITABLE_STATUS;
      return { kind: locked ? 'locked' : 'conflict', action: { type: 'conflict', latest } };
    }

    if (error?.status === 403) {
      return { kind: 'locked', action: { type: 'accessLost' } };
    }

    return {
      kind: 'failed',
      action: { type: 'error', text: error ? error.message : '保存失败，请稍后重试' },
    };
  }
}
