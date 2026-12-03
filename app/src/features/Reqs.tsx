import { useCallback, useEffect, useState, type ReactElement } from 'react';
import {
  Plus, Send, Download, UploadCloud, CheckCircle, XCircle, FileSearch, AlertTriangle,
  RefreshCw, FolderTree, PackageCheck, Clock, History, Ban,
} from 'lucide-react';
import { api, ApiError } from '../api';
import { useApi } from '../hooks';
import { Badge, Button, DataTable, Modal, Field, Input, Select, Textarea } from '../components/ui';
import { PageHeader } from '../components/ui';
import { AsyncBoundary, useAction } from './common';
import { UOM_OPTIONS } from '../../shared/uom';
import { useAuth, useCan } from '../auth';
import { FolderPicker } from './materials/FolderPicker';
import { useManagedFolders } from './materials/folders';
import { describeFailure, type ApiFailure } from './apiError';
import { buildCreatePayload } from './reqs/flow';

 

type TargetFolder = {
  id: number; name: string; path: string; project_id: number; project_name: string;
} | null;

type ReceiptStatus = {
  req: {
    id: number; req_no: string; status: string; export_batch: string | null;
    default_folder: TargetFolder;
  };
  snapshot: { batch_no: string; created_at: string } | null;
  lines: Array<{
    line_id: number; line_no: number; name: string; spec: string; unit: string;
    is_fixed_asset: number | null;
    target_folder: TargetFolder;
    receipt: { issued_code: string; received_at: string; material_id: number | null; materialized_at: string | null } | null;
    legacy: boolean;
    material: { id: number; mat_code: string | null; status: string } | null;
    state: 'pending_code' | 'recorded_pending' | 'materialized' | 'legacy_success';
    next_action: string;
    blocked_reason: string | null;
  }>;
  summary: { total: number; pending_code: number; recorded_pending: number; materialized: number; legacy_success: number };
};

type MdReq = {
  id: number; req_no: string; applicant: string; reason: string | null;
  status: string; export_batch: string | null; created_at: string;
  default_folder_id?: number | null; project_id?: number | null;
};

type BasePreview = {
  total: number; ready: number; blocked: number;
  problems: Array<{ rowNumber: number; name: string; plm_code: string; plm_name: string; problem: string; detail: string }>;
  rows: Array<{ rowNumber: number; name: string; finance_class: string; finance_class_name: string;
    plm_code: string; plm_name: string; erp_code: string; erp_name: string; basis: string }>;
  category_dict: { source_file: string; source_sha256: string; row_count: number; leaf_count: number };
  map_entry_count: number;
  map_problems: string[];
};

type OrgPreview = {
  total: number; confirmed: number; pending_code: number;
  unconfirmed: Array<{ row: number; name: string; mat_code: string | null }>;
  blocked: string[];
  asset_distribution: Record<string, number>;
};

type ReceiptIdentity =
  | { kind: 'matched'; value: string; matched_by: 'req_no' | 'batch_no' }
  | { kind: 'absent' }
  | { kind: 'inconsistent'; values: string[] }
  | { kind: 'mismatch'; value: string };

type ReceiptFileRow = {
  excel_row: number;
  code: string;
  name: string;
  spec: string;
  line_no: number | null;
  kind: 'strong' | 'confirm' | 'ambiguous' | 'conflict' | 'unmatched' | 'duplicate';
  line_id: number | null;
  candidates: Array<{ line_id: number; line_no: number; name: string; spec: string; reason: string }>;
  message: string;
};

type ReceiptFilePreview = {
  /** 服务端绑定记录：提交时必须带上，换文件/换单据即失效 */
  preview_id: string;
  expires_at: string;
  file_name: string;
  file_sha256: string;
  sheet_name: string;
  header_row: number;
  identity: ReceiptIdentity;
  rows: ReceiptFileRow[];
  summary: {
    total: number; strong: number; confirm: number; ambiguous: number;
    conflict: number; unmatched: number; duplicate: number;
  };
  ignored: Array<{ excel_row: number; reason: string }>;
  ignored_sheets: string[];
  warnings: string[];
  archive: { entries: number; total_uncompressed: number };
  status: string;
  can_commit: boolean;
};

type BatchResult = {
  replayed: boolean;
  recorded: number;
  reused: number;
  legacy: number;
  materialized: number;
  pending: number;
  rows: Array<{ row_no: number; line_id: number | null; code: string; status: string; reason?: string }>;
  message: string;
};

type LineDraft = {
  code_prefix: string;
  mat_name: string;
  mat_spec: string;
  mat_type: string;
  mat_group_id: number;
  base_uom: string;
  sup_type: string;
  mat_prop: string;
  ctrl_level: string;
  is_fixed_asset: 0 | 1;
  /** null = 继承单据默认目录；数字 = 行级覆写（必须与默认目录同项目或跨项目有授权） */
  target_folder_id: number | null;
};

const SUPPLY_OPTIONS = [
  { value: 'PURCHASED', label: '采购件', prop: 'PURCHASE' },
  { value: 'SELF', label: '自制件', prop: 'SELF' },
  { value: 'OUTSOURCED', label: '外协件', prop: 'SUBCONTRACT' },
  { value: 'CUSTOMER', label: '客供件', prop: 'PURCHASE' },
] as const;

function emptyLine(): LineDraft {
  return {
    code_prefix: '1', mat_name: '', mat_spec: '', mat_type: 'STANDARD', mat_group_id: 0,
    base_uom: 'pcs', sup_type: 'PURCHASED', mat_prop: 'PURCHASE', ctrl_level: 'C',
    is_fixed_asset: 0, target_folder_id: null,
  };
}

const STATUS_LABEL: Record<string, string> = {
  submitted: '待审核', approved: '已审核（未导出）', rejected: '已驳回', exported: '已导出',
  imported: '已导入', issued: '已发号', draft: '草稿',
};

const STATE_META: Record<ReceiptStatus['lines'][number]['state'], { label: string; tone: 'green' | 'orange' | 'blue' | 'gray'; icon: ReactElement }> = {
  pending_code: { label: '待收号', tone: 'gray', icon: <Clock size={13} /> },
  recorded_pending: { label: '编码已保存，物料待创建', tone: 'orange', icon: <AlertTriangle size={13} /> },
  materialized: { label: '已完成', tone: 'green', icon: <PackageCheck size={13} /> },
  legacy_success: { label: '升级前已完成', tone: 'blue', icon: <History size={13} /> },
};

