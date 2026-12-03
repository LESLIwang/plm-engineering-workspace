import { useState } from 'react';
import { GitCompare, Plus, Send, Download, Trash2, Pencil, Check, X } from 'lucide-react';
import { api, ApiError, download } from '../../api';
import { useApi } from '../../hooks';
import { Badge, Button, Modal, Field, Input, Textarea } from '../../components/ui';
import { AsyncBoundary, useAction } from '../common';
import { useDictLabel } from './dicts';

 

type MdBom = {
  id: number;
  bom_no: string;
  parent_mat_id: number;
  bom_type: string;
  version: string;
  lc_stage: string;
  status: string;
  updated_at: string;
};

type MdBomLine = {
  id: number;
  bom_id: number;
  seq: number;
  level_path: string;
  child_mat_id: number;
  qty: number;
  qty_uom: string;
  loss_rate: number;
  position_no: string | null;
  remark: string | null;
  /** 发布快照里的子件版本（草稿为 null） */
  child_version: string | null;
  child_name: string | null;
  child_spec: string | null;
  bom_updated_at: string;
  /** 人指定的子件版本（null = 跟随子件当前版本） */
  pinned_version: string | null;
  /** 子件实时信息（联表带出） */
  mat_code?: string | null;
  mat_name?: string | null;
  mat_spec?: string | null;
  current_version?: string | null;
};

type MdMaterial = {
  id: number;
  mat_code: string | null;
  mat_name: string;
  mat_spec: string;
  base_uom: string;
  current_version: string | null;
};

