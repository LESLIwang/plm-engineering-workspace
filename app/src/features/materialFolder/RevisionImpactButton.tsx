import { useEffect, useState } from 'react';
import { api } from '../../api';
import { Button, Modal } from '../../components/ui';
import { inlineRevisionNumberText, revisionMaturityText, revisionStatusText } from '../revisionPresentation';

type Version = { id: number; code: string; name: string; label: string | null; maturity: string | null; status: string };
type Impact = {
  root: number; nodes: Record<number, Version>;
  paths: { steps: { id: number; lineId: number; position: string | null }[]; stop: 'top' | 'cycle' | 'depth' }[];
  limited: boolean; maxDepth: number; maxNodes: number;
};

function identity(v: Version) {
  return [v.code, inlineRevisionNumberText(v.label, v.status), revisionMaturityText(v.maturity), v.name, revisionStatusText(v.status)].join(' · ');
}

function ImpactResult({ materialId, revisionId }: {materialId:number; revisionId:number}) {
  const [view, setView] = useState<Impact | null>(null);
  const [error, setError] = useState('');
  const [page, setPage] = useState(0);
  useEffect(() => {
    let active = true;
    api.get<Impact>(`/md/v2/materials/${materialId}/versions/${revisionId}/impact`)
      .then(result => { if (active) setView(result); })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : '读取失败'); });
    return () => { active = false; };
  }, [materialId, revisionId]);
  if (error) return <p role="alert">{error}</p>;
  if (!view) return <p aria-live="polite">正在按具体版本查找引用路径…</p>;
  const pageSize = 20;
  const first = page * pageSize;
  const tops = new Set(view.paths.filter(p => p.stop === 'top').map(p => p.steps[p.steps.length - 1].id));
  return <div data-testid="revision-impact-result">
    <p><b>{identity(view.nodes[view.root])}</b></p>
    {view.limited && <p className="notice" role="alert">结果仅部分展开（最多 {view.maxDepth} 层、{view.maxNodes} 次引用）。可选中途中的组件继续核查。</p>}
    {view.paths.length === 0 ? <p>当前可见的 BOM 中没有引用此版本的上级。</p> : <>
      <p>{view.paths.length} 条路径，{tops.size} 个可见顶层版本。</p>
      {view.paths.slice(first, first + pageSize).map((path, index) =>
        <div key={first + index} style={{padding:'0.5rem 0', borderBottom:'1px solid var(--border)'}}>
          <b>路径 {first + index + 1}</b>
          <ol>{path.steps.map(step => <li key={step.lineId}>
            {identity(view.nodes[step.id])}{step.position ? ' · 位号 '+step.position : ''}
          </li>)}</ol>
          {path.stop === 'cycle' && <span role="alert">检测到循环引用，该路径已停止展开。</span>}
          {path.stop === 'depth' && <span>已达到展开层数上限。</span>}
        </div>)}
      {view.paths.length > pageSize && <div>
        <Button disabled={page === 0} onClick={() => setPage(page-1)}>上一页</Button>
        <span> 第 {page+1} / {Math.ceil(view.paths.length/pageSize)} 页 </span>
        <Button disabled={first+pageSize >= view.paths.length} onClick={() => setPage(page+1)}>下一页</Button>
      </div>}
    </>}
  </div>;
}

export function RevisionImpactButton({materialId, revisionId}: {materialId:number; revisionId:number}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="link-button" data-testid={`revision-impact-${revisionId}`}
      onClick={event => { event.stopPropagation(); setOpen(true); }}>查看多层影响</button>
    {open && <Modal open portal wide title="多层引用影响" onClose={() => setOpen(false)}
      description="从所选子件版本向上查看引用它的装配。锁定其他版本的装配不计入；可见顶层表示当前路径没有更高的可见引用。">
      <ImpactResult key={materialId+':'+revisionId} materialId={materialId} revisionId={revisionId}/>
    </Modal>}
  </>;
}
