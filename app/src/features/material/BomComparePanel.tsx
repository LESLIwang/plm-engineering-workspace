import { useState } from 'react';
import { ArrowLeft, ArrowRight, Equal, Minus, Plus } from 'lucide-react';
import type { MaterialBomCompareItem, MaterialBomCompareResult } from '../../../shared/types';
import { Badge, Button } from '../../components/ui';

const TONE: Record<MaterialBomCompareItem['changeType'], { label: string; className: string; icon: any }> = {
  added: { label: '新增', className: 'cmp-added', icon: Plus },
  removed: { label: '删除', className: 'cmp-removed', icon: Minus },
  changed: { label: '变更', className: 'cmp-changed', icon: ArrowRight },
  same: { label: '相同', className: 'cmp-same', icon: Equal },
};

function tag(meta: { revisionNo: string | null; maturity: string | null }) {
  if (!meta.revisionNo) return '修改中';
  return meta.maturity ? `${meta.revisionNo}-${meta.maturity}` : meta.revisionNo;
}

/**
 * 物料级 BOM 对照结果。
 * 默认只看差异——工程上看对照就是为了找变化，未变行只会稀释注意力；
 * 需要核对全量时再打开「显示未变行」。
 */
export function BomComparePanel({ result, onExit }: { result: MaterialBomCompareResult; onExit: () => void }) {
  const [showSame, setShowSame] = useState(false);
  const { summary } = result;
  const rows = showSame ? result.items : result.items.filter((item) => item.changeType !== 'same');

  return <>
    <div className="bom-head">
      <h2>BOM 对照</h2>
      <div className="obj-badges">
        <Badge tone="gray">{tag(result.left)} <ArrowRight size={11} /> {tag(result.right)}</Badge>
      </div>
      <Button size="sm" variant="secondary" onClick={onExit}><ArrowLeft size={14} />返回当前版本</Button>
    </div>

    <div className="cmp-summary">
      <span className="cmp-chip cmp-added">新增 <b>{summary.added}</b></span>
      <span className="cmp-chip cmp-removed">删除 <b>{summary.removed}</b></span>
      <span className="cmp-chip cmp-changed">变更 <b>{summary.changed}</b>
        {summary.versionChanged > 0 && <em>（其中仅子件版本换版 {summary.versionChanged}）</em>}
      </span>
      <span className="cmp-chip cmp-same">相同 <b>{summary.same}</b></span>
      <span className="cmp-total">左 {summary.leftLines} 行 / 右 {summary.rightLines} 行</span>
      <label className="cmp-toggle">
        <input type="checkbox" checked={showSame} onChange={(event) => setShowSame(event.target.checked)} />
        显示未变行
      </label>
    </div>

    {result.ambiguities.length > 0 && (
      <div className="cmp-ambiguity">
        <strong>需要人工确认（{result.ambiguities.length} 处）</strong>
        {result.ambiguities.map((item, index) => (
          <p key={index}>{item.parentPath}：{item.message}</p>
        ))}
      </div>
    )}

    {rows.length === 0 ? (
      <div className="empty-state" style={{ padding: '36px 20px' }}>
        <h3>两个版本的结构完全一致</h3>
        <p>没有新增、删除、字段变化，也没有子件版本换版。</p>
      </div>
    ) : (
      <table className="bom-table cmp-table">
        <thead>
          <tr><th>变化</th><th>层级</th><th>结构路径</th><th>明细</th></tr>
        </thead>
        <tbody>
          {rows.map((item) => {
            const tone = TONE[item.changeType];
            const Icon = tone.icon;
            return (
              <tr key={item.key} className={tone.className}>
                <td className="cmp-type">
                  <span className={`cmp-badge ${tone.className}`}><Icon size={11} />{tone.label}</span>
                  {item.versionOnly && <span className="cmp-star" title="只有子件版本变了">换版</span>}
                </td>
                <td className="mono muted bom-level">{item.depth}</td>
                <td>
                  <span style={{ paddingLeft: Math.max(0, item.depth - 1) * 14 }}>{item.path}</span>
                  {item.note && <span className="cmp-note">{item.note}</span>}
                </td>
                <td>
                  {item.changes.length === 0
                    ? <span className="muted">{item.changeType === 'added' ? '新加入本版本' : item.changeType === 'removed' ? '本版本已移除' : '—'}</span>
                    : <span className="cmp-changes">
                      {item.changes.map((change) => (
                        <span key={change.field} className="cmp-change">
                          {change.label}
                          <b className="cmp-before">{change.before ?? '—'}</b>
                          <ArrowRight size={10} />
                          <b className="cmp-after">{change.after ?? '—'}</b>
                        </span>
                      ))}
                    </span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    )}

    <p className="data-note">
      对照只比较两个版本自己的 BOM 行。物料在结构中的位置发生变化（换到另一个父件下）会按"删除 + 新增"呈现，不做"移动"推断。
    </p>
  </>;
}
