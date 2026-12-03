import { useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRight, Barcode, CheckCircle2, FileClock, Info, PencilLine, Send, UploadCloud,
} from 'lucide-react';
import { api, ApiError } from '../../api';
import { useApi } from '../../hooks';
import { useCan } from '../../auth';
import { Badge, Button, Field, Input, Modal } from '../../components/ui';
import { useAction } from '../common';
import { useDictLabel } from '../material/dicts';
import { useUomLabel } from '../material/dicts';
import { MaterialEditDialog, type EditableMaterial } from '../materials/MaterialEditDialog';
import { assetFlagText, materialStatusLabel, materialStatusTone } from '../materials/status';
import {
  materialEditGate, materialPublishGate, materialReceiveCodeGate, materialSubmitGate,
} from './gates';
import { useTabs } from '../../components/tabs';
import type { RefItem } from './types';

/**
 * 工作区右侧「物料属性 + 四动作」。
 *
 * 设计上刻意不新造概念、不复制业务：
 * - 详情来自 `GET /md/materials/:id`（与台账同一个读接口）；
 * - 编辑复用 `MaterialEditDialog`（字段、校验、载荷转换、乐观锁都在那一处）；
 * - 提交/回填/发布复用既有三个端点与既有校验（状态机、编码格式与唯一性都在服务端）。
 * - 补修1：旧「物料发布申请」不再作为日常入口，指引统一到「流程中心」；
 *   这段面板只服务**旧（legacy）物料**，stable_v1 走物料文件夹，不共用这套动作。
 * 这里只负责：展示、按权限与状态决定按钮、把服务端结果交回给列表刷新。
 *
 * 两处与"引用"有关的口径，必须写清楚，否则一定会有人踩：
 * 1. **动作绑定 `object_id`**：同一个物料被放在多个目录是多条引用（ref_id 不同），
 *    但它是同一个对象。动作只认对象 ID，否则在 A 目录点的提交会打到 B 目录那条引用上。
 * 2. **切换对象时旧响应必须作废**：`useApi` 内部有请求序号，但 `data` 在换 key 的一瞬间
 *    还是上一条物料的。这里再用 `data.id === objectId` 卡一道，宁可显示"加载中"，
 *    也不能把上一条的名称/状态显示在新对象下面。
 */

type MaterialDetail = EditableMaterial & {
  mat_code: string | null;
  current_version: string | null;
  is_key_part: number;
  lc_stage: string;
  ctrl_level: string;
  drawing_no: string | null;
  drawing_ver: string | null;
  brand: string | null;
  legacy_code: string | null;
  erp_synced: number;
  created_at: string;
};

