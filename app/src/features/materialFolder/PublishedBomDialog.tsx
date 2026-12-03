import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Download,
  FileSpreadsheet,
  Info,
  Layers3,
  RefreshCw,
} from 'lucide-react';
import { Button, Modal } from '../../components/ui';
import { downloadPost } from '../../api';
import { PurchaseBundleButton } from './PurchaseBundleButton';
import { classifyError } from '../workspace/errors';
import { revisionMaturityText, revisionStatusText } from '../revisionPresentation';
import {
  materialFolderApi,
  type BomRow,
  type VersionNode,
} from './api';
import { bomChildStatusText, bomChildVersionText } from './bomRowPresentation';
import {
  childRowPath,
  materialRepeatedInPath,
  selectExactPublishedRevision,
} from './publishedBomDialogModel';
import './publishedBomDialog.css';

export type PublishedBomDialogProps = {
  open: boolean;
  onClose: () => void;
  /** 所选物料；不得用榜单当前选中项或“最新版”替代。 */
  materialId: number;
  /** 所选具体修订；同一物料有多个已发布修订时必须原样使用。 */
  revisionId: number;
  /** 调用方已有的人读标题；缺失时由本组件按精确修订读取。 */
  parentLabel?: string;
  /** 触发控件已卸载时，弹窗关闭后的焦点兜底。 */
  restoreFocus?: HTMLElement | null | (() => HTMLElement | null);
};

type ParentMaterial = {
  materialId: number;
  plmNo: string;
  displayNo: string;
};

type Ancestor = {
  materialId: number;
  revisionId: number;
  label: string;
};

type ChildLoad =
  | { status: 'loading' }
  | { status: 'ready'; rows: BomRow[] }
  | { status: 'empty'; message: string }
  | { status: 'restricted'; message: string }
  | { status: 'failed'; message: string }
  | { status: 'cycle'; message: string };

type ExportKind = 'hierarchy' | 'erp';

function validId(value: number): boolean {
  return Number.isInteger(value) && value > 0;
}

function errorText(error: unknown): string {
  const info = classifyError(error);
  return info.detail || info.title;
}

function filenamePart(value: string): string {
  return value.replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim() || 'BOM';
}

function exactRevisionText(version: VersionNode | null, revisionId: number): string {
  if (!version) return `修订记录 #${revisionId}`;
  const label = version.revisionLabel?.trim();
  return label ? `${label} · 修订记录 #${revisionId}` : `第 ${version.revisionSeq} 版 · 修订记录 #${revisionId}`;
}

/**
 * 已发布 BOM 的独立只读查看弹窗。
 *
 * 数据边界：
 * - 只读取传入的 materialId + revisionId，不自行挑“最新已发布版”；
 * - 树按当前出现路径缓存，子层只读取该行明确引用的 childRevisionId；
 * - 两种导出都走既有 /erp-list/export，不创建 ERP 同步，也不写冻结 BOM。
 */
