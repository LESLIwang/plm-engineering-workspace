import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Eye, Info, Link2, Lock, Send } from 'lucide-react';
import { ApiError } from '../../api';
import { Button, Modal, useToast } from '../../components/ui';
import { releaseApi } from './api';
import { notifyReleaseChanged } from './events';
import { ITEM_STATUS_LABEL, type JointNode, type JointPreview, type JointSubmitResult } from './types';
import './release.css';

/**
 * 09 联合申请：从父件草稿带出 BOM 的多级结构。
 *
 * 交互只做三件事：
 * 1. 展开：父件 → 每一层 BOM（草稿继续展开；已发布只当依赖，不再往下钻）；
 * 2. 手选：只有**有权且满足条件**的草稿能勾；已发布引用没有勾选框，直接复用；
 * 3. 一次提交：父件固定选入；必需草稿没勾/无权/不满足时列明阻断，不自动补选。
 *
 * 每勾一次都会重新向服务端要预览；提交必须带回同一份摘要，服务端重算不一致就整批拒绝。
 */
export default function JointReleaseDialog({
  open, onClose, materialId, revisionId, entry, onSubmitted,
}: {
  open: boolean;
  onClose: () => void;
  materialId: number;
  revisionId: number;
  entry: string;
  onSubmitted?: () => void;
}) {
  const { toast } = useToast();
  const [preview, setPreview] = useState<JointPreview | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; fields: Array<{ field: string; message: string }> } | null>(null);
  const [result, setResult] = useState<JointSubmitResult | null>(null);
  const seq = useRef(0);

  const load = useCallback(async (picked: number[]) => {
    const mine = ++seq.current;
    setLoading(true); setError(null);
    try {
      const data = await releaseApi.jointPreview(materialId, revisionId, picked);
      if (mine === seq.current) {
        setPreview(data);
        setSelected(data.selectedRevisionIds);
      }
    } catch (caught) {
      if (mine === seq.current) setError({ text: caught instanceof Error ? caught.message : String(caught), fields: [] });
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [materialId, revisionId]);

  useEffect(() => {
    if (!open) return;
    setPreview(null); setSelected([]); setResult(null); setError(null);
    void load([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, materialId, revisionId]);

  const nodeOf = useMemo(() => {
    const map = new Map<number, JointNode>();
    preview?.nodes.forEach((node) => map.set(node.revisionId, node));
    return map;
  }, [preview]);

  /** BOM 的每条出现位置都是一行（共用子件保留多路径）；勾选状态按版本归并 */
  const rows = useMemo(() => {
    if (!preview) return [];
    return preview.edges
      .slice()
      .sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path))
      .map((edge) => ({ edge, node: nodeOf.get(edge.childRevisionId) }))
      .filter((row): row is { edge: typeof preview.edges[number]; node: JointNode } => Boolean(row.node));
  }, [preview, nodeOf]);

  const toggle = (node: JointNode) => {
    if (!node.selectable || !node.required || !node.eligible) return;
    const next = selected.includes(node.revisionId)
      ? selected.filter((id) => id !== node.revisionId)
      : [...selected, node.revisionId];
    void load(next);
  };

  const selectAllEligible = () => {
    if (!preview) return;
    const next = preview.nodes.filter((node) => node.required && node.eligible).map((node) => node.revisionId);
    void load(next);
  };

  const submit = async () => {
    if (!preview || !preview.canSubmit) return;
    setBusy(true); setError(null);
    try {
      const data = await releaseApi.jointSubmit({
        materialId, revisionId,
        selectedRevisionIds: preview.selectedRevisionIds,
        previewDigest: preview.previewDigest,
        note: null,
      });
      setResult(data);
      toast(data.duplicate
        ? `这批联合申请已在 ${data.requestNo} 审核中，没有新建申请`
        : `已提交 ${data.requestNo}：${data.items.length} 条冻结，${data.dependencies} 条父子依赖`);
      onSubmitted?.();
      // 补修1：联合提交同样会冻结条目，别的页签/已打开的待办要跟着重读
      notifyReleaseChanged();
    } catch (caught) {
      if (caught instanceof ApiError) setError({ text: caught.message, fields: caught.fields });
      else setError({ text: caught instanceof Error ? caught.message : String(caught), fields: [] });
    } finally { setBusy(false); }
  };

  const summary = preview?.summary;

  return <Modal
    open={open}
    closeOnMask={false}
    onClose={onClose}
    wide
    portal
    title={result ? `联合申请 ${result.requestNo}` : '带出 BOM 子件 · 联合申请'}
    description={result ? undefined : `入口：${entry}｜父件固定选入；草稿子件逐个手选。已发布引用直接复用，并按权展开只读明细，不新建申请。`}
    footer={result
      ? <Button size="sm" onClick={onClose}>完成</Button>
      : <>
        <Button size="sm" variant="secondary" onClick={onClose}>取消</Button>
        <Button size="sm" loading={busy} disabled={!preview?.canSubmit} onClick={() => void submit()} data-testid="joint-submit">
          <Send size={14} />提交联合申请 {summary ? `（${summary.selectedDrafts}/${summary.requiredDrafts} 条草稿）` : ''}
        </Button>
      </>}
  >
    {result ? <div className="rl-body">
      <div className="rl-result">
        <CheckCircle2 size={18} />
        <div>
          <b>{result.duplicate ? `已在 ${result.requestNo} 审核中` : `已提交 ${result.requestNo}`}</b>
          <p>{result.duplicate
            ? '服务端按同一版本在途只允许一条处理，本次没有新建申请、没有重复冻结。'
            : `${result.items.length} 条草稿已冻结；父子依赖 ${result.dependencies} 条已保存。父件在全部直接子件发布前不能审批/发布。`}</p>
        </div>
      </div>
      <table className="rl-table">
        <thead><tr><th>物料</th><th>角色</th><th>流程</th><th>状态</th><th>首审</th></tr></thead>
        <tbody>
          {result.items.map((item) => <tr key={item.itemId}>
            <td><strong>{nodeOf.get(item.revisionId)?.displayNo ?? `#${item.materialId}`}</strong>
              <span className="rl-sub">{nodeOf.get(item.revisionId)?.name ?? ''}</span></td>
            <td>{item.jointRole === 'root' ? '父件' : '子件'}</td>
            <td>{item.flowKind === 'revision' ? '升版' : '首发'}</td>
            <td>{ITEM_STATUS_LABEL[item.status] ?? item.status}</td>
            <td>{item.approverName ?? '—'}</td>
          </tr>)}
        </tbody>
      </table>
    </div> : <div className="rl-body">
      {error && <div className="rl-error" role="alert" data-testid="joint-error">
        <AlertCircle size={15} />
        <div><b>{error.text}</b>
          {error.fields.length > 0 && <ul>{error.fields.map((field) => <li key={field.field}>{field.message}</li>)}</ul>}
        </div>
      </div>}
      {loading && !preview && <p className="rl-hint">正在展开 BOM 并核对每个子件…</p>}
      {preview && <>
        <div className="rl-joint-summary" data-testid="joint-summary">
          <span><b>父件</b> {preview.root.displayNo} {preview.root.name} / {preview.root.revisionLabel ?? '草稿'}</span>
          <span><b>节点</b> {preview.summary.nodes}</span>
          <span><b>草稿</b> {preview.summary.drafts}</span>
          <span><b>已发布复用</b> {preview.summary.published}</span>
          <span><b>只读明细</b> {preview.summary.readonly}</span>
          <span><b>共用版本</b> {preview.summary.shared}</span>
          <span><b>层级</b> {preview.summary.maxDepth}</span>
        </div>

        <div className="rl-joint-actions">
          <Button size="sm" variant="secondary" onClick={selectAllEligible} data-testid="joint-select-eligible">
            <CheckCircle2 size={13} />选中全部可加入草稿
          </Button>
          <span className="rl-hint">只选中“有权且满足条件”的草稿；不满足的会在下方列明原因，不会自动跳过或替换。</span>
        </div>

        <div className="rl-joint-tree" data-testid="joint-tree">
          <div className="rl-joint-row root">
            <span className="rl-joint-indent" />
            <span className="rl-joint-check"><input type="checkbox" checked readOnly aria-label="父件固定选入" /></span>
            <span className="rl-joint-main">
              <b>{preview.root.displayNo} {preview.root.name}</b>
              <span className="rl-sub">{preview.root.revisionLabel ?? '草稿'} · 父件 · {nodeOf.get(preview.root.revisionId)?.reason}</span>
            </span>
            <span className="rl-badge freeze">父件</span>
          </div>
          {rows.map(({ edge, node }, index) => <div
            className={`rl-joint-row ${edge.readonly ? 'readonly' : ''} ${node.published ? 'published' : ''} ${node.selected ? 'selected' : ''} ${node.eligible || node.published || edge.readonly ? '' : 'blocked'}`}
            key={`${edge.path}-${index}`}
            data-testid={`joint-row-${node.revisionId}-${index}`}
          >
            <span className="rl-joint-indent" style={{ width: 12 + edge.depth * 16 }} />
            <span className="rl-joint-check">
              {edge.readonly
                ? <Eye size={13} aria-label="已发布子树只读明细，不进本申请" />
                : node.published
                  ? <Link2 size={13} aria-label="已发布引用，直接复用" />
                  : <input
                    type="checkbox"
                    checked={node.selected}
                    disabled={!node.selectable || !node.required || !node.eligible}
                    onChange={() => toggle(node)}
                    aria-label={`选择 ${node.displayNo} ${node.revisionLabel ?? '草稿'}`}
                  />}
            </span>
            <span className="rl-joint-main">
              <b>{node.displayNo} {node.name}</b>
              <span className="rl-sub">
                {node.spec ? `${node.spec} · ` : ''}
                {node.revisionLabel ?? '草稿'}
                {node.paths.length > 1 ? ` · 共 ${node.paths.length} 处路径` : ''} · {node.reason}
                {node.detailCollapsed ? '（同版本子树已在其他路径展开）' : ''}
              </span>
              {node.otherDraft && <span className="rl-sub rl-joint-warn">
                该物料另有草稿 {node.otherDraft.label ?? `#${node.otherDraft.revisionId}`}；本 BOM 明确引用已发布版本，不随新草稿替换
              </span>}
              {edge.position || edge.qty ? <span className="rl-sub">位号 {edge.position ?? '—'} · 用量 {edge.qty} {edge.unit}</span> : null}
            </span>
            <span className={`rl-badge ${edge.readonly ? 'readonly' : node.published ? 'ok' : node.eligible ? 'freeze' : 'returned'}`}>
              {edge.readonly ? '只读明细' : node.published ? '直接复用' : node.selected ? '已选' : node.required ? '必需草稿' : '草稿'}
            </span>
          </div>)}
        </div>

        {preview.warnings.length > 0 && <div className="rl-joint-warnings" data-testid="joint-warnings">
          <b><Info size={13} />结构提示</b>
          <ul>{preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
        </div>}

        {preview.blockers.length > 0 && <div className="rl-joint-blockers" data-testid="joint-blockers">
          <b><Lock size={13} />还有 {preview.blockers.length} 项未满足，不能提交</b>
          <ul>{preview.blockers.map((blocker, index) => <li key={`${blocker.revisionId}-${index}`}>{blocker.message}</li>)}</ul>
        </div>}
        {preview.blockers.length === 0 && <div className="rl-joint-ok" data-testid="joint-ok">
          <CheckCircle2 size={14} />全部必需草稿已选入且满足条件；提交后整批冻结、保存父子依赖。
        </div>}

        <p className="rl-hint">
          <Info size={13} />已发布引用（含该物料另有新草稿的情况）始终按 BOM 上的确切版本复用，不新建申请、不换版；
          已发布子树的内部结构按权限展开为「只读明细」，只用于看清层级，不进本申请、不建依赖。
          父件必须等全部直接子件正式发布后才能审批与发布；子件退回时父件显示等待原因。
        </p>
      </>}
    </div>}
  </Modal>;
}