type Category = { id: number; parent_id: number | null; node_code: string; node_name: string; selectable?: boolean };

 
function formatStamp(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const ERRORS: Record<string, string> = {
  '11': '编码应为 11 位数字：1 位财务大类 + 10 位流水',
};

export function MaterialDetailPanel({
  refItem,
  onChanged,
  notify,
  extraActions,
}: {
  refItem: RefItem;
  /** 动作成功后调用：刷新列表（所有已展开目录）与详情 */
  onChanged: () => void;
  notify: (message: string, tone?: 'success' | 'error') => void;
  /** 位置类动作（复制/剪切/移除位置）由工作区给，和物料动作放在同一行，不另起一排 */
  extraActions?: React.ReactNode;
}) {
  const objectId = refItem.object_id;
  const detail = useApi<MaterialDetail>(`/md/materials/${objectId}`);
  const categories = useApi<Category[]>('/md/categories/tree');
  const dictLabel = useDictLabel();
  const uomLabel = useUomLabel();
  const can = useCan();
  const tabs = useTabs();
  const { pending, run } = useAction();

  /**
   * 切换对象时，发出去的动作回来时可能已经换了对象。
   * 记一个"当前看的是哪个对象"，回包对不上就整段丢弃，不更新界面。
   */
  const activeIdRef = useRef(objectId);
  activeIdRef.current = objectId;

  const [editOpen, setEditOpen] = useState(false);
  const [codeOpen, setCodeOpen] = useState(false);
  const [codeInput, setCodeInput] = useState('');
  const [codeError, setCodeError] = useState('');
  const [publishOpen, setPublishOpen] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);

  // 旧响应保护：数据不属于当前对象时一律当"还没加载"
  const material = detail.data && detail.data.id === objectId ? detail.data : null;

  const capabilities = refItem.capabilities;
  const actionBase = { status: material?.status ?? null, capabilities };
  const editGate = materialEditGate({ ...actionBase, globalAllowed: can('material.edit') });
  const submitGate = materialSubmitGate({ ...actionBase, globalAllowed: can('material.create') });
  const codeGate = materialReceiveCodeGate({ ...actionBase, globalAllowed: can('erp.confirm') });
  const publishGate = materialPublishGate({
    ...actionBase, globalAllowed: can('material.publish'), currentVersion: material?.current_version ?? null,
  });

  const category = material?.mat_group_id
    ? (categories.data ?? []).find((node) => node.id === material.mat_group_id) ?? null
    : null;

  function reloadAll() {
    void detail.reload();
    onChanged();
  }

  async function submit() {
    if (!material) return;
    const target = material.id;
    const ok = await run(
      () => api.post<MaterialDetail>(`/md/materials/${target}/submit`),
      '已提交，状态变为「待发号」；等待 ERP 发号后回来回填编码',
    );
    if (!ok) return;
    setSubmitOpen(false);
    if (activeIdRef.current !== target) return;   // 期间切走了：不刷新别人的面板
    reloadAll();
  }

  async function receiveCode() {
    if (!material) return;
    const target = material.id;
    const code = codeInput.trim();
    if (!/^[1-9]\d{10}$/.test(code)) {
      setCodeError(ERRORS['11']);
      return;
    }
    setCodeError('');
    const ok = await run(
      () => api.post<MaterialDetail>(`/md/materials/${target}/receive-code`, { mat_code: code }),
      `编码已回填：${code}`,
    );
    if (activeIdRef.current !== target) return;
    if (ok) { setCodeOpen(false); setCodeInput(''); }
    reloadAll();
  }

  async function publish() {
    if (!material) return;
    const target = material.id;
    await run(
      () => api.post<MaterialDetail>(`/md/materials/${target}/publish`),
      '已发布',
    );
    if (activeIdRef.current !== target) return;
    setPublishOpen(false);
    reloadAll();
  }

  if (detail.error) {
    return <div className="notice"><AlertTriangle size={15} /><span>物料详情读取失败：{detail.error.message}</span></div>;
  }

  if (!material) {
    return <div className="wb-detail-list" style={{ opacity: 0.7 }}>
      <div className="wb-inspector-subtitle">正在加载物料 {objectId} 的详情…</div>
    </div>;
  }

  const publishedLocked = Boolean(material.current_version);

  return <>
    <dl className="wb-detail-list">
      <dt>编码</dt><dd className="mono">{material.mat_code ?? '（待发号）'}</dd>
      <dt>分类</dt>
      <dd>{category ? <><span className="mono">{category.node_code}</span> {category.node_name}</> : '—'}</dd>
      <dt>基本单位</dt><dd>{uomLabel(material.base_uom)}</dd>
      <dt>供应属性</dt><dd>{dictLabel('SUP_TYPE', material.sup_type)}</dd>
      <dt>物料类型</dt><dd>{dictLabel('MAT_TYPE', material.mat_type)}</dd>
      <dt>固定资产</dt>
      <dd>{material.is_fixed_asset === null || material.is_fixed_asset === undefined
        ? <span title="历史数据没有这一项，需要有人明确判定；未确认时组织表导出会被拦下">
          <Badge tone="orange">未确认</Badge>
        </span>
        : assetFlagText(material.is_fixed_asset)}</dd>
      <dt>版本</dt><dd>{material.current_version ?? '未发布'}</dd>
      <dt>状态</dt><dd><Badge tone={materialStatusTone(material.status)}>{materialStatusLabel(material.status)}</Badge></dd>
      <dt>更新时间</dt><dd className="mono">{formatStamp(material.updated_at)}</dd>
      <dt>你的权限</dt>
      <dd className="wb-chips">
        {capabilities.filter((cap) => ['object.read', 'content.edit', 'object.lifecycle'].includes(cap))
          .map((cap) => <span key={cap} className="wb-chip">{cap === 'content.edit' ? '改内容' : cap === 'object.lifecycle' ? '生命周期' : '可读'}</span>)}
      </dd>
    </dl>

    <div className="wb-inspector-actions">
      {/* 已发布：编辑入口**消失**（不是变灰）——变灰的按钮会让人反复点、反复猜 */}
      {!publishedLocked && editGate.allowed && <Button size="sm" onClick={() => setEditOpen(true)}>
        <PencilLine size={13} />编辑
      </Button>}
      {material.status === 'draft' && <Button
        size="sm"
        variant="secondary"
        disabled={!submitGate.allowed || pending}
        title={submitGate.reason}
        onClick={() => setSubmitOpen(true)}
      ><Send size={13} />提交待发号</Button>}
      {material.status === 'pending_code' && <Button
        size="sm"
        variant="secondary"
        disabled={!codeGate.allowed || pending}
        title={codeGate.reason}
        onClick={() => { setCodeInput(''); setCodeError(''); setCodeOpen(true); }}
      ><Barcode size={13} />回填编码</Button>}
      {material.status === 'active' && !publishedLocked && <Button
        size="sm"
        disabled={!publishGate.allowed || pending}
        title={publishGate.reason}
        onClick={() => setPublishOpen(true)}
      ><CheckCircle2 size={13} />发布</Button>}
      {extraActions}
    </div>

    {/* 不可用原因：光把按钮变灰、不写为什么，用户只能猜 */}
    {(!editGate.allowed && !publishedLocked && material.status === 'draft' && !can('material.edit'))
      && <div className="hint" style={{ marginTop: 6 }}>{editGate.reason}</div>}

    <div className="notice" style={{ marginTop: 10 }}>
      <Info size={14} />
      <div>
        <div><b>提交只推进这一个物料</b>：状态变「待发号」后等 ERP 发号，再回到这里回填编码。
          它<b>不会</b>创建申请单、也<b>不会</b>导出基础表。</div>
        <div style={{ marginTop: 4 }}>
          正式发起与 ERP 双表（基础表 + 组织公共信息表）都在「流程中心」办理：
          <Button
            size="sm"
            variant="ghost"
            onClick={() => tabs.open({ kind: 'page', title: '流程中心', route: '/release-center', closable: true })}
          ><FileClock size={13} />打开流程中心<ArrowRight size={13} /></Button>
          <span className="hint">（旧「物料发布申请」已收进管理员暂存区，只留历史单据查阅）</span>
        </div>
        <div className="hint" style={{ marginTop: 4 }}>
          附件（图纸/三维模型/规格书）在工作区**还没有接**，本轮不提供入口。
        </div>
      </div>
    </div>

    {editOpen && <MaterialEditDialog
      open={editOpen}
      material={material}
      onClose={() => setEditOpen(false)}
      notify={notify}
      onSaved={(latest) => {
        // 用服务端返回的对象直接回填，避免"保存成功但界面还是旧值"
        detail.setData({ ...material, ...latest } as MaterialDetail);
        reloadAll();
      }}
    />}

    <Modal
      open={submitOpen}
      onClose={() => setSubmitOpen(false)}
      title="提交物料，等待 ERP 发号？"
      description={`${material.mat_name}（${material.mat_spec}）`}
      footer={<>
        <Button variant="secondary" onClick={() => setSubmitOpen(false)}>取消</Button>
        <Button loading={pending} onClick={() => void submit()}>确认提交</Button>
      </>}
    >
      <div className="notice"><Info size={15} /><div>
        <div>提交后状态从「草稿」变为「<b>待发号</b>」，等待 ERP 发号。</div>
        <div style={{ marginTop: 4 }}>这一步<b>不会</b>创建发布申请，也<b>不会</b>导出基础表；
          要一次提交多颗并走 ERP 双表，请从「流程中心 → 发起发布」办理。</div>
      </div></div>
    </Modal>

    <Modal
      open={codeOpen}
      onClose={() => setCodeOpen(false)}
      title="回填 ERP 编码"
      description={`${material.mat_name}（${material.mat_spec}）`}
      footer={<>
        <Button variant="secondary" onClick={() => setCodeOpen(false)}>取消</Button>
        <Button loading={pending} onClick={() => void receiveCode()}>确认回填</Button>
      </>}
    >
      <Field label="ERP 物料编码" required
        hint="11 位：1 位财务大类 + 10 位流水。格式错误或编码已被占用时，状态不会推进。"
        error={codeError}>
        <Input
          value={codeInput}
          onChange={(event) => { setCodeInput(event.target.value.trim()); setCodeError(''); }}
          placeholder="例如 10000007716"
          inputMode="numeric"
          maxLength={11}
        />
      </Field>
      <div className="hint">本机没有真实 ERP 连接；体验时请使用<b>明确标注为模拟</b>的编码，不要当成真实发号结果。</div>
    </Modal>

    <Modal
      open={publishOpen}
      onClose={() => setPublishOpen(false)}
      title="确认发布这个物料？"
      description={`${material.mat_code ?? ''} ${material.mat_name}（${material.mat_spec}）`}
      footer={<>
        <Button variant="secondary" onClick={() => setPublishOpen(false)}>取消</Button>
        <Button loading={pending} onClick={() => void publish()}>确认发布</Button>
      </>}
    >
      <div className="notice"><Info size={15} /><div>
        发布后生成正式版本并锁定内容：<b>编辑入口会消失</b>，后续修改从已发布版「升版」起草，不走通用变更单。
        版本号由服务端按规则生成（首次发布为 <span className="mono">A010</span>），界面不预设。
      </div></div>
    </Modal>
  </>;
}
