import { useState } from 'react';
import { AlertCircle, Download, GitBranch, GitCompare, Lock, Plus, Trash2 } from 'lucide-react';
import type { Material, MaterialBomCompareResult, MaterialBomLine, MaterialBomTree, MaterialOption } from '../../../shared/types';
import { api, download } from '../../api';
import { useApi } from '../../hooks';
import { Badge, Button, Field, Input, Modal, Select, useToast } from '../../components/ui';
import { BomComparePanel } from './BomComparePanel';

const DOMAINS = ['结构', '电子', '软件', '通用'];

/**
 * 版本文件夹里的 BOM 块。
 * 编辑态可增删改；已发布版本只读（后端还有数据库触发器兜底）。
 */
export function BomPanel({ revisionId, fallbackName }: { revisionId: number; fallbackName: string }) {
  const bom = useApi<MaterialBomTree>(`/material-revisions/${revisionId}/bom`);
  const options = useApi<MaterialOption[]>('/materials/options');
  const { toast } = useToast();
  const [pending, setPending] = useState(false);
  const [adding, setAdding] = useState<{ parentId: number | null } | null>(null);
  const [form, setForm] = useState({ childMaterialId: '', qty: '1', reference: '', domain: '结构' });
  const [confirmRefresh, setConfirmRefresh] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);
  const [compareTarget, setCompareTarget] = useState('');
  const [comparing, setComparing] = useState(false);
  const [compareResult, setCompareResult] = useState<MaterialBomCompareResult | null>(null);
  // 版本列表从物料主档取，用于选择对照目标
  const materialId = bom.data?.revision.materialId ?? null;
  const material = useApi<Material>(materialId ? `/materials/${materialId}` : null);
  const otherVersions = (material.data?.revisions ?? []).filter((item) => item.id !== revisionId);

  const data = bom.data;
  const lines = data?.lines ?? [];
  // 按父子顺序排出展示序列：层级用于缩进
  const ordered = orderLines(lines);

  async function submitLine() {
    if (!data) return;
    if (!form.childMaterialId) { toast('请选择子件物料', 'error'); return; }
    const qty = Number(form.qty);
    if (!(qty > 0)) { toast('数量必须大于 0', 'error'); return; }
    setPending(true);
    try {
      await api.post(`/material-revisions/${revisionId}/bom-lines`, {
        childMaterialId: Number(form.childMaterialId),
        parentId: adding?.parentId ?? null,
        qty,
        reference: form.reference.trim() || null,
        domain: form.domain,
      });
      toast('已添加子件');
      setAdding(null);
      setForm({ childMaterialId: '', qty: '1', reference: '', domain: '结构' });
      bom.reload();
    } catch (error) {
      toast(error instanceof Error ? error.message : '添加失败', 'error');
    } finally {
      setPending(false);
    }
  }

  /** 单行换到该子件最新发布版 */
  async function updateOne(line: MaterialBomLine) {
    if (!line.latestRevisionId) return;
    setPending(true);
    try {
      await api.patch(`/material-bom-lines/${line.id}`, { childRevisionId: line.latestRevisionId });
      toast(`${line.childName} 已换到 ${line.latestRevisionNo}`);
      bom.reload();
    } catch (error) {
      toast(error instanceof Error ? error.message : '更新失败', 'error');
    } finally {
      setPending(false);
    }
  }

  /** 批量更新所有过期子件 */
  async function updateAll() {
    setPending(true);
    try {
      const result = await api.post<{ updated: number; details: string[] }>(`/material-revisions/${revisionId}/bom-lines/refresh-outdated`, {});
      toast(result.updated ? `已更新 ${result.updated} 个子件` : '没有需要更新的子件');
      setConfirmRefresh(false);
      bom.reload();
    } catch (error) {
      toast(error instanceof Error ? error.message : '更新失败', 'error');
    } finally {
      setPending(false);
    }
  }

  async function runCompare() {
    if (!compareTarget) { toast('请选择对照版本', 'error'); return; }
    setComparing(true);
    try {
      const result = await api.get<MaterialBomCompareResult>(`/material-revisions/${revisionId}/bom/compare?with=${compareTarget}`);
      setCompareResult(result);
      setCompareOpen(false);
    } catch (error) {
      toast(error instanceof Error ? error.message : '对照失败', 'error');
    } finally {
      setComparing(false);
    }
  }

  async function removeLine(line: MaterialBomLine) {
    setPending(true);
    try {
      await api.delete(`/material-bom-lines/${line.id}`);
      toast('已移除');
      bom.reload();
    } catch (error) {
      toast(error instanceof Error ? error.message : '删除失败', 'error');
    } finally {
      setPending(false);
    }
  }

  /** 导出该已发布版本的发布包：结构树 + 物料信息单 */
  async function exportPackage() {
    if (!data) return;
    setPending(true);
    try {
      const name = `${data.revision.materialNo ?? '物料'}-${data.revision.revisionNo ?? ''}.xlsx`;
      await download(`/material-revisions/${revisionId}/bom/export`, name);
      toast('发布包已下载');
    } catch (error) {
      toast(error instanceof Error ? error.message : '导出失败', 'error');
    } finally {
      setPending(false);
    }
  }

  if (bom.error) return <div className="state-card error-state"><p>{bom.error.message}</p></div>;
  if (!data) return <div className="state-card">正在读取 BOM…</div>;
  if (compareResult) {
    return <BomComparePanel result={compareResult} onExit={() => { setCompareResult(null); setCompareTarget(''); }} />;
  }

  const title = data.revision.revisionNo
    ? `${data.revision.materialNo ?? ''}/${data.revision.revisionNo}`
    : `${data.revision.materialNo ?? ''} 修改中`;

  return <>
    <div className="bom-head">
      <h2><GitBranch size={16} />BOM</h2>
      <div className="obj-badges">
        <Badge tone="gray">{ordered.length} 行</Badge>
        {data.editable
          ? <Badge tone="orange">修改中 · 可编辑</Badge>
          : <Badge tone="green"><Lock size={11} /> {title} 已冻结</Badge>}
      </div>
      <div className="bom-head-actions">
        <Button size="sm" variant="secondary" onClick={() => setCompareOpen(true)} disabled={otherVersions.length === 0}>
          <GitCompare size={14} />对照其他版本
        </Button>
        {!data.editable && ordered.length > 0 && (
          <Button size="sm" variant="secondary" loading={pending} onClick={() => void exportPackage()}>
            <Download size={14} />导出发布包
          </Button>
        )}
        {data.editable && <Button size="sm" onClick={() => { setAdding({ parentId: null }); setForm({ childMaterialId: '', qty: '1', reference: '', domain: '结构' }); }}>
          <Plus size={14} />添加子件
        </Button>}
      </div>
    </div>

    {data.editable && (data.outdatedCount ?? 0) > 0 && (
      <div className="bom-outdated-bar">
        <AlertCircle size={15} />
        <span>有 <b>{data.outdatedCount}</b> 个子件在本次编辑期间已升版发布，当前仍指向旧版本。发布前建议核对是否需要跟上。</span>
        <Button size="sm" variant="secondary" loading={pending} onClick={() => setConfirmRefresh(true)}>全部更新到最新</Button>
      </div>
    )}

    {!data.editable && <p className="data-note" style={{ margin: '0 0 12px' }}>
      该版本已发布，BOM 随版本冻结。要改结构请先「升版」，新版本会继承当前结构并把子件换成各自最新发布版本。
    </p>}

    {ordered.length === 0 ? (
      <div className="empty-state" style={{ padding: '36px 20px' }}>
        <h3>还没有子件</h3>
        <p>{data.editable ? '点右上「添加子件」开始搭结构；子件可以先挂未发布件，但发布前必须全部发布。' : '该版本发布时没有 BOM 结构。'}</p>
      </div>
    ) : (
      <table className="bom-table">
        <thead>
          <tr>
            <th>层级</th><th>子件（料号/版本-成熟度）</th><th>名称</th><th>规格</th>
            <th className="num">数量</th><th>单位</th><th>位号</th><th>专业域</th>
            {data.editable && <th className="ops"></th>}
          </tr>
        </thead>
        <tbody>
          {ordered.map(({ line, depth }) => (
            <tr key={line.id}>
              <td className="mono muted bom-level" style={{ paddingLeft: 10 + (Math.max(1, depth) - 1) * 18 }}>
                {depth > 1 && <span className="bom-elbow">└</span>}{depth}
              </td>
              <td className="mono">
                {line.materialNo ?? '待取号'}
                <span className="bom-rev">
                  /{line.childRevisionNo ?? '未发布'}{line.childRevisionNo ? `-${line.childMaturity ?? ''}` : ''}
                </span>
                {line.childLifecycle === '废止' && <Badge tone="red">已废止</Badge>}
                {!line.childRevisionNo && <Badge tone="orange">未发布</Badge>}
                {line.outdated && (
                  <button type="button" className="bom-outdated-chip" title={`该子件已有更新发布版本 ${line.latestRevisionNo}`}
                    onClick={() => void updateOne(line)}>
                    有新版本 {line.latestRevisionNo} →
                  </button>
                )}
              </td>
              <td>{line.childName}</td>
              <td className="muted">{line.childSpec || '—'}</td>
              <td className="num">{line.qty}</td>
              <td>{line.unit}</td>
              <td>{line.reference || '—'}</td>
              <td>{line.domain || '—'}</td>
              {data.editable && (
                <td className="ops">
                  <Button size="sm" variant="ghost" onClick={() => { setAdding({ parentId: line.id }); setForm({ childMaterialId: '', qty: '1', reference: '', domain: line.domain ?? '结构' }); }}>+子件</Button>
                  <Button size="sm" variant="ghost" loading={pending} onClick={() => void removeLine(line)}><Trash2 size={13} /></Button>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    )}

    <Modal
      open={compareOpen}
      onClose={() => setCompareOpen(false)}
      title="BOM 对照"
      description="当前版本作为左侧基准，选一个版本作为右侧对比。只能选同一物料的其他版本。"
      footer={<>
        <Button variant="secondary" onClick={() => setCompareOpen(false)}>取消</Button>
        <Button loading={comparing} onClick={() => void runCompare()}>开始对照</Button>
      </>}
    >
      <Field label="对照目标版本" required>
        <Select value={compareTarget} onChange={(event) => setCompareTarget(event.target.value)}>
          <option value="">请选择版本</option>
          {otherVersions.map((item) => (
            <option key={item.id} value={item.id}>
              {item.revisionNo ? `${item.revisionNo}${item.maturity ? `-${item.maturity}` : ''}` : '修改中'}
              {item.releasedAt ? `（发布于 ${item.releasedAt.slice(0, 10)}）` : ''}
            </option>
          ))}
        </Select>
      </Field>
      {otherVersions.length === 0 && <p className="data-note">该物料目前只有一个版本，暂无可对照对象。发布第二个版本后再来。</p>}
    </Modal>

    <Modal
      open={confirmRefresh}
      onClose={() => setConfirmRefresh(false)}
      title="把过期子件更新到最新发布版本"
      description="只改版本指向，不动数量、位号与层级。更新会记入变更留痕。"
      footer={<>
        <Button variant="secondary" onClick={() => setConfirmRefresh(false)}>取消</Button>
        <Button loading={pending} onClick={() => void updateAll()}>确认更新</Button>
      </>}
    >
      <div className="bom-refresh-list">
        {ordered.filter(({ line }) => line.outdated).map(({ line }) => (
          <div key={line.id} className="bom-refresh-row">
            <span className="mono">{line.materialNo}</span>
            <span>{line.childName}</span>
            <span className="bom-move">{line.childRevisionNo ?? '未发布'} <b>→</b> {line.latestRevisionNo}</span>
          </div>
        ))}
      </div>
      <p className="data-note">若某个新版本与当前结构不兼容，请取消后用行内「有新版本」逐条判断，或先在子件里处理完再回来。</p>
    </Modal>

    <Modal
      open={adding !== null}
      onClose={() => setAdding(null)}
      title={adding?.parentId ? '在选中行下添加子件' : '添加子件'}
      description={adding?.parentId
        ? '新行会成为该行的下一层；层级由系统自动推导。'
        : '加到本版本的顶层。子件默认取该物料的最新发布版本。'}
      footer={<>
        <Button variant="secondary" onClick={() => setAdding(null)}>取消</Button>
        <Button loading={pending} onClick={() => void submitLine()}>添加</Button>
      </>}
    >
      <Field label="子件物料" required>
        <Select value={form.childMaterialId} onChange={(event) => setForm({ ...form, childMaterialId: event.target.value })}>
          <option value="">请选择</option>
          {(options.data ?? [])
            .filter((item) => item.lifecycle !== '废止')
            .map((item) => (
              <option key={item.id} value={item.id}>
                {item.materialNo ?? '待取号'} · {item.name}{item.spec ? ` · ${item.spec}` : ''}
              </option>
            ))}
        </Select>
      </Field>
      <div className="field-row">
        <Field label="数量" required><Input value={form.qty} onChange={(event) => setForm({ ...form, qty: event.target.value })} inputMode="decimal" /></Field>
        <Field label="位号"><Input value={form.reference} onChange={(event) => setForm({ ...form, reference: event.target.value })} placeholder="电子件必填，如 R1、C2" /></Field>
      </div>
      <Field label="专业域">
        <Select value={form.domain} onChange={(event) => setForm({ ...form, domain: event.target.value })}>
          {DOMAINS.map((item) => <option key={item} value={item}>{item}</option>)}
        </Select>
      </Field>
      <p className="data-note">子件可以先挂未发布件，但本版本发布前，所有子件必须已发布，否则发布会被告知是哪几个没发布。</p>
    </Modal>
  </>;
}

/** 把扁平行按父子关系排成展示序列，附带缩进深度 */
function orderLines(lines: MaterialBomLine[]): Array<{ line: MaterialBomLine; depth: number }> {
  const byParent = new Map<number | null, MaterialBomLine[]>();
  for (const line of lines) {
    const key = line.parentId ?? null;
    const bucket = byParent.get(key) ?? [];
    bucket.push(line);
    byParent.set(key, bucket);
  }
  const result: Array<{ line: MaterialBomLine; depth: number }> = [];
  const walk = (parentId: number | null, depth: number, guard: Set<number>) => {
    for (const line of byParent.get(parentId) ?? []) {
      if (guard.has(line.id)) continue;
      guard.add(line.id);
      result.push({ line, depth });
      walk(line.id, depth + 1, guard);
    }
  };
  walk(null, 1, new Set());
  // 兜底：父行丢失的孤儿行也要显示出来，不能静默吞掉
  for (const line of lines) {
    if (!result.some((item) => item.line.id === line.id)) result.push({ line, depth: line.level });
  }
  return result;
}
