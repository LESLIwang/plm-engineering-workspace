import { Fragment, useState } from 'react';
import { ArrowRightLeft, ChevronDown, ChevronRight, GitCompare, TriangleAlert, X } from 'lucide-react';
import type { BomLine } from '../../../shared/types';
import { Badge, Button, Checkbox, Select } from '../../components/ui';
import { WorkspaceState } from '../../components/workspaces';
import type { BomCompareCandidate, BomCompareChangeType, BomCompareItem, BomCompareResult } from './compareTypes';
import {
  changeTypeLabel,
  changeTypeTone,
  compareFieldLabel,
  filterCompareItems,
  formatCompareValue,
  summarizeResult,
} from './compareViewModel';
import '../../workspaces.css';

 
export type BomCompareViewProps = {
  /** 可选版本，供左右选择器使用 */
  candidates: BomCompareCandidate[];
  /** 可选的目标候选；用于限制为源版本同产品 */
  rightCandidates?: BomCompareCandidate[];
  leftId: number | null;
  rightId: number | null;
  result: BomCompareResult | null;
  /** 首次读取候选或结果时的加载状态 */
  loading?: boolean;
  /** 正在计算对照 */
  comparing?: boolean;
  error?: string | null;
  onSelectLeft: (id: number | null) => void;
  onSelectRight: (id: number | null) => void;
  onCompare: () => void;
  onRetry?: () => void;
  onClose?: () => void;
  emptyHint?: string;
  className?: string;
};

const ALL_TYPES: BomCompareChangeType[] = ['added', 'removed', 'changed', 'unchanged'];