export function PublishedBomDialog({
  open,
  onClose,
  materialId,
  revisionId,
  parentLabel,
  restoreFocus,
}: PublishedBomDialogProps) {
  const [material, setMaterial] = useState<ParentMaterial | null>(null);
  const [version, setVersion] = useState<VersionNode | null>(null);
  const [latestPublishedId, setLatestPublishedId] = useState<number | null>(null);
  const [rootRows, setRootRows] = useState<BomRow[]>([]);
  const [rootGap, setRootGap] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [children, setChildren] = useState<Record<string, ChildLoad>>({});
  const [exporting, setExporting] = useState<ExportKind | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportDone, setExportDone] = useState<ExportKind | null>(null);
  const loadEpoch = useRef(0);

  const idsValid = validId(materialId) && validId(revisionId);

  const title = useMemo(() => {
    if (material && version) return `${material.displayNo} · ${version.name} · ${exactRevisionText(version, revisionId)}`;
    if (parentLabel?.trim()) return parentLabel.trim();
    return `物料 #${materialId} · 修订记录 #${revisionId}`;
  }, [material, parentLabel, revisionId, version]);

  const revisionText = exactRevisionText(version, revisionId);
  const parentStatus = version?.status === 'published'
    ? latestPublishedId === revisionId ? '最新已发布修订' : '历史已发布修订'
    : revisionStatusText(version?.status);
  const rootCount = rootRows.length;

  async function load() {
    if (!idsValid) {
      setLoading(false);
      setError('查看已发布 BOM 需要有效的 materialId 与 revisionId。');
      return;
    }

    const mine = ++loadEpoch.current;
    setLoading(true);
    setError(null);
    setExportError(null);
    setExportDone(null);
    setMaterial(null);
    setVersion(null);
    setLatestPublishedId(null);
    setRootRows([]);
    setRootGap(null);
    setExpanded(new Set());
    setChildren({});

    try {
      const [versionData, bomData] = await Promise.all([
        materialFolderApi.versions(materialId),
        materialFolderApi.bom(materialId, revisionId),
      ]);
      if (mine !== loadEpoch.current) return;

      const selected = selectExactPublishedRevision(versionData.versions, revisionId);
      const latestPublished = versionData.versions
        .filter((item) => item.status === 'published')
        .reduce<VersionNode | null>((latest, item) => !latest || item.revisionSeq > latest.revisionSeq ? item : latest, null);
      setLatestPublishedId(latestPublished?.revisionId ?? null);
      if (selected.state === 'missing') {
        setMaterial(null);
        setVersion(null);
        setRootRows([]);
        setRootGap(null);
        setError(`未找到物料 #${materialId} 的修订记录 #${revisionId}。请关闭后按该版本重新打开。`);
        return;
      }
      if (selected.state === 'not-published') {
        const selectedRevision = selected.revision;
        setMaterial({
          materialId: versionData.material.materialId,
          plmNo: versionData.material.plmNo,
          displayNo: versionData.material.displayNo,
        });
        setVersion(selectedRevision);
        setRootRows([]);
        setRootGap(null);
        setError(`该具体修订当前为“${revisionStatusText(selectedRevision.status)}”，不是已发布版本；本弹窗不会替换为同物料的其他版本。`);
        return;
      }

      setMaterial({
        materialId: versionData.material.materialId,
        plmNo: versionData.material.plmNo,
        displayNo: versionData.material.displayNo,
      });
      setVersion(selected.revision);
      setRootRows(bomData.rows);
      setRootGap(bomData.available ? bomData.gap?.trim() || null : bomData.gap?.trim() || '该已发布修订没有可读取的 BOM。');
    } catch (caught) {
      if (mine !== loadEpoch.current) return;
      setError(errorText(caught));
    } finally {
      if (mine === loadEpoch.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    void load();
    return () => {
      loadEpoch.current += 1;
    };
    // load 只依赖本次明确传入的两个 id；不把版本列表或“最新版”作为隐式输入。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, materialId, revisionId]);

  async function toggleChildren(row: BomRow, path: string, ancestors: Ancestor[]) {
    if (expanded.has(path)) {
      setExpanded((current) => {
        const next = new Set(current);
        next.delete(path);
        return next;
      });
      return;
    }

    setExpanded((current) => new Set(current).add(path));
    const cached = children[path];
    if (cached && cached.status !== 'failed') return;

    const repeated = ancestors.find((item) => item.materialId === row.childMaterialId);
    if (materialRepeatedInPath(ancestors, row.childMaterialId)) {
      setChildren((current) => ({
        ...current,
        [path]: {
          status: 'cycle',
          message: `该装配路径已出现同一物料（${repeated?.label ?? `#${row.childMaterialId}`}），此处停止继续展开，避免循环。`,
        },
      }));
      return;
    }

    const epoch = loadEpoch.current;
    setChildren((current) => ({ ...current, [path]: { status: 'loading' } }));
    try {
      const data = await materialFolderApi.bom(row.childMaterialId, row.childRevisionId);
      if (epoch !== loadEpoch.current) return;
      setChildren((current) => ({
        ...current,
        [path]: data.rows.length > 0
          ? { status: 'ready', rows: data.rows }
          : { status: 'empty', message: data.gap?.trim() || '该具体子版本没有下一层 BOM 行。' },
      }));
    } catch (caught) {
      if (epoch !== loadEpoch.current) return;
      const info = classifyError(caught);
      const restricted = info.kind === 'forbidden' || info.kind === 'auth';
      setChildren((current) => ({
        ...current,
        [path]: {
          status: restricted ? 'restricted' : 'failed',
          message: info.detail || info.title || (restricted ? '当前账号不能读取这一层 BOM。' : '下一层 BOM 读取失败。'),
        },
      }));
    }
  }

  async function exportBom(kind: ExportKind) {
    if (exporting || !material || !version) return;
    setExporting(kind);
    setExportError(null);
    setExportDone(null);
    try {
      const isHierarchy = kind === 'hierarchy';
      await downloadPost(
        isHierarchy
          ? materialFolderApi.bomHierarchyExportUrl(materialId, revisionId)
          : materialFolderApi.kingdeeBomExportUrl(materialId, revisionId),
        { format: isHierarchy ? 'hierarchy' : 'kingdee' },
        `${isHierarchy ? 'BOM层级表' : 'ERP模板'}-${filenamePart(material.displayNo)}-${filenamePart(version.revisionLabel ?? `修订${revisionId}`)}.xlsx`,
      );
      setExportDone(kind);
    } catch (caught) {
      setExportError(errorText(caught));
    } finally {
      setExporting(null);
    }
  }

  function renderFeedback(path: string, state: ChildLoad | undefined, depth: number): ReactNode {
    if (!state) return null;
    const style = { marginLeft: 34 + depth * 20 };
    if (state.status === 'loading') {
      return <div className="pbd-tree-feedback" style={style} role="status">正在按该具体子版本读取下一层…</div>;
    }
    if (state.status === 'ready') return null;
    return <div className={`pbd-tree-feedback is-${state.status}`} style={style} data-testid={`published-bom-child-${state.status}-${path}`}>
      {state.status === 'cycle' || state.status === 'restricted' || state.status === 'failed'
        ? <AlertTriangle size={12} />
        : <Info size={12} />}
      <span>{state.message}</span>
    </div>;
  }

  function renderRows(
    rows: BomRow[],
    parentPath: string,
    ancestors: Ancestor[],
    depth: number,
  ): ReactNode {
    return rows.map((row) => {
      const path = childRowPath(parentPath, row.id);
      const isOpen = expanded.has(path);
      const state = children[path];
      const childVersion = bomChildVersionText({
        revisionId: row.childRevisionId,
        revisionLabel: row.childRevisionLabel,
        status: row.childStatus,
        maturity: row.childMaturity,
      });
      const childStatus = bomChildStatusText(row.childStatus);
      const parent = ancestors[ancestors.length - 1];
      const nextAncestors = [...ancestors, {
        materialId: row.childMaterialId,
        revisionId: row.childRevisionId,
        label: `${row.childDisplayNo} · ${childVersion}`,
      }];
      const accessibleName = [
        `物料 ${row.childDisplayNo} ${row.childName}`,
        `具体修订 ${childVersion}`,
        `数量 ${row.qty} ${row.unit}`,
        parent ? `父项 ${parent.label}` : '',
      ].filter(Boolean).join('，');

      return <Fragment key={path}>
        <div
          className={`pbd-tree-row ${depth > 0 ? 'is-nested' : ''}`}
          role="treeitem"
          aria-level={depth + 1}
          aria-expanded={isOpen}
          aria-label={accessibleName}
          data-testid={`published-bom-row-${row.id}`}
          data-path={path}
          data-revision-id={row.childRevisionId}
        >
          <div className="pbd-tree-main" style={{ paddingLeft: depth * 20 }}>
            <button
              type="button"
              className="pbd-tree-toggle"
              aria-label={`${isOpen ? '收起' : '展开'} ${row.childDisplayNo} 的具体修订 ${childVersion}`}
              aria-expanded={isOpen}
              aria-busy={state?.status === 'loading'}
              data-testid={`published-bom-expand-${row.id}`}
              onClick={() => void toggleChildren(row, path, ancestors)}
            >
              {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
            <Layers3 size={14} />
            <span className="pbd-tree-copy">
              <span className="pbd-tree-title">
                <b className="mono">{row.childDisplayNo}</b>
                <span>{row.childName}</span>
              </span>
              <span className="pbd-tree-spec">{row.childSpec || '规格未填'}</span>
            </span>
          </div>
          <div className="pbd-tree-revision" title={`具体修订记录 #${row.childRevisionId}`}>
            <span>{childVersion}</span>
            <small>{childStatus} · 修订 #{row.childRevisionId}</small>
          </div>
          <div className="pbd-tree-qty" data-testid={`published-bom-qty-${row.id}`}>
            <b>{row.qty}</b>
            <span>{row.unit || '—'}</span>
          </div>
          <div className="pbd-tree-position">{row.position || '—'}</div>
        </div>
        {isOpen && state?.status === 'ready' && renderRows(state.rows, path, nextAncestors, depth + 1)}
        {isOpen && renderFeedback(path, state, depth)}
      </Fragment>;
    });
  }

  const canExport = Boolean(material && version?.status === 'published' && !loading && !error);

  return <Modal
    open={open}
    onClose={onClose}
    title="查看已发布 BOM"
    description="完整结构只读；子层使用行内记录的具体修订，不自动切换为同物料最新版。"
    wide
    portal
    restoreFocus={restoreFocus}
    footer={<>
      <Button size="sm" variant="ghost" onClick={() => void load()} disabled={loading || Boolean(exporting)}>
        <RefreshCw size={13} />重新读取
      </Button>
      <Button
        size="sm"
        variant="secondary"
        onClick={() => void exportBom('hierarchy')}
        disabled={!canExport}
        loading={exporting === 'hierarchy'}
        data-testid="published-bom-export-hierarchy"
      >
        <FileSpreadsheet size={13} />层级 Excel（含 ERP 编码）
      </Button>
      <Button
        size="sm"
        onClick={() => void exportBom('erp')}
        disabled={!canExport}
        loading={exporting === 'erp'}
        data-testid="published-bom-export-erp"
      >
        <Download size={13} />ERP 模板
      </Button>
      <PurchaseBundleButton materialId={materialId} revisionId={revisionId} disabled={!canExport} />
      <Button size="sm" variant="secondary" onClick={onClose}>关闭</Button>
    </>}
  >
    <div className="pbd" data-material-id={materialId} data-revision-id={revisionId} aria-busy={loading}>
      {loading && !version && <div className="pbd-loading" role="status">正在读取所选修订的完整 BOM…</div>}

      {error && <div className="notice danger" role="alert" data-testid="published-bom-error">
        <AlertTriangle size={14} />
        <span>{error}</span>
      </div>}

      {version && !error && <>
        <section className="pbd-summary" aria-label="所选已发布修订">
          <div>
            <span className="pbd-kicker">当前查看</span>
            <strong>{title}</strong>
            <small>{revisionText}</small>
          </div>
          <dl>
            <div><dt>状态</dt><dd>{parentStatus}</dd></div>
            <div><dt>成熟度</dt><dd>{revisionMaturityText(version.maturity)}</dd></div>
            <div><dt>直接子项</dt><dd>{rootCount}</dd></div>
            <div><dt>物料号</dt><dd className="mono">{material?.plmNo || material?.displayNo || '—'}</dd></div>
          </dl>
        </section>

        <div className="notice pbd-boundary" data-testid="published-bom-readonly-note">
          <Info size={14} />
          <span>
            本页只读冻结数据。两类导出均调用现有 BOM 导出接口：<b>层级 Excel</b> 按逐父子路径展示并含逐行 ERP 编码；
            <b>ERP 模板</b> 生成线下补填文件。二者都不会创建 ERP 同步，也不会改写已发布修订或 BOM 冻结行。
          </span>
        </div>

        {exportError && <div className="notice danger" role="alert" data-testid="published-bom-export-error">
          <AlertTriangle size={14} /><span>{exportError}</span>
        </div>}
        {exportDone && <div className="notice" role="status" data-testid="published-bom-export-done">
          <Info size={14} /><span>{exportDone === 'hierarchy' ? '层级 Excel' : 'ERP 模板'}已生成并开始下载；冻结数据未变更。</span>
        </div>}

        <div className="pbd-tree" role="tree" aria-label="已发布 BOM 完整只读结构">
          <div className="pbd-tree-head" role="row">
            <span>物料 / 规格</span><span>具体修订</span><span>数量</span><span>位号</span>
          </div>
          {rootRows.length > 0
            ? renderRows(rootRows, `root:${materialId}:${revisionId}`, [{
              materialId,
              revisionId,
              label: `${material?.displayNo ?? materialId} · ${revisionText}`,
            }], 0)
            : <div className="pbd-empty" data-testid="published-bom-empty">
              <Layers3 size={22} />
              <b>该已发布修订没有 BOM</b>
              <span>{rootGap || '冻结 BOM 中暂无子项。此状态只读，不会自动带入其他修订或其他物料。'}</span>
            </div>}
        </div>
      </>}
    </div>
  </Modal>;
}

export default PublishedBomDialog;
