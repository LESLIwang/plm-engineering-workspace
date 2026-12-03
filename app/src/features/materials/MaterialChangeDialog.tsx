import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, GitBranch } from 'lucide-react';
import { api } from '../../api';
import { Button, Field, Modal, Select, Textarea } from '../../components/ui';
import { UOM_OPTIONS, isUomCode } from '../../../shared/uom';

/**
 * 只声明本弹窗真正用到的字段（结构化类型，`MdMaterial` 可直接传进来）。
 * 不去复用 `shared/types` 里的 `Material`：那是旧物料模型的形状（materialNo/unit/supplyType），
 * 与 MD 台账的字段名不同，硬套会在编译期就对不上。
 */
export type MaterialChangeTarget = {
  id: number;
  mat_name: string;
  mat_spec: string;
  base_uom: string;
  sup_type: string;
  /** 1=是 0=否 null=历史未确认 */
  is_fixed_asset: number | null;
  status: string;
};

 

type Props = {
  material: MaterialChangeTarget | null;
  open: boolean;
  onClose: () => void;
  onDone: () => void;
  notify: (message: string, tone?: 'success' | 'error') => void;
};

type Created = { id: number; change_no: string; status: string };

const KEEP = '__keep__';

export function MaterialChangeDialog({ material, open, onClose, onDone, notify }: Props) {
  const [assetChoice, setAssetChoice] = useState<string>(KEEP);
  const [unitChoice, setUnitChoice] = useState<string>(KEEP);
  const [supplyChoice, setSupplyChoice] = useState<string>(KEEP);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<Created | null>(null);

  // 打开时把状态清干净：上一次的残留（尤其是"已创建待执行"）不能带到下一条物料
  useEffect(() => {
    if (!open) return;
    setAssetChoice(KEEP); setUnitChoice(KEEP); setSupplyChoice(KEEP);
    setReason(''); setError(''); setCreated(null); setBusy(false);
  }, [open, material?.id]);

  if (!material) return null;

  const currentAsset = material.is_fixed_asset === 1 ? '是' : material.is_fixed_asset === 0 ? '否' : '未确认';
  const currentUnit = material.base_uom;
  const currentSupply = material.sup_type;

  const afterValue: Record<string, string | number> = {};
  if (assetChoice !== KEEP) afterValue.is_fixed_asset = assetChoice === '是' ? 1 : 0;
  if (unitChoice !== KEEP) afterValue.base_uom = unitChoice;
  if (supplyChoice !== KEEP) afterValue.sup_type = supplyChoice;
  const changes = Object.keys(afterValue).length;

  async function createChange() {
    if (!material) return;
    if (!changes) { setError('至少改一项再提交（也可以直接关掉去编辑草稿）'); return; }
    if (!reason.trim()) { setError('请填写变更原因：变更单是要留痕的'); return; }
    setBusy(true); setError('');
    try {
      const data = await api.post<Created>(`/md/materials/${material.id}/change`, {
        change_type: 'attr',
        before_value: {
          is_fixed_asset: material.is_fixed_asset, base_uom: material.base_uom, sup_type: material.sup_type,
        },
        after_value: afterValue,
        reason: reason.trim(),
      });
      setCreated(data);
      notify(`变更单 ${data.change_no} 已创建（草稿）`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建失败');
    } finally {
      setBusy(false);
    }
  }

  async function executeChange() {
    if (!created) return;
    setBusy(true); setError('');
    try {
      await api.post(`/md/material-changes/${created.id}/execute`, {});
      notify(`变更单 ${created.change_no} 已执行`);
      onDone();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '执行失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="发起物料变更单"
      description={`${material.mat_name}（${material.mat_spec}）· 只有草稿能变更，执行后写入主档并留痕`}
      footer={<>
        <Button variant="secondary" onClick={onClose}>{created ? '关闭' : '取消'}</Button>
        {!created && <Button loading={busy} disabled={!changes || !reason.trim()} onClick={() => void createChange()}><GitBranch size={14} />创建变更单</Button>}
        {created && <Button loading={busy} onClick={() => void executeChange()}><CheckCircle2 size={14} />执行变更</Button>}
      </>}
    >
      <div className="form-grid">
        <Field label="是否为固定资产" hint={`当前：${currentAsset}。选「未确认」不对——要确认请明确选 是/否；不想改就选「保持不变」。`}>
          <Select value={assetChoice} onChange={(event) => setAssetChoice(event.target.value)}>
            <option value={KEEP}>保持不变（{currentAsset}）</option>
            <option value="是">改为「是」（资产，只能按外购）</option>
            <option value="否">改为「否」（物资）</option>
          </Select>
        </Field>

        <Field label="基本单位" hint={`当前：${currentUnit}。只能改成七项标准单位之一；历史写法（件/台/L）保持不动。`}>
          <Select value={unitChoice} onChange={(event) => setUnitChoice(event.target.value)}>
            <option value={KEEP}>保持不变（{currentUnit}）</option>
            {UOM_OPTIONS.map((option) => (
              <option key={option.code} value={option.code}>{option.name}（{option.code}）</option>
            ))}
          </Select>
        </Field>

        <Field label="供应属性" hint={`当前：${currentSupply}。资产行只能是外购，改成自制/外协会被服务端拒掉。`}>
          <Select value={supplyChoice} onChange={(event) => setSupplyChoice(event.target.value)}>
            <option value={KEEP}>保持不变（{currentSupply}）</option>
            <option value="PURCHASED">采购件（外购）</option>
            <option value="SELF">自制件</option>
            <option value="OUTSOURCED">外协件（委外）</option>
            <option value="CUSTOMER">客供件</option>
          </Select>
        </Field>

        <div className="span-2">
          <Field label="变更原因" required hint="写清为什么改，事后审计就靠这句">
            <Textarea value={reason} onChange={(event) => setReason(event.target.value)} placeholder="如：该件实为研发设备，应按固定资产建账" />
          </Field>
        </div>
      </div>

      {changes > 0 && (
        <div className="notice" style={{ marginTop: 8 }}>
          本次将修改：{Object.entries(afterValue).map(([key, value]) => `${key}=${value}`).join('，')}
          {!isUomCode(material.base_uom) && unitChoice === KEEP ? '（历史单位保持不变）' : ''}
        </div>
      )}

      {created && (
        <div className="notice" style={{ marginTop: 8 }}>
          变更单 <b>{created.change_no}</b> 已创建为草稿。执行后立即写入主档并记审计；
          执行前主档不会被改动。
        </div>
      )}

      {error && <div className="import-error" style={{ marginTop: 8 }}><AlertCircle size={15} />{error}</div>}
    </Modal>
  );
}
