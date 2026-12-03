import { useState, type ReactNode } from 'react';
import { FileText, GitBranch, Package } from 'lucide-react';
import type { BomStatus, ControlledDocument, Material, MaterialAuditEntry, MaterialRevision } from '../../../shared/types';
import { Badge, Tabs, KeyValue } from '../../components/ui';
import { InspectorSection, ObjectInspector, WorkspaceState } from '../../components/workspaces';
import { useDictLabel, useUomLabel } from '../material/dicts';
import '../../workspaces.css';

/**
 * 物料对象检查器。
 * 只读展示；所有会改变数据的动作由调用方以回调传入，组件自身不发请求。
 * 五个标签：概要、版本、关联文件、用于何处、变更留痕。
 */

export type MaterialWhereUsedEntry = {
  id: string;
  materialId: number;
  productCode?: string;
  productName?: string;
  bomVersionId: number;
  version: string;
  track?: 'D' | 'T';
  status: BomStatus;
  packageNo?: string | null;
  releaseDate?: string | null;
  source: 'released' | 'working';
  lineId: number;
  parentFmNo?: string | null;
  parentName?: string | null;
  qty: number;
  unit?: string;
  reference?: string | null;
};

export type MaterialInspectorTab = 'overview' | 'revisions' | 'documents' | 'whereUsed' | 'audit';

export type MaterialInspectorProps = {
  material: Material | null;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onClose?: () => void;
  actions?: ReactNode;
  activeTab?: MaterialInspectorTab;
  onTabChange?: (tab: MaterialInspectorTab) => void;
  documents?: ControlledDocument[];
  documentsLoading?: boolean;
  whereUsed?: MaterialWhereUsedEntry[] | null;
  whereUsedLoading?: boolean;
  whereUsedScope?: 'released' | 'working';
  onWhereUsedScopeChange?: (scope: 'released' | 'working') => void;
  onOpenWhereUsed?: (entry: MaterialWhereUsedEntry) => void;
  onOpenDocument?: (document: ControlledDocument) => void;
  audit?: MaterialAuditEntry[];
  onUpgradeMaturity?: (revision: MaterialRevision) => void;
};

const LEVEL_LABEL: Record<string, string> = {
  A: 'A 核心物料（批次+SN 管控）',
  B: 'B 批次管控（单价 ＞1000）',
  C: 'C 低价值（单价 ＜1000）',
  D: 'D 物资',
};

const MATURITY_LABEL: Record<string, string> = {
  T1: 'T1 原型机',
  T2: 'T2 试产',
  T3: 'T3 量产',
};

