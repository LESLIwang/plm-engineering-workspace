import { useEffect } from 'react';
import { AlertTriangle, CheckCircle2, LoaderCircle, ShieldAlert } from 'lucide-react';
import type { MaterialImpact } from '../../../shared/types';
import { useApi } from '../../hooks';

 
export function ImpactPreview({ materialId, action, onBlocked }: {
  materialId: number;
  action: 'publish' | 'revise' | 'obsolete' | 'disable' | 'enable' | 'scrap';
  onBlocked?: (blocked: boolean) => void;
}) {
  // 后端已支持精确动作（disable / scrap），文案能说清"停用会被拒绝"还是"报废会被拒绝"。
  // 只有 enable（恢复）没有对应规则，仍走 obsolete 统称 —— 恢复本身没有拦截条件。
  const apiAction = action === 'enable' ? 'obsolete' : action;
  const impact = useApi<MaterialImpact>(`/md/materials/${materialId}/impact?action=${apiAction}`);

  useEffect(() => {
    if (impact.data) onBlocked?.(impact.data.blocked);
  }, [impact.data, onBlocked]);

  if (impact.loading || (!impact.data && !impact.error)) {
    return <div className="impact-loading"><LoaderCircle className="spin" size={15} />正在评估影响面…</div>;
  }
  if (impact.error || !impact.data) {
    return <div className="impact-summary warn"><AlertTriangle size={16} />影响面读取失败：{impact.error?.message ?? '未知原因'}。仍可继续，执行时以服务端校验为准。</div>;
  }

  const data = impact.data;
  const hints = data.blocks.filter((block) => block.level === '提示');
  const blockers = data.blocks.filter((block) => block.level === '拦截');
  const tone = data.blocked ? 'blocked' : hints.length ? 'warn' : 'ok';

  return <div className="impact-preview">
    <div className={`impact-summary ${tone}`}>
      {data.blocked ? <ShieldAlert size={16} /> : <CheckCircle2 size={16} />}
      <span>
        {data.blocked
          ? '现在执行会被拒绝，先处理下面标红的项。'
          : hints.length ? '可以执行，但先看一眼这些事项。' : '没有阻碍，也不会影响其他物料。'}
      </span>
    </div>

    {data.blocks.map((block, index) => (
      <div className="impact-block" key={index}>
        <span className={`tag ${block.level === '拦截' ? 'tag-block' : 'tag-hint'}`}>{block.level}</span>
        <span>{block.text}</span>
      </div>
    ))}

    {(data.versionChanges?.length ?? 0) > 0 && <>
      <table className="impact-changes">
        <thead><tr><th>子件</th><th>现在用的版本</th><th>会变成</th></tr></thead>
        <tbody>
          {data.versionChanges.map((row, index) => (
            <tr key={index}><td>{row.childNo} {row.childName}</td><td className="mono">{row.from}</td><td className="mono">{row.to}</td></tr>
          ))}
        </tbody>
      </table>
    </>}

    {(data.skipped?.length ?? 0) > 0 && <div className="impact-chips">
      {data.skipped.map((row, index) => <span className="impact-chip" key={index}>{row.childNo} {row.childName}</span>)}
    </div>}

    {(data.references?.length ?? 0) > 0 && <div className="impact-refs">
      {data.references.map((row, index) => (
        <div className="impact-ref" key={index}>
          <span><em>{row.kind}</em> {row.label}</span>
          <span className="mono">×{row.qty}</span>
        </div>
      ))}
    </div>}
  </div>;
}