function toFailure(error: unknown): ApiFailure {
  if (error instanceof ApiError) {
    return { status: error.status, title: error.message, detail: error.message, code: error.code };
  }
  return { status: 0, title: '操作失败', detail: error instanceof Error ? error.message : String(error) };
}

export default function ReqsPage() {
  const { user } = useAuth();
  const can = useCan();
  const canExport = can('material.export');
  const canReview = can('material.approve');
  const canConfirm = can('erp.confirm');

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [applicant, setApplicant] = useState('');
  const [reason, setReason] = useState('');
  const [lines, setLines] = useState<LineDraft[]>(() => [emptyLine()]);
  const [defaultFolderId, setDefaultFolderId] = useState<number | null>(null);
  const { pending, run, toast } = useAction();

  // 统一错误条：保留用户输入，不因为一次失败把弹窗关掉
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [retryBox, setRetryBox] = useState<{ run: () => void } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const list = useApi<MdReq[]>('/md/reqs');
  const categories = useApi<Array<{ id: number; parent_id: number | null; node_code: string; node_name: string; selectable?: boolean }>>('/md/categories/tree');
  const allCategories = categories.data ?? [];
  const hasSelectable = allCategories.some((item) => item.selectable !== undefined);
  const nonLeafIds = new Set(allCategories.map((item) => item.parent_id).filter((id): id is number => id !== null));
  const leafCategories = hasSelectable
    ? allCategories.filter((item) => item.selectable === true)
    : allCategories.filter((item) => !nonLeafIds.has(item.id));

  const status = useApi<ReceiptStatus>(selectedId ? `/md/reqs/${selectedId}/receipt-status` : null);
  const orgPreview = useApi<OrgPreview>(selectedId ? `/md/reqs/${selectedId}/export-org-preview` : null);
  const basePreview = useApi<BasePreview>(selectedId ? `/md/reqs/${selectedId}/export-base-preview` : null);
  const folders = useManagedFolders();

  const selectedReq = (list.data ?? []).find((row) => row.id === selectedId) ?? null;
  // 回执预览用：把明细 id 显示成"第 N 行 + 名称"，不能只显示 id
  const statusLineById = new Map((status.data?.lines ?? []).map((item) => [item.line_id, item]));
  const data = status.data;
  const exportedConfirmed = data?.req.status === 'exported' || selectedReq?.status === 'exported';
  const approvedNow = (data?.req.status ?? selectedReq?.status) === 'approved';
  const baseBlockedCount = basePreview.data?.blocked ?? 0;
  const downloadable = Boolean(data ? (data.req.status === 'approved' || data.req.status === 'exported') : selectedReq);
  const orgBlocked = (orgPreview.data?.blocked?.length ?? 0) + (orgPreview.data?.unconfirmed?.length ?? 0);
  const orgReady = Boolean(orgPreview.data) && orgBlocked === 0 && (orgPreview.data?.total ?? 0) > 0;

  useEffect(() => {
     
    if (!applicant && user?.displayName) setApplicant(user.displayName);
  }, [applicant, user?.displayName]);

  /** 统一的动作包装：503 提供原样重试；其它错误保留在错误条里 */
  const runAction = useCallback(async <T,>(
    label: string,
    fn: () => Promise<T>,
    onSuccess?: (value: T) => void,
  ): Promise<boolean> => {
    setBusy(label);
    setFailure(null);
    setRetryBox(null);
    try {
      const value = await fn();
      onSuccess?.(value);
      return true;
    } catch (error) {
      const info = toFailure(error);
      setFailure(info);
      if (info.status === 503 || info.code === 'DB_BUSY') {
        setRetryBox({ run: () => { void runAction(label, fn, onSuccess); } });
      }
      return false;
    } finally {
      setBusy(null);
    }
  }, []);

  const reloadAll = useCallback(() => {
    void list.reload();
    void status.reload();
    void basePreview.reload();
    void orgPreview.reload();
  }, [list, status, basePreview, orgPreview]);

  async function createReq() {
    const payload = buildCreatePayload({
      applicant, fallbackApplicant: user?.displayName ?? '', reason, defaultFolderId, lines,
    });
    if (!payload.ok) {
      setFailure({ status: 400, title: payload.field === 'folder' ? '请选择默认管理目录' : '明细未填完整', detail: payload.message });
      return;
    }
    const ok = await runAction('create', () => api.post<{ id: number }>('/md/reqs', payload.body), (created) => {
      setCreateOpen(false);
      // 关了再开仍是"一行空明细"：不是自动建对象，只是不让人从零开始
      setLines([emptyLine()]);
      setReason('');
      setSelectedId(created.id);
      reloadAll();
    });
    if (ok) toast('申请单已创建', 'success');
  }

  async function review(approved: boolean, rejectReason?: string) {
    if (!selectedId) return;
    const ok = await runAction('review', () => api.post(`/md/reqs/${selectedId}/review`, {
      approved, ...(approved ? {} : { reason: rejectReason ?? '' }),
    }), () => reloadAll());
    if (ok) toast(approved ? '审核通过' : '已驳回', 'success');
  }

  /** 下载基础表：返回是否复用快照；409（旧批次无快照）单独提示 */
  async function downloadBase() {
    if (!selectedId) return;
    setBusy('download');
    setFailure(null);
    setRetryBox(null);
    try {
      const response = await fetch(`/api/md/reqs/${selectedId}/export-excel`);
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new ApiError({
          status: response.status,
          title: body?.title ?? '下载失败',
          detail: body?.detail ?? `下载失败（${response.status}）`,
          code: body?.code,
        });
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `物料导入_${selectedId}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
      const reused = response.headers.get('x-export-snapshot') === 'reused';
      toast(reused
        ? '这是同一份基础表（此前已生成快照）；不会重新发号，重复导入没有意义'
        : '基础表已下载并冻结为本次快照；下载本身不改变申请单状态', 'success');
      reloadAll();
    } catch (error) {
      const info = toFailure(error);
      setFailure(info);
      if (info.status === 503) setRetryBox({ run: () => { void downloadBase(); } });
    } finally {
      setBusy(null);
    }
  }

  async function confirmExported() {
    if (!selectedId) return;
    const ok = await runAction('export', () => api.post(`/md/reqs/${selectedId}/export`, {}), () => reloadAll());
    if (ok) toast('已确认基础表导出；这一步不代表 ERP 已接收或已发号', 'success');
  }

  async function downloadOrg() {
    if (!selectedId) return;
    setBusy('org');
    setFailure(null);
    setRetryBox(null);
    try {
      const response = await fetch(`/api/md/reqs/${selectedId}/export-org-excel`);
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new ApiError({
          status: response.status,
          title: body?.title ?? '下载失败',
          detail: body?.detail ?? `下载失败（${response.status}）`,
          code: body?.code,
        });
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `物料组织公共信息_${selectedId}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      const info = toFailure(error);
      setFailure(info);
      if (info.status === 503) setRetryBox({ run: () => { void downloadOrg(); } });
    } finally {
      setBusy(null);
    }
  }

  // ── 回填编码 / 重试建料 / 补目录 ──
  const [codeTarget, setCodeTarget] = useState<{ lineId: number; label: string } | null>(null);
  const [codeInput, setCodeInput] = useState('');
  const [folderTarget, setFolderTarget] = useState<{ lineId: number; label: string } | null>(null);
  const [folderChoice, setFolderChoice] = useState<number | null>(null);
  const [folderReason, setFolderReason] = useState('');
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const [receiptPreview, setReceiptPreview] = useState<ReceiptFilePreview | null>(null);
  const [receiptChoices, setReceiptChoices] = useState<Record<number, number>>({});
  const [receiptSelected, setReceiptSelected] = useState<number[]>([]);
  const [receiptResult, setReceiptResult] = useState<BatchResult | null>(null);

  async function saveCode() {
    const target = codeTarget;
    const code = codeInput.trim();
    if (!target) return;
    if (!/^[1-9]\d{10}$/.test(code)) {
      setFailure({ status: 400, title: '编码格式不对', detail: '编码应为 11 位数字：1 位财务大类 + 10 位流水。' });
      return;
    }
    // 第一步：保存编码（只记账）。第二步单独尝试建料——两步分开，
    // 这样第二步失败时不会让人误以为"编码也没存上"。
    const saved = await runAction('receipt', () => api.post<{ legacy?: boolean }>(
      `/md/req-lines/${target.lineId}/receipt`, { issued_code: code },
    ));
    if (!saved) return;
    setCodeTarget(null);
    setCodeInput('');
    const materialized = await runAction('materialize', () => api.post(
      `/md/req-lines/${target.lineId}/materialize`, {},
    ));
    reloadAll();
    if (materialized) {
      toast('ERP 编码已保存，物料已创建', 'success');
    } else {
      // 关键：编码已保存是事实，不能因为建料失败就说"什么都没发生"
      toast('ERP 编码已保存；物料还没创建，可在下方状态面板点「重试创建物料」，不用重新向 ERP 申请', 'error');
    }
  }

  async function retryMaterialize(lineId: number) {
    const ok = await runAction('materialize', () => api.post(`/md/req-lines/${lineId}/materialize`, {}), () => reloadAll());
    if (ok) toast('物料已创建', 'success');
  }

  async function submitFolderChange() {
    const target = folderTarget;
    if (!target || !selectedId) return;
    if (!folderChoice) {
      setFailure({ status: 400, title: '请选择目录', detail: '补改目录必须选择一个目标管理目录。' });
      return;
    }
    if (!folderReason.trim()) {
      setFailure({ status: 400, title: '请填写原因', detail: '补改目录必须写清原因，审计要能回答"为什么改"。' });
      return;
    }
    const ok = await runAction('folder', () => api.patch(
      `/md/reqs/${selectedId}/lines/${target.lineId}/folder`,
      { folder_id: folderChoice, reason: folderReason.trim() },
    ), () => {
      setFolderTarget(null);
      setFolderChoice(null);
      setFolderReason('');
      reloadAll();
    });
    if (ok) toast('目标目录已补改；可用原 ERP 编码重试创建物料', 'success');
  }

  /**
   * 切换单据必须清掉上一张单的预览与勾选：预览记录绑定的是"单据 + 文件 + 快照"，
   * 留在界面上会让人以为还在这张单上确认过（提交时服务端也会拒，但不该让人先误操作）。
   */
  useEffect(() => {
    setReceiptFile(null);
    setReceiptPreview(null);
    setReceiptChoices({});
    setReceiptSelected([]);
    setReceiptResult(null);
  }, [selectedId]);

  async function uploadPreview() {
    if (!selectedId || !receiptFile) return;
    setBusy('receipt-preview');
    setFailure(null);
    setRetryBox(null);
    // 重新解析前先清掉旧预览：失败时不能把上一份的结论留在屏幕上
    setReceiptPreview(null);
    setReceiptChoices({});
    setReceiptSelected([]);
    setReceiptResult(null);
    try {
      const form = new FormData();
      form.append('file', receiptFile);
      const data = await api.upload<ReceiptFilePreview>(`/md/reqs/${selectedId}/receipt-file/preview`, form);
      setReceiptPreview(data);
       
      const choices: Record<number, number> = {};
      const selected: number[] = [];
      for (const row of data.rows) {
        if (row.kind === 'strong' && row.line_id) {
          choices[row.excel_row] = Number(row.line_id);
          selected.push(row.excel_row);
        } else if ((row.kind === 'confirm' || row.kind === 'ambiguous') && (row.line_id || row.candidates.length)) {
          choices[row.excel_row] = Number(row.line_id ?? row.candidates[0].line_id);
        }
      }
      setReceiptChoices(choices);
      setReceiptSelected(selected);
    } catch (error) {
      const info = toFailure(error);
      setFailure(info);
      if (info.status === 503) setRetryBox({ run: () => { void uploadPreview(); } });
    } finally {
      setBusy(null);
    }
  }

  async function commitReceipt() {
    if (!selectedId || !receiptFile || !receiptPreview) return;
    const kindOf = new Map(receiptPreview.rows.map((row) => [row.excel_row, row.kind]));
    const mapping = receiptSelected
      .map((excelRow) => ({
        excel_row: excelRow,
        line_id: receiptChoices[excelRow],
        // 非 strong 的行：这条记录必须能证明"人确认过"。勾选动作就是确认。
        confirmed: kindOf.get(excelRow) !== 'strong',
      }))
      .filter((item) => Number.isInteger(item.line_id) && item.line_id > 0);
    if (!mapping.length) {
      setFailure({ status: 400, title: '没有勾选任何行', detail: '请先勾选要入账的回执行，并确认每行对应的物料明细。' });
      return;
    }
    setBusy('receipt-commit');
    setFailure(null);
    setRetryBox(null);
    try {
      const form = new FormData();
      form.append('file', receiptFile);
      form.append('preview_id', receiptPreview.preview_id);
      form.append('mapping', JSON.stringify(mapping));
      // api.upload 已经解包 { data }，这里拿到的就是 BatchResult
      const result = await api.upload<BatchResult>(`/md/reqs/${selectedId}/receipt-file/commit`, form);
      setReceiptResult(result);
      reloadAll();
      toast(result.pending > 0
        ? `已入账 ${result.recorded} 行，其中 ${result.pending} 行待建料（编码已保存，可重试）`
        : `回执已入账：新记 ${result.recorded} 行，已建料 ${result.materialized} 行`, 'success');
    } catch (error) {
      const info = toFailure(error);
      setFailure(info);
      if (info.status === 503) setRetryBox({ run: () => { void commitReceipt(); } });
    } finally {
      setBusy(null);
    }
  }

  function folderLabel(id: number | null | undefined): string {
    if (!id) return '—';
    const hit = folders.items.find((item) => item.folder_id === id);
    return hit ? `${hit.path}（${hit.project_name}）` : `目录 ${id}`;
  }

  const failureInfo = failure ? describeFailure(failure) : null;

  return <>
    <PageHeader
      eyebrow="物料发布"
      title="物料发布申请单"
      description="一单可含多物料，允许跨项目（需要对每个项目都有授权）。流程：提交 → 审核 → 下载基础表 → 确认已导出 → 交 ERP 发号 → 上传回执 → 导出组织表。"
      actions={<Button onClick={() => {
        setFailure(null);
        if (!lines.length) setLines([emptyLine()]);
        setCreateOpen(true);
      }} disabled={!can('material.create')}>
        <Plus size={16} />新建申请单
      </Button>}
    />

    {failureInfo && (
      <div className={`notice${failureInfo.tone === 'warning' ? ' warning' : ''}`} style={{ marginBottom: 12 }}>
        <AlertTriangle size={15} />
        <div style={{ flex: 1 }}>
          <strong>{failure?.status ? `${failure.status} · ` : ''}{failure?.title}</strong>
          <div style={{ marginTop: 4 }}>{failureInfo.text}</div>
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            {failureInfo.retryable && retryBox && (
              <Button size="sm" variant="secondary" onClick={retryBox.run} loading={busy !== null}>
                <RefreshCw size={13} />重试（原样再提交一次）
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => { setFailure(null); setRetryBox(null); }}>关闭提示</Button>
          </div>
        </div>
      </div>
    )}

    <AsyncBoundary loading={list.loading} error={list.error} retry={() => void list.reload()}>
      <DataTable
        rows={list.data ?? []}
        rowKey={(row) => row.id}
        onRowClick={(row) => setSelectedId(row.id)}
        columns={[
          { key: 'req_no', title: '申请单号', render: (row) => <span className="mono">{row.req_no}</span> },
          { key: 'applicant', title: '申请人', render: (row) => row.applicant },
          { key: 'reason', title: '事由', render: (row) => row.reason ?? '—' },
          { key: 'status', title: '状态', render: (row) => <Badge>{STATUS_LABEL[row.status] ?? row.status}</Badge> },
          { key: 'batch', title: '导出批次', render: (row) => row.export_batch ? <span className="mono">{row.export_batch}</span> : '—' },
        ]}
      />
    </AsyncBoundary>

    {selectedId && data && (
      <div className="card panel" style={{ marginTop: 18 }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <h3 style={{ margin: 0 }}>{data.req.req_no}</h3>
          <Badge>{STATUS_LABEL[data.req.status] ?? data.req.status}</Badge>
          {data.snapshot && <span className="hint">基础表快照 {data.snapshot.batch_no}</span>}
          <span style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
            {data.req.status === 'submitted' && canReview && <>
              <Button size="sm" onClick={() => void review(true)} loading={busy === 'review'}><CheckCircle size={13} />审核通过</Button>
              <Button size="sm" variant="secondary" onClick={() => setRejectOpen(true)}><XCircle size={13} />驳回</Button>
            </>}
            {data.req.status === 'approved' && !data.snapshot && (
              <span className="hint">下一步：先下载基础表生成快照</span>
            )}
          </span>
        </div>

        <div className="hint" style={{ marginTop: 8 }}>
          默认目录：{data.req.default_folder ? `${data.req.default_folder.path}（${data.req.default_folder.project_name}）` : '未设置（历史单据）'}
          。每一行的实际归属见下表；跨项目的行必须对相应项目有授权。
        </div>

        <DataTable
          rows={data.lines}
          rowKey={(row) => row.line_id}
          columns={[
            { key: 'line_no', title: '行', render: (row) => row.line_no },
            { key: 'name', title: '物料', render: (row) => <div><div>{row.name}</div><div className="hint">{row.spec}</div></div> },
            { key: 'unit', title: '单位', render: (row) => row.unit || '—' },
            { key: 'asset', title: '固定资产', render: (row) => row.is_fixed_asset === 1 ? <Badge tone="orange">是</Badge> : <span>否</span> },
            {
              key: 'folder', title: '目标目录 / 项目',
              render: (row) => row.target_folder
                ? <div><div>{row.target_folder.path}</div><div className="hint">{row.target_folder.project_name}</div></div>
                : <Badge tone="red">未指定</Badge>,
            },
            { key: 'code', title: 'ERP 编码', render: (row) => row.receipt?.issued_code ?? (row.legacy ? <span className="hint">升级前已回填</span> : '待收号') },
            { key: 'state', title: '状态', render: (row) => <Badge tone={STATE_META[row.state].tone}>{STATE_META[row.state].label}</Badge> },
          ]}
        />

        {/* 收号与落料结果：全部来自服务端，刷新/重开一致 */}
        <div style={{ marginTop: 16 }}>
          <b>收号与建料结果</b>
          <span className="hint" style={{ marginLeft: 8 }}>
            待收号 {data.summary.pending_code} ｜ 编码已存待建料 {data.summary.recorded_pending} ｜
            已完成 {data.summary.materialized} ｜ 升级前已完成 {data.summary.legacy_success}
          </span>
          <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
            {data.lines.map((row) => (
              <div key={row.line_id} style={{ border: '1px solid var(--line, #e5e7eb)', borderRadius: 8, padding: 10 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <Badge tone={STATE_META[row.state].tone}>{STATE_META[row.state].label}</Badge>
                  <b>第 {row.line_no} 行 {row.name}</b>
                  {row.receipt && <span className="mono">{row.receipt.issued_code}</span>}
                  <span className="hint">{row.target_folder ? `${row.target_folder.path} · ${row.target_folder.project_name}` : '未指定目录'}</span>
                </div>
                <div style={{ marginTop: 6 }}>{row.next_action}</div>
                {row.blocked_reason && <div className="hint" style={{ marginTop: 4 }}>{row.blocked_reason}</div>}
                <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                  {row.state === 'pending_code' && canConfirm && (
                    <Button size="sm" variant="secondary" onClick={() => { setCodeTarget({ lineId: row.line_id, label: `第 ${row.line_no} 行 ${row.name}` }); setCodeInput(''); }}>
                      <UploadCloud size={13} />回填 ERP 编码
                    </Button>
                  )}
                  {row.state === 'recorded_pending' && canConfirm && (
                    <Button size="sm" variant="secondary" onClick={() => void retryMaterialize(row.line_id)} loading={busy === 'materialize'}>
                      <RefreshCw size={13} />重试创建物料
                    </Button>
                  )}
                  {row.state === 'recorded_pending' && canConfirm && (
                    <Button size="sm" variant="ghost" onClick={() => {
                      setFolderTarget({ lineId: row.line_id, label: `第 ${row.line_no} 行 ${row.name}` });
                      setFolderChoice(row.target_folder?.id ?? null);
                      setFolderReason('');
                    }}>
                      <FolderTree size={13} />补选目录
                    </Button>
                  )}
                  {row.state === 'materialized' && (
                    <span className="hint">物料 {row.material?.mat_code ?? row.receipt?.issued_code} 已创建，无需再操作</span>
                  )}
                  {row.state === 'legacy_success' && <span className="hint">升级前已成功，不补账本、不重复建料</span>}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* 五步流程 */}
        <div style={{ marginTop: 20 }}>
          <b>导出与回传</b>
          <div className="hint" style={{ marginTop: 6, marginBottom: 12 }}>
            ① 下载基础表 → ② 确认已导出 → ③ 交 ERP 发号 → ④ 上传回执 / 回填编码 → ⑤ 导出组织表。
            下载不改变状态，确认必须绑定已生成的快照；系统不代发号。
          </div>

          <div style={{ padding: '10px 0', borderTop: '1px solid var(--line, #e5e7eb)' }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <b>① 下载基础表</b>
              {data.snapshot && <span className="hint">已有快照 {data.snapshot.batch_no}（重复下载取回同一份）</span>}
              <Button
                size="sm" variant="secondary"
                disabled={!canExport || !downloadable || baseBlockedCount > 0}
                title={!canExport ? '没有导出权限（material.export）'
                  : !downloadable ? '需先审核通过'
                    : baseBlockedCount > 0 ? '有不能生成的行，见下方' : undefined}
                loading={busy === 'download'}
                onClick={() => void downloadBase()}
              ><Download size={13} />{data.snapshot ? '再次下载（同一份）' : '下载基础表'}</Button>
            </div>
            {basePreview.data && baseBlockedCount > 0 && (
              <div className="notice" style={{ marginTop: 8 }}>
                <AlertTriangle size={15} />
                <div>
                  <strong>这些行暂时导不出（{baseBlockedCount} / {basePreview.data.total}）：</strong>
                  <ul style={{ margin: '6px 0 0 16px' }}>
                    {basePreview.data.problems.map((row) => (
                      <li key={`${row.rowNumber}-${row.name}`}>第 {row.rowNumber} 行 {row.name}：{row.detail}</li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
          </div>

          <div style={{ padding: '10px 0', borderTop: '1px solid var(--line, #e5e7eb)' }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <b>② 确认基础表已导出</b>
              <Button
                size="sm" variant="secondary"
                disabled={!canExport || exportedConfirmed || !approvedNow || !data.snapshot}
                title={!canExport ? '没有导出权限（material.export）'
                  : exportedConfirmed ? '已确认过'
                    : !data.snapshot ? '先在第①步下载基础表生成快照'
                      : !approvedNow ? '需先审核通过' : undefined}
                loading={busy === 'export'}
                onClick={() => void confirmExported()}
              >{exportedConfirmed ? '已确认（已导出）' : '确认基础表已导出'}</Button>
              {data.req.export_batch && <span className="hint">批次 {data.req.export_batch}</span>}
            </div>
            <div className="hint" style={{ marginTop: 6 }}>
              这一步不代表 ERP 收到文件或已发号；重复确认不会换批次号。
            </div>
          </div>

          <div style={{ padding: '10px 0', borderTop: '1px solid var(--line, #e5e7eb)' }}>
            <b>③ 交 ERP 导入、审批、发号</b>
            <div className="hint" style={{ marginTop: 6 }}>发号是 ERP 的事；系统只生成文件并记录结果。</div>
          </div>

          <div style={{ padding: '10px 0', borderTop: '1px solid var(--line, #e5e7eb)' }}>
            <b>④ 上传回执 / 回填编码</b>
            <div className="hint" style={{ marginTop: 6 }}>
              两种方式，任选一种：上传 ERP 导出的 .xlsx 回执（推荐），或在明细里逐行回填编码。
              解析只预览、不写库；确认后才入账。编码保存后若建料失败，号仍在，点「重试创建物料」即可。
            </div>
            {canConfirm && (
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 10 }}>
                <input
                  type="file"
                  accept=".xlsx"
                  onChange={(event) => {
                    setReceiptFile(event.target.files?.[0] ?? null);
                    setReceiptPreview(null);
                    setReceiptResult(null);
                    setReceiptChoices({});
                    setReceiptSelected([]);
                  }}
                />
                <Button
                  size="sm" variant="secondary"
                  disabled={!receiptFile || busy === 'receipt-preview'}
                  loading={busy === 'receipt-preview'}
                  onClick={() => void uploadPreview()}
                ><FileSearch size={13} />解析并预览</Button>
                {receiptPreview && <span className="hint">
                  工作表「{receiptPreview.sheet_name}」，表头第 {receiptPreview.header_row} 行：
                  强匹配 {receiptPreview.summary.strong} ｜ 需确认 {receiptPreview.summary.confirm} ｜
                  歧义 {receiptPreview.summary.ambiguous} ｜ 冲突 {receiptPreview.summary.conflict} ｜
                  无匹配 {receiptPreview.summary.unmatched}
                </span>}
              </div>
            )}

            {receiptPreview && (
              <div style={{ marginTop: 10 }}>
                {/* 批次身份：决定"能不能自动入账"，必须显式告诉人 */}
                <div className={`notice${receiptPreview.identity.kind === 'matched' ? '' : ' warning'}`} style={{ marginBottom: 8 }}>
                  {receiptPreview.identity.kind === 'matched' ? <PackageCheck size={15} /> : <AlertTriangle size={15} />}
                  <div>
                    {receiptPreview.identity.kind === 'matched'
                      ? <>批次身份已核验：回执的{receiptPreview.identity.matched_by === 'req_no' ? '申请单号' : '导出批次号'}
                        「{receiptPreview.identity.value}」与本单一致，按行号匹配的结果可直接入账。</>
                      : receiptPreview.identity.kind === 'absent'
                        ? <>回执没有「申请单号 / 批次号」列：**无法核验批次归属**。所有行都按"需人工核对"处理，
                          必须逐行勾选确认；系统不会自动勾选。</>
                        : <>回执里的单据号不一致（{(receiptPreview.identity as { values: string[] }).values.join('、')}）：
                          按"无批次身份"处理，所有行都需人工确认。</>}
                    <div className="hint" style={{ marginTop: 4 }}>
                      本次确认绑定：文件指纹 {receiptPreview.file_sha256.slice(0, 12)}… ·
                      预览编号 {receiptPreview.preview_id.slice(0, 8)}… ·
                      有效期至 {new Date(receiptPreview.expires_at).toLocaleTimeString()}
                    </div>
                  </div>
                </div>
                {receiptPreview.warnings.map((text) => <div key={text} className="hint">· {text}</div>)}
                {!receiptPreview.can_commit && (
                  <div className="notice" style={{ marginTop: 8 }}>
                    <AlertTriangle size={15} />
                    <div>当前单据还没确认导出，回执可以预览但不能入账；先完成第②步。</div>
                  </div>
                )}
                <table className="data-table" style={{ marginTop: 8 }}>
                  <thead>
                    <tr>
                      <th style={{ width: 36 }} />
                      <th>Excel 行</th><th>编码</th><th>物料（回执）</th><th>匹配</th><th>对应明细</th><th>说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {receiptPreview.rows.map((row) => {
                      const selectable = row.kind === 'strong' || row.kind === 'confirm' || row.kind === 'ambiguous';
                      const checked = receiptSelected.includes(row.excel_row);
                      return <tr key={row.excel_row}>
                        <td>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!selectable}
                            onChange={(event) => {
                              setReceiptSelected((prev) => event.target.checked
                                ? [...prev, row.excel_row]
                                : prev.filter((item) => item !== row.excel_row));
                            }}
                          />
                        </td>
                        <td>{row.excel_row}</td>
                        <td className="mono">{row.code}</td>
                        <td>{row.name}<div className="hint">{row.spec}</div></td>
                        <td>
                          {row.kind === 'strong' && <Badge tone="green">强匹配</Badge>}
                          {row.kind === 'confirm' && <Badge tone="blue">待确认</Badge>}
                          {row.kind === 'ambiguous' && <Badge tone="orange">歧义</Badge>}
                          {row.kind === 'conflict' && <Badge tone="red">冲突</Badge>}
                          {row.kind === 'unmatched' && <Badge tone="red">无匹配</Badge>}
                          {row.kind === 'duplicate' && <Badge tone="red">重复</Badge>}
                        </td>
                        <td>
                          {row.kind === 'conflict'
                            ? (row.candidates.length
                              ? <span className="hint">内容与第 {row.line_no} 行不符；候选：{row.candidates.map((item) => `第 ${item.line_no} 行 ${item.name}`).join('、')}</span>
                              : <span className="hint">不可入账，请修正回执</span>)
                            : row.kind === 'ambiguous'
                            ? <Select
                              value={receiptChoices[row.excel_row] ?? ''}
                              onChange={(event) => {
                                const lineId = Number(event.target.value);
                                setReceiptChoices((prev) => ({ ...prev, [row.excel_row]: lineId }));
                                setReceiptSelected((prev) => prev.includes(row.excel_row) ? prev : [...prev, row.excel_row]);
                              }}
                              style={{ minWidth: 220 }}
                            >
                              <option value="">请选择明细</option>
                              {row.candidates.map((candidate) => (
                                <option key={candidate.line_id} value={candidate.line_id}>
                                  第 {candidate.line_no} 行 {candidate.name}（{candidate.spec}）
                                </option>
                              ))}
                            </Select>
                            : (() => {
                              const hit = row.line_id ? statusLineById.get(Number(row.line_id)) : null;
                              if (hit) return `第 ${hit.line_no} 行 ${hit.name}`;
                              return row.candidates.length
                                ? `第 ${row.candidates[0].line_no} 行 ${row.candidates[0].name}`
                                : '—';
                            })()}
                        </td>
                        <td className="hint">{row.message}</td>
                      </tr>;
                    })}
                  </tbody>
                </table>

                {receiptPreview.ignored.length > 0 && (
                  <div className="notice" style={{ marginTop: 8 }}>
                    <AlertTriangle size={15} />
                    <div>
                      <strong>这些行不处理（不是静默裁剪）：</strong>
                      <ul style={{ margin: '6px 0 0 16px' }}>
                        {receiptPreview.ignored.map((item) => (
                          <li key={item.excel_row}>第 {item.excel_row} 行：{item.reason}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                )}

                <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
                  <Button
                    size="sm"
                    disabled={!receiptPreview.can_commit || receiptSelected.length === 0 || busy === 'receipt-commit'}
                    loading={busy === 'receipt-commit'}
                    onClick={() => void commitReceipt()}
                  >确认入账（{receiptSelected.length} 行）</Button>
                  <span className="hint">
                    确认前请核对「对应明细」；歧义行必须手动选一行。
                    勾选即表示你已核对该行，本次确认会连同文件指纹一起记录到审计。
                  </span>
                </div>
                {receiptPreview.summary.conflict + receiptPreview.summary.unmatched + receiptPreview.summary.duplicate > 0 && (
                  <div className="notice warning" style={{ marginTop: 8 }}>
                    <AlertTriangle size={15} />
                    <div>
                      另有 {receiptPreview.summary.conflict + receiptPreview.summary.unmatched + receiptPreview.summary.duplicate} 行
                      <strong>不能入账</strong>（冲突 {receiptPreview.summary.conflict}、无匹配 {receiptPreview.summary.unmatched}、
                      重复 {receiptPreview.summary.duplicate}），已在上表逐行标明原因。
                      它们不会因为"没勾选"而被悄悄当成成功，也不会写进账本。
                    </div>
                  </div>
                )}
              </div>
            )}

            {receiptResult && (
              <div className="notice" style={{ marginTop: 10 }}>
                <PackageCheck size={15} />
                <div>
                  <strong>{receiptResult.replayed ? '这份回执此前已入账（未重复记账）' : '入账结果'}</strong>
                  <div style={{ marginTop: 4 }}>
                    新记账 {receiptResult.recorded} 行 ｜ 复用既有 {receiptResult.reused} 行 ｜
                    历史已成功 {receiptResult.legacy} 行 ｜ 已建料 {receiptResult.materialized} 行 ｜
                    待处理 {receiptResult.pending} 行
                  </div>
                  {receiptResult.pending > 0 && <div className="hint" style={{ marginTop: 4 }}>
                    待处理行的编码已经保存，不需要重新向 ERP 申请；在下方状态面板点「重试创建物料」。
                  </div>}
                </div>
              </div>
            )}
          </div>

          <div style={{ padding: '10px 0 0', borderTop: '1px solid var(--line, #e5e7eb)' }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <b>⑤ 预览并下载组织表</b>
              <Button size="sm" variant="secondary" onClick={() => void orgPreview.reload()}><FileSearch size={13} />刷新预览</Button>
              <Button
                size="sm"
                disabled={!orgReady || !canExport}
                title={!canExport ? '没有导出权限（material.export）' : orgReady ? undefined : '有未满足条件的行，见下方提示'}
                loading={busy === 'org'}
                onClick={() => void downloadOrg()}
              ><Download size={13} />下载组织表</Button>
            </div>
            {orgPreview.data && (
              <div style={{ marginTop: 10 }}>
                <div className="hint">
                  组织表：共 <b>{orgPreview.data.total}</b> 行，可导出 <b>{orgPreview.data.confirmed}</b> 行
                  {(orgPreview.data.pending_code ?? 0) > 0 && <>，其中 <b>{orgPreview.data.pending_code}</b> 行还没回填编码</>}。
                </div>
                {orgPreview.data.blocked.length > 0 && (
                  <div className="notice" style={{ marginTop: 8 }}>
                    <AlertTriangle size={15} />
                    <div>
                      <strong>还不能导出组织表：</strong>
                      <ul style={{ margin: '6px 0 0 16px' }}>
                        {orgPreview.data.blocked.map((text) => <li key={text}>{text}</li>)}
                      </ul>
                    </div>
                  </div>
                )}
                {orgPreview.data.unconfirmed.length > 0 && (
                  <div className="notice" style={{ marginTop: 8 }}>
                    <AlertTriangle size={15} />
                    <div>
                      <strong>以下行「是否为固定资产」未确认（历史数据，系统不替你猜）：</strong>
                      <ul style={{ margin: '6px 0 0 16px' }}>
                        {orgPreview.data.unconfirmed.map((row) => (
                          <li key={`${row.row}-${row.mat_code}`}>第 {row.row} 行 {row.name}（{row.mat_code}）</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                )}
                {orgReady && <div className="hint" style={{ marginTop: 8 }}>全部行都已具备条件，可以下载组织表。</div>}
              </div>
            )}
          </div>
        </div>
      </div>
    )}

    {selectedId && status.loading && <div className="hint" style={{ marginTop: 12 }}>正在读取服务端状态…</div>}

    {/* 新建申请单 */}
    <Modal
      open={createOpen}
      onClose={() => setCreateOpen(false)}
      title="新建物料发布申请单"
      description="默认目录必选；每行可覆写到别的目录（跨项目需要对相应项目有授权）"
      wide
      footer={<>
        <Button variant="secondary" onClick={() => setCreateOpen(false)}>取消</Button>
        <Button loading={pending || busy === 'create'} onClick={() => void createReq()} disabled={!lines.length}>
          创建申请单
        </Button>
      </>}
    >
      <Field label="申请人" hint="取自当前登录账号；真实身份由服务端记录，不用填 ID">
        <Input value={applicant} onChange={(event) => setApplicant(event.target.value)} />
      </Field>
      <Field label="事由">
        <Textarea value={reason} onChange={(event) => setReason(event.target.value)} placeholder="如：轮式 1.3 项目物料发布" />
      </Field>

      <FolderPicker
        value={defaultFolderId}
        required
        forceRequired
        onChange={setDefaultFolderId}
      />

      <Field as="group" label={`物料明细（${lines.length} 条）`}>
        <Button size="sm" variant="secondary" onClick={() => setLines([...lines, emptyLine()])}>添加一行</Button>
        {lines.map((line, index) => {
          const patch = (next: Partial<LineDraft>) => {
            const copy = [...lines];
            copy[index] = { ...copy[index], ...next };
            setLines(copy);
          };
          return (
            <div key={index} style={{ border: '1px solid var(--line, #e5e7eb)', borderRadius: 8, padding: 10, marginTop: 8 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <Input placeholder="名称" value={line.mat_name} onChange={(event) => patch({ mat_name: event.target.value })} />
                <Input placeholder="规格" value={line.mat_spec} onChange={(event) => patch({ mat_spec: event.target.value })} />
                <Select
                  value={line.mat_group_id || ''}
                  onChange={(event) => patch({ mat_group_id: Number(event.target.value) || 0 })}
                  style={{ minWidth: 200, color: line.mat_group_id ? undefined : 'var(--color-danger)' }}
                >
                  <option value="">请选择末级分类</option>
                  {leafCategories.map((item) => (
                    <option key={item.id} value={item.id}>{item.node_code} {item.node_name}</option>
                  ))}
                </Select>
                <Select value={line.base_uom} onChange={(event) => patch({ base_uom: event.target.value })} style={{ minWidth: 120 }}>
                  {UOM_OPTIONS.map((option) => (
                    <option key={option.code} value={option.code}>{option.name}（{option.code}）</option>
                  ))}
                </Select>
                <Select
                  value={String(line.is_fixed_asset)}
                  onChange={(event) => {
                    const next = event.target.value === '1' ? 1 : 0;
                    patch(next === 1 ? { is_fixed_asset: 1, sup_type: 'PURCHASED', mat_prop: 'PURCHASE' } : { is_fixed_asset: 0 });
                  }}
                  style={{ minWidth: 130 }}
                >
                  <option value="0">非固定资产</option>
                  <option value="1">固定资产</option>
                </Select>
                <Select
                  value={line.sup_type}
                  disabled={line.is_fixed_asset === 1}
                  onChange={(event) => {
                    const option = SUPPLY_OPTIONS.find((item) => item.value === event.target.value);
                    patch({ sup_type: event.target.value, mat_prop: option?.prop ?? line.mat_prop });
                  }}
                  style={{ minWidth: 120 }}
                >
                  {SUPPLY_OPTIONS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                </Select>
                <Button size="sm" variant="ghost" onClick={() => setLines(lines.filter((_, i) => i !== index))}>删除</Button>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
                <span className="hint">目标目录</span>
                <Select
                  value={line.target_folder_id ?? ''}
                  onChange={(event) => patch({ target_folder_id: event.target.value ? Number(event.target.value) : null })}
                  style={{ minWidth: 280 }}
                >
                  <option value="">继承默认目录{defaultFolderId ? `（${folderLabel(defaultFolderId)}）` : ''}</option>
                  {folders.items.map((item) => (
                    <option key={item.folder_id} value={item.folder_id}>{item.path} · {item.project_name}</option>
                  ))}
                </Select>
                <span className="hint">
                  实际归属：{line.target_folder_id ? folderLabel(line.target_folder_id) : defaultFolderId ? folderLabel(defaultFolderId) : '未选择'}
                </span>
              </div>
            </div>
          );
        })}
      </Field>
    </Modal>

    {/* 回填编码 */}
    <Modal
      open={codeTarget !== null}
      onClose={() => setCodeTarget(null)}
      title="回填 ERP 编码"
      description={codeTarget?.label ?? ''}
      footer={<>
        <Button variant="secondary" onClick={() => setCodeTarget(null)}>取消</Button>
        <Button onClick={() => void saveCode()} loading={busy === 'receipt' || busy === 'materialize'}>保存并创建物料</Button>
      </>}
    >
      <div className="notice">
        <span>编码由 ERP 生成，格式为 <strong>11 位数字</strong>：1 位财务大类 + 10 位流水。</span>
      </div>
      <Field label="ERP 编码" required hint="保存后如果建料失败，编码仍会保留，可在状态面板重试">
        <Input
          value={codeInput}
          onChange={(event) => setCodeInput(event.target.value.replace(/\D/g, '').slice(0, 11))}
          placeholder="10000007701"
          inputMode="numeric"
          autoFocus
        />
      </Field>
    </Modal>

    {/* 补改目录 */}
    <Modal
      open={folderTarget !== null}
      onClose={() => setFolderTarget(null)}
      title="补选目标目录"
      description={`${folderTarget?.label ?? ''} · 仅未落料的行可改`}
      footer={<>
        <Button variant="secondary" onClick={() => setFolderTarget(null)}>取消</Button>
        <Button onClick={() => void submitFolderChange()} loading={busy === 'folder'}>保存目录</Button>
      </>}
    >
      <Field label="目标管理目录" required>
        <Select value={folderChoice ?? ''} onChange={(event) => setFolderChoice(event.target.value ? Number(event.target.value) : null)} style={{ minWidth: 300 }}>
          <option value="">请选择目录</option>
          {folders.items.map((item) => (
            <option key={item.folder_id} value={item.folder_id}>{item.path} · {item.project_name}</option>
          ))}
        </Select>
      </Field>
      <Field label="原因" required hint="审计会记录原值、新值与原因">
        <Textarea value={folderReason} onChange={(event) => setFolderReason(event.target.value)} placeholder="如：原单据按旧流程创建，未指定目录" />
      </Field>
    </Modal>

    {/* 驳回原因 */}
    <Modal
      open={rejectOpen}
      onClose={() => setRejectOpen(false)}
      title="驳回申请单"
      footer={<>
        <Button variant="secondary" onClick={() => setRejectOpen(false)}>取消</Button>
        <Button variant="danger" onClick={() => { void review(false, rejectReason).then(() => setRejectOpen(false)); }} loading={busy === 'review'}>确认驳回</Button>
      </>}
    >
      <Field label="驳回原因" required>
        <Textarea value={rejectReason} onChange={(event) => setRejectReason(event.target.value)} placeholder="写清需要申请人改什么" />
      </Field>
    </Modal>
  </>;
}