export function MaterialInspector({
  material, loading = false, error = null, onRetry, onClose, actions,
  activeTab, onTabChange,
  documents = [], documentsLoading = false,
  whereUsed = null, whereUsedLoading = false,
  whereUsedScope = 'released', onWhereUsedScopeChange,
  onOpenWhereUsed, onOpenDocument,
  audit = [], onUpgradeMaturity,
}: MaterialInspectorProps) {
  const [internalTab, setInternalTab] = useState<MaterialInspectorTab>('overview');
  // 字典中文名：后端存代码（pcs / PURCHASED），现场认「个」「采购件」
  const dictLabel = useDictLabel();
  const uomLabel = useUomLabel();
  const tab = activeTab ?? internalTab;
  const setTab = (next: MaterialInspectorTab) => { setInternalTab(next); onTabChange?.(next); };

  if (!material) {
    return <ObjectInspector
      label="物料详情"
      loading={loading}
      error={error}
      onRetry={onRetry}
      onClose={onClose}
      isEmpty={!loading && !error}
      emptyTitle="未选择物料"
      emptyHint="在左侧台账中选择一个物料，可查看属性、版本、关联文件与被用于何处。"
    />;
  }

  const revisions = material.revisions ?? [];
  const released = revisions.filter((item) => item.revisionNo);
  const edit = revisions.find((item) => !item.revisionNo);
  const usageCount = whereUsedScope === 'released'
    ? (whereUsed ?? []).filter((entry) => entry.source === 'released').length
    : (whereUsed?.length ?? 0);

  return <ObjectInspector
    label="物料详情"
    loading={loading}
    error={error}
    onRetry={onRetry}
    onClose={onClose}
    title={material.materialNo ?? '待取号'}
    subtitle={`${material.name}${material.spec ? ` · ${material.spec}` : ''}`}
    badges={<>
      <Badge>{material.lifecycle}</Badge>
      <Badge tone="gray">{material.categoryName ?? '—'}</Badge>
      {material.latestRevision && <Badge tone="green">{material.latestRevision}-{material.latestMaturity}</Badge>}
      {edit && <Badge tone="orange">修改中</Badge>}
    </>}
    readOnly
    readOnlyNote="此处只读展示；编辑、发布、升版请使用调用方提供的入口。"
    actions={actions}
  >
    <Tabs<MaterialInspectorTab>
      value={tab}
      onChange={setTab}
      items={[
        { value: 'overview', label: '概要' },
        { value: 'revisions', label: '版本', count: released.length },
        { value: 'documents', label: '文件', count: documents.length },
        { value: 'whereUsed', label: '用于何处', count: usageCount },
        { value: 'audit', label: '留痕', count: audit.length },
      ]}
    />

    {tab === 'overview' && <>
      <InspectorSection title="基本属性">
        <dl className="key-values">
          <KeyValue label="料号">{material.materialNo ?? '尚未取号（提交后生成）'}</KeyValue>
          <KeyValue label="名称">{material.name}</KeyValue>
          <KeyValue label="规格型号">{material.spec || '—'}</KeyValue>
          <KeyValue label="分类">{material.categoryName ?? '—'}</KeyValue>
          <KeyValue label="级别">{LEVEL_LABEL[material.level] ?? material.level}</KeyValue>
          <KeyValue label="供应属性"><span title={material.supplyType}>{dictLabel('SUP_TYPE', material.supplyType)}</span></KeyValue>
          <KeyValue label="单位"><span title={material.unit}>{uomLabel(material.unit)}</span></KeyValue>
          <KeyValue label="单价">{material.unitPrice == null ? '—' : `¥ ${material.unitPrice}`}</KeyValue>
          <KeyValue label="归属人">{material.owner}</KeyValue>
          <KeyValue label="图纸号">{material.drawingNo || '—'}</KeyValue>
          <KeyValue label="当前状态">{material.lifecycle}</KeyValue>
        </dl>
      </InspectorSection>
      {material.keyAttributes && <InspectorSection title="关键属性" collapsible defaultOpen>
        <p className="wb-inspector-subtitle">{material.keyAttributes}</p>
      </InspectorSection>}
      <InspectorSection title="记录信息" collapsible defaultOpen={false}>
        <dl className="key-values">
          <KeyValue label="内部唯一码"><span className="mono">{material.uid}</span></KeyValue>
          <KeyValue label="创建时间">{material.createdAt}</KeyValue>
          <KeyValue label="更新时间">{material.updatedAt}</KeyValue>
          <KeyValue label="引用计数">工作版本 {material.usedInWorking ?? 0} · 发布快照 {material.usedInReleased ?? 0}</KeyValue>
        </dl>
      </InspectorSection>
    </>}

    {tab === 'revisions' && <InspectorSection
      title="版本与成熟度"
      description="版本号由发布产生，A010 起每次 +10；成熟度只升不降，且不改变版本内容。"
      count={revisions.length}
      isEmpty={revisions.length === 0}
      empty="尚未发布任何版本。提交取号并发布后会生成 A010-T1。"
    >
      <div className="wb-inspector-list">
        {revisions.map((revision) => (
          <div key={revision.id} className="wb-compare-card">
            <h3 className="mono">
              {revision.revisionNo ? `${material.materialNo}/${revision.revisionNo}` : `${material.materialNo ?? '待取号'}（修改中）`}
            </h3>
            <div className="wb-inspector-badges" style={{ marginTop: 6 }}>
              {revision.maturity && <Badge tone="green">{MATURITY_LABEL[revision.maturity]}</Badge>}
              <Badge tone={revision.status === '冻结' ? 'green' : revision.status === '作废' ? 'gray' : 'orange'}>{revision.status}</Badge>
              {!revision.revisionNo && <Badge tone="orange">编辑态</Badge>}
            </div>
            <dl style={{ marginTop: 8 }}>
              <dt>规格</dt><dd>{revision.spec || '—'}</dd>
              {revision.releasedAt && <><dt>发布于</dt><dd>{revision.releasedAt} · {revision.releasedBy ?? '—'}</dd></>}
              {revision.changeReason && <><dt>变更原因</dt><dd>{revision.changeReason}</dd></>}
            </dl>
            {onUpgradeMaturity && revision.status === '冻结' && revision.maturity !== 'T3' && (
              <button type="button" className="link-button" onClick={() => onUpgradeMaturity(revision)}>
                <GitBranch size={12} aria-hidden /> 升级成熟度
              </button>
            )}
          </div>
        ))}
      </div>
    </InspectorSection>}

    {tab === 'documents' && <InspectorSection
      title="关联文件"
      description="按文档登记的物料关联展示；状态流转在资料库中完成。"
      count={documents.length}
      isEmpty={!documentsLoading && documents.length === 0}
      empty="该物料尚未关联任何受控文件。"
    >
      {documentsLoading
        ? <WorkspaceState kind="loading" compact title="正在读取关联文件" />
        : <div className="wb-inspector-list">
          {documents.map((document) => <button
            key={document.id}
            type="button"
            className="wb-tree-row"
            onClick={() => onOpenDocument?.(document)}
            disabled={!onOpenDocument}
          >
            <FileText size={14} aria-hidden />
            <span className="wb-tree-main">
              <span className="wb-tree-primary"><span>{document.name}</span></span>
              <span className="wb-tree-secondary">
                <span>{document.documentNo} · {document.version}</span>
                <span>{document.documentType}</span>
              </span>
            </span>
            <Badge>{document.status}</Badge>
          </button>)}
        </div>}
    </InspectorSection>}

    {tab === 'whereUsed' && <InspectorSection
      title="用于何处"
      description="默认反查已发布快照，答案对应受控基线；工作版本会包含尚未发布的草稿结构。"
      action={<Tabs
        value={whereUsedScope}
        onChange={(value) => onWhereUsedScopeChange?.(value)}
        items={[{ value: 'released', label: '已发布' }, { value: 'working', label: '工作版本' }]}
      />}
      isEmpty={!whereUsedLoading && usageCount === 0}
      empty={whereUsedScope === 'released'
        ? '该物料没有被任何已发布清单引用。若刚发布，请刷新后重试。'
        : '该物料没有出现在任何工作版本清单中。'}
    >
      {whereUsedLoading
        ? <WorkspaceState kind="loading" compact title="正在反查引用" />
        : <div className="wb-inspector-list">
          {(whereUsed ?? []).filter((entry) => whereUsedScope === 'working' || entry.source === 'released').map((entry) => <button
            key={entry.id}
            type="button"
            className="wb-tree-row"
            onClick={() => onOpenWhereUsed?.(entry)}
            disabled={!onOpenWhereUsed}
          >
            <Package size={14} aria-hidden />
            <span className="wb-tree-main">
              <span className="wb-tree-primary">
                <span>{[entry.productCode, entry.productName].filter(Boolean).join(' · ') || '未知产品'}</span>
              </span>
              <span className="wb-tree-secondary">
                <span>{entry.version} · {entry.status}</span>
                <span>父项 {entry.parentFmNo || '顶层'}{entry.parentName ? ` · ${entry.parentName}` : ''}</span>
                <span>用量 {entry.qty}{entry.unit ? ` ${entry.unit}` : ''}</span>
                {entry.reference && <span>位号 {entry.reference}</span>}
              </span>
            </span>
            <span className="wb-tree-meta">
              <Badge tone={entry.source === 'released' ? 'green' : 'orange'}>{entry.source === 'released' ? '发布快照' : '工作版本'}</Badge>
            </span>
          </button>)}
        </div>}
    </InspectorSection>}

    {tab === 'audit' && <InspectorSection
      title="变更留痕"
      description="字段级记录：谁、何时、改了什么、为什么。留痕只增不改。"
      count={audit.length}
      isEmpty={audit.length === 0}
      empty="暂无变更记录。"
    >
      <div className="wb-inspector-list">
        {audit.map((entry) => (
          <div key={entry.id} className="wb-compare-card">
            <h3>{entry.field}</h3>
            <dl style={{ marginTop: 6 }}>
              <dt>变更</dt><dd>{entry.oldValue ?? '—'} → {entry.newValue ?? '—'}</dd>
              <dt>原因</dt><dd>{entry.reason || '—'}</dd>
              <dt>操作</dt><dd>{entry.actor} · {entry.source} · {entry.at}</dd>
            </dl>
          </div>
        ))}
      </div>
    </InspectorSection>}
  </ObjectInspector>;
}