export function BomCompareView({
  candidates, rightCandidates, leftId, rightId, result, loading = false, comparing = false, error = null,
  onSelectLeft, onSelectRight, onCompare, onRetry, onClose,
  emptyHint = '选择同一产品的两个已发布版本，比较其受控快照结构。', className = '',
}: BomCompareViewProps) {
  const [changesOnly, setChangesOnly] = useState(false);
  const [types, setTypes] = useState<BomCompareChangeType[]>([]);
  const [expandedKeys, setExpandedKeys] = useState<string[]>([]);

  const canCompare = leftId !== null && rightId !== null && leftId !== rightId && !comparing;
  const summary = result ? summarizeResult(result) : null;
  const visibleItems = result ? filterCompareItems(result.items, { changesOnly, types }) : [];

  function toggleType(type: BomCompareChangeType) {
    setTypes(current => current.includes(type) ? current.filter(item => item !== type) : [...current, type]);
  }

  function toggleRow(key: string) {
    setExpandedKeys(current => current.includes(key) ? current.filter(item => item !== key) : [...current, key]);
  }

  return <div className={`wb-compare ${className}`}>
    <header className="wb-compare-head">
      <div>
        <h2>BOM 对照</h2>
        <p>只比较同一产品的两个受控快照。跨父级变化按删除加新增展示，不识别完整移动；可用已作废的历史版本作为对照基线。</p>
      </div>
      {onClose && <Button variant="secondary" size="sm" onClick={onClose}><X size={14} />关闭对照</Button>}
    </header>

    <div className="wb-compare-selectbar">
      <label>
        <span>源版本（左）</span>
        <Select value={leftId === null ? '' : String(leftId)} onChange={event => onSelectLeft(event.target.value ? Number(event.target.value) : null)} disabled={loading || comparing}>
          <option value="">选择源版本</option>
          {candidates.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </Select>
      </label>
      <ArrowRightLeft size={16} className="wb-compare-arrow" aria-hidden />
      <label>
        <span>目标版本（右）</span>
        <Select value={rightId === null ? '' : String(rightId)} onChange={event => onSelectRight(event.target.value ? Number(event.target.value) : null)} disabled={loading || comparing}>
          <option value="">选择目标版本</option>
          {(rightCandidates ?? candidates).map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </Select>
      </label>
      <Button onClick={onCompare} disabled={!canCompare} loading={comparing}><GitCompare size={15} />开始对照</Button>
    </div>

    {error
      ? <WorkspaceState kind="error" title="对照未完成" description={error} onRetry={onRetry} />
      : loading
        ? <WorkspaceState kind="loading" title="正在读取可对照版本" />
        : !result
          ? <WorkspaceState kind="empty" title="尚未开始对照" description={emptyHint} />
          : <>
            <div className="wb-compare-versus">
              <CompareVersionCard title="源版本" head={result.left} />
              <ArrowRightLeft size={16} className="wb-compare-arrow" aria-hidden />
              <CompareVersionCard title="目标版本" head={result.right} />
            </div>

            {summary && <div className="wb-compare-summary">
              <span className="wb-compare-chip wb-compare-chip-added">新增<strong>{summary.added}</strong></span>
              <span className="wb-compare-chip wb-compare-chip-removed">删除<strong>{summary.removed}</strong></span>
              <span className="wb-compare-chip wb-compare-chip-changed">变化<strong>{summary.changed}</strong></span>
              <span className="wb-compare-chip">未变化<strong>{summary.unchanged}</strong></span>
              {summary.ambiguous > 0 && <span className="wb-compare-chip wb-compare-chip-ambiguous">歧义<strong>{summary.ambiguous}</strong>组</span>}
            </div>}

            {result.ambiguities.length > 0 && <div className="wb-compare-ambiguous">
              <h3><TriangleAlert size={13} />存在无法唯一配对的事例</h3>
              {result.ambiguities.map(item => <div className="wb-compare-ambiguous-item" key={item.key}>
                <div>{item.path} · 物料 {item.materialId} · 位号 {item.reference || '空'} · 源版本 {item.leftLines.length} 行 / 目标版本 {item.rightLines.length} 行</div>
                <div>{item.reason}</div>
              </div>)}
              <div className="wb-compare-ambiguous-item">歧义组只做数量提示，不猜测行与行的对应关系；请回到清单逐行确认。</div>
            </div>}

            <div className="wb-compare-filter">
              <Checkbox label="仅看差异" checked={changesOnly} onChange={event => setChangesOnly(event.target.checked)} />
              <span>变化类型：</span>
              {ALL_TYPES.map(type => <button
                key={type}
                type="button"
                className={`wb-compare-chip ${types.includes(type) ? 'wb-compare-chip-active' : ''}`}
                aria-pressed={types.includes(type)}
                onClick={() => toggleType(type)}
              >{changeTypeLabel(type)}</button>)}
              <span className="wb-home-count">显示 {visibleItems.length} / {result.items.length} 行</span>
            </div>

            {visibleItems.length === 0
              ? <WorkspaceState kind="empty" compact title={result.items.length ? '当前筛选条件下没有对照结果' : '没有可对照的行'} description={result.items.length ? '可以取消变化类型筛选，或关闭“仅看差异”。' : '两个版本至少有一侧没有任何清单行。'} />
              : <div className="wb-compare-table-wrap">
                <table className="wb-compare-table">
                  <thead><tr>
                    <th>变化</th><th>结构路径</th><th>物料</th><th>料号 / 位号</th><th>用量</th><th>差异字段</th>
                  </tr></thead>
                  <tbody>{visibleItems.map(item => {
                    const expanded = expandedKeys.includes(item.key);
                    const line = item.right ?? item.left;
                    return <Fragment key={item.key}>
                      <tr
                        className="wb-compare-row"
                        aria-expanded={expanded}
                        onClick={() => toggleRow(item.key)}
                      >
                        <td><Badge tone={changeTypeTone(item.changeType)}>{changeTypeLabel(item.changeType)}</Badge></td>
                        <td><ComparePath path={item.path} /></td>
                        <td>
                          <span className="cell-main">{line?.fmNo || (line ? `物料 ${line.materialId}` : '—')}</span>
                          <span className="cell-sub">{line?.materialName || '—'}</span>
                        </td>
                        <td className="mono">{line?.materialNumber || '无料号'}<span className="cell-sub">{line?.reference || '无位号'}</span></td>
                        <td>{line ? `${line.qty} ${line.unit}` : '—'}</td>
                        <td>
                          {item.changes.length
                            ? `${item.changes.length} 个字段${expanded ? '' : '，点击查看'}`
                            : item.changeType === 'unchanged' ? '一致' : '整行差异'}
                          {expanded ? <ChevronDown size={12} style={{ marginLeft: 4, verticalAlign: -2 }} /> : <ChevronRight size={12} style={{ marginLeft: 4, verticalAlign: -2 }} />}
                        </td>
                      </tr>
                      {expanded && <tr className="wb-compare-detail">
                        <td colSpan={6}>
                          <div className="wb-compare-detail-inner">
                            {item.changes.length > 0 && <table className="wb-compare-fields">
                              <thead><tr><th>字段</th><th>源版本</th><th>目标版本</th></tr></thead>
                              <tbody>{item.changes.map(change => <tr key={`${item.key}-${change.field}`}>
                                <td>{change.label || compareFieldLabel(change.field)}</td>
                                <td className="wb-compare-before">{formatCompareValue(change.before)}</td>
                                <td className="wb-compare-after">{formatCompareValue(change.after)}</td>
                              </tr>)}</tbody>
                            </table>}
                            {item.changes.length === 0 && line && <table className="wb-compare-fields">
                              <tbody>{lineFacts(line).map(fact => <tr key={fact.label}>
                                <td>{fact.label}</td><td colSpan={2}>{fact.value}</td>
                              </tr>)}</tbody>
                            </table>}
                            {item.note && <div className="wb-compare-limits">{item.note}</div>}
                          </div>
                        </td>
                      </tr>}
                    </Fragment>;
                  })}</tbody>
                </table>
              </div>}

            <div className="wb-compare-limits">
              {result.limitations?.length
                ? result.limitations.map(item => <div key={item}>{item}</div>)
                : <div>口径说明：跨父级变化按删除加新增展示，不识别完整移动；物料或位号改变同样按删除加新增展示。</div>}
            </div>
          </>}
  </div>;
}

function CompareVersionCard({ title, head }: { title: string; head: BomCompareResult['left'] }) {
  return <div className="wb-compare-card">
    <h3>{title} · {head.version}</h3>
    <dl>
      <dt>产品</dt><dd>{[head.productCode, head.productName].filter(Boolean).join(' · ') || '—'}</dd>
      <dt>轨 / 状态</dt><dd>{head.track} 轨 · {head.status}</dd>
      <dt>发布包</dt><dd>{head.packageNo || '未发布'}</dd>
      <dt>发布日期</dt><dd>{head.releaseDate || '—'}</dd>
    </dl>
  </div>;
}

function ComparePath({ path }: { path: string }) {
  const segments = path.split('/').map(segment => segment.trim()).filter(Boolean);
  if (!segments.length) return <span className="wb-compare-path">—</span>;
  return <div className="wb-compare-path">
    {segments.map((segment, index) => <Fragment key={`${segment}-${index}`}>
      {index > 0 && <span>/</span>}
      {segment}
    </Fragment>)}
  </div>;
}

function lineFacts(line: BomLine): { label: string; value: string }[] {
  return [
    { label: '功能物料', value: formatCompareValue(line.fmNo) },
    { label: '物料名称', value: formatCompareValue(line.materialName) },
    { label: '料号', value: formatCompareValue(line.materialNumber) },
    { label: '规格', value: formatCompareValue(line.materialSpec) },
    { label: '位号', value: formatCompareValue(line.reference) },
    { label: '用量', value: `${line.qty} ${line.unit}` },
    { label: '损耗率', value: `${line.lossRate}%` },
    { label: '专业域', value: line.domain },
    { label: '图纸号', value: formatCompareValue(line.drawingNo) },
    { label: '最后变更单', value: formatCompareValue(line.lastEcn) },
    { label: '试产特采', value: line.specialFlag ? '是' : '否' },
    { label: '备注', value: formatCompareValue(line.remark) },
  ];
}