/** 把用户粘进来的一段文字拆成料号：支持换行、逗号、制表符、空格 */
function parseCodes(text: string): string[] {
  return text
    .split(/[\s,，;；\t]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function BomEditor({ bomId, parentName }: { bomId: number; parentName: string }) {
  const bom = useApi<MdBom>(`/md/boms/${bomId}`);
  const lines = useApi<MdBomLine[]>(`/md/boms/${bomId}/lines`);
  const validation = useApi<{ passed: boolean; errors: string[]; warnings: string[] }>(`/md/boms/${bomId}/validate`);

  const [addOpen, setAddOpen] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [childOptions, setChildOptions] = useState<MdMaterial[]>([]);
  const [pickedChild, setPickedChild] = useState<MdMaterial | null>(null);
  const [batchText, setBatchText] = useState('');
  const [qty, setQty] = useState('1');
  const [positionNo, setPositionNo] = useState('');
  const [remark, setRemark] = useState('');
  const [editingLine, setEditingLine] = useState<MdBomLine | null>(null);
  const [editConflict, setEditConflict] = useState(false);
  // 批量加入的部分失败明细：不用 window.alert —— 原生弹窗在受限浏览器与自动化环境下会被屏蔽，
  // 表现为"点了没反应"，而且明细长时无法复制。
  const [partialResult, setPartialResult] = useState<{ added: number; failed: string[] } | null>(null);
  // 删除确认：不用 window.confirm，理由同上，并且需要在框里说清"会连带删除下级"
  const [deleteTarget, setDeleteTarget] = useState<MdBomLine | null>(null);
  const { pending, run, toast } = useAction();
  const dictLabel = useDictLabel();

  const isReleased = bom.data?.status === 'released';

  function reloadLines() {
    void lines.reload();
    void validation.reload();
    void bom.reload();
  }

  async function search(keywordText: string) {
    setKeyword(keywordText);
    if (!keywordText.trim()) { setChildOptions([]); return; }
    try {
      const result = await api.get<{ items: MdMaterial[] }>(
        `/md/search?keyword=${encodeURIComponent(keywordText)}&only_active=true`,
      );
      setChildOptions(result.items);
    } catch {
      setChildOptions([]);
    }
  }

  async function addSingle() {
    if (!pickedChild) return;
    const ok = await run(
      () => api.post(`/md/boms/${bomId}/lines`, {
        child_mat_id: pickedChild.id,
        qty: Number(qty) || 1,
        position_no: positionNo || null,
        remark: remark || null,
      }),
      `已添加 ${pickedChild.mat_code ?? ''}（同层重复自动合并）`,
      reloadLines,
    );
    if (ok) closeAdd();
  }

  async function addBatch() {
    const codes = parseCodes(batchText);
    if (!codes.length) return;
    let added = 0;
    const failed: string[] = [];
    // 逐个提交：一批里有一个料号写错，不该让整批都失败而看不出是哪一条
    for (const code of codes) {
      try {
        await api.post(`/md/boms/${bomId}/lines`, { mat_code: code, qty: 1 });
        added += 1;
      } catch (error) {
        failed.push(`${code}（${error instanceof Error ? error.message : '失败'}）`);
      }
    }
    reloadLines();
    if (failed.length) {
      // 成功的照常入账，失败的逐条说明 —— 不给"整体成功/失败"这种糊住细节的提示
      setPartialResult({ added, failed });
    }
    if (added) { closeAdd(); }
  }

  function closeAdd() {
    setAddOpen(false);
    setKeyword('');
    setChildOptions([]);
    setPickedChild(null);
    setBatchText('');
    setQty('1');
    setPositionNo('');
    setRemark('');
  }

  async function saveLine() {
    if (!editingLine) return;
    if (!editingLine.bom_updated_at) { toast('请重新加载 BOM 后编辑，以取得版本戳。', 'error'); return; }
    const ok = await run(
      async () => { try { return await api.patch(`/md/boms/${bomId}/lines/${editingLine.id}`, {
        qty: Number(editingLine.qty),
        loss_rate: Number(editingLine.loss_rate),
        position_no: editingLine.position_no || null,
        remark: editingLine.remark || null,
        expected_updated_at: editingLine.bom_updated_at,
      }); } catch (error) {
         
        // 都当"版本冲突"——状态非法（已发布不可编辑等）的 409 会误导用户去重开最新行，
        // 而真正该看的错误原因被盖住。其他 409 走普通错误提示。
        if (error instanceof ApiError && error.status === 409 && error.code === 'BOM_VERSION_CONFLICT') { setEditConflict(true); reloadLines(); }
        throw error;
      } },
      'BOM 行已更新',
      reloadLines,
    );
    if (ok) setEditingLine(null);
  }

  async function removeLine(line: MdBomLine) {
    if (!line.bom_updated_at) { toast('请重新加载 BOM 后删除，以取得版本戳。', 'error'); return; }
    setDeleteTarget(line);
  }

  /** 真正执行删除：由确认弹窗调用 */
  async function doRemoveLine(line: MdBomLine) {
    if (!line.bom_updated_at) { toast('请重新加载 BOM 后删除，以取得版本戳。', 'error'); return; }
    setDeleteTarget(null);
    const ok = await run(
      () => api.delete<{ deleted: number }>(`/md/boms/${bomId}/lines/${line.id}?expected_updated_at=${encodeURIComponent(line.bom_updated_at)}`),
      '已删除',
      reloadLines,
    );
    if (ok) setEditingLine(null);
  }

  async function publishBom() {
    await run(
      () => api.post(`/md/boms/${bomId}/publish`, {}),
      'BOM 已发布，结构已冻结',
      reloadLines,
    );
  }

  async function exportBom() {
    await download(`/md/boms/${bomId}/export-excel`, `BOM-${bom.data?.bom_no ?? bomId}.xlsx`);
  }

  return <AsyncBoundary loading={bom.loading} error={bom.error} retry={() => void bom.reload()}>
    <div className="bom-editor">
      <div className="bom-head">
        <h2><GitCompare size={16} />BOM 结构</h2>
        <div className="obj-badges">
          <Badge>{bom.data?.bom_no}</Badge>
          <Badge tone="gray">{bom.data?.bom_type}</Badge>
          <Badge tone={isReleased ? 'green' : 'orange'}>{isReleased ? '已发布' : '草稿'}</Badge>
          <span className="muted">{parentName}</span>
        </div>
        <div className="bom-head-actions">
          {!isReleased && <Button size="sm" variant="secondary" onClick={() => setAddOpen(true)}><Plus size={14} />添加子件</Button>}
          {!isReleased && <Button size="sm" onClick={() => void publishBom()} disabled={!!validation.data && !validation.data.passed}><Send size={14} />发布</Button>}
          <Button size="sm" variant="secondary" onClick={() => void exportBom()}><Download size={14} />导出</Button>
        </div>
      </div>

      {validation.data && !validation.data.passed && (
        <div className="notice danger">
          <strong>发布校验未通过：</strong>
          <ul>{validation.data.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
        </div>
      )}

      <AsyncBoundary loading={lines.loading} error={lines.error} retry={() => void lines.reload()}>
        <table className="bom-table">
          <thead>
            <tr>
              <th>层级</th><th>料号</th><th>名称</th><th>规格</th>
              <th>数量</th><th>单位</th><th>子件版本</th><th>位号</th><th>备注</th>
              {!isReleased && <th>操作</th>}
            </tr>
          </thead>
          <tbody>
            {(lines.data ?? []).map((line) => {
              // 版本显示优先级：人指定的 > 发布快照 > 子件当前版本
              const shownVersion = isReleased ? line.child_version ?? '—' : line.pinned_version ?? line.current_version ?? '—';
              const isPinned = !!line.pinned_version;
              return (
                <tr key={line.id}>
                  <td className="mono">{line.level_path}</td>
                  <td className="mono">{line.mat_code ?? '—'}</td>
                  <td>{(isReleased ? line.child_name : line.mat_name) ?? '—'}</td>
                  <td>{(isReleased ? line.child_spec : line.mat_spec) ?? '—'}</td>
                  <td className="num">{line.qty}</td>
                  {/* 单位显示中文名（个/千克/米），代码放悬停备查 */}
                  <td title={line.qty_uom}>{dictLabel('UOM', line.qty_uom)}</td>
                  <td>
                    <span className="mono">{shownVersion}</span>
                    {isPinned && <span className="muted" title="已指定版本，不跟随子件升版"> 指定</span>}
                  </td>
                  <td>{line.position_no ?? '—'}</td>
                  <td>{line.remark ?? '—'}</td>
                  {!isReleased && (
                    <td>
                      <Button size="sm" variant="ghost" onClick={() => { setEditConflict(false); setEditingLine({ ...line }); }} title="编辑">
                        <Pencil size={13} />
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => void removeLine(line)} title="删除">
                        <Trash2 size={13} />
                      </Button>
                    </td>
                  )}
                </tr>
              );
            })}
            {(lines.data ?? []).length === 0 && (
              <tr><td colSpan={isReleased ? 9 : 10} className="empty-state">暂无 BOM 行，点击「添加子件」开始搭建</td></tr>
            )}
          </tbody>
        </table>
      </AsyncBoundary>

      {/* 添加：搜索 / 敲料号 / 批量粘贴 */}
      <Modal
        open={addOpen}
        onClose={closeAdd}
        title="添加 BOM 子件"
        description="可以搜索物料、直接输入料号，或粘贴一串料号批量加入（支持换行、逗号、制表符分隔）"
        footer={<>
          <Button variant="secondary" onClick={closeAdd}>取消</Button>
          {pickedChild
            ? <Button loading={pending} onClick={() => void addSingle()}>加入这一条</Button>
            : <Button loading={pending} onClick={() => void addBatch()} disabled={!parseCodes(batchText).length}>
                批量加入（{parseCodes(batchText).length} 条）
              </Button>}
        </>}
      >
        <Field label="① 搜索物料" hint="输入名称、规格或料号片段">
          <Input
            placeholder="如 螺钉 / M3×8 / 10000000"
            value={keyword}
            onChange={(event) => void search(event.target.value)}
          />
        </Field>
        {childOptions.length > 0 && (
          <div className="pick-list">
            {childOptions.slice(0, 20).map((item) => (
              <button
                key={item.id}
                type="button"
                className={`pick-item${pickedChild?.id === item.id ? ' active' : ''}`}
                onClick={() => setPickedChild(item)}
              >
                <span className="mono">{item.mat_code ?? '（未发号）'}</span>
                <span>{item.mat_name}</span>
                <span className="muted">{item.mat_spec}</span>
              </button>
            ))}
          </div>
        )}
        {pickedChild && (
          <>
            <div className="notice">
              已选：<strong>{pickedChild.mat_code ?? '（未发号）'} {pickedChild.mat_name}</strong>（{pickedChild.mat_spec}）
              <Button size="sm" variant="ghost" onClick={() => setPickedChild(null)}><X size={13} />重选</Button>
            </div>
            <Field label="数量" required>
              <Input type="number" step="0.01" min="0.01" value={qty} onChange={(event) => setQty(event.target.value)} />
            </Field>
            <Field label="位号"><Input value={positionNo} onChange={(event) => setPositionNo(event.target.value)} placeholder="如 R1、U1" /></Field>
            <Field label="备注"><Textarea value={remark} onChange={(event) => setRemark(event.target.value)} /></Field>
          </>
        )}
        {!pickedChild && (
          <Field label="② 或者直接粘料号" hint="一行一个，也可用逗号分隔；数量默认 1，加完再逐行改">
            <Textarea
              rows={5}
              placeholder={'10000007701\n10000007702\n10000007703'}
              value={batchText}
              onChange={(event) => setBatchText(event.target.value)}
            />
          </Field>
        )}
      </Modal>

      {/* 编辑单行 */}
      <Modal
        open={!!editingLine}
        onClose={() => setEditingLine(null)}
        title="编辑 BOM 行"
        description={editingLine ? `${editingLine.mat_code ?? ''} ${editingLine.mat_name ?? ''}` : ''}
        footer={<>
          <Button variant="secondary" onClick={() => setEditingLine(null)}>取消</Button>
          <Button loading={pending} onClick={() => void saveLine()}><Check size={14} />保存</Button>
        </>}
      >
        {editingLine && <>
          {editConflict && <div className="notice danger">BOM 已有更新，本次输入仍保留在下方。请先复制需要保留的内容，取消后重新打开最新行并核对，避免覆盖他人的修改。</div>}
          <Field label="数量" required hint="单位跟随子件基本单位，不做换算">
            <Input
              type="number" step="0.01" min="0.01" value={editingLine.qty}
              onChange={(event) => setEditingLine({ ...editingLine, qty: Number(event.target.value) })}
            />
          </Field>
          <Field label="损耗率（%）">
            <Input
              type="number" step="0.01" min="0" value={editingLine.loss_rate}
              onChange={(event) => setEditingLine({ ...editingLine, loss_rate: Number(event.target.value) })}
            />
          </Field>
          <Field
            label="子件版本"
            hint={`当前锁定跟随子件最新版本（${editingLine.current_version ?? '未发布'}）。指定历史版本的功能已暂停：系统尚未保存各版本的名称与规格，指定旧版会导出"旧版本号 + 新规格"的错配数据。`}
          >
            <Input value={editingLine.current_version ?? '（未发布）'} readOnly disabled />
          </Field>
          <Field label="位号">
            <Input
              value={editingLine.position_no ?? ''}
              onChange={(event) => setEditingLine({ ...editingLine, position_no: event.target.value || null })}
            />
          </Field>
          <Field label="备注">
            <Textarea
              value={editingLine.remark ?? ''}
              onChange={(event) => setEditingLine({ ...editingLine, remark: event.target.value || null })}
            />
          </Field>
          <div className="notice">
            改料请先删再加：这样"删了什么、加了什么"在记录里是两件事，不会被一次编辑掩盖。
          </div>
        </>}
      </Modal>

      {/* 批量加入的部分失败明细：可读、可复制、不依赖原生 alert */}
      <Modal
        open={partialResult !== null}
        onClose={() => setPartialResult(null)}
        title="部分料号未加入"
        description={partialResult ? `成功加入 ${partialResult.added} 条，${partialResult.failed.length} 条未加入。成功的已经入账，不需要重做。` : ''}
        footer={<Button variant="secondary" onClick={() => setPartialResult(null)}>知道了</Button>}
      >
        <div className="notice">
          下列料号没进 BOM，括号里是原因。改好之后可以只把这几条再粘一次。
        </div>
        <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 13, lineHeight: 1.8 }}>
          {(partialResult?.failed ?? []).join('\n')}
        </pre>
      </Modal>

      {/* 删除确认：把"会不会连带删除下级"写进弹窗，而不是藏在原生 confirm 的多行文本里 */}
      <Modal
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="确认删除这一行"
        description={deleteTarget ? `${deleteTarget.mat_code ?? ''} ${deleteTarget.mat_name ?? ''}　数量 ${deleteTarget.qty}${deleteTarget.qty_uom}` : ''}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleteTarget(null)}>取消</Button>
            <Button variant="danger" onClick={() => { if (deleteTarget) void doRemoveLine(deleteTarget); }}>确认删除</Button>
          </>
        }
      >
        {deleteTarget && (lines.data ?? []).some((item) => item.level_path.startsWith(`${deleteTarget.level_path}.`)) ? (
          <div className="notice danger">
            该行下面还有下级物料，删除时会<b>一并删除整棵子树</b>，且不可撤销。
          </div>
        ) : (
          <div className="notice">删除后不可撤销。若这份 BOM 已发布，改动必须走 BOM 变更单。</div>
        )}
      </Modal>
    </div>
  </AsyncBoundary>;
}
