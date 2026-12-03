import type { ReactNode } from 'react';
import type { BomLine, BomVersion } from '../../../shared/types';
import { Badge, KeyValue } from '../../components/ui';
import { InspectorSection, ObjectInspector } from '../../components/workspaces';
import '../../workspaces.css';

 
export type BomInspectorProps = {
  mode: 'version' | 'line';
  version: BomVersion | null;
  line?: BomLine | null;
  /** 行模式下的父行，用于展示结构归属 */
  parentLine?: BomLine | null;
  /** 行模式下的结构路径，例如“整机 / 电源模块 / 风扇” */
  path?: string | null;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onClose?: () => void;
  /** 版本或行的上下文动作，由调用方按状态传入 */
  actions?: ReactNode;
  onSelectParent?: (id: number) => void;
  /** 补充说明，例如门禁口径；不传则不渲染该段 */
  notes?: ReactNode;
};

export function BomInspector({
  mode, version, line = null, parentLine = null, path = null,
  loading = false, error = null, onRetry, onClose, actions, onSelectParent, notes,
}: BomInspectorProps) {
  if (mode === 'line') {
    if (!line) {
      return <ObjectInspector
        label="清单行属性"
        loading={loading}
        error={error}
        onRetry={onRetry}
        onClose={onClose}
        isEmpty={!loading && !error}
        emptyTitle="未选择清单行"
        emptyHint="在中间的结构树中选择一行，可查看料号、位号、用量与结构归属。"
      />;
    }
    return <ObjectInspector
      label="清单行属性"
      loading={loading}
      error={error}
      onRetry={onRetry}
      onClose={onClose}
      title={line.fmNo || `物料 ${line.materialId}`}
      subtitle={line.materialName || '未命名物料'}
      badges={<>
        <Badge>{line.domain}</Badge>
        {line.specialFlag && <Badge tone="orange">试产特采</Badge>}
        <Badge tone={line.materialNumber ? 'gray' : 'red'}>{line.materialNumber ? '有料号' : '无有效料号'}</Badge>
      </>}
      readOnly
      readOnlyNote="此处只读展示；需要修改时使用调用方提供的行编辑入口。"
      actions={actions}
    >
      <InspectorSection title="用量与位号">
        <dl className="key-values">
          <KeyValue label="料号">{line.materialNumber || '—'}</KeyValue>
          <KeyValue label="位号">{line.reference || '—'}</KeyValue>
          <KeyValue label="用量">{line.qty} {line.unit}</KeyValue>
          <KeyValue label="损耗率">{line.lossRate}%</KeyValue>
          <KeyValue label="层级">{line.level}</KeyValue>
          <KeyValue label="替代组">{line.substituteGroup || '—'}</KeyValue>
        </dl>
      </InspectorSection>
      <InspectorSection title="规格与专业域">
        <dl className="key-values">
          <KeyValue label="规格">{line.materialSpec || '—'}</KeyValue>
          <KeyValue label="专业域">{line.domain}</KeyValue>
          <KeyValue label="图纸号">{line.drawingNo || '—'}</KeyValue>
          <KeyValue label="最后变更单">{line.lastEcn}</KeyValue>
          <KeyValue label="试产特采">{line.specialFlag ? '是' : '否'}</KeyValue>
        </dl>
      </InspectorSection>
      <InspectorSection title="结构归属">
        <dl className="key-values">
          <KeyValue label="父项">
            {parentLine
              ? <button
                type="button"
                className="link-button"
                onClick={() => onSelectParent?.(parentLine.id)}
                disabled={!onSelectParent}
              >{parentLine.fmNo || `物料 ${parentLine.materialId}`} · {parentLine.materialName}</button>
              : '顶层行'}
          </KeyValue>
          <KeyValue label="结构路径">{path || '—'}</KeyValue>
        </dl>
      </InspectorSection>
      {line.remark && <InspectorSection title="备注">
        <p className="wb-inspector-subtitle">{line.remark}</p>
      </InspectorSection>}
    </ObjectInspector>;
  }

  if (!version) {
    return <ObjectInspector
      label="版本属性"
      loading={loading}
      error={error}
      onRetry={onRetry}
      onClose={onClose}
      isEmpty={!loading && !error}
      emptyTitle="未选择清单版本"
      emptyHint="在左侧选择一个版本，可查看状态、日期、发布包与可用动作。"
    />;
  }

  return <ObjectInspector
    label="版本属性"
    loading={loading}
    error={error}
    onRetry={onRetry}
    onClose={onClose}
    title={`${version.track}${version.version.replace(version.track, '')}`}
    subtitle={[version.productCode, version.productName].filter(Boolean).join(' · ') || version.code}
    badges={<>
      <Badge>{version.status}</Badge>
      <Badge tone="gray">{version.track} 轨</Badge>
      <Badge tone={version.packageNo ? 'green' : 'gray'}>{version.packageNo ? '已有发布包' : '未发布'}</Badge>
    </>}
    readOnly={version.status !== '草稿'}
    readOnlyNote="该版本已进入评审或之后阶段，工作区只读；历史快照仍可查看与导出。"
    actions={actions}
  >
    <InspectorSection title="版本信息">
      <dl className="key-values">
        <KeyValue label="版本编号">{version.code}</KeyValue>
        <KeyValue label="轨">{version.track === 'D' ? 'D 在研轨' : 'T 试产轨'}</KeyValue>
        <KeyValue label="版本号">{version.version}</KeyValue>
        <KeyValue label="行数">{version.lineCount} 行</KeyValue>
        <KeyValue label="派生来源">{version.sourceVersion || '初始版本'}</KeyValue>
        <KeyValue label="来源变更单">{version.sourceEcn || '—'}</KeyValue>
      </dl>
    </InspectorSection>
    <InspectorSection title="评审与发布">
      <dl className="key-values">
        <KeyValue label="评审结论">{version.reviewResult || '未评审'}</KeyValue>
        <KeyValue label="评审日期">{version.reviewDate || '—'}</KeyValue>
        <KeyValue label="冻结日期">{version.freezeDate || '—'}</KeyValue>
        <KeyValue label="发布日期">{version.releaseDate || '—'}</KeyValue>
        <KeyValue label="发布包号">{version.packageNo || '—'}</KeyValue>
        <KeyValue label="更新时间">{version.updatedAt}</KeyValue>
      </dl>
    </InspectorSection>
    {notes && <InspectorSection title="门禁说明" collapsible defaultOpen={false}>{notes}</InspectorSection>}
    {version.remark && <InspectorSection title="备注" collapsible defaultOpen={false}>
      <p className="wb-inspector-subtitle">{version.remark}</p>
    </InspectorSection>}
  </ObjectInspector>;
}
