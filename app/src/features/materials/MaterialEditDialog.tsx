import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { AlertTriangle, Info, Lock, RefreshCw } from 'lucide-react';
import { api } from '../../api';
import { useApi } from '../../hooks';
import { Button, Modal } from '../../components/ui';
import { MaterialFormFields, pickCategoryOptions } from './MaterialFormFields';
import { validateMaterialForm } from './form';
import {
  canSave, editReducer, initialEditState, submitEdit,
  type EditableMaterial,
} from './editSession';

 

export type { EditableMaterial } from './editSession';

type Category = {
  id: number;
  parent_id: number | null;
  node_code: string;
  node_name: string;
  selectable?: boolean;
};

export function MaterialEditDialog({
  open,
  material,
  onClose,
  onSaved,
  notify,
}: {
  open: boolean;
  material: EditableMaterial | null;
  onClose: () => void;
  /** 保存成功：把服务端返回的最新对象交出去（调用方据此刷新列表与详情） */
  onSaved: (latest: EditableMaterial) => void;
  notify: (message: string, tone?: 'success' | 'error') => void;
}) {
  const categories = useApi<Category[]>(open ? '/md/categories/tree' : null);
  const categoryOptions = useMemo(() => pickCategoryOptions(categories.data ?? []), [categories.data]);

  const [state, dispatch] = useReducer(editReducer, initialEditState);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  /**
   * 只在"这条物料第一次被打开"时重建会话。
   *
   * 刻意**不**把 `material.updated_at` 放进依赖：父组件后台刷新详情（reloadAll）时会带来
   * 新的 props，如果拿它重置会话，不但会把用户正在敲的内容清掉，还会**悄悄换掉提交凭据**——
   * 那正是这轮要根治的毛病。基准只由 `open` 与对象 ID 两次变化驱动。
   */
  const sessionFor = useRef<number | null>(null);
  useEffect(() => {
    if (!open || !material) {
      sessionFor.current = null;
      return;
    }
    if (sessionFor.current === material.id) return;
    sessionFor.current = material.id;
    dispatch({ type: 'open', material });
    setErrors({});
    setSaving(false);
  }, [open, material?.id]);

  if (!open || !material || !state.form) return null;

  const locked = Boolean(state.locked);
  const savable = canSave(state) && !saving;

  async function save() {
    if (!material || !state.form) return;
    const next = validateMaterialForm(state.form);
    setErrors(next);
    if (Object.keys(next).length) return;
    if (!canSave(state) || saving) return;

    setSaving(true);
    // 整条链路（保存 → 409 → 重读最新 → 分流）都在 `submitEdit` 里：
    // 组件不再自己拼载荷、也不再看文案猜 409。
    const result = await submitEdit(state, {
      save: (payload) => api.patch<EditableMaterial>(`/md/materials/${material.id}`, payload),
      read: () => api.get<EditableMaterial>(`/md/materials/${material.id}`),
    });
    setSaving(false);

    if (result.kind === 'saved') {
      notify('物料已更新', 'success');
      onSaved(result.latest);
      onClose();
      return;
    }
    dispatch(result.action);
  }

  return <Modal
    open={open}
    onClose={() => { if (!saving) onClose(); }}
    title={`编辑物料 · ${material.mat_name}`}
    description={`${material.mat_code ?? '（无编码）'} · 状态：${material.status}${material.current_version ? ` · 版本 ${material.current_version}` : ''}`}
    wide
    footer={<>
      <Button variant="secondary" onClick={onClose} disabled={saving}>取消</Button>
      <Button
        loading={saving}
        disabled={!savable}
        title={locked ? '该物料已不可编辑，无法保存' : undefined}
        onClick={() => void save()}
      >保存</Button>
    </>}
  >
    {locked && <div className="notice" style={{ marginBottom: 12 }}>
      <Lock size={15} />
      <div>
        <div><b>已锁定，不能保存</b></div>
        <div style={{ marginTop: 4 }}>{state.locked}</div>
      </div>
    </div>}

    {state.errorText && <div className="notice" style={{ marginBottom: 12 }}>
      <AlertTriangle size={15} />
      <div>
        <div>{state.errorText}</div>
        {state.conflict && <>
          <table style={{ marginTop: 8, width: '100%', fontSize: 13 }}>
            <thead><tr><th align="left">字段</th><th align="left">基准（打开时）</th><th align="left">我的输入</th><th align="left">最新内容</th></tr></thead>
            <tbody>
              {state.conflict.rows.length === 0
                && <tr><td colSpan={4}>两边内容逐项一致（只是版本时间戳不同）。点「载入最新内容」把基准同步到这一版，再保存即可。</td></tr>}
              {state.conflict.rows.map((row) => <tr key={row.field}>
                <td>{row.label}</td><td>{row.base}</td><td>{row.mine}</td><td>{row.latest}</td>
              </tr>)}
            </tbody>
          </table>
          <p style={{ margin: '6px 0 0', fontSize: 12, opacity: 0.75 }}>
            「基准 ≠ 最新」的行是对方改的；「我的输入 ≠ 最新」的行直接再保存仍会被拒绝——系统不会用你的输入静默覆盖对方的修改。
            要在这版最新内容上继续改，请点「载入最新内容」；要坚持自己的版本，请点「保留我的输入」后逐项核对。
          </p>
          <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => { dispatch({ type: 'loadLatest' }); setErrors({}); }}
            ><RefreshCw size={13} />放弃我的输入，载入最新内容</Button>
            <Button size="sm" variant="ghost" onClick={() => dispatch({ type: 'keepMine' })}>
              保留我的输入
            </Button>
          </div>
        </>}
      </div>
    </div>}

    {state.notice && !state.errorText && <div className="notice" style={{ marginBottom: 12 }}>
      <Info size={15} />
      <div>{state.notice}</div>
    </div>}

    {/* 锁定时用 fieldset disabled 一次性禁掉全部子控件：输入仍在眼前，但改不动、也存不了 */}
    <fieldset disabled={locked} style={{ border: 0, padding: 0, margin: 0 }}>
      <MaterialFormFields
        form={state.form}
        onChange={(form) => dispatch({ type: 'change', form })}
        errors={errors}
        categoryOptions={categoryOptions}
        // 历史写法的单位要能在下拉里显示出来，否则用户会以为单位被清空了
        legacyUom={material.base_uom}
        showReason
      />
    </fieldset>
  </Modal>;
}
