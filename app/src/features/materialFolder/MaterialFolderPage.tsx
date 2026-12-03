import { RevisionImpactButton } from './RevisionImpactButton';
import {feedbackObject} from '../feedbackContext';
import { canRequestMaterialRelease, canDraftOwnRevision } from '../../../shared/release-submit-permission';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Download, Eye, FileText, FolderOpen, GitBranch, Info, Layers, Lock, Plus, RefreshCw, Save, Send, Upload } from 'lucide-react';
import { Badge, Button, Field, Input, Modal, PageHeader } from '../../components/ui';
import { clearDraft, draftKey, readDraft, writeDraft } from '../../components/formDraft';
import { useTabs } from '../../components/tabs';
import { useAuth } from '../../auth';
import { download, formatBytes, formatDate } from '../../api';
import { classifyError } from '../workspace/errors';
import { PurchaseBundleButton } from './PurchaseBundleButton';
import { materialFolderApi, type Area, type BomCarryView, type BomCheckView, type BomChildOption, type BomLineContext, type BomResolveItem, type BomResolveStatus, type BomRow, type BomRuleCode, type BomRuleIssue, type ContentRights, type FieldChangeView, type ParentRow, type VersionLimit, type VersionNode, type WorkspaceNode } from './api';
import { useStartMaterialRelease } from '../release/openReleaseCenter';
import JointReleaseDialog from '../release/JointReleaseDialog';
import { subscribeReleaseChanged } from '../release/events';
import HandoverDialog from './HandoverDialog';
import MaturityPanel from './MaturityPanel';
import BomHierarchyDialog from './BomHierarchyDialog';
import KingdeeBomDialog from './KingdeeBomDialog';
import ExportHistoryDialog from './ExportHistoryDialog';
import RevisionErpIdentityCard from './RevisionErpIdentityCard';
import FilePreviewDialog from './FilePreviewDialog';
import MaterialUploadDialog, { type MaterialUploadItem, type MaterialUploadResult } from './MaterialUploadDialog';
import type { MaterialFolderTarget } from './MaterialInlineTree';
import { productionTagOf, revisionEntryState } from './revisionEntry';
import { BOM_BATCH_FORMAT, parseBomBatchText, type BomBatchError } from './bomBatch';
import { revisionMaturityText, revisionStatusText } from '../revisionPresentation';
import { requiresHistoricalPublishedReason, revisionMix, revisionOptionText, revisionPickHint, revisionSelectable } from './revision-mix';
import {
  bomBlockedShortAction,
  bomChildStatusText,
  bomChildVersionText,
  bomParentLocationText,
  bomVisiblePath,
} from './bomRowPresentation';
import './materialFolder.css';

const AREA_LABEL: Record<Area, string> = { rd: '研发资料', purchase: '采购资料' };
const BOM_RULE_ORDER: BomRuleCode[] = [
  'child_no_code', 'child_unavailable', 'qty_invalid', 'unit_mismatch', 'cycle', 'duplicate_child',
];

const FIELD_LABEL: Record<string, string> = {
  spec: '规格', supply: '供应属性', abc: 'ABC', priceText: '价格', drawingNo: '图号', drawingVer: '图号版本',
  brand: '品牌', legacyCode: '旧编码', remark: '备注',
};

/** 选中项 / 剪贴板条目：文件与目录共用一个形状，kind 决定服务端走哪张表 */
type Entry = { kind: 'folder' | 'file'; id: number; name: string };
const entryKey = (entry: { kind: string; id: number }) => `${entry.kind}:${entry.id}`;
const describeEntries = (items: Entry[]) => {
  const files = items.filter((item) => item.kind === 'file').length;
  const folders = items.length - files;
  return `${files} 文件、${folders} 目录`;
};

 
type BomAddMode = 'search' | 'code' | 'batch';

type BomResolvedRow = BomResolveItem & {
  qty: string;
  position: string;
  revisionId: number | null;
  unit: string;
  /** 批量粘贴原文的物理行号（1 起），用于错误定位 */
  line: number;
  /** 服务端批量返回的逐行错误（写入前全量校验，不会写半批） */
  uiStatus?: 'error';
  uiReason?: string;
};

/** 多层 BOM 只按当前出现路径缓存；相同零件出现在两个位置时互不串状态。 */
type BomPathAncestor = { materialId: number; revisionId: number; label: string };
type BomChildLoadState =
  | { status: 'loading' }
  | { status: 'ready'; rows: BomRow[] }
  | { status: 'empty'; message: string }
  | { status: 'restricted'; message: string }
  | { status: 'failed'; message: string }
  | { status: 'cycle'; message: string };

type BomFocusSnapshot = {
  selected: string | null;
  expanded: Set<string>;
  rootExpanded: boolean;
};

const BOM_COLUMN_LABELS = ['物料', '版本', '数量', '单位', '位号', '状态 / 校验', '操作'] as const;
const BOM_COLUMN_MIN_WIDTHS = [220, 90, 64, 62, 84, 120, 120];
const BOM_COLUMN_DEFAULT_WEIGHTS = [2.15, 0.8, 0.55, 0.55, 0.7, 1.25, 1.15];
const BOM_COLUMN_STORAGE_PREFIX = 'plm.materialFolder.bomColumnWeights.v1';

type BomColumnResize = {
  index: number;
  startX: number;
  startWidths: number[];
  pointerId: number;
};

type BomQtyEditor = {
  lineId: number;
  path: string;
  value: string;
  saving: boolean;
  error: string | null;
};

function validBomColumnWeights(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length !== BOM_COLUMN_LABELS.length) return null;
  const parsed = value.map(Number);
  if (parsed.some((item) => !Number.isFinite(item) || item <= 0)) return null;
  const total = parsed.reduce((sum, item) => sum + item, 0);
  if (!(total > 0)) return null;
  return parsed.map((item) => item / total * 100);
}

function readBomColumnWeights(storageKey: string): number[] {
  try {
    return validBomColumnWeights(JSON.parse(window.localStorage.getItem(storageKey) ?? 'null'))
      ?? BOM_COLUMN_DEFAULT_WEIGHTS;
  } catch {
    return BOM_COLUMN_DEFAULT_WEIGHTS;
  }
}

function bomColumnTemplate(weights: number[]): string {
  return weights.map((weight, index) =>
    `minmax(${BOM_COLUMN_MIN_WIDTHS[index]}px, ${weight}fr)`).join(' ');
}

const BOM_RESOLVE_LABEL: Record<BomResolveStatus, string> = {
  ok: '可加入',
  empty: '空行',
  not_found: '料号不存在',
  self: '不能引用自身',
  disabled: '物料已停用/废止',
  no_published: '没有可引用版本',
  in_bom: '已在本 BOM',
  forbidden: '无引用权限',
};

/**
 * 子件可引用版本的准确口径见 `revision-mix.ts`（补修1 · W3）：
 * 搜索、敲号、批量粘贴三处共用同一句「N 个已发布版本 + M 份草稿」。
 */

function newRequestId(): string {
  const maybe = globalThis.crypto as Crypto | undefined;
  if (maybe?.randomUUID) return maybe.randomUUID();
  return `bom-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function statusTone(status: string): 'green' | 'orange' | 'gray' | 'red' {
  if (status === 'published') return 'green';
  if (status === 'draft') return 'orange';
  if (status === 'frozen') return 'gray';
  return 'red';
}

function versionLabel(version: VersionNode): string {
  // 正式 A 号只在发布成功后出现；草稿不冒充版本号；冻结版本没有 A 号，用序号区分
  if (version.revisionLabel) return version.revisionLabel;
  if (version.status === 'frozen') return `冻结版本 #${version.revisionSeq}`;
  if (version.status === 'published') return `已发布 #${version.revisionSeq}`;
  return '草稿';
}

 
/**
 * 版本显示文案（08）：已发布写 A 号；草稿没有正式 A 号，写「草稿」；在审冻结写「草稿（在审）」。
 * 三处（页头、版本表、右栏）共用同一口径，避免同一版本在不同位置叫法不同。
 */
function versionTextOf(version: { revisionLabel?: string | null; status?: string } | null | undefined): string {
  if (!version) return '';
  if (version.revisionLabel) return version.revisionLabel;
  if (version.status === 'frozen') return '草稿（在审）';
  if (version.status === 'draft') return '草稿';
  return '';
}

export default function MaterialFolderPage({ route }: { route: string }) {
  /** 升版发起是独立的 material.revise；与发布、提交本人草稿分别判定。 */
  const { user: currentUser } = useAuth();
  const canSubmitDraft = canRequestMaterialRelease(currentUser);
  const canRevise = canDraftOwnRevision(currentUser);
  /** 交接权：只有审批/管理角色可指定接收人；材料可读与发起权都不构成交接权 */
  const [handoverFor, setHandoverFor] = useState<number | null>(null);
  const canHandover = Boolean(currentUser && (currentUser.isAdmin || currentUser.permissions.includes('material.approve')));
  /** MATURITY-01：NPI 技术审批权发起 T1→T2；与交接权同码，不新造权限 */
  const canMaturity = canHandover;
   
   
  const canExport = Boolean(currentUser);
  const materialId = useMemo(() => Number(route.split('?')[0].split('/').filter(Boolean).pop()), [route]);
  const bomColumnStorageKey = `${BOM_COLUMN_STORAGE_PREFIX}:${currentUser?.id ?? 'anon'}`;
  /** BOM/上级点击带过来的目标版本（FIX2-2）：同物料多版并列时也要落到这一版 */
  const revisionParam = useMemo(() => {
    const query = route.split('?')[1] ?? '';
    const value = Number(new URLSearchParams(query).get('revision'));
    return Number.isInteger(value) && value > 0 ? value : null;
  }, [route]);
  /**
   * 第 10 轮：从 Home 版本行/BOM 行一次点击进来时带 `section=bom`；
   * 空 BOM 再带 `add=1`，落到这一版后直接打开「新增子件」。
   */
  const sectionParam = useMemo(() => {
    const query = new URLSearchParams(route.split('?')[1] ?? '');
    return { bom: query.get('section') === 'bom', add: query.get('add') === '1' };
  }, [route]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [material, setMaterial] = useState<{ plmNo: string; displayNo: string; status: string; engineeringTypeId: string; financialCategory: number; creator: string; maintainer: string; createdAt: string; versionLimit: VersionLimit } | null>(null);
  const isMaintainer = Boolean(currentUser && material && material.maintainer === currentUser.username);
  const [versions, setVersions] = useState<VersionNode[]>([]);
  const [productionPointerRevisionId, setProductionPointerRevisionId] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [active, setActive] = useState<{ revisionId: number; area: Area | null; folderId: number | null } | null>(null);
  const [nodes, setNodes] = useState<WorkspaceNode[]>([]);
  const [counts, setCounts] = useState<{ fileCount: number; fileLimit: number } | null>(null);
  const [busy, setBusy] = useState(false);
  /** 发布入口：本页与物料库/Home/资料库共用同一对话框与同一套服务端规则 */
  const startMaterialRelease = useStartMaterialRelease();
  /** 09 联合申请：从当前草稿父件带出 BOM 子件 */
  const [jointOpen, setJointOpen] = useState(false);
   
  const [hierarchyOpen, setHierarchyOpen] = useState(false);
  const [kingdeeOpen, setKingdeeOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [exportCount, setExportCount] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [folderName, setFolderName] = useState('');
  /** 子目录路径栈：面包屑与"返回上一级"都用它，不靠标题猜测 */
  const [pathStack, setPathStack] = useState<Array<{ id: number; name: string }>>([]);
  /** 顶部上传也走已验确认窗；选文件不再直接入库 */
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadPending, setUploadPending] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadResults, setUploadResults] = useState<MaterialUploadResult[] | null>(null);
  const uploadSavingRef = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  /** 深链只自动展开一次 BOM（换版本/换物料时重新判定） */
  const bomDeepLinkDone = useRef<string | null>(null);
  const initialRevisionOpened = useRef(false);
  const { open, tabs, activeId } = useTabs();
  const activePage = tabs.find((tab) => tab.id === activeId);
  const isActivePage = activePage?.route === route;
  /** BOM / 关联上级的最内层列表（在版本根节点下展开，不跳页） */
  const [section, setSection] = useState<{ kind: 'bom' | 'parents'; rows: Array<BomRow | ParentRow>; gap?: string } | null>(null);
  /** 整理：右键菜单 + 应用内剪贴板（只对草稿普通子目录/文件生效） */
  const [entryMenu, setEntryMenu] = useState<{ x: number; y: number; items: Entry[] } | null>(null);
  /** 剪贴板：复制/剪切都是**一批**项目，与选择集同源（FIX4-1） */
  const [clip, setClip] = useState<{ mode: 'copy' | 'cut'; items: Entry[] } | null>(null);
  /** 选择集：单击替换、Ctrl 逐个切换；右键与快捷键共用这一份（FIX4-1） */
  const [selection, setSelection] = useState<Entry[]>([]);
  const selectedKeys = useMemo(() => new Set(selection.map(entryKey)), [selection]);
  const [preview, setPreview] = useState<{
    revisionId: number;
    file: { id: number; name: string };
    canDownload: boolean;
  } | null>(null);
  /** 当前层的服务端权限判定（下载按钮/提示都看它，不自己猜） */
  const [rights, setRights] = useState<ContentRights | null>(null);
  const [renaming, setRenaming] = useState<{ kind: 'folder' | 'file'; id: number; name: string } | null>(null);
  const [renameValue, setRenameValue] = useState('');
   
  const [revising, setRevising] = useState(false);
  const [draftSpec, setDraftSpec] = useState('');
  const [draftSupply, setDraftSupply] = useState('');
  const [draftAbc, setDraftAbc] = useState('');
  const [draftSaving, setDraftSaving] = useState(false);
  const [fieldChanges, setFieldChanges] = useState<FieldChangeView | null>(null);
  /** 升版专用 BOM 视图（带入结果 + 子件版本差异） */
  const [bomCarry, setBomCarry] = useState<BomCarryView | null>(null);
  /** 发布前六项检查（草稿；与提交复核同一份判定） */
  const [bomCheck, setBomCheck] = useState<BomCheckView | null>(null);
  const [keepLine, setKeepLine] = useState<{ lineId: number; reason: string } | null>(null);
   
  const [bomAddOpen, setBomAddOpen] = useState(false);
  const [bomKeyword, setBomKeyword] = useState('');
  const [bomOptions, setBomOptions] = useState<BomChildOption[]>([]);
  const [bomSearching, setBomSearching] = useState(false);
  const [bomPicked, setBomPicked] = useState<BomChildOption | null>(null);
  const [bomRevisionId, setBomRevisionId] = useState<number | null>(null);
  const [bomQty, setBomQty] = useState('1');
  const [bomUnit, setBomUnit] = useState('');
  const [bomPosition, setBomPosition] = useState('');
  const [bomSaving, setBomSaving] = useState(false);
   
  const [bomMode, setBomMode] = useState<BomAddMode>('search');
  const [bomCode, setBomCode] = useState('');
  const [bomCodeRow, setBomCodeRow] = useState<BomResolvedRow | null>(null);
  const [bomCodeResolving, setBomCodeResolving] = useState(false);
  const [bomBatchText, setBomBatchText] = useState('');
  const [bomBatchRows, setBomBatchRows] = useState<BomResolvedRow[] | null>(null);
  const [bomBatchResolving, setBomBatchResolving] = useState(false);
  const [bomBatchErrors, setBomBatchErrors] = useState<BomBatchError[]>([]);
  /** 防双击：setState 是异步的，用同步 ref 挡住同一帧的第二次点击 */
  const bomSavingRef = useRef(false);
  /** 草稿行整改：改数量/位号、换版/换料、删除（D5/D6） */
  const [bomRowOpen, setBomRowOpen] = useState(false);
  const [bomRowLoading, setBomRowLoading] = useState(false);
  const [bomRowCtx, setBomRowCtx] = useState<BomLineContext | null>(null);
  const [bomRowQty, setBomRowQty] = useState('1');
  const [bomRowUnit, setBomRowUnit] = useState('');
  const [bomRowPosition, setBomRowPosition] = useState('');
  const [bomRowRevisionId, setBomRowRevisionId] = useState<number | null>(null);
  const [bomRowReason, setBomRowReason] = useState('');
  const [bomRowSaving, setBomRowSaving] = useState(false);
  const bomRowSavingRef = useRef(false);
  /** BOM 聚焦：选中、展开与下层缓存都以“根版本/每层行”的完整出现路径为键 */
  const [bomSelectedPath, setBomSelectedPath] = useState<string | null>(null);
  const [bomExpandedPaths, setBomExpandedPaths] = useState<Set<string>>(new Set());
  const [bomRootExpanded, setBomRootExpanded] = useState(true);
  const [bomChildStates, setBomChildStates] = useState<Record<string, BomChildLoadState>>({});
  /** 七个表头与所有层级共用同一组列宽；按本机登录身份保存，返回或刷新后不丢。 */
  const [bomColumnWeights, setBomColumnWeights] = useState<number[]>(() => readBomColumnWeights(bomColumnStorageKey));
  const bomColumnResizeRef = useRef<BomColumnResize | null>(null);
  /** 数量格是“父版本 → 该 BOM 行”字段；只编辑当前直系行，不触发换版或整行编辑。 */
  const [bomQtyEditor, setBomQtyEditor] = useState<BomQtyEditor | null>(null);
  const bomQtySavingRef = useRef(false);
  const bomChildLoadEpoch = useRef<Record<string, number>>({});
  const bomFocusSnapshotRef = useRef<BomFocusSnapshot>({
    selected: null,
    expanded: new Set(),
    rootExpanded: true,
  });
  /** 区分“同一父版本的刷新”与“换父件/换版本后重新打开”，现场只在前者恢复。 */
  const bomSectionRootRef = useRef<string | null>(null);
  const bomSectionEpoch = useRef(0);
  const activeRef = useRef(active);
  const sectionRef = useRef(section);
  const versionsRef = useRef(versions);
  const isActivePageRef = useRef(isActivePage);
  const tabWasActiveRef = useRef(isActivePage);
  const refreshTimerRef = useRef<number | null>(null);
  const refreshInFlightRef = useRef<Promise<void> | null>(null);
  const refreshEpochRef = useRef(0);
  const pageContextRef = useRef(`${currentUser?.id ?? 'anon'}:${route}`);
  const [replaceKeyword, setReplaceKeyword] = useState('');
  const [replaceOptions, setReplaceOptions] = useState<BomChildOption[]>([]);
  const [replaceSearching, setReplaceSearching] = useState(false);
  const [replacePicked, setReplacePicked] = useState<BomChildOption | null>(null);
  const [replaceRevisionId, setReplaceRevisionId] = useState<number | null>(null);

  const activeVersion = versions.find((item) => item.revisionId === active?.revisionId) ?? null;
  const activeProductionTag = activeVersion ? productionTagOf(activeVersion) : null;
  const bomRootPath = active ? `bom-root:${materialId}:${active.revisionId}` : 'bom-root';
  /**
   * 页头用的版本（08）：用户还没点具体节点时，也要把「名称＋号＋版号」写全。
   * 取值与「物料库右栏」同一口径：草稿优先，其次在审，最后最新已发布。
   */
  const headlineVersion = activeVersion ?? versions.find((item) => item.status === 'draft')
    ?? versions.find((item) => item.status === 'frozen')
    ?? versions.find((item) => item.status === 'published')
    ?? null;
  const draftVersion = versions.find((item) => item.status === 'draft') ?? null;

  useEffect(() => {
    activeRef.current = active;
    sectionRef.current = section;
    versionsRef.current = versions;
    isActivePageRef.current = isActivePage;
    bomFocusSnapshotRef.current = {
      selected: bomSelectedPath,
      expanded: new Set(bomExpandedPaths),
      rootExpanded: bomRootExpanded,
    };
  }, [active, section, versions, isActivePage, bomSelectedPath, bomExpandedPaths, bomRootExpanded]);

  useEffect(() => {
    pageContextRef.current = `${currentUser?.id ?? 'anon'}:${route}`;
    refreshEpochRef.current += 1;
  }, [currentUser?.id, route]);

  /** 打开草稿版本内容时，把当前规格带进编辑框；切换版本即重置，避免把 A 版的输入带到 B 版 */
  useEffect(() => {
    if (activeVersion?.status === 'draft' && active !== null && active.area === null) {
      setDraftSpec(activeVersion.spec);
      setDraftSupply(activeVersion.supply ?? '');
      setDraftAbc(activeVersion.abc ?? '');
      void materialFolderApi.fieldChanges(materialId, activeVersion.revisionId).then(setFieldChanges).catch(() => setFieldChanges(null));
    } else {
      setFieldChanges(null);
    }
  }, [activeVersion?.revisionId, activeVersion?.status, active?.area, active?.revisionId, materialId]);

  /** 子件候选：输入即搜（260ms 防抖），只列有已发布版或当前草稿的物料 */
  useEffect(() => {
    if (!bomAddOpen || !active) return;
    const term = bomKeyword.trim();
    if (!term) { setBomOptions([]); setBomSearching(false); return; }
    let cancelled = false;
    setBomSearching(true);
    const timer = setTimeout(() => {
      void materialFolderApi.bomCandidates(materialId, active.revisionId, term)
        .then((data) => { if (!cancelled) setBomOptions(data.items); })
        .catch(() => { if (!cancelled) setBomOptions([]); })
        .finally(() => { if (!cancelled) setBomSearching(false); });
    }, 260);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [bomAddOpen, bomKeyword, materialId, active?.revisionId]);

  /** 换料搜索：与新增同源（已发布版或当前草稿），排除当前子件 */
  useEffect(() => {
    if (!bomRowOpen || !active || replacePicked) return;
    const term = replaceKeyword.trim();
    if (!term) { setReplaceOptions([]); setReplaceSearching(false); return; }
    let cancelled = false;
    setReplaceSearching(true);
    const timer = setTimeout(() => {
      void materialFolderApi.bomCandidates(materialId, active.revisionId, term)
        .then((data) => {
          if (cancelled) return;
          setReplaceOptions(data.items.filter((item) => item.materialId !== bomRowCtx?.childMaterialId));
        })
        .catch(() => { if (!cancelled) setReplaceOptions([]); })
        .finally(() => { if (!cancelled) setReplaceSearching(false); });
    }, 260);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [bomRowOpen, replaceKeyword, replacePicked, materialId, active?.revisionId, bomRowCtx?.childMaterialId]);

  function bomAddDraftKey(): string {
    return draftKey('plm.draft.bomAdd.v1', materialId, active?.revisionId ?? 'none');
  }

  function openBomAdd() {
    const saved = readDraft<{ mode?: BomAddMode; qty?: string; position?: string; code?: string; batchText?: string }>(bomAddDraftKey());
    setBomAddOpen(true);
    setBomMode(saved?.mode ?? 'search');
    setBomKeyword(''); setBomOptions([]); setBomPicked(null);
    setBomRevisionId(null); setBomQty(saved?.qty ?? '1'); setBomUnit(''); setBomPosition(saved?.position ?? '');
    setBomCode(saved?.code ?? ''); setBomCodeRow(null); setBomCodeResolving(false);
    setBomBatchText(saved?.batchText ?? ''); setBomBatchRows(null); setBomBatchResolving(false);
  }

  useEffect(() => {
    if (!bomAddOpen || !active) return;
    writeDraft(bomAddDraftKey(), { mode: bomMode, qty: bomQty, position: bomPosition, code: bomCode, batchText: bomBatchText });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bomAddOpen, active?.revisionId, bomMode, bomQty, bomPosition, bomCode, bomBatchText, materialId]);

  function pickBomChild(option: BomChildOption) {
    setBomPicked(option);
    const only = option.revisions.length === 1 ? option.revisions[0] : null;
    /**
     * 多版本不默认取最新：必须先让操作者核实选的是哪一版。
     * 只有一个**可引用**版本时才自动定位（在审冻结的草稿不算，服务端会拒收）。
     */
    if (only && revisionSelectable(only)) {
      setBomRevisionId(only.id);
      setBomUnit(only.unit);
    } else {
      setBomRevisionId(null);
      setBomUnit('');
    }
    setBomQty('1');
  }

  async function refreshAfterBomAdd(message: string) {
    clearDraft(bomAddDraftKey());
    setBomAddOpen(false);
    await loadVersions();
    if (active) await loadNodes(active);
    await openSection('bom');
    setNotice(message);
  }

  function blankPositionNote(position: string): string {
    return position.trim() ? `（位号 ${position.trim()}）` : '（位号留空，已按选填保存）';
  }

  function persistBomColumnWeights(next: number[]) {
    const normalized = validBomColumnWeights(next) ?? BOM_COLUMN_DEFAULT_WEIGHTS;
    setBomColumnWeights(normalized);
    try {
      window.localStorage.setItem(bomColumnStorageKey, JSON.stringify(normalized));
    } catch {
      // 浏览器禁用存储时仍保留本次页面内的列宽。
    }
  }

  function beginBomColumnResize(event: ReactPointerEvent<HTMLButtonElement>, index: number) {
    event.preventDefault();
    event.stopPropagation();
    const header = event.currentTarget.closest('.mf-bom-cols-head');
    const cells = header
      ? Array.from(header.querySelectorAll<HTMLElement>(':scope > .mf-bom-head-cell'))
      : [];
    if (cells.length !== BOM_COLUMN_LABELS.length) return;
    const startWidths = cells.map((cell) => cell.getBoundingClientRect().width);
    bomColumnResizeRef.current = {
      index,
      startX: event.clientX,
      startWidths,
      pointerId: event.pointerId,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    document.body.classList.add('is-mf-bom-column-resizing');
  }

  function moveBomColumnResize(event: ReactPointerEvent<HTMLButtonElement>) {
    const resize = bomColumnResizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    event.preventDefault();
    const left = resize.startWidths[resize.index];
    const right = resize.startWidths[resize.index + 1];
    const delta = Math.max(
      BOM_COLUMN_MIN_WIDTHS[resize.index] - left,
      Math.min(event.clientX - resize.startX, right - BOM_COLUMN_MIN_WIDTHS[resize.index + 1]),
    );
    const next = [...resize.startWidths];
    next[resize.index] = left + delta;
    next[resize.index + 1] = right - delta;
    setBomColumnWeights(validBomColumnWeights(next) ?? BOM_COLUMN_DEFAULT_WEIGHTS);
  }

  function endBomColumnResize(event: ReactPointerEvent<HTMLButtonElement>) {
    const resize = bomColumnResizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    const header = event.currentTarget.closest('.mf-bom-cols-head');
    const widths = header
      ? Array.from(header.querySelectorAll<HTMLElement>(':scope > .mf-bom-head-cell'))
        .map((cell) => cell.getBoundingClientRect().width)
      : [];
    bomColumnResizeRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    document.body.classList.remove('is-mf-bom-column-resizing');
    persistBomColumnWeights(widths.length === BOM_COLUMN_LABELS.length ? widths : bomColumnWeights);
  }

  function resizeBomColumnWithKeyboard(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    const header = event.currentTarget.closest('.mf-bom-cols-head');
    const cells = header
      ? Array.from(header.querySelectorAll<HTMLElement>(':scope > .mf-bom-head-cell'))
      : [];
    if (cells.length !== BOM_COLUMN_LABELS.length) return;
    const widths = cells.map((cell) => cell.getBoundingClientRect().width);
    const step = event.shiftKey ? 24 : 8;
    const delta = event.key === 'ArrowLeft' ? -step : step;
    const applied = Math.max(
      BOM_COLUMN_MIN_WIDTHS[index] - widths[index],
      Math.min(delta, widths[index + 1] - BOM_COLUMN_MIN_WIDTHS[index + 1]),
    );
    const next = [...widths];
    next[index] += applied;
    next[index + 1] -= applied;
    persistBomColumnWeights(next);
  }

  function startBomQtyEdit(row: BomRow, path: string) {
    if (!active || activeVersion?.status !== 'draft' || !isMaintainer || bomQtySavingRef.current) return;
    setBomQtyEditor({
      lineId: row.id,
      path,
      value: String(row.qty),
      saving: false,
      error: null,
    });
  }

  function cancelBomQtyEdit() {
    if (bomQtySavingRef.current) return;
    setBomQtyEditor(null);
  }

  async function saveInlineBomQty(row: BomRow, flagged: boolean) {
    const editor = bomQtyEditor;
    if (!active || !editor || editor.lineId !== row.id || bomQtySavingRef.current) return;
    const qty = Number(editor.value);
    if (!Number.isFinite(qty) || qty <= 0) {
      setBomQtyEditor({ ...editor, error: '数量必须大于 0' });
      return;
    }
    if (qty === Number(row.qty)) {
      setBomQtyEditor(null);
      return;
    }
    const parentRevisionId = active.revisionId;
    bomQtySavingRef.current = true;
    setBomQtyEditor({ ...editor, saving: true, error: null });
    try {
      const saved = await materialFolderApi.updateBomLine(
        materialId,
        parentRevisionId,
        row.id,
        { qty },
      );
      if (activeRef.current?.revisionId === parentRevisionId) {
        setSection((current) => current?.kind === 'bom'
          ? {
            ...current,
            rows: (current.rows as BomRow[]).map((item) =>
              item.id === saved.id ? { ...item, qty: saved.qty, unit: saved.unit } : item),
          }
          : current);
        setBomChildStates((current) => {
          let changed = false;
          const next: Record<string, BomChildLoadState> = {};
          for (const [path, state] of Object.entries(current)) {
            if (state.status !== 'ready') {
              next[path] = state;
              continue;
            }
            const rows = state.rows.map((item) => {
              if (item.id !== saved.id) return item;
              changed = true;
              return { ...item, qty: saved.qty, unit: saved.unit };
            });
            next[path] = { ...state, rows };
          }
          return changed ? next : current;
        });
        setBomQtyEditor(null);
        setNotice(
          `已保存 ${row.childDisplayNo} 在当前父版本的数量 ${saved.qty} ${saved.unit}；只更新这一条父子关系`
          + (flagged ? '，原发布阻塞保留。' : '。'),
        );
      } else {
        setBomQtyEditor(null);
        setNotice(`已保存 ${row.childDisplayNo} 在父版本 #${parentRevisionId} 的数量；页面上下文已变化，请刷新复核。`);
      }
    } catch (caught) {
      const info = classifyError(caught);
      const reason = info.detail || info.title;
      setBomQtyEditor((current) => current?.lineId === editor.lineId
        ? { ...current, saving: false, error: reason }
        : current);
      setNotice(`数量保存失败：${reason}；输入已保留，可修改后重试`);
    } finally {
      bomQtySavingRef.current = false;
    }
  }

  async function saveBomLine() {
    if (!active || !bomPicked || !bomRevisionId) { setNotice('请先选择子件物料与一个可引用版本'); return; }
    if (bomSavingRef.current) return;
    bomSavingRef.current = true;
    setBomSaving(true);
    try {
      await materialFolderApi.addBomLine(materialId, active.revisionId, {
        childRevisionId: bomRevisionId,
        qty: Number(bomQty),
        unit: bomUnit.trim() || null,
        position: bomPosition.trim() || null,
      });
      await refreshAfterBomAdd(`已新增子件 ${bomPicked.displayNo} ${bomPicked.name}${blankPositionNote(bomPosition)}；发布时按同一份 BOM 冻结`);
    } catch (caught) {
      setNotice(caught instanceof Error ? caught.message : '新增子件失败');
    } finally {
      bomSavingRef.current = false;
      setBomSaving(false);
    }
  }

  /** 打开草稿行整改：读该行当前版本与可选已发布版/当前草稿（服务端只读判定） */
  async function openBomRow(row: BomRow) {
    if (!active) return;
    setBomRowOpen(true);
    setBomRowLoading(true);
    setBomRowCtx(null);
    setBomRowQty(String(row.qty));
    setBomRowUnit(row.unit);
    setBomRowPosition(row.position ?? '');
    setBomRowRevisionId(row.childRevisionId);
    setBomRowReason('');
    setReplaceKeyword(''); setReplaceOptions([]); setReplacePicked(null); setReplaceRevisionId(null);
    try {
      const ctx = await materialFolderApi.bomLineOptions(materialId, active.revisionId, row.id);
      setBomRowCtx(ctx);
      setBomRowRevisionId(ctx.childRevisionId);
    } catch (caught) {
      setBomRowOpen(false);
      setNotice(caught instanceof Error ? caught.message : '读取该行失败');
    } finally {
      setBomRowLoading(false);
    }
  }

  async function refreshBomSection() {
    setBomRowOpen(false);
    await loadVersions();
    if (active) await loadNodes(active);
    await openSection('bom');
  }

  /** 保存行整改：先按需换版/换料，再改数量/位号；不自动替换任何一步 */
  async function saveBomRow() {
    if (!active || !bomRowCtx) return;
    if (bomRowSavingRef.current) return;
    const qty = Number(bomRowQty);
    if (!Number.isFinite(qty) || qty <= 0) { setNotice('数量必须大于 0'); return; }
    const targetRevisionId = replacePicked ? replaceRevisionId : bomRowRevisionId;
    if (!targetRevisionId) { setNotice(replacePicked ? '请选择换料后子件的已发布版本或当前草稿' : '请选择子件版本'); return; }
    const latestId = bomRowCtx.versions.find((version) => version.latest)?.revisionId ?? null;
    const selectedTarget = replacePicked
      ? replacePicked.revisions.find((version) => version.id === targetRevisionId) ?? null
      : bomRowCtx.versions.find((version) => version.revisionId === targetRevisionId) ?? null;
    const versionChanged = targetRevisionId !== bomRowCtx.childRevisionId;
    const needsReason = !replacePicked && requiresHistoricalPublishedReason({
      versionChanged,
      targetStatus: selectedTarget?.status,
      targetRevisionId,
      latestPublishedRevisionId: latestId,
    });
    if (needsReason && bomRowReason.trim().length < 2) {
      setNotice('换成非最新的历史已发布版必须填写使用原因（至少 2 个字）');
      return;
    }
    bomRowSavingRef.current = true;
    setBomRowSaving(true);
    try {
      let switched: Awaited<ReturnType<typeof materialFolderApi.switchBomLine>> | null = null;
      if (versionChanged) {
        switched = await materialFolderApi.switchBomLine(materialId, active.revisionId, bomRowCtx.lineId, {
          childRevisionId: targetRevisionId,
          reason: bomRowReason.trim() || null,
        });
      }
      const unitToSend = switched?.materialChanged ? switched.unit : (bomRowUnit.trim() || undefined);
      await materialFolderApi.updateBomLine(materialId, active.revisionId, bomRowCtx.lineId, {
        qty,
        unit: unitToSend,
        position: bomRowPosition.trim() || null,
      });
      const positionNote = blankPositionNote(bomRowPosition);
      const changeNote = !switched
        ? '已修改数量/位号'
        : switched.materialChanged
          ? `已换料为 ${switched.childDisplayNo} ${bomChildVersionText({ revisionId: switched.childRevisionId, revisionLabel: switched.childRevisionLabel })}（不自动替换，按本次选择）`
          : switched.targetStatus === 'draft'
            ? `已换为 ${bomChildVersionText({ revisionId: switched.childRevisionId, revisionLabel: switched.childRevisionLabel })}（当前草稿；须与父件一起走联合申请）`
            : `已换版为 ${bomChildVersionText({ revisionId: switched.childRevisionId, revisionLabel: switched.childRevisionLabel })}${switched.usingHistory ? '（保留历史已发布版，原因已留痕）' : '（最新已发布版）'}`;
      await refreshBomSection();
      setNotice(`${changeNote}${positionNote}；旧父版本的 BOM 不变，发布时按当前草稿冻结`);
    } catch (caught) {
      setNotice(caught instanceof Error ? caught.message : '整改失败');
    } finally {
      bomRowSavingRef.current = false;
      setBomRowSaving(false);
    }
  }

  /** 删除草稿行：只影响当前草稿，旧父版本原 BOM 不动 */
  async function removeBomRow(target: {
    id: number;
    childDisplayNo: string;
    childRevisionId: number;
    childRevisionLabel: string | null;
    childStatus?: string | null;
  }) {
    if (!active) return;
    const label = `${target.childDisplayNo} ${bomChildVersionText({
      revisionId: target.childRevisionId,
      revisionLabel: target.childRevisionLabel,
      status: target.childStatus,
    })}`;
    if (!window.confirm(`从当前草稿删除这一行？\n\n${label}\n\n只影响本草稿；已发布父版本的 BOM 不变。`)) return;
    try {
      await materialFolderApi.deleteBomLine(materialId, active.revisionId, target.id);
      await refreshBomSection();
      setNotice(`已从草稿删除 ${label}；旧父版本 BOM 未变，提交前检查会重新计算不可用行`);
    } catch (caught) {
      setNotice(caught instanceof Error ? caught.message : '删除失败');
    }
  }

  function toResolvedRow(item: BomResolveItem, parsed?: { qty: string; position: string; line: number }): BomResolvedRow {
    const single = item.revisions.length === 1 ? item.revisions[0] : null;
    const only = single && revisionSelectable(single) ? single : null;
    return {
      ...item,
      qty: parsed?.qty ?? '1',
      position: parsed?.position ?? '',
      revisionId: only ? only.id : null,
      unit: only ? only.unit : '',
      line: parsed?.line ?? item.index,
    };
  }

  async function resolveBomCode() {
    if (!active) return;
    const code = bomCode.trim();
    if (!code) { setNotice('请输入 PLM 料号'); return; }
    setBomCodeResolving(true);
    try {
      const result = await materialFolderApi.resolveBomCodes(materialId, active.revisionId, [code]);
      const item = result.items[0];
      setBomCodeRow(item ? toResolvedRow(item) : null);
    } catch (caught) {
      setBomCodeRow(null);
      setNotice(caught instanceof Error ? caught.message : '料号解析失败');
    } finally {
      setBomCodeResolving(false);
    }
  }

  async function resolveBomBatch() {
    if (!active) return;
    const parsed = parseBomBatchText(bomBatchText);
    setBomBatchErrors(parsed.errors);
    if (parsed.errors.length > 0) {
      setBomBatchRows(null);
      const first = parsed.errors[0];
      setNotice(`第 ${first.line} 行：${first.message}；未解析任何一行，修正后再确认`);
      return;
    }
    if (parsed.rows.length === 0) { setNotice('请先粘贴至少一行料号'); return; }
    if (parsed.rows.length > 50) { setNotice('一次最多 50 行，请拆开粘贴'); return; }
    setBomBatchResolving(true);
    try {
      const result = await materialFolderApi.resolveBomCodes(materialId, active.revisionId, parsed.rows.map((item) => item.code));
      setBomBatchRows(result.items.map((item, offset) => toResolvedRow(item, parsed.rows[offset])));
      const bad = result.items.filter((item) => item.status !== 'ok');
      if (bad.length > 0) {
        const line = parsed.rows[bad[0].index - 1]?.line ?? bad[0].index;
        setNotice(`解析完成：第 ${line} 行有问题（${BOM_RESOLVE_LABEL[bad[0].status]}），请先修正再确认`);
      }
    } catch (caught) {
      setBomBatchRows(null);
      setNotice(caught instanceof Error ? caught.message : '批量解析失败');
    } finally {
      setBomBatchResolving(false);
    }
  }

  function patchBatchRow(index: number, patch: Partial<BomResolvedRow>) {
    setBomBatchRows((rows) => rows ? rows.map((row) => row.index === index ? { ...row, ...patch } : row) : rows);
  }

  function resolvedRowBlocked(row: BomResolvedRow): string | null {
    if (row.uiStatus === 'error') return row.uiReason ?? '该行写入失败';
    if (row.status !== 'ok') return row.reason ?? BOM_RESOLVE_LABEL[row.status];
    if (!row.revisionId) {
      const mix = revisionMix(row.revisions);
      if (row.revisions.length > 0 && mix.published === 0 && mix.frozen > 0) {
        return `待核实版本（${mix.label}）：在审草稿冻结中不能引用，请等退回或发布后再加`;
      }
      return `待核实版本（${mix.label}）`;
    }
    if (!(Number(row.qty) > 0)) return '数量必须大于 0';
    return null;
  }

  async function saveBomCode() {
    if (!active || !bomCodeRow) return;
    const blocked = resolvedRowBlocked(bomCodeRow);
    if (blocked) { setNotice(`第 1 行：${blocked}`); return; }
    if (bomSavingRef.current) return;
    bomSavingRef.current = true;
    setBomSaving(true);
    try {
      await materialFolderApi.addBomLine(materialId, active.revisionId, {
        childRevisionId: bomCodeRow.revisionId as number,
        qty: Number(bomCodeRow.qty),
        unit: bomCodeRow.unit.trim() || null,
        position: bomCodeRow.position.trim() || null,
      });
      await refreshAfterBomAdd(`已按料号新增子件 ${bomCodeRow.displayNo ?? bomCodeRow.code} ${bomCodeRow.name ?? ''}${blankPositionNote(bomCodeRow.position)}；发布时按同一份 BOM 冻结`);
    } catch (caught) {
      const reason = caught instanceof Error ? caught.message : '新增子件失败';
      setBomCodeRow((row) => row ? { ...row, uiStatus: 'error', uiReason: reason } : row);
      setNotice(`第 1 行：${reason}`);
    } finally {
      bomSavingRef.current = false;
      setBomSaving(false);
    }
  }

  async function saveBomBatch() {
    if (!active || !bomBatchRows || bomBatchRows.length === 0) return;
    if (bomBatchErrors.length > 0) { setNotice('有格式不支持的行，未写入任何一行；修正后再确认'); return; }
    const blocked = bomBatchRows.map((row) => ({ row, reason: resolvedRowBlocked(row) })).find((item) => item.reason);
    if (blocked) { setNotice(`第 ${blocked.row.index} 行：${blocked.reason}；修正后再确认，服务端不会写入半批`); return; }
    if (bomSavingRef.current) return;
    bomSavingRef.current = true;
    setBomSaving(true);
    try {
      const result = await materialFolderApi.addBomLinesBatch(materialId, active.revisionId, {
        requestId: newRequestId(),
        lines: bomBatchRows.map((row) => ({
          code: row.code,
          childRevisionId: row.revisionId as number,
          qty: Number(row.qty),
          unit: row.unit.trim() || null,
          position: row.position.trim() || null,
        })),
      });
      if (result.ok) {
        const blanks = bomBatchRows.filter((row) => !row.position.trim()).length;
        await refreshAfterBomAdd(`已批量新增 ${result.created.length} 行${result.replayed ? '（重复提交已按首次结果返回，未重复写入）' : ''}${blanks ? `；其中 ${blanks} 行位号留空` : ''}；发布时按同一份 BOM 冻结`);
        return;
      }
      const byIndex = new Map(result.errors.map((error) => [error.index, error]));
      setBomBatchRows((rows) => rows?.map((row) => {
        const error = byIndex.get(row.index);
        return error ? { ...row, uiStatus: 'error', uiReason: error.reason } : row;
      }) ?? rows);
      const first = result.errors[0];
      setNotice(first ? `第 ${first.index} 行：${first.reason}；未写入任何一行，修正后再确认` : '批量新增失败：未写入任何一行');
    } catch (caught) {
      setNotice(caught instanceof Error ? caught.message : '批量新增失败：未写入任何一行');
    } finally {
      bomSavingRef.current = false;
      setBomSaving(false);
    }
  }

  const bomBatchPreview = parseBomBatchText(bomBatchText);
  const bomBatchBlocked = Boolean(bomBatchRows && bomBatchRows.some((row) => resolvedRowBlocked(row)));
  const bomCodeBlocked = Boolean(bomCodeRow && resolvedRowBlocked(bomCodeRow));
  const bomCodeInvalid = Boolean(bomCodeRow && (bomCodeRow.uiStatus === 'error' || bomCodeRow.status !== 'ok'));
  const bomCodeNeedsChoice = Boolean(bomCodeRow && bomCodeRow.status === 'ok' && !bomCodeRow.uiStatus && !bomCodeRow.revisionId);

  async function loadVersions(isCurrent: () => boolean = () => true) {
    if (!isCurrent()) return null;
    setLoading(true); setError(null);
    try {
      const data = await materialFolderApi.versions(materialId);
      if (!isCurrent()) return null;
      versionsRef.current = data.versions;
      setMaterial(data.material);
      setVersions(data.versions);
      setProductionPointerRevisionId(data.productionPointerRevisionId);
      setExpanded(new Set(data.versions.filter((item) => item.status === 'draft').map((item) => item.revisionId)));
      return data;
    } catch (caught) {
      if (!isCurrent()) return null;
      const info = classifyError(caught);
      setError(info.detail || info.title);
      return null;
    } finally { if (isCurrent()) setLoading(false); }
  }

  async function openVersion(version: VersionNode) {
    setPathStack([]);
    setSection(null);
    setBomCarry(null);
    setKeepLine(null);
    await loadNodes({ revisionId: version.revisionId, area: null, folderId: null });
  }

  async function openFolder(node: Extract<WorkspaceNode, { kind: 'folder' }>) {
    if (!active) return;
    setSection(null);
    // 系统区域（研发资料/采购资料）单独进入；普通子目录继续下钻
    const area: Area = node.system ? (node.area ?? 'rd') : (active.area ?? 'rd');
    const nextPath = node.system ? [] : [...pathStack, { id: node.id, name: node.name }];
    await loadNodes({ revisionId: active.revisionId, area, folderId: node.system ? null : node.id });
    setPathStack(nextPath);
  }

  async function goUp() {
    if (!active) return;
    if (pathStack.length <= 1) {
      setPathStack([]);
      await loadNodes({ revisionId: active.revisionId, area: active.area, folderId: null });
      return;
    }
    const parent = pathStack[pathStack.length - 2];
    setPathStack(pathStack.slice(0, -1));
    await loadNodes({ revisionId: active.revisionId, area: active.area, folderId: parent.id });
  }

  async function loadNodes(
    target: { revisionId: number; area: Area | null; folderId: number | null },
    isCurrent: () => boolean = () => true,
  ): Promise<boolean> {
    if (!isCurrent()) return false;
    setBusy(true); setError(null);
    try {
      const data = await materialFolderApi.children(materialId, target.revisionId, { area: target.area ?? undefined, folderId: target.folderId });
      if (!isCurrent()) return false;
      activeRef.current = target;
      setActive(target);
      setNodes(data.nodes);
      setRights(data.rights ?? null);
      setCounts({ fileCount: data.fileCount, fileLimit: data.fileLimit });
      setSelection([]);
      return true;
    } catch (caught) {
      if (!isCurrent()) return false;
      const info = classifyError(caught);
      setError(info.detail || info.title);
      // 这一层已经读不到（撤权/删除）：清掉旧条目，别让人以为内容还在
      setNodes([]);
      setRights(null);
      setSelection([]);
      return false;
    } finally { if (isCurrent()) setBusy(false); }
  }

   
  async function runRefreshCurrent(): Promise<void> {
    const epoch = refreshEpochRef.current + 1;
    refreshEpochRef.current = epoch;
    const context = `${currentUser?.id ?? 'anon'}:${route}`;
    pageContextRef.current = context;
    const isCurrent = () => refreshEpochRef.current === epoch
      && pageContextRef.current === context;
    const target = activeRef.current;
    const isTargetCurrent = () => isCurrent() && Boolean(target)
      && activeRef.current?.revisionId === target?.revisionId
      && activeRef.current?.area === target?.area
      && activeRef.current?.folderId === target?.folderId;

    const versionData = await loadVersions(isCurrent);
    if (!isTargetCurrent()) return;
    if (!versionData) {
      setNotice('刷新失败：版本与权限未读回，当前内容仍是上次结果，不能视为最新');
      return;
    }

    if (!target) {
      setNotice('已刷新版本列表');
      return;
    }
    const currentVersion = versionData.versions.find((item) => item.revisionId === target.revisionId) ?? null;
    if (!currentVersion) {
      bomSectionEpoch.current += 1;
      setActive(null);
      setNodes([]);
      setRights(null);
      setSelection([]);
      setSection(null);
      setBomSelectedPath(null);
      setBomExpandedPaths(new Set());
      setBomChildStates({});
      bomSectionRootRef.current = null;
      setNotice(`当前父版本 #${target.revisionId} 已不可见：可能被删除或权限已撤回；已清空旧 BOM 现场`);
      return;
    }

    const nodesOk = await loadNodes(target, isTargetCurrent);
    if (!isTargetCurrent()) return;
    if (!nodesOk) {
      bomSectionEpoch.current += 1;
      setSection(null);
      setBomSelectedPath(null);
      setBomExpandedPaths(new Set());
      setBomChildStates({});
      bomSectionRootRef.current = null;
      setNotice('刷新失败：当前父版本或权限未读回；已清空旧 BOM 现场，未把它标成最新');
      return;
    }

    const currentSection = sectionRef.current;
    if (currentSection) {
      const sectionOk = await openSection(currentSection.kind, isTargetCurrent);
      if (!isTargetCurrent() || !sectionOk) return;
    }
    setNotice(`已刷新：父版本 ${versionLabel(currentVersion)}、权限、${currentSection ? '当前内容与 BOM 展开分支' : '当前目录与计数'}均按服务端最新结果更新`);
  }

  function refreshCurrent(): Promise<void> {
    if (refreshInFlightRef.current) return refreshInFlightRef.current;
    let run!: Promise<void>;
    run = runRefreshCurrent().finally(() => {
      if (refreshInFlightRef.current === run) refreshInFlightRef.current = null;
    });
    refreshInFlightRef.current = run;
    return run;
  }

  /**
   * 快捷键（FIX4-1）：Ctrl+C / Ctrl+X / Ctrl+V 与右键菜单**共用同一选择集与剪贴板**。
   * 只在本页可见时生效；输入框里不劫持（改名输入要用系统快捷键）。
   * 剪贴板保存的是整批项目，粘贴时一次性提交，服务端单事务处理。
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!rootRef.current || rootRef.current.offsetParent === null) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (key === 'c' && selection.length > 0) {
        event.preventDefault();
        setClip({ mode: 'copy', items: selection });
        setNotice(`已复制 ${selection.length} 项（${describeEntries(selection)}）：进入目标目录后 Ctrl+V 粘贴`);
      } else if (key === 'x' && selection.length > 0) {
        event.preventDefault();
        setClip({ mode: 'cut', items: selection });
        setNotice(`已剪切 ${selection.length} 项（${describeEntries(selection)}）：进入目标目录后 Ctrl+V 粘贴`);
      } else if (key === 'v' && clip) {
        event.preventDefault();
        void doPaste();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  useEffect(() => { void loadVersions(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [materialId]);

  /** 页签激活与发布通知可能连续到达；同一批信号只落一次刷新。 */
  const currentReleaseRefresh = useRef(refreshCurrent);
  useEffect(() => { currentReleaseRefresh.current = refreshCurrent; });

  function scheduleCurrentRefresh() {
    if (!isActivePageRef.current || refreshTimerRef.current !== null) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      if (isActivePageRef.current) void currentReleaseRefresh.current();
    }, 80);
  }

  useEffect(() => {
    const becameActive = isActivePage && !tabWasActiveRef.current;
    tabWasActiveRef.current = isActivePage;
    isActivePageRef.current = isActivePage;
    if (becameActive) scheduleCurrentRefresh();
  }, [isActivePage]);

  useEffect(() => {
    return subscribeReleaseChanged(() => {
      // 隐藏页不后台轮询；下次真正激活时由页签上下文触发一次完整刷新。
      if (isActivePageRef.current) scheduleCurrentRefresh();
    }, { tabActivate: false });
  }, []);

  useEffect(() => () => {
    if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
  }, []);

  /**
   * 导出记录计数：只用来决定「导出记录」入口是否出现。
   * 失败静默——历史入口不是主路径，不能因为它挡住 BOM 页。
   */
  useEffect(() => {
    if (!activeVersion || activeVersion.status !== 'published' || !currentUser) {
      setExportCount(0);
      return;
    }
    let alive = true;
    materialFolderApi.erpExports(materialId, activeVersion.revisionId)
      .then((data) => { if (alive) setExportCount((data.items ?? []).length); })
      .catch(() => { if (alive) setExportCount(0); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [materialId, activeVersion?.revisionId, activeVersion?.status, currentUser?.username]);

  /**
   * 深链定位到具体版本（BOM 子件 / 关联上级）。
   *
   * 找不到或当前无权打开时**停在版本列表并说清原因**，不静默跳到别的版本——
   * 那会让人以为"点进去的就是 BOM 上那一版"。
   */
  useEffect(() => {
    if (revisionParam === null || loading || initialRevisionOpened.current) return;
    const target = versions.find((item) => item.revisionId === revisionParam);
    if (!target) {
      setNotice(`目标版本（#${revisionParam}）不在这颗物料的可见版本里：可能已删除、冻结或当前账号无权查看；已停在版本列表。`);
      return;
    }
    // 目标已定位后，后台重读只更新当前内容，保留使用者正查看的 BOM／资料区。
    // 从工作区再次明确打开同一目标时，页签会交给一个新的页面实例处理。
    initialRevisionOpened.current = true;
    setPathStack([]);
    setSection(null);
    void loadNodes({ revisionId: target.revisionId, area: null, folderId: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revisionParam, loading, materialId]);

  /**
   * 第 10 轮：从 Home 的 BOM 行一次点击进来 → 直接展开这一版的 BOM。
   * 空 BOM 且是本人可编辑草稿时，再直接打开「新增子件」；不做二次跳转。
   */
  useEffect(() => {
    if (!sectionParam.bom || loading) return;
    const targetId = revisionParam ?? active?.revisionId ?? null;
    if (!targetId || active?.revisionId !== targetId) return;
    const version = versions.find((item) => item.revisionId === targetId);
    if (!version) return;
    const withAdd = sectionParam.add && version.status === 'draft' && isMaintainer;
    const key = `${targetId}:${withAdd ? 'add' : 'view'}`;
    if (bomDeepLinkDone.current === key) return;
    bomDeepLinkDone.current = key;
    void (async () => {
      await openSection('bom');
      if (withAdd) openBomAdd();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sectionParam, revisionParam, loading, active?.revisionId, versions, isMaintainer]);

  /**
   * 顶部「上传」与行内/Home 共用同一个确认窗：选文件只入暂存列表，
   * 点「确认上传」才调用接口；取消/关闭零写入。同一次确认用 ref 挡住双击，
   * 但允许用户有意再开一次传同名文件。
   */
  async function submitUploads(items: MaterialUploadItem[]) {
    const bound = active;
    if (!bound?.area || items.length === 0 || uploadSavingRef.current) return;
    const boundPath = pathStack.map((item) => item.name);
    uploadSavingRef.current = true;
    setUploadPending(true); setUploadError(null);
    const results: MaterialUploadResult[] = [];
    for (const item of items) {
      try {
        const renamed = item.name === item.file.name
          ? item.file
          : new File([item.file], item.name, { type: item.file.type, lastModified: item.file.lastModified });
        await materialFolderApi.upload(materialId, bound.revisionId, { area: bound.area, folderId: bound.folderId, file: renamed });
        results.push({ key: item.key, name: item.name, ok: true });
      } catch (caught) {
        const info = classifyError(caught);
        results.push({ key: item.key, name: item.name, ok: false, error: info.detail || info.title });
      }
    }
    setUploadResults(results);
    setUploadPending(false);
    uploadSavingRef.current = false;
    const failed = results.filter((row) => !row.ok);
    if (failed.length === 0) {
      setUploadOpen(false);
      setUploadResults(null);
      setNotice(`${results.length} 个文件已上传到${boundPath.join(' / ') || '资料区'}`);
      await loadNodes(bound);
      await loadVersions();
    } else {
      setUploadError(`有 ${failed.length} 个文件未上传：只重试这些文件即可`);
    }
  }

  async function createFolder() {
    if (!active?.area || !folderName.trim()) return;
    setBusy(true); setNotice(null);
    try {
      await materialFolderApi.createFolder(materialId, active.revisionId, { area: active.area, parentId: active.folderId, name: folderName.trim() });
      setFolderName('');
      await loadNodes(active);
    } catch (caught) {
      const info = classifyError(caught);
      setNotice(info.detail || info.title);
    } finally { setBusy(false); }
  }

   
  async function openSection(
    kind: 'bom' | 'parents',
    isCurrent: () => boolean = () => true,
  ): Promise<boolean> {
    const target = activeRef.current ?? active;
    if (!target || !isCurrent()) return false;
    const parentVersion = versionsRef.current.find((item) => item.revisionId === target.revisionId)
      ?? activeVersion;
    const rootPath = `bom-root:${materialId}:${target.revisionId}`;
    const epoch = bomSectionEpoch.current + 1;
    bomSectionEpoch.current = epoch;
    setBusy(true); setNotice(null);
    const preserveFocus = kind === 'bom'
      && sectionRef.current?.kind === 'bom'
      && bomSectionRootRef.current === rootPath;
    const focusSnapshot = preserveFocus
      ? {
        selected: bomFocusSnapshotRef.current.selected,
        expanded: new Set(bomFocusSnapshotRef.current.expanded),
        rootExpanded: bomFocusSnapshotRef.current.rootExpanded,
      }
      : null;
    if (!preserveFocus) {
      setBomSelectedPath(null);
      setBomExpandedPaths(new Set());
      setBomRootExpanded(true);
      setBomChildStates({});
      bomChildLoadEpoch.current = {};
    }
    bomSectionRootRef.current = rootPath;
    try {
      const data = kind === 'bom'
        ? await materialFolderApi.bom(materialId, target.revisionId)
        : await materialFolderApi.parents(materialId, target.revisionId);
      if (!isCurrent() || bomSectionEpoch.current !== epoch) return false;
      const nextSection = { kind, rows: data.rows as Array<BomRow | ParentRow>, gap: data.available ? undefined : data.gap };
      sectionRef.current = nextSection;
      setSection(nextSection);
      if (kind === 'bom' && focusSnapshot) {
        await reconcileBomFocus(data.rows as BomRow[], focusSnapshot, epoch, rootPath, parentVersion);
      }
      if (!isCurrent() || bomSectionEpoch.current !== epoch) return false;
      if (kind === 'bom' && parentVersion?.status === 'draft') {
        const [carry, check] = await Promise.all([
          materialFolderApi.bomCarry(materialId, target.revisionId),
          materialFolderApi.bomCheck(materialId, target.revisionId),
        ]);
        if (!isCurrent() || bomSectionEpoch.current !== epoch) return false;
        setBomCarry(carry);
        setBomCheck(check);
      } else {
        setBomCarry(null);
        setBomCheck(null);
      }
      return true;
    } catch (caught) {
      if (!isCurrent() || bomSectionEpoch.current !== epoch) return false;
      const info = classifyError(caught);
      const message = info.detail || info.title;
      setSection(null);
      sectionRef.current = null;
      setBomSelectedPath(null);
      setBomExpandedPaths(new Set());
      setBomChildStates({});
      bomSectionRootRef.current = null;
      setNotice(`${kind === 'bom' ? 'BOM' : '关联上级'}读取失败：${message}；旧内容已清空，未把它标成最新`);
      return false;
    } finally {
      if (isCurrent() && bomSectionEpoch.current === epoch) setBusy(false);
    }
  }

  function openMaterialFolder(targetId: number, label: string, revisionId: number) {
    // 同物料已有页签时 open() 会复用并改 route：因此这里带上具体版本，才能定位到 BOM 指的那一版
    const title = label.startsWith('物料 ') ? label : `物料 ${label}`;
    const query = new URLSearchParams({ revision: String(revisionId), tabTitle: title });
    open({ kind: 'page', title, route: `/material/${targetId}?${query.toString()}`, closable: true });
    setNotice(`已打开 ${label} 的具体版本（#${revisionId}）`);
  }

  async function loadBomChildren(row: BomRow, path: string, ancestors: BomPathAncestor[]) {
    const repeated = ancestors.find((item) => item.materialId === row.childMaterialId);
    if (repeated) {
      setBomChildStates((current) => ({
        ...current,
        [path]: {
          status: 'cycle',
          message: `路径中已出现同一物料：${repeated.label}；为避免无限展开，此处不再读取`,
        },
      }));
      return;
    }

    const mine = (bomChildLoadEpoch.current[path] ?? 0) + 1;
    bomChildLoadEpoch.current[path] = mine;
    setBomChildStates((current) => ({ ...current, [path]: { status: 'loading' } }));
    try {
      const data = await materialFolderApi.bom(row.childMaterialId, row.childRevisionId);
      if (bomChildLoadEpoch.current[path] !== mine) return;
      if (data.rows.length === 0) {
        setBomChildStates((current) => ({
          ...current,
          [path]: { status: 'empty', message: data.gap ?? '该具体子版本没有下一层 BOM 行' },
        }));
      } else {
        setBomChildStates((current) => ({ ...current, [path]: { status: 'ready', rows: data.rows } }));
      }
    } catch (caught) {
      if (bomChildLoadEpoch.current[path] !== mine) return;
      const info = classifyError(caught);
      const restricted = info.kind === 'forbidden' || info.kind === 'auth';
      setBomChildStates((current) => ({
        ...current,
        [path]: {
          status: restricted ? 'restricted' : 'failed',
          message: info.detail || info.title || (restricted ? '当前账号不能读取这一层 BOM' : '下一层 BOM 读取失败'),
        },
      }));
    }
  }

  function toggleBomChildren(row: BomRow, path: string, ancestors: BomPathAncestor[]) {
    const isOpen = bomExpandedPaths.has(path);
    setBomExpandedPaths((current) => {
      const next = new Set(current);
      if (isOpen) next.delete(path); else next.add(path);
      return next;
    });
    if (isOpen) return;
    const cached = bomChildStates[path];
    if (cached && cached.status !== 'failed') return;
    void loadBomChildren(row, path, ancestors);
  }

  /**
   * 切回同一父版本时，按服务端刚返回的根行重新验证整条出现路径。
   * 只重读仍展开的分支；任何一层引用失效或失权，选中退回最近仍存在的上级。
   * 相同子件仍由行 id 组成的完整路径区分，不按物料号合并。
   */
  async function reconcileBomFocus(
    rootRows: BomRow[],
    snapshot: BomFocusSnapshot,
    epoch: number,
    rootPath: string,
    parentVersion: VersionNode | null,
  ): Promise<void> {
    const rowsAt = new Map<string, BomRow[]>([[rootPath, rootRows]]);
    const ancestorsAt = new Map<string, BomPathAncestor[]>([[rootPath, parentVersion ? [{
      materialId,
      revisionId: parentVersion.revisionId,
      label: `${material?.displayNo ?? materialId} · ${parentVersion.name} · ${versionLabel(parentVersion)}`,
    }] : []]]);
    const nextExpanded = new Set<string>();
    const nextChildStates: Record<string, BomChildLoadState> = {};

    const ancestorsFor = (parentPath: string, row: BomRow): BomPathAncestor[] => [
      ...(ancestorsAt.get(parentPath) ?? []),
      {
        materialId: row.childMaterialId,
        revisionId: row.childRevisionId,
        label: `${row.childDisplayNo} · ${bomChildVersionText({
          revisionId: row.childRevisionId,
          revisionLabel: row.childRevisionLabel,
          status: row.childStatus,
          maturity: row.childMaturity,
        })}`,
      },
    ];

    const ensureChildren = async (
      row: BomRow,
      rowPath: string,
      parentPath: string,
    ): Promise<boolean> => {
      if (rowsAt.has(rowPath)) return (rowsAt.get(rowPath)?.length ?? 0) > 0;
      const ancestors = ancestorsAt.get(parentPath) ?? [];
      const repeated = ancestors.find((item) => item.materialId === row.childMaterialId);
      if (repeated) {
        nextChildStates[rowPath] = {
          status: 'cycle',
          message: `路径中已出现同一物料：${repeated.label}；为避免无限展开，此处不再读取`,
        };
        return false;
      }
      try {
        const data = await materialFolderApi.bom(row.childMaterialId, row.childRevisionId);
        if (bomSectionEpoch.current !== epoch) return false;
        rowsAt.set(rowPath, data.rows);
        ancestorsAt.set(rowPath, ancestorsFor(parentPath, row));
        nextChildStates[rowPath] = data.rows.length === 0
          ? { status: 'empty', message: data.gap ?? '该具体子版本没有下一层 BOM 行' }
          : { status: 'ready', rows: data.rows };
        return data.rows.length > 0;
      } catch (caught) {
        const info = classifyError(caught);
        const restricted = info.kind === 'forbidden' || info.kind === 'auth';
        nextChildStates[rowPath] = {
          status: restricted ? 'restricted' : 'failed',
          message: info.detail || info.title || (restricted ? '当前账号不能读取这一层 BOM' : '下一层 BOM 读取失败'),
        };
        return false;
      }
    };

    const idsOf = (path: string): number[] | null => {
      if (path === rootPath) return [];
      if (!path.startsWith(`${rootPath}/`)) return null;
      const ids = path.slice(rootPath.length + 1).split('/').map(Number);
      return ids.every((id) => Number.isInteger(id) && id > 0) ? ids : null;
    };

    const orderedExpanded = [...snapshot.expanded]
      .map((path) => ({ path, ids: idsOf(path) }))
      .filter((item): item is { path: string; ids: number[] } => Boolean(item.ids?.length))
      .sort((a, b) => a.ids.length - b.ids.length);

    for (const { ids } of orderedExpanded) {
      let parentPath = rootPath;
      let valid = true;
      for (let index = 0; index < ids.length; index += 1) {
        const row = (rowsAt.get(parentPath) ?? []).find((item) => item.id === ids[index]);
        if (!row) { valid = false; break; }
        const rowPath = `${parentPath}/${row.id}`;
        nextExpanded.add(rowPath);
        if (index < ids.length - 1 && !(await ensureChildren(row, rowPath, parentPath))) {
          valid = false;
          break;
        }
        if (index === ids.length - 1) await ensureChildren(row, rowPath, parentPath);
        parentPath = rowPath;
      }
      if (!valid) nextExpanded.add(parentPath);
    }

    let nextSelected: string | null = null;
    const selectedIds = snapshot.selected ? idsOf(snapshot.selected) : null;
    if (selectedIds?.length) {
      let parentPath = rootPath;
      for (const id of selectedIds) {
        if (parentPath !== rootPath && !snapshot.expanded.has(parentPath)) break;
        const row = (rowsAt.get(parentPath) ?? []).find((item) => item.id === id);
        if (!row) break;
        nextSelected = `${parentPath}/${row.id}`;
        parentPath = nextSelected;
      }
    }

    if (bomSectionEpoch.current !== epoch) return;
    bomFocusSnapshotRef.current = {
      selected: nextSelected,
      expanded: new Set(nextExpanded),
      rootExpanded: snapshot.rootExpanded,
    };
    setBomSelectedPath(nextSelected);
    setBomExpandedPaths(nextExpanded);
    setBomRootExpanded(snapshot.rootExpanded);
    setBomChildStates(nextChildStates);
    bomChildLoadEpoch.current = {};
  }

  async function doRename() {
    if (!active || !renaming) return;
    if (!canMaintain) { setNotice('只有草稿负责人可以整理资料'); return; }
    if (!renameValue.trim()) {
      // 空白：明确拒绝并保留原名（不发请求、不改列表）
      setNotice('名称不能为空：已保留原名，请重新输入');
      return;
    }
    setBusy(true); setNotice(null);
    try {
      if (renaming.kind === 'folder') await materialFolderApi.renameFolder(materialId, active.revisionId, renaming.id, renameValue.trim());
      else await materialFolderApi.renameFile(materialId, active.revisionId, renaming.id, renameValue.trim());
      setRenaming(null); setRenameValue('');
      await loadNodes(active);
    } catch (caught) {
      const info = classifyError(caught);
      setNotice(info.detail || info.title);
    } finally { setBusy(false); }
  }

  async function doDelete(target: { kind: 'folder' | 'file'; id: number; name?: string }) {
    if (!active) return;
    // 删除不可撤销：必须二次确认（右键菜单直接删太容易误点）
    if (!window.confirm(`确认删除「${target.name ?? '该项'}」？此操作不可撤销。`)) { setEntryMenu(null); return; }
    setBusy(true); setNotice(null);
    try {
      if (target.kind === 'folder') await materialFolderApi.deleteFolder(materialId, active.revisionId, target.id);
      else await materialFolderApi.deleteFile(materialId, active.revisionId, target.id);
      await loadNodes(active);
    } catch (caught) {
      const info = classifyError(caught);
      setNotice(info.detail || info.title);
    } finally { setBusy(false); setEntryMenu(null); }
  }

  /**
   * 选择集（FIX4-1）：
   * - 普通单击 = 只选这一项；Ctrl/⌘ 单击 = 在该项上切换（增选/取消）；
   * - 右键已选中的项 = 保留整个选择集；右键未选中的项 = 只选它再弹菜单；
   * - 双击目录 = 打开（单击不再直接跳走，避免多选时误进目录）。
   */
  function selectEntry(entry: Entry, additive: boolean) {
    setSelection((current) => {
      const key = entryKey(entry);
      const exists = current.some((row) => entryKey(row) === key);
      if (!additive) return exists && current.length === 1 ? current : [entry];
      return exists ? current.filter((row) => entryKey(row) !== key) : [...current, entry];
    });
  }

  function openEntryMenu(event: ReactMouseEvent, entry: Entry) {
    event.preventDefault();
    event.stopPropagation();
    const already = selection.some((row) => entryKey(row) === entryKey(entry));
    const items = already ? selection : [entry];
    if (!already) setSelection(items);
    setEntryMenu({ x: event.clientX, y: event.clientY, items });
  }

  async function doPaste() {
    if (!active || !clip) return;
    if (!canMaintain) { setNotice('只有草稿负责人可以整理资料'); return; }
    const batch = clip;
    setBusy(true); setNotice(null);
    try {
      const result = await materialFolderApi.transfer(materialId, active.revisionId, {
        mode: batch.mode, targetFolderId: active.folderId, items: batch.items.map(({ kind, id }) => ({ kind, id })),
      });
      // 剪切成功才清剪贴板；失败保留，便于改目标后重试
      if (result.mode === 'cut') setClip(null);
      await loadNodes(active);
      await loadVersions();
      setNotice(result.mode === 'copy'
        ? `已复制 ${result.requested} 项到当前目录：新增 ${result.folders} 个目录、${result.files} 个文件引用（引用原内容，不重复占用空间）`
        : `已剪切 ${result.requested} 项到当前目录：源位置已移走（${result.folders} 目录、${result.files} 文件）`);
    } catch (caught) {
      const info = classifyError(caught);
      setNotice(info.detail || info.title);
    } finally { setBusy(false); setEntryMenu(null); }
  }

  /**
   * 下载：拒绝时把服务端原因显示出来，并刷新当前层（权限可能刚被撤）。
   * 不吞掉错误——旧实现用 `void download()` 直接丢弃了拒绝原因。
   */
  async function downloadFile(node: { id: number; name: string }) {
    try {
      await download(materialFolderApi.downloadUrl(materialId, active!.revisionId, node.id), node.name);
      setNotice(`已开始下载：${node.name}`);
    } catch (caught) {
      const info = classifyError(caught);
      setNotice(`下载被拒绝：${info.detail || info.title}（列表已刷新，若权限刚变更请重新确认）`);
      await loadNodes(active!);
    }
  }

  /** 升版：从最新已发布版起草；已有草稿则打开同一份（服务端 reused=true） */
  async function doRevise() {
    setRevising(true); setNotice(null);
    try {
      const result = await materialFolderApi.revise(materialId);
      const data = await loadVersions();
      const target = data?.versions.find((item) => item.revisionId === result.draft.revisionId)
        ?? data?.versions.find((item) => item.status === 'draft');
      if (target) {
        setExpanded((current) => new Set(current).add(target.revisionId));
        await openVersion(target);
      }
      if (result.reused) {
        setNotice(`这颗料已有一份草稿（#${result.draft.revisionSeq}）：直接打开它继续维护；同一颗料同时只允许一份草稿`);
      } else {
        const from = result.source?.revisionLabel ?? `#${result.source?.revisionSeq ?? '?'}`;
        const bom = result.bom
          ? `；BOM 带入 ${result.bom.total} 行${result.bom.changed ? `（其中 ${result.bom.changed} 行子件有新版本）` : ''}${result.bom.unavailable ? `，${result.bom.unavailable} 行子件无已发布版` : ''}`
          : '';
        setNotice(`已从 ${from} 起草：保留 PLM 号、无正式 A 号；研发与采购资料已清空，需重新上传${bom}`);
      }
    } catch (caught) {
      const info = classifyError(caught);
      setNotice(info.detail || info.title);
    } finally { setRevising(false); }
  }

  /** 保存草稿基础信息：只提交规格；名称/单位由服务端锁定 */
  async function saveDraftSpec() {
    if (!active || !activeVersion || activeVersion.status !== 'draft') return;
    if (!draftSpec.trim()) { setNotice('规格不能为空：已保留原值，请重新输入'); return; }
    setDraftSaving(true); setNotice(null);
    try {
      const saved = await materialFolderApi.saveDraft(materialId, active.revisionId, {
        spec: draftSpec.trim(), supply: draftSupply, abc: draftAbc,
      });
      await loadVersions();
      setFieldChanges(await materialFolderApi.fieldChanges(materialId, active.revisionId));
      const erpCount = saved.changes.filter((change) => change.erpImpact).length;
      setNotice(saved.changes.length === 0
        ? '没有字段变化：草稿保持原样'
        : `已保存 ${saved.changes.length} 项变更${erpCount ? `（其中 ${erpCount} 项会影响 ERP 输出，后段按差异分流）` : ''}；名称与单位保持不变`);
    } catch (caught) {
      const info = classifyError(caught);
      setNotice(info.detail || info.title);
    } finally { setDraftSaving(false); }
  }

  /** BOM 子件版本：跟随最新（默认）或明确保留历史版（必填原因） */
  async function decideBom(lineId: number, decision: 'use-latest' | 'keep-history', reason?: string, revisionId?: number) {
    if (!active) return;
    setBusy(true); setNotice(null);
    try {
      await materialFolderApi.decideBom(materialId, active.revisionId, { lineId, decision, reason, revisionId });
      setBomCarry(await materialFolderApi.bomCarry(materialId, active.revisionId));
      await materialFolderApi.bom(materialId, active.revisionId).then((data) => {
        setSection({ kind: 'bom', rows: data.rows, gap: data.available ? undefined : data.gap });
      });
      setKeepLine(null);
      setNotice(decision === 'keep-history'
        ? '已保留该子件的历史版本，并记录使用原因（只对本次清单有效）'
        : '已改为跟随该子件的最新已发布版');
    } catch (caught) {
      const info = classifyError(caught);
      setNotice(info.detail || info.title);
    } finally { setBusy(false); }
  }

  const canMaintain = Boolean(activeVersion?.editable && active?.area);
   
  const uploadTarget: MaterialFolderTarget | null = active?.area ? {
    materialId,
    materialLabel: `${material?.displayNo ?? materialId}${activeVersion?.name ? ` · ${activeVersion.name}` : ''}`,
    revisionId: active.revisionId,
    revisionLabel: activeVersion ? versionLabel(activeVersion) : '',
    revisionStatus: activeVersion?.status,
    maturity: activeVersion?.maturity,
    area: active.area,
    folderId: active.folderId,
    pathNames: [AREA_LABEL[active.area], ...pathStack.map((item) => item.name)],
    canMaintain,
    reason: null,
  } : null;
   
  const limitReached = Boolean(material?.versionLimit?.reached);
  const limitMessage = material?.versionLimit?.message ?? '该物料已达版本上限 A990：请联系管理员制定后续规则。';
   
  const limitDetail = limitMessage.replace(/^该物料已达版本上限 A990：/, '');
  /** 草稿行整改的派生状态：是否换版、是否必须填历史版原因、当前选择的目标版本 */
  const bomRowLatestId = bomRowCtx?.versions.find((version) => version.latest)?.revisionId ?? null;
  const bomRowVersionChanged = Boolean(
    bomRowCtx && !replacePicked && bomRowRevisionId && bomRowRevisionId !== bomRowCtx.childRevisionId,
  );
  const bomRowTargetVersion = bomRowCtx && !replacePicked
    ? bomRowCtx.versions.find((version) => version.revisionId === bomRowRevisionId) ?? null
    : null;
  const bomRowNeedsReason = requiresHistoricalPublishedReason({
    versionChanged: bomRowVersionChanged,
    targetStatus: bomRowTargetVersion?.status,
    targetRevisionId: bomRowRevisionId,
    latestPublishedRevisionId: bomRowLatestId,
  });
  const bomRowSaveDisabled = !bomRowCtx || bomRowLoading || !(Number(bomRowQty) > 0)
    || (Boolean(replacePicked) && !replaceRevisionId);
  const bomRowCtxStatus = useMemo(() => {
    if (!bomRowCtx || section?.kind !== 'bom') return null;
    return (section.rows as BomRow[]).find((row) => row.id === bomRowCtx.lineId)?.childStatus ?? null;
  }, [bomRowCtx, section]);
  const bomRowCtxVersionText = bomRowCtx
    ? bomChildVersionText({
      revisionId: bomRowCtx.childRevisionId,
      revisionLabel: bomRowCtx.childRevisionLabel,
      status: bomRowCtxStatus,
    })
    : '';
  /** 六项检查按行分组：行徽标与整改弹窗都用这一份 */
  const bomCheckIssuesByLine = useMemo(() => {
    const map = new Map<number, BomRuleIssue[]>();
    for (const issue of bomCheck?.issues ?? []) {
      const list = map.get(issue.lineId) ?? [];
      list.push(issue);
      map.set(issue.lineId, list);
    }
    return map;
  }, [bomCheck]);
  /** 首屏问题定位：找到第一处未通过校验的行，点一下即可选中并滚到该行 */
  const firstBomIssueLineId = useMemo(() => {
    if (!section || section.kind !== 'bom') return null;
    return (section.rows as BomRow[]).find((row) => (bomCheckIssuesByLine.get(row.id)?.length ?? 0) > 0)?.id ?? null;
  }, [section, bomCheckIssuesByLine]);
  const bomCheckRuleText = useMemo(() => {
    if (!bomCheck) return '';
    const labels = new Map(bomCheck.issues.map((issue) => [issue.rule, issue.ruleLabel]));
    return BOM_RULE_ORDER.filter((rule) => bomCheck.summary.byRule[rule] > 0)
      .map((rule) => `${labels.get(rule) ?? rule} ${bomCheck.summary.byRule[rule]}`)
      .join(' · ');
  }, [bomCheck]);
   
  const bomFocus = sectionParam.bom && section?.kind === 'bom';

  /**
   * 升版入口的受限原因（补修2 · 第 2 条）。
   *
   * 以前无权限时按钮直接不渲染，读得到文件却不知道“为什么不能升版”。
   * 现在按钮保留并禁用，旁边用一句具体原因说明；维护人姓名沿用本页已有的查看权限
   * （`material.maintainer` 本来就在基础信息里对可读用户显示），不额外放开字段。
   */
  const reviseEntry = revisionEntryState({
    canRevise,
    isMaintainer,
    maintainer: material?.maintainer ?? '',
    versions,
    limitReached,
    limitMessage,
  });
  const reviseReason = material ? reviseEntry.reason : null;
  const productionPointerVersion = versions.find((version) => version.revisionId === productionPointerRevisionId) ?? null;
  const currentProductionMapping = versions.find((version) => productionTagOf(version)?.role === 'current') ?? null;
  const productionMappingMismatch = Boolean(
    (productionPointerRevisionId !== null || currentProductionMapping)
    && currentProductionMapping?.revisionId !== productionPointerRevisionId,
  );

  function renderBomRootRow(): ReactNode {
    if (!material || !activeVersion) return null;
    return <div role="row" tabIndex={0} aria-level={1} aria-expanded={bomRootExpanded}
      className={`mf-bom-line mf-bom-grid-line mf-bom-root-row ${bomRootExpanded ? '' : 'is-collapsed'}`}
      data-testid="mf-bom-parent-row" data-path={bomRootPath}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          setBomRootExpanded((current) => !current);
        }
      }}>
      <div className="mf-bom-cell mf-bom-cell-main">
        <button type="button" className="mf-bom-expand"
          aria-label={`${bomRootExpanded ? '折叠' : '展开'}父件 ${material.displayNo} 的 BOM`}
          aria-expanded={bomRootExpanded} aria-controls="mf-bom-root-children"
          data-testid="mf-bom-expand-root"
          onClick={() => setBomRootExpanded((current) => !current)}>
          {bomRootExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        <Layers size={15} />
        <span className="mf-item-name">{material.displayNo} · {activeVersion.name}</span>
        {activeVersion.spec && <span className="mf-bom-spec">{activeVersion.spec}</span>}
      </div>
      <div className="mf-bom-cell" data-testid="mf-bom-parent-version">
        {versionLabel(activeVersion)} · {revisionMaturityText(activeVersion.maturity)}
      </div>
      <div className="mf-bom-cell">—</div>
      <div className="mf-bom-cell">—</div>
      <div className="mf-bom-cell">—</div>
      <div className="mf-bom-cell mf-bom-cell-status">
        <span className="mf-bom-status-ok">结构父件</span>
      </div>
      <div className="mf-bom-cell mf-bom-readonly">
        {activeVersion.status === 'draft' && isMaintainer ? '可维护' : '只读'}
      </div>
    </div>;
  }

  function renderBomRows(
    rows: BomRow[],
    parentPath: string,
    ancestors: BomPathAncestor[],
    depth: number,
    topLevel: boolean,
  ): ReactNode {
    return rows.map((row) => {
      const path = `${parentPath}/${row.id}`;
      const selected = bomSelectedPath === path;
      const open = bomExpandedPaths.has(path);
      const childState = bomChildStates[path];
      const canFix = topLevel && activeVersion?.status === 'draft' && isMaintainer;
      const canEditQty = canFix;
      const lineIssues = topLevel ? (bomCheckIssuesByLine.get(row.id) ?? []) : [];
      const flagged = topLevel && activeVersion?.status === 'draft' && lineIssues.length > 0;
      const editingQty = bomQtyEditor?.lineId === row.id && bomQtyEditor.path === path;
      const rowReadonlyText = topLevel
        ? canFix
          ? null
          : activeVersion?.status === 'frozen'
            ? '当前父版本冻结，直系行只读'
            : activeVersion?.status === 'published'
              ? '当前父版本已发布，直系行只读'
              : !isMaintainer
                ? '当前版本为草稿，无维护权限，直系行只读'
                : '当前父版本不可维护，直系行只读'
        : '下层浏览只读';
      const versionText = bomChildVersionText({
        revisionId: row.childRevisionId,
        revisionLabel: row.childRevisionLabel,
        status: row.childStatus,
        maturity: row.childMaturity,
      });
      const statusText = bomChildStatusText(row.childStatus);
      const referencePath = bomVisiblePath(path);
      const locationText = bomParentLocationText(ancestors[ancestors.length - 1]?.label, row.position);
      const blockedAction = bomBlockedShortAction(lineIssues);
      const rowAccessibleName = [
        `物料 ${row.childDisplayNo} ${row.childName}`,
        `版本 ${versionText}`,
        locationText,
        referencePath ? `装配路径 ${referencePath}` : '',
        flagged ? `${lineIssues.length} 项发布阻塞` : '',
      ].filter(Boolean).join('，');
      const openChild = () => openMaterialFolder(
        row.childMaterialId,
        `${row.childDisplayNo} · ${versionText}`,
        row.childRevisionId,
      );
      const nextAncestors: BomPathAncestor[] = [...ancestors, {
        materialId: row.childMaterialId,
        revisionId: row.childRevisionId,
        label: `${row.childDisplayNo} · ${versionText}`,
      }];

      return <Fragment key={path}>
        <div id={topLevel ? `bom-line-${row.id}` : undefined} role="row" tabIndex={0}
          aria-label={rowAccessibleName} aria-selected={selected} aria-level={depth + 1}
          className={`mf-bom-line mf-bom-grid-line ${depth > 0 ? 'is-nested' : ''} ${flagged ? 'is-unavailable' : ''} ${selected ? 'is-selected' : ''}`}
          data-testid={topLevel ? `mf-bom-row-${row.id}` : `mf-bom-nested-row-${row.id}`}
          data-path={path}
          data-depth={depth}
          data-readonly={topLevel ? undefined : 'true'}
          onClick={() => setBomSelectedPath(selected ? null : path)}
          onDoubleClick={openChild}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === 'Enter') openChild();
          }}>
          <div className="mf-bom-cell mf-bom-cell-main" style={{ paddingLeft: depth * 22 }}>
            <button type="button" className="mf-bom-expand"
              aria-label={`${open ? '折叠' : '展开'} ${row.childDisplayNo}，${versionText}，装配路径 ${referencePath} 的下一层`}
              aria-expanded={open}
              aria-busy={childState?.status === 'loading'}
              title={`${open ? '折叠' : '展开'}这个具体子版本的下一层`}
              data-testid={`mf-bom-expand-${row.id}`}
              onClick={(event) => {
                event.stopPropagation();
                toggleBomChildren(row, path, ancestors);
              }}
              onDoubleClick={(event) => event.stopPropagation()}>
              {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
            <Layers size={15} />
            <span className="mf-bom-main-copy">
              <span className="mf-bom-main-title">
                <span className="mf-item-name">{row.childDisplayNo} · {row.childName}</span>
                {row.childSpec && <span className="mf-bom-spec">{row.childSpec}</span>}
              </span>
              <span className="mf-bom-location"
                title={referencePath ? `内部定位路径 ${referencePath}` : undefined}
                data-bom-path={referencePath || undefined}>
                {locationText}
              </span>
            </span>
          </div>
          <div className="mf-bom-cell" data-testid={`mf-bom-version-${row.id}`} title={versionText}>{versionText}</div>
          <div
            className={`mf-bom-cell mf-bom-qty-cell ${editingQty ? 'is-editing' : ''}`}
            data-testid={`mf-bom-qty-${row.id}`}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}>
            {canEditQty && !editingQty && <button
              type="button"
              className="mf-bom-qty-trigger"
              title="单击输入数量；Enter 保存，Esc 取消"
              aria-label={`编辑 ${row.childDisplayNo} 在当前父版本的数量，当前 ${row.qty} ${row.unit}`}
              data-testid={`mf-bom-qty-edit-${row.id}`}
              onClick={(event) => {
                event.stopPropagation();
                startBomQtyEdit(row, path);
              }}
              onDoubleClick={(event) => event.stopPropagation()}>
              {row.qty}
            </button>}
            {!canEditQty && <span>{row.qty}</span>}
            {editingQty && bomQtyEditor && <div className="mf-bom-qty-edit-wrap">
              <input
                type="number"
                min="0.01"
                step="any"
                className="mf-bom-qty-input"
                value={bomQtyEditor.value}
                disabled={bomQtyEditor.saving}
                autoFocus
                aria-label={`${row.childDisplayNo} 的数量，Enter 保存，Esc 取消`}
                aria-invalid={bomQtyEditor.error ? 'true' : undefined}
                data-testid={`mf-bom-qty-input-${row.id}`}
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
                onChange={(event) => setBomQtyEditor({ ...bomQtyEditor, value: event.target.value, error: null })}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void saveInlineBomQty(row, flagged);
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    cancelBomQtyEdit();
                  }
                }}
              />
              <span className="mf-bom-qty-help" aria-hidden="true">{bomQtyEditor.saving ? '保存中…' : 'Enter 保存 · Esc 取消'}</span>
              {bomQtyEditor.error && <span className="mf-bom-qty-error" role="alert" data-testid={`mf-bom-qty-error-${row.id}`}>{bomQtyEditor.error}</span>}
            </div>}
          </div>
          <div className="mf-bom-cell">{row.unit || '—'}</div>
          <div className="mf-bom-cell" data-testid={`mf-bom-position-${row.id}`}>{row.position || '—'}</div>
          <div className="mf-bom-cell mf-bom-cell-status">
            {row.childStatus === 'draft' && <span className="mf-bom-badge rule-draft" data-testid={`mf-bom-draft-${row.id}`}>
              {statusText}
            </span>}
            {row.childStatus === 'frozen' && <span className="mf-bom-badge rule-frozen" data-testid={`mf-bom-frozen-${row.id}`}>
              {statusText}
            </span>}
            {row.childStatus === 'published' && <span className="mf-bom-status-ok">已发布</span>}
            {!['draft', 'frozen', 'published'].includes(row.childStatus) && <span className="mf-bom-status-unknown">
              {statusText}
            </span>}
            {flagged && <details className="mf-bom-blockers" data-testid={`mf-bom-blockers-${row.id}`}
              onClick={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}>
              <summary aria-label={`${lineIssues.length} 项发布阻塞，${blockedAction}，装配路径 ${referencePath}；展开查看规则、全部原因和处理动作`}>
                <AlertTriangle size={13} aria-hidden="true" />
                <span className="mf-bom-blocked-short">{blockedAction}</span>
                <span className="mf-bom-blocked-count">{lineIssues.length} 项 · 展开详情</span>
              </summary>
              <div className="mf-bom-blocker-detail">
                <p>服务端逐行检查发现 {lineIssues.length} 项，未自动替换或合并：</p>
                <ul className="mf-bom-issue-list">
                  {lineIssues.map((issue) => <li key={`${row.id}-${issue.rule}`}
                    className={`mf-bom-badge rule-${issue.rule}`} data-testid={`mf-bom-warn-${row.id}-${issue.rule}`}>
                    <b>【{issue.ruleLabel}】</b><span>{issue.reason}</span>
                  </li>)}
                </ul>
                {canFix && <div className="mf-bom-blocker-actions">
                  <button type="button" className="link-button" data-testid={`mf-bom-edit-${row.id}`}
                    aria-label={`处理 ${row.childDisplayNo}，装配路径 ${referencePath} 的发布阻塞`}
                    onClick={() => void openBomRow(row)}>去处理</button>
                  <button type="button" className="link-button is-danger" data-testid={`mf-bom-delete-${row.id}`}
                    aria-label={`删除 ${row.childDisplayNo}，装配路径 ${referencePath} 的 BOM 行`}
                    onClick={() => void removeBomRow(row)}>删除该行</button>
                </div>}
              </div>
            </details>}
            {rowReadonlyText && <span className="mf-bom-readonly">{rowReadonlyText}</span>}
          </div>
          <div className="mf-bom-cell mf-bom-cell-actions">
            <button type="button" className="link-button" data-testid={`mf-bom-open-${row.id}`}
              aria-label={`打开子件 ${row.childDisplayNo}，${versionText}，装配路径 ${referencePath}`}
              onClick={(event) => { event.stopPropagation(); openChild(); }}>打开子件</button>
            {canFix && !flagged && <button type="button" className="link-button" data-testid={`mf-bom-edit-${row.id}`}
              aria-label={`编辑 ${row.childDisplayNo}，装配路径 ${referencePath}`}
              onClick={(event) => { event.stopPropagation(); void openBomRow(row); }}>
              编辑行
            </button>}
            {canFix && !flagged && <button type="button" className="link-button is-danger" data-testid={`mf-bom-delete-${row.id}`}
              aria-label={`删除 ${row.childDisplayNo}，装配路径 ${referencePath}`}
              onClick={(event) => { event.stopPropagation(); void removeBomRow(row); }}>删除</button>}
          </div>
        </div>

        {open && childState?.status === 'ready' && <div className="mf-bom-children"
          data-testid={`mf-bom-children-${row.id}`} data-state="ready">
          {renderBomRows(childState.rows, path, nextAncestors, depth + 1, false)}
        </div>}
        {open && (!childState || childState.status === 'loading') && <div
          className="mf-bom-child-feedback is-loading" role="status"
          style={{ marginLeft: 36 + depth * 22 }}
          data-testid={`mf-bom-child-state-${row.id}`} data-state="loading">
          正在按该子版本读取下一层…
        </div>}
        {open && childState?.status === 'empty' && <div
          className="mf-bom-child-feedback is-empty" role="status"
          style={{ marginLeft: 36 + depth * 22 }}
          data-testid={`mf-bom-child-state-${row.id}`} data-state="empty">
          {childState.message}
        </div>}
        {open && childState?.status === 'restricted' && <div
          className="mf-bom-child-feedback is-restricted" role="note"
          style={{ marginLeft: 36 + depth * 22 }}
          data-testid={`mf-bom-child-state-${row.id}`} data-state="restricted">
          <Lock size={12} />
          <span>{childState.message}</span>
        </div>}
        {open && childState?.status === 'failed' && <div
          className="mf-bom-child-feedback is-failed" role="alert"
          style={{ marginLeft: 36 + depth * 22 }}
          data-testid={`mf-bom-child-state-${row.id}`} data-state="failed">
          <span>{childState.message}</span>
          <button type="button" className="link-button" onClick={() => void loadBomChildren(row, path, ancestors)}>重试</button>
        </div>}
        {open && childState?.status === 'cycle' && <div
          className="mf-bom-child-feedback is-cycle" role="note"
          style={{ marginLeft: 36 + depth * 22 }}
          data-testid={`mf-bom-child-state-${row.id}`} data-state="cycle">
          <span>{childState.message}</span>
        </div>}
      </Fragment>;
    });
  }

  return <div ref={rootRef} className={`mf-page${bomFocus ? ' is-bom-focus' : ''}`}
    data-bom-focus={bomFocus ? '1' : undefined}
    onClick={() => entryMenu && setEntryMenu(null)}>
    <PageHeader
      /* 08：页头把「名称＋永久号/版号」一次写全，三个入口看到的是同一句话 */
      title={material
        ? [headlineVersion?.name ?? '', material.displayNo, versionTextOf(headlineVersion)].filter(Boolean).join(' ')
        : '物料文件夹'}
      description={`物料主文件夹 → 版本 → BOM / 关联上级 / 研发资料 / 采购资料。三个入口打开的是同一物料。${headlineVersion ? `当前版本：${versionTextOf(headlineVersion)}。` : ''}`}
      actions={<>
        {material && <>
          <Button size="sm" data-testid="mf-revise" onClick={() => void doRevise()}
            disabled={busy || revising || reviseEntry.action === 'blocked'}
            title={reviseReason ?? (reviseEntry.action === 'open-draft' ? '已有一份草稿：直接打开继续维护' : '从最新已发布版本起草')}>
            <GitBranch size={14} />{reviseEntry.label}
          </Button>
        </>}
        {canHandover && <Button size="sm" variant="secondary" data-testid="mf-handover"
          onClick={() => setHandoverFor(materialId)}>移交维护权</Button>}
        <Button size="sm" variant="secondary" onClick={() => void refreshCurrent()} disabled={busy}><RefreshCw size={14} />刷新</Button>
      </>}
    />

    {canHandover && currentUser && handoverFor === materialId && <HandoverDialog
      key={`${currentUser.username}:${materialId}`} materialId={materialId} number={material?.plmNo || ''}
      username={currentUser.username} onClose={() => setHandoverFor(null)}
      onTransferred={(message) => { setHandoverFor(null); setNotice(message); void loadVersions(); }} />}

    {/* 补修2 · 第 2 条：受限原因整行显示，不挤在按钮旁边被截断 */}
    {reviseReason && <div className="mf-revise-reason" data-testid="mf-revise-reason" role="note">{reviseReason}</div>}

    <div className={`mf-grid wb-home${bomFocus ? ' mf-bom-focus' : ''}`}>
      <aside className="mf-pane mf-left wb-home-tree">
        <div className="mf-pane-head"><h2>物料</h2></div>
        <div className="mf-left-body">
          <div className="mf-material-badge">
            <Layers size={16} />
            <div>
              <strong>{material?.displayNo ?? '—'}</strong>
              <span>{activeVersion?.name ?? ''}</span>
            </div>
          </div>
          <dl className="mf-kv">
            <div><dt>工程类型</dt><dd>{material?.engineeringTypeId ?? '—'}</dd></div>
            <div><dt>财务大类</dt><dd>{material?.financialCategory ?? '—'}</dd></div>
            <div><dt>分类</dt><dd>{activeVersion?.categoryPath ?? '—'}</dd></div>
            <div><dt>状态</dt><dd>{material?.status ?? '—'}</dd></div>
            <div><dt>创建人</dt><dd>{material?.creator ?? '—'}（历史身份，不随移交改变）</dd></div>
            <div><dt>维护人</dt><dd>{material?.maintainer ?? '—'}{isMaintainer ? '（你）' : ''}</dd></div>
          </dl>
          <div className="mf-hint">左侧只到物料主文件夹；版本与资料在中间展开。基础信息全员可见，资料维护限草稿负责人。</div>
        </div>
      </aside>

      <section className="mf-pane mf-middle wb-home-main">
        {!bomFocus && <div className="mf-pane-head">
          <h2>版本与资料</h2>
          {counts && <span className="muted">文件 {counts.fileCount} / {counts.fileLimit}</span>}
        </div>}
        {!bomFocus && <p className="mf-prod-hint" data-testid="mf-prod-hint">
          <b>当前试产/当前量产</b>＝生产用途码当前绑定的版本（T2 试产、T3 量产）；<b>历史试产/历史量产</b>＝曾绑定、已转历史，成熟度照旧保留。
          两版都可查看与下载，验证用途码不随换绑改变。
        </p>}
        {!bomFocus && productionMappingMismatch && <div className="mf-revise-reason" data-testid="mf-production-mapping-mismatch" role="note">
          生产执行指针为 {productionPointerVersion?.revisionLabel ?? '未知版本'}
          {productionPointerVersion ? `（#${productionPointerVersion.revisionId}/${revisionMaturityText(productionPointerVersion.maturity)}）` : ''}
          ，与当前有效生产映射
          {currentProductionMapping
            ? ` ${currentProductionMapping.revisionLabel ?? `#${currentProductionMapping.revisionId}`}`
            : '不一致（没有符合该版本成熟度的当前生产映射）'}
          不一致。页面保留各版本原成熟度；不以指针或单一绑定反推、升级成熟度，需由 ERP/成熟度业务负责人核查。
        </div>}

        {active !== null && !bomFocus && <div className="mf-crumbs">
          <button type="button" className="link-button" onClick={() => { setActive(null); setNodes([]); setPathStack([]); }}>← 版本列表</button>
          <span>/</span>
          <span>{versionLabel(activeVersion ?? ({ revisionLabel: null } as VersionNode))}</span>
          {activeProductionTag && <span className={`mf-prod-tag ${activeProductionTag.role}`}>{activeProductionTag.label}</span>}
          {active.area && <><span>/</span><span>{AREA_LABEL[active.area]}</span></>}
          {pathStack.map((item) => <Fragment key={item.id}><span>/</span><span>{item.name}</span></Fragment>)}
          {pathStack.length > 0 && <button type="button" className="link-button" onClick={() => void goUp()}>返回上一级</button>}
          <span className="mf-crumbs-spacer" />
          {active && canSubmitDraft && (limitReached
            ? <Button size="sm" variant="ghost" data-testid="mf-publish" data-limit-blocked="1" disabled
                title={limitMessage}>
                <Lock size={13} />已达上限，不能发布
              </Button>
            : <Button size="sm" variant="ghost" data-testid="mf-publish" onClick={() => startMaterialRelease(materialId)}
                title="发布入口在物料库 / Home / 资料库 / 本页一致；提交即冻结，被退回后才能修改"><Send size={13} />发布</Button>)}
          {selection.length > 0 && <span className="mf-selected-note" data-testid="mf-selection">
            已选 {selection.length} 项（{describeEntries(selection)}）
            <button type="button" className="link-button" onClick={() => setSelection([])}>取消选择</button>
          </span>}
          {canMaintain && <>
            <input className="mf-inline-input" value={folderName} placeholder="新目录名称"
              onChange={(event) => setFolderName(event.target.value)} />
            <Button size="sm" variant="secondary" disabled={busy || !folderName.trim()} onClick={() => void createFolder()}><Plus size={13} />新建子目录</Button>
            {clip && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void doPaste()}>粘贴 {clip.items.length} 项到当前目录</Button>}
            <Button size="sm" variant="secondary" disabled={busy || uploadPending}
              onClick={() => { setUploadResults(null); setUploadError(null); setUploadOpen(true); }}><Upload size={13} />上传</Button>
          </>}
        </div>}

        {limitReached && <div className="notice danger mf-limit" data-testid="mf-version-limit" style={{ margin: '8px 12px' }}>
          <Info size={14} />
          <span>
            <b>已达版本上限 {material?.versionLimit?.limitLabel ?? 'A990'}</b>：{limitDetail}
            {draftVersion ? ' 这份旧草稿仍可查看、整理和导出，但不能提交或发布。' : ''}
          </span>
        </div>}
        {notice && <div className="notice" data-testid="folder-notice" style={{ margin: '8px 12px' }}><Info size={14} /><span>{notice}</span></div>}
        {error && <div className="notice danger" data-testid="folder-notice" style={{ margin: '8px 12px' }}><Info size={14} /><span>{error}</span></div>}
        {loading && <div className="mf-empty">正在读取物料文件夹…</div>}

        {!loading && active === null && <table className="mf-table">
          <thead><tr><th>版本</th><th>状态</th><th>成熟度</th><th>文件</th><th>更新时间</th></tr></thead>
          <tbody>
            {versions.map((version) => {
              const open = expanded.has(version.revisionId);
              const productionTag = productionTagOf(version);
              return <Fragment key={version.revisionId}>
                <tr className="mf-row" data-feedback-object={feedbackObject(materialId,version.revisionId)} aria-expanded={open}
                  onClick={() => setExpanded((current) => {
                    const next = new Set(current);
                    if (next.has(version.revisionId)) next.delete(version.revisionId); else next.add(version.revisionId);
                    return next;
                  })}>
                  <td>
                    <span className="mf-name">
                      {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      <FolderOpen size={14} />
                      <strong>{versionLabel(version)}</strong>
                      {productionTag && <span className={`mf-prod-tag ${productionTag.role}`}
                        data-testid={`mf-prod-${productionTag.role}-${version.revisionId}`}>
                        {productionTag.label}
                      </span>}
                      {version.status === 'draft' && <span className="mf-sub">（未发布，无 A 号）</span>}
                    </span>
                  </td>
                  <td><Badge tone={statusTone(version.status)}>{revisionStatusText(version.status)}</Badge></td>
                  <td><Badge tone={version.maturity ? 'teal' : 'red'}>{revisionMaturityText(version.maturity)}</Badge></td>
                  <td className="muted">{version.fileCount} / {version.fileLimit}</td>
                  <td className="muted">{formatDate(version.updatedAt)}</td>
                </tr>
                {open && <tr className="mf-areas-row" data-feedback-object={feedbackObject(materialId,version.revisionId)}><td colSpan={5}>
                  <div className="mf-areas">
                    <button type="button" className="mf-area" onClick={() => void openVersion(version)}>
                      <FolderOpen size={14} /><span>打开版本内容</span><em>BOM / 关联上级 / 研发资料 / 采购资料</em>
                    </button>
                  </div>
                </td></tr>}
              </Fragment>;
            })}
            {versions.length === 0 && <tr><td colSpan={5} className="mf-empty">该物料还没有版本。</td></tr>}
          </tbody>
        </table>}

        {!loading && active !== null && <div className="mf-list">
          {renaming && <div className="mf-rename-bar">
            <span>重命名为</span>
            <input className="mf-inline-input" value={renameValue} autoFocus
              onChange={(event) => setRenameValue(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') void doRename(); }} />
            <Button size="sm" disabled={busy || !renameValue.trim()} onClick={() => void doRename()}>确定</Button>
            <Button size="sm" variant="secondary" onClick={() => setRenaming(null)}>取消</Button>
          </div>}

          {clip && <div className="mf-clip-note" data-testid="mf-clip">
            <span>{clip.mode === 'copy' ? '已复制' : '已剪切'}：{clip.items.length} 项（{describeEntries(clip.items)}）</span>
            <button type="button" className="link-button" onClick={() => setClip(null)}>清空</button>
            <span className="muted">粘贴目标：当前目录（Ctrl+V，或右键「粘贴到此目录」）</span>
          </div>}

          {activeVersion?.status === 'draft' && active !== null && active.area === null && !bomFocus && <div className="mf-draft" data-testid="mf-draft-editor">
            <div className="mf-draft-head">
              <b>草稿基础信息</b>
              <Badge tone="orange">草稿</Badge>
              <span className="muted">无正式 A 号；名称与单位锁定</span>
            </div>
            <div className="mf-draft-grid">
              <label><span>名称（锁定）</span><input value={activeVersion.name} readOnly /></label>
              <label><span>单位（锁定）</span><input value={activeVersion.unit} readOnly /></label>
              <label><span>规格（可改）</span>
                <input value={draftSpec} data-testid="mf-draft-spec" onChange={(event) => setDraftSpec(event.target.value)} />
              </label>
              <label><span>供应属性（可改）</span>
                <select value={draftSupply} data-testid="mf-draft-supply" onChange={(event) => setDraftSupply(event.target.value)}>
                  {['自制', '外购', '委外', '自制+委外'].map((value) => <option key={value} value={value}>{value}</option>)}
                </select>
              </label>
              <label><span>ABC（可改）</span>
                <select value={draftAbc} data-testid="mf-draft-abc" onChange={(event) => setDraftAbc(event.target.value)}>
                  {['A', 'B', 'C'].map((value) => <option key={value} value={value}>{value}</option>)}
                </select>
              </label>
              <Button size="sm" data-testid="mf-draft-save"
                disabled={draftSaving || busy || !draftSpec.trim()
                  || (draftSpec.trim() === activeVersion.spec && draftSupply === (activeVersion.supply ?? '') && draftAbc === (activeVersion.abc ?? ''))}
                onClick={() => void saveDraftSpec()}><Save size={13} />保存变更</Button>
            </div>
            <p className="mf-draft-note">研发资料与采购资料已从空开始：旧版只读可查，新草稿需重新上传。创建人 {material?.creator ?? '—'}（历史身份）· 当前维护人 {material?.maintainer ?? '—'}。</p>
            {fieldChanges?.restricted && <div className="mf-draft-changes" data-testid="mf-field-changes-restricted">
              <b>字段差异不可见</b>
              <div className="muted">{fieldChanges.blockedReason ?? '没有该物料的内容授权'}</div>
            </div>}
            {fieldChanges && !fieldChanges.restricted && fieldChanges.changes.length > 0 && <div className="mf-draft-changes" data-testid="mf-field-changes">
              <b>本版本已记录的字段差异</b>
              {fieldChanges.changes.map((change) => <div key={`${change.field}-${change.changedAt}`} className="mf-draft-change">
                <span>{FIELD_LABEL[change.field] ?? change.field}</span>
                <span className="muted">{change.oldValue ?? '—'} → {change.newValue ?? '—'}</span>
                {change.erpImpact && <em>影响 ERP 输出</em>}
                <span className="muted">{change.changedBy} · {formatDate(change.changedAt)}</span>
              </div>)}
            </div>}
          </div>}

          {!bomFocus && !loading && active !== null && active.area === null && activeVersion?.status === 'published'
            && canMaturity && (
            <MaturityPanel materialId={materialId} plmNo={material?.plmNo ?? ''} revision={activeVersion} />
          )}

          {section && <div className={`mf-section${bomFocus ? ' is-bom-focus' : ''}`}
            style={section.kind === 'bom' ? {
              '--mf-bom-grid-columns': bomColumnTemplate(bomColumnWeights),
            } as CSSProperties : undefined}>
            <div className="mf-section-head mf-section-head-bom">
              <div className="mf-section-title">
                <b>{section.kind === 'bom' ? 'BOM（按具体版本）' : '关联上级物料（反查）'}</b>
                {section.kind === 'bom' && material && activeVersion && (
                  <span className="mf-bom-parent" data-testid="mf-bom-parent">
                    {material.displayNo} · {activeVersion.name} · 版本 {versionLabel(activeVersion)}
                    <Badge tone={statusTone(activeVersion.status)}>
                      {revisionStatusText(activeVersion.status)}
                    </Badge>
                    <Badge tone={activeVersion.maturity ? 'teal' : 'red'}>
                      {revisionMaturityText(activeVersion.maturity)}
                    </Badge>
                  </span>
                )}
                {bomFocus && bomCheck && <span className={`mf-bom-focus-check ${bomCheck.passed ? 'is-ok' : 'is-warn'}`}
                  data-testid="mf-bom-focus-check">
                  {bomCheck.passed
                    ? '校验通过'
                    : `校验摘要：${bomCheck.summary.total} 项未通过${bomCheckRuleText ? ` · ${bomCheckRuleText}` : ''}`}
                </span>}
              </div>
              <div className="mf-section-actions">
                {section.kind === 'parents' && activeVersion && <RevisionImpactButton materialId={materialId} revisionId={activeVersion.revisionId} />}
                {section.kind === 'bom' && activeVersion?.status === 'draft' && bomCheck && !bomCheck.passed
                  && firstBomIssueLineId !== null
                  && <Button size="sm" variant="secondary" data-testid="mf-bom-locate-first"
                    onClick={() => {
                      setBomRootExpanded(true);
                      setBomSelectedPath(`${bomRootPath}/${firstBomIssueLineId}`);
                      document.getElementById(`bom-line-${firstBomIssueLineId}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
                    }}>
                    <Info size={13} />定位第一处问题
                  </Button>}
                {section.kind === 'bom' && activeVersion?.status === 'draft' && isMaintainer
                  && <Button size="sm" variant="secondary" data-testid="mf-bom-joint" onClick={() => setJointOpen(true)}>
                    <GitBranch size={13} />带出 BOM 子件
                  </Button>}
                {/* 负责人 2026-11-24：普通导出入口只保留两种——金蝶 ERP 模板与 BOM 层级表。
                    11 列内部清单不再作为新导出入库，历史文件走右侧「导出记录」按权限重下。 */}
                {section.kind === 'bom' && activeVersion?.status === 'published' && canExport
                  && <Button size="sm" variant="secondary" data-testid="mf-bom-kingdee" onClick={() => setKingdeeOpen(true)}>
                    <Download size={13} />金蝶 ERP 模板
                  </Button>}
                {section.kind === 'bom' && activeVersion?.status === 'published' && canExport
                  && <Button size="sm" variant="secondary" data-testid="mf-bom-hierarchy" onClick={() => setHierarchyOpen(true)}>
                    <Download size={13} />BOM 层级 Excel
                  </Button>}
                {section.kind === 'bom' && activeVersion?.status === 'published' && canExport &&
                  <PurchaseBundleButton materialId={materialId} revisionId={activeVersion.revisionId} />}
                {section.kind === 'bom' && activeVersion?.status === 'published' && canExport && exportCount > 0
                  && <button type="button" className="link-button" data-testid="mf-export-history"
                    onClick={() => setHistoryOpen(true)}>导出记录（{exportCount}）</button>}
                <button type="button" className="link-button" onClick={() => {
                  bomSectionEpoch.current += 1;
                  setSection(null);
                  setBomSelectedPath(null);
                  setBomExpandedPaths(new Set());
                  setBomRootExpanded(true);
                  setBomChildStates({});
                  bomSectionRootRef.current = null;
                }}>收起</button>
              </div>
            </div>
            {section.kind === 'bom' && activeVersion?.status === 'draft' && isMaintainer
              && <div className="mf-bom-tree-toolbar" data-testid="mf-bom-tree-toolbar">
                <Button data-testid="mf-bom-add" onClick={openBomAdd}>
                  <Plus size={14} />新增子件
                </Button>
                <span>新增行写入当前 {versionLabel(activeVersion)}，不改变子件其他父件位置。</span>
              </div>}
            <details key={bomFocus ? 'bom-focus-details' : 'bom-normal-details'}
              className={`mf-bom-check-details ${bomFocus ? 'is-focus' : 'is-normal'}`}
              open={!bomFocus || undefined}
              data-testid="mf-bom-check-details">
              <summary>发布前六项检查与 BOM 差异详情</summary>
            {section.kind === 'bom' && activeVersion?.status === 'draft' && bomCheck && !bomCheck.passed && <div className="mf-bom-alert" data-testid="mf-bom-alert">
              <b>发布前六项检查：{bomCheck.summary.total} 项未通过</b>
              <span>{bomCheckRuleText}。可点区头「定位第一处问题」逐行处理；不自动合并版本、不自动替换子件。</span>
            </div>}
            {section.kind === 'bom' && activeVersion?.status === 'draft' && bomCheck?.passed && <div className="mf-bom-ok" data-testid="mf-bom-check-ok">
              {bomCheck.note}
            </div>}
            {section.kind === 'bom' && bomCarry?.restricted && <div className="mf-carry" data-testid="mf-bom-carry-restricted">
              <div className="mf-carry-head">
                <b>BOM 差异不可见</b>
                <span className="muted">{bomCarry.blockedReason ?? '没有该物料的内容授权'}</span>
              </div>
            </div>}
            {section.kind === 'bom' && bomCarry && !bomCarry.restricted && <div className="mf-carry" data-testid="mf-bom-carry">
              <div className="mf-carry-head">
                <b>BOM 带入与子件版本差异</b>
                <span className="muted">{bomCarry.note}</span>
              </div>
              {bomCarry.rows.filter((row) => row.hasDifference || row.decision === 'unavailable').map((row) => <div className="mf-carry-row" key={`carry-${row.lineId}`}>
                <div className="mf-carry-title">
                  <b>{row.childDisplayNo} · {row.childName}</b>
                  <span className="muted">位号 {row.position ?? '—'} · {row.qty} {row.unit}</span>
                </div>
                <div className="mf-carry-versions">
                  <span>源版本 {row.pinned ? (row.pinned.label ?? `#${row.pinned.revisionId}`) : '—'}</span>
                  <ChevronRight size={12} />
                  <span>最新已发布 {row.candidate ? (row.candidate.label ?? `#${row.candidate.revisionId}`) : '无'}</span>
                  <span className={row.usingHistory ? 'mf-carry-history' : 'mf-carry-current'}>
                    当前 {row.chosen.label ?? `#${row.chosen.revisionId}`}{row.usingHistory ? '（保留历史）' : '（跟随最新）'}
                  </span>
                </div>
                {row.defaultBlockedReason && <div className="mf-carry-reason mf-carry-blocked">默认候选不可用：{row.defaultBlockedReason}（不静默回退；选可用历史版或换料）</div>}
                {row.reason && <div className="mf-carry-reason">原因：{row.reason} · {row.decidedBy ?? '—'} · {row.decidedAt ? formatDate(row.decidedAt) : '—'}</div>}
                {row.choices.filter((choice) => choice.usable && choice.revisionId !== row.chosen.revisionId).length > 0 && <div className="mf-carry-choices">
                  <span className="muted">可选历史版：</span>
                  {row.choices.filter((choice) => choice.usable && choice.revisionId !== row.chosen.revisionId).map((choice) => <button key={choice.revisionId} type="button" className="link-button"
                    onClick={() => {
                      const reason = window.prompt(`改用 ${choice.label ?? `#${choice.revisionId}`} 的原因（只对本次清单有效）`, '');
                      if (reason && reason.trim().length >= 2) void decideBom(row.lineId, 'keep-history', reason.trim(), choice.revisionId);
                    }}>{choice.label ?? `#${choice.revisionId}`}（{choice.spec}）</button>)}
                </div>}
                <div className="mf-carry-actions">
                  {row.hasDifference && !row.defaultBlockedReason && !row.usingHistory && <Button size="sm" variant="secondary" onClick={() => setKeepLine({ lineId: row.lineId, reason: '' })}>保留历史版</Button>}
                  {row.hasDifference && !row.defaultBlockedReason && row.usingHistory && <Button size="sm" variant="secondary" onClick={() => void decideBom(row.lineId, 'use-latest')}>改回跟随最新</Button>}
                </div>
                {keepLine?.lineId === row.lineId && <div className="mf-carry-form">
                  <span>使用历史版的原因（只对本次清单有效）</span>
                  <input value={keepLine.reason} autoFocus placeholder="例如：该版本仍在产线使用，切换需等库存消化"
                    onChange={(event) => setKeepLine({ lineId: row.lineId, reason: event.target.value })} />
                  <Button size="sm" disabled={busy || keepLine.reason.trim().length < 2} onClick={() => void decideBom(row.lineId, 'keep-history', keepLine.reason.trim())}>确认保留</Button>
                  <Button size="sm" variant="secondary" onClick={() => setKeepLine(null)}>取消</Button>
                </div>}
              </div>)}
              {bomCarry.rows.every((row) => !row.hasDifference && row.decision !== 'unavailable') && <div className="mf-empty">没有需要确认的版本替换：所有子件仍是各自最新已发布版。</div>}
            </div>}
            </details>
            {section.kind === 'bom' && (
              <div className="mf-bom-cols mf-bom-cols-head" data-testid="mf-bom-cols" role="row">
                {BOM_COLUMN_LABELS.map((label, index) => <div
                  key={label}
                  className="mf-bom-head-cell"
                  role="columnheader"
                  data-testid={`mf-bom-head-${index}`}>
                  <span>{label}</span>
                  {index < BOM_COLUMN_LABELS.length - 1 && <button
                    type="button"
                    className="mf-bom-column-resizer"
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={`调整「${label}」列宽；可用左右方向键微调`}
                    title="拖动调整列宽"
                    data-testid={`mf-bom-col-resizer-${index}`}
                    onPointerDown={(event) => beginBomColumnResize(event, index)}
                    onPointerMove={moveBomColumnResize}
                    onPointerUp={endBomColumnResize}
                    onPointerCancel={endBomColumnResize}
                    onDoubleClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      persistBomColumnWeights(BOM_COLUMN_DEFAULT_WEIGHTS);
                    }}
                    onKeyDown={(event) => resizeBomColumnWithKeyboard(event, index)}
                  />}
                </div>)}
              </div>
            )}
            {section.kind === 'bom' && renderBomRootRow()}
            {section.kind === 'bom' && bomRootExpanded && <div id="mf-bom-root-children" className="mf-bom-root-children">
              {section.rows.length === 0
                ? <div className="mf-empty">
                  {section.gap ?? '没有可显示的行'}
                  {activeVersion?.status === 'draft' && isMaintainer && (
                    <div className="mf-bom-empty-actions">
                      <button type="button" className="link-button" data-testid="mf-bom-add-first" onClick={openBomAdd}>新增第一个子件</button>
                    </div>
                  )}
                </div>
                : renderBomRows(
                  section.rows as BomRow[],
                  bomRootPath,
                  activeVersion ? [{
                    materialId,
                    revisionId: activeVersion.revisionId,
                    label: `${material?.displayNo ?? materialId} · ${activeVersion.name} · ${versionLabel(activeVersion)}`,
                  }] : [],
                  1,
                  true,
                )}
            </div>}
            {section.kind === 'parents' && section.rows.length === 0 && <div className="mf-empty">
              {section.gap ?? '没有可显示的行'}
            </div>}
            {section.kind === 'parents' && (section.rows as ParentRow[]).map((row) => <button key={`parent-${row.bomLineId}`} type="button"
              className="mf-item mf-item-folder" onClick={() => openMaterialFolder(row.parentMaterialId, row.parentDisplayNo, row.parentRevisionId)}>
              <Layers size={15} />
              <span className="mf-item-name">{row.parentDisplayNo} · {row.parentName}</span>
              <span className="muted">{row.parentRevisionLabel ?? '草稿'} · 位号 {row.position ?? '—'} · {row.qty}</span>
              <span className="mf-open-hint">打开上级<ChevronRight size={12} /></span>
            </button>)}
          </div>}

          {!bomFocus && nodes.map((node) => {
            if (node.kind === 'bom' || node.kind === 'parents') return <button key={node.kind} type="button"
              className="mf-item mf-item-folder" onClick={() => void openSection(node.kind)}>
              <Layers size={15} />
              <span className="mf-item-name">{node.name}</span>
              <span className="muted">{node.available ? `${node.count} 行` : '暂无行'}</span>
              <span className="mf-gap-inline">{node.available ? '点击查看' : node.gap}</span>
            </button>;
            if (node.kind === 'folder' && node.system) {
              // 固定区域（研发资料/采购资料）：单击直接进入，不参与选择集，也不给整理菜单
              return <button data-feedback-object={feedbackObject(materialId,active.revisionId,node.area)} key={`area-${node.area}`} type="button" className="mf-item mf-item-folder"
                onClick={() => { setSelection([]); void openFolder(node); }}>
                <FolderOpen size={15} />
                <span className="mf-item-name">{node.name}</span>
                <span className="muted">{node.locked ? (node.reason ?? '无内容权限') : `${node.fileCount} 个文件${node.folderCount ? ` · ${node.folderCount} 个子目录` : ''}`}</span>
              </button>;
            }
            if (node.kind === 'folder') {
              const entry: Entry = { kind: 'folder', id: node.id, name: node.name };
              const picked = selectedKeys.has(entryKey(entry));
              return <div data-feedback-object={feedbackObject(materialId,active.revisionId,active.area)} key={`f-${node.id}`} role="button" tabIndex={0}
                aria-selected={picked}
                className={`mf-item mf-item-folder ${picked ? 'mf-item-selected' : ''}`}
                onClick={(event) => selectEntry(entry, event.ctrlKey || event.metaKey)}
                onDoubleClick={() => void openFolder(node)}
                onKeyDown={(event) => { if (event.key === 'Enter') void openFolder(node); }}
                onContextMenu={(event) => { if (canMaintain) openEntryMenu(event, entry); }}>
                <FolderOpen size={15} />
                <span className="mf-item-name">{node.name}</span>
                <span className="muted">{node.locked ? (node.reason ?? '无内容权限') : `${node.fileCount} 个文件${node.folderCount ? ` · ${node.folderCount} 个子目录` : ''}`}</span>
                <button type="button" className="link-button" onClick={(event) => { event.stopPropagation(); void openFolder(node); }}>打开</button>
              </div>;
            }
            const entry: Entry = { kind: 'file', id: node.id, name: node.name };
            const picked = selectedKeys.has(entryKey(entry));
            const areaRight = active.area ? rights?.areas[active.area] : null;
            const openPreview = () => {
              if (!areaRight?.preview) return;
              setSelection([entry]);
              setPreview({
                revisionId: active.revisionId,
                file: { id: node.id, name: node.name },
                canDownload: areaRight.download,
              });
            };
            return <div key={`file-${node.id}`} role="button" tabIndex={0}
              aria-selected={picked}
              className={`mf-item ${picked ? 'mf-item-selected' : ''}`}
              data-testid={`mf-file-${node.id}`} data-feedback-object={feedbackObject(materialId,active.revisionId,active.area,node.id)}
              onClick={(event) => selectEntry(entry, event.ctrlKey || event.metaKey)}
              onDoubleClick={(event) => { event.preventDefault(); openPreview(); }}
              onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); openPreview(); } }}
              onContextMenu={(event) => { if (canMaintain) openEntryMenu(event, entry); }}>
              <FileText size={15} />
              <span className="mf-item-name">{node.name}</span>
              <span className="muted">{formatBytes(node.size)} · {node.uploader} · {formatDate(node.uploadedAt)}</span>
              {areaRight?.preview && <button type="button" className="link-button"
                data-testid={`mf-preview-file-${node.id}`}
                title="在只读预览中查看（双击文件也可打开）"
                onClick={(event) => { event.stopPropagation(); openPreview(); }}>
                <Eye size={13} />预览
              </button>}
              {areaRight && !areaRight.download
                ? <span className="mf-gap-inline">{areaRight.reason ?? '无下载授权'}</span>
                : <button type="button" className="link-button" onClick={() => void downloadFile(node)}>
                  <Download size={13} />下载
                </button>}
            </div>;
          })}
          {nodes.length === 0 && !section && <div className="mf-empty">该目录为空；草稿负责人可在此新建子目录或上传文件。</div>}
        </div>}
      </section>

      {!bomFocus && <aside className="mf-pane mf-right wb-home-detail">
        <div className="mf-pane-head"><h2>说明与缺口</h2></div>
        <div className="mf-right-body">
          <RevisionErpIdentityCard materialId={materialId} revisionId={headlineVersion?.revisionId ?? null} />
          <div className="mf-note">
            <b>版本与编号</b>
            <span>草稿没有正式 A 号；发布成功才取得版本标签。同一物料只有一个草稿。</span>
          </div>
          <div className="mf-note">
            <b>BOM / 关联上级</b>
            <span>BOM 以「具体父版本 → 子版本」为两端，可打开子件版本；「关联上级」按同一关系反查。草稿里可由维护人「新增子件」，位号选填、留空可保存与发布；发布审批与 ERP 同步仍按既有流程。</span>
          </div>
          <div className="mf-note">
            <b>资料容量</b>
            <span>单文件 ≤ 300MB；每版研发+采购实际文件递归合计 ≤ 30 个（含子目录）。空目录与无效引用不计。</span>
          </div>
          <div className="mf-note">
            <b>权限</b>
            <span>基础信息与版本状态全员可见；资料维护限草稿负责人；研发岗位可下载他人草稿的研发资料，成功下载留痕（人/时间/文件/版本）；采购资料按原权限；冻结/已发布只读。</span>
          </div>
          <div className="mf-note">
            <b>整理与多选</b>
            <span>单击选中、Ctrl 逐个切换、双击目录打开；右键或 Ctrl+C/X 复制剪切整批项目，Ctrl+V 粘贴到当前目录。整批校验：有一项重名、超限或成环就整批不执行。</span>
          </div>
          {activeVersion && <div className="mf-note">
            <b>当前版本</b>
            <span>{versionLabel(activeVersion)} · {activeVersion.status === 'draft' ? '草稿' : activeVersion.status} · 文件 {activeVersion.fileCount}/{activeVersion.fileLimit}</span>
          </div>}
        </div>
      </aside>}
    </div>

    <Modal
      open={bomRowOpen}
      closeOnMask={false}
      onClose={() => { if (!bomRowSaving) setBomRowOpen(false); }}
      title="整改草稿 BOM 行"
      description="六项检查未通过的行不自动替换/合并：按规则改数量、单位、换版、换料或删除；位号选填。"
      wide
      footer={<>
        <Button size="sm" variant="secondary" data-testid="mf-bom-edit-delete"
          disabled={!bomRowCtx || bomRowSaving}
          onClick={() => {
            if (!bomRowCtx) return;
            void removeBomRow({
              id: bomRowCtx.lineId,
              childDisplayNo: bomRowCtx.childDisplayNo,
              childRevisionId: bomRowCtx.childRevisionId,
              childRevisionLabel: bomRowCtx.childRevisionLabel,
              childStatus: bomRowCtxStatus,
            });
          }}>
          删除该行
        </Button>
        <Button size="sm" variant="secondary" onClick={() => setBomRowOpen(false)}>取消</Button>
        <Button size="sm" loading={bomRowSaving} disabled={bomRowSaveDisabled}
          data-testid="mf-bom-edit-save" onClick={() => void saveBomRow()}>
          <Save size={14} />保存整改
        </Button>
      </>}
    >
      {bomRowLoading && <p className="mf-bom-hint">正在读取该行与可选版本…</p>}
      {bomRowCtx && <div className="mf-bom-form" data-testid="mf-bom-edit-modal">
        {bomRowCtx.ruleIssues.length > 0 && <div className="mf-bom-error" data-testid="mf-bom-edit-issues">
          <b>本行六项检查：</b>
          <ul className="mf-bom-issue-list">
            {bomRowCtx.ruleIssues.map((issue) => <li key={issue.rule}>
              <b>【{issue.ruleLabel}】</b>{issue.reason}
            </li>)}
          </ul>
        </div>}
        <div className="mf-bom-resolved-head">
          <span className="mono">{bomRowCtx.childDisplayNo}</span>
          <b>{bomRowCtx.childName}</b>
          <span className="muted">当前 {bomRowCtxVersionText} · 位号 {bomRowCtx.position ?? '—'} · {bomRowCtx.qty} {bomRowCtx.unit}</span>
          {bomRowCtx.childSpec && <span className="muted">该版规格 {bomRowCtx.childSpec}</span>}
        </div>
        {bomRowCtxStatus === 'frozen' && <div className="mf-bom-alert" data-testid="mf-bom-frozen-reason">
          <b>当前行引用的是在审冻结草稿，不能作为新的 BOM 引用继续提交。</b>
          <span>可以只改本行数量/位号；或显式换成该子件的已发布版本/当前可编辑草稿。若两者都没有，等审批退回或发布后再建引用，系统不会静默换版。</span>
        </div>}
        <div className="mf-bom-grid">
          <Field label="数量" required>
            <Input type="number" min="0.01" step="0.01" value={bomRowQty} data-testid="mf-bom-edit-qty"
              onChange={(event) => setBomRowQty(event.target.value)} />
          </Field>
          <Field label="单位" hint="须与子件基本单位一致">
            <Input value={bomRowUnit} data-testid="mf-bom-edit-unit" placeholder="如 件 / 套"
              onChange={(event) => setBomRowUnit(event.target.value)} />
          </Field>
          <Field label="位号" hint="选填，可留空">
            <Input value={bomRowPosition} data-testid="mf-bom-edit-position" placeholder="留空即不填位号"
              onChange={(event) => setBomRowPosition(event.target.value)} />
          </Field>
        </div>
        <Field label="① 同一子件换版"
          hint={bomRowCtx.materialUsable ? '列已发布版本与当前草稿；在审冻结不可作为新引用；历史已发布版需填原因' : '该子件整颗不可用：换版无用，请换料或删除该行'}>
          <select className="mf-select" value={bomRowRevisionId ?? ''} data-testid="mf-bom-edit-version"
            disabled={!bomRowCtx.materialUsable || Boolean(replacePicked)}
            onChange={(event) => {
              const nextId = Number(event.target.value);
              setBomRowRevisionId(nextId);
              const next = bomRowCtx.versions.find((version) => version.revisionId === nextId);
              if (next) setBomRowUnit(next.unit);
            }}>
            {!bomRowCtx.versions.some((version) => version.revisionId === bomRowCtx.childRevisionId)
              && <option value={bomRowCtx.childRevisionId} disabled>
                {bomRowCtxVersionText}（当前行；在审冻结或不可作为新引用）
              </option>}
            {bomRowCtx.versions.map((version) => <option key={version.revisionId} value={version.revisionId}>
              {version.status === 'draft'
                ? '当前草稿'
                : `${version.label ?? `#${version.revisionId}`}${version.latest ? ' · 最新' : ' · 历史'}`}{`（${version.unit}）`}
            </option>)}
          </select>
        </Field>
        {bomRowNeedsReason && <Field label="使用历史已发布版的原因" required hint="至少 2 个字；随该行留痕">
          <Input value={bomRowReason} data-testid="mf-bom-edit-reason" autoFocus
            placeholder="例如：该版本仍在产线使用，切换需等库存消化"
            onChange={(event) => setBomRowReason(event.target.value)} />
        </Field>}
        <div className="mf-bom-divider">或换料：改成另一颗子件</div>
        {!replacePicked && <>
          <Field label="② 换料" hint="搜索只列你有权引用且存在已发布版或当前草稿的物料；必须再选具体版本">
            <Input value={replaceKeyword} data-testid="mf-bom-replace-keyword"
              placeholder="输入 PLM 号 / 名称 / 规格片段" onChange={(event) => setReplaceKeyword(event.target.value)} />
          </Field>
          {replaceSearching && <p className="mf-bom-hint">正在搜索…</p>}
          {!replaceSearching && replaceKeyword.trim() && replaceOptions.length === 0
            && <div className="mf-empty">没有找到可引用的物料（需要有已发布版本或当前草稿）。</div>}
          {replaceOptions.length > 0 && <div className="mf-bom-options" data-testid="mf-bom-replace-options">
            {replaceOptions.map((option) => <button key={option.materialId} type="button"
              className="mf-bom-option" disabled={option.inBom}
              data-testid={`mf-bom-replace-option-${option.materialId}`}
              onClick={() => {
                setReplacePicked(option);
                setReplaceRevisionId(option.revisions.length === 1 ? option.revisions[0].id : null);
              }}>
              <span className="mono">{option.displayNo}</span>
              <span className="mf-bom-option-name">{option.name}</span>
              <span className="muted">{option.spec ?? '—'} · {revisionMix(option.revisions).label}</span>
              {option.inBom && <span className="mf-bom-used">已在本 BOM</span>}
            </button>)}
          </div>}
        </>}
        {replacePicked && <>
          <div className="mf-bom-picked" data-testid="mf-bom-replace-picked">
            <span>换成：<b className="mono">{replacePicked.displayNo}</b> {replacePicked.name}</span>
            <button type="button" className="link-button"
              onClick={() => { setReplacePicked(null); setReplaceRevisionId(null); }}>取消换料</button>
          </div>
          <Field label="换料后的子件版本" required hint="可选已发布版本或当前草稿；在审冻结不可选；单位跟随该版本">
            <select className="mf-select" value={replaceRevisionId ?? ''} data-testid="mf-bom-replace-version"
              onChange={(event) => setReplaceRevisionId(Number(event.target.value))}>
              <option value="" disabled>请选择版本</option>
              {replacePicked.revisions.map((revision) => <option key={revision.id} value={revision.id}>
                {revision.label ?? `#${revision.id}`} · {revisionMaturityText(revision.maturity)}{`（${revision.unit}）`}
              </option>)}
            </select>
          </Field>
        </>}
        <p className="mf-bom-hint">
          不自动替换：只有点「保存整改」才改，且逐次留痕（谁、何时、旧料号/旧版本 → 新料号/新版本）。
          删除只影响当前草稿；已发布父版本的 BOM 不变。同一子件只允许一个版本（Q1=B）。
        </p>
      </div>}
    </Modal>

    <Modal
      open={bomAddOpen}
      closeOnMask={false}
      onClose={() => { if (!bomSaving) setBomAddOpen(false); }}
      title="新增 BOM 行"
      description="搜索、输入料号、批量粘贴三种方式；候选含该子件的当前草稿与全部已发布版本（草稿需与父件一起走联合申请）；位号选填，留空也能保存与发布。"
      wide
      footer={<>
        <Button size="sm" variant="secondary" onClick={() => { clearDraft(bomAddDraftKey()); setBomAddOpen(false); }}>取消</Button>
        {bomMode === 'search' && <Button size="sm" loading={bomSaving}
          disabled={!bomPicked || !bomRevisionId || !(Number(bomQty) > 0)}
          data-testid="mf-bom-save" onClick={() => void saveBomLine()}>
          <Save size={14} />保存 BOM 行
        </Button>}
        {bomMode === 'code' && <Button size="sm" loading={bomSaving}
          disabled={!bomCodeRow || bomCodeBlocked}
          data-testid="mf-bom-code-save" onClick={() => void saveBomCode()}>
          <Save size={14} />保存 BOM 行
        </Button>}
        {bomMode === 'batch' && <Button size="sm" loading={bomSaving}
          disabled={!bomBatchRows || bomBatchRows.length === 0 || bomBatchBlocked || bomBatchErrors.length > 0}
          data-testid="mf-bom-batch-save" onClick={() => void saveBomBatch()}>
          <Save size={14} />确认加入 {bomBatchRows?.length ?? 0} 行
        </Button>}
      </>}
    >
      <div className="mf-bom-form" data-testid="mf-bom-form">
        <div className="mf-bom-tabs" role="tablist" aria-label="建行方式">
          <button type="button" role="tab" aria-selected={bomMode === 'search'}
            className={`mf-bom-tab ${bomMode === 'search' ? 'active' : ''}`}
            data-testid="mf-bom-mode-search"
            onClick={() => setBomMode('search')}>① 搜索物料</button>
          <button type="button" role="tab" aria-selected={bomMode === 'code'}
            className={`mf-bom-tab ${bomMode === 'code' ? 'active' : ''}`}
            data-testid="mf-bom-mode-code"
            onClick={() => setBomMode('code')}>② 输入料号</button>
          <button type="button" role="tab" aria-selected={bomMode === 'batch'}
            className={`mf-bom-tab ${bomMode === 'batch' ? 'active' : ''}`}
            data-testid="mf-bom-mode-batch"
            onClick={() => setBomMode('batch')}>③ 批量粘贴</button>
        </div>

        {bomMode === 'search' && <>
          <Field label="① 选择子件物料" hint="输入 PLM 号、名称或规格片段；当前草稿会标「草稿」，与父件一起提交时走联合申请">
            <Input value={bomKeyword} autoFocus placeholder="如 Z000002 / 升版样件 / RV-002"
              data-testid="mf-bom-keyword"
              onChange={(event) => {
                setBomKeyword(event.target.value);
                setBomPicked(null); setBomRevisionId(null);
              }} />
          </Field>
          {bomSearching && <p className="mf-bom-hint">正在搜索…</p>}
          {!bomSearching && bomKeyword.trim().length > 0 && bomOptions.length === 0
            && <div className="mf-empty">没有找到可引用的物料（需要有已发布版本或当前草稿）。</div>}
          {bomOptions.length > 0 && !bomPicked && <div className="mf-bom-options" data-testid="mf-bom-options">
            {bomOptions.map((option) => <button key={option.materialId} type="button"
              className="mf-bom-option" disabled={option.inBom}
              data-testid={`mf-bom-option-${option.materialId}`}
              onClick={() => pickBomChild(option)}>
              <span className="mono">{option.displayNo}</span>
              <span className="mf-bom-option-name">{option.name}</span>
              <span className="muted">{option.spec ?? '—'} · {revisionMix(option.revisions).label}</span>
              {option.inBom && <span className="mf-bom-used">已在本 BOM</span>}
            </button>)}
          </div>}
          {bomPicked && <>
            <div className="mf-bom-picked" data-testid="mf-bom-picked">
              <span>已选：<b className="mono">{bomPicked.displayNo}</b> {bomPicked.name}</span>
              <button type="button" className="link-button" onClick={() => { setBomPicked(null); setBomRevisionId(null); }}>重选</button>
            </div>
            <Field label="② 子件版本"
              hint={revisionPickHint(bomPicked.revisions)}>
              <select className="mf-select" value={bomRevisionId ?? ''} data-testid="mf-bom-revision"
                onChange={(event) => {
                  const next = bomPicked.revisions.find((rev) => rev.id === Number(event.target.value));
                  setBomRevisionId(next ? next.id : null);
                  if (next) setBomUnit(next.unit);
                }}>
                {!bomRevisionId
                  && <option value="" disabled>请核实并选择：{revisionMix(bomPicked.revisions).label}</option>}
                {bomPicked.revisions.map((rev) => <option key={rev.id} value={rev.id} disabled={!revisionSelectable(rev)}>
                  {revisionOptionText(rev)} · {revisionMaturityText(rev.maturity)}{`（${rev.unit}）`}
                </option>)}
              </select>
            </Field>
            <div className="mf-bom-grid">
              <Field label="数量" required>
                <Input type="number" min="0.01" step="0.01" value={bomQty} data-testid="mf-bom-qty"
                  onChange={(event) => setBomQty(event.target.value)} />
              </Field>
              <Field label="单位" hint="默认跟随子件版本">
                <Input value={bomUnit} data-testid="mf-bom-unit" onChange={(event) => setBomUnit(event.target.value)} />
              </Field>
              <Field label="位号" hint="选填，可留空">
                <Input value={bomPosition} data-testid="mf-bom-position" placeholder="留空即不填位号"
                  onChange={(event) => setBomPosition(event.target.value)} />
              </Field>
            </div>
          </>}
        </>}

        {bomMode === 'code' && <>
          <Field as="group" label="① 输入 PLM 料号" hint="精确匹配，不做模糊搜索；解析后列出该子件的已发布版本与当前草稿">
            <div className="mf-bom-code-row">
              <Input value={bomCode} autoFocus placeholder="如 Z000002" data-testid="mf-bom-code"
                onChange={(event) => { setBomCode(event.target.value); setBomCodeRow(null); }}
                onKeyDown={(event) => { if (event.key === 'Enter') void resolveBomCode(); }} />
              <Button size="sm" variant="secondary" loading={bomCodeResolving}
                data-testid="mf-bom-code-resolve" onClick={() => void resolveBomCode()}>解析料号</Button>
            </div>
          </Field>
          {bomCodeRow && <div className={`mf-bom-resolved ${bomCodeInvalid ? 'is-error' : bomCodeNeedsChoice ? 'is-warning' : ''}`} data-testid="mf-bom-code-result">
            <div className="mf-bom-resolved-head">
              <b className="mono">{bomCodeRow.displayNo ?? bomCodeRow.code}</b>
              <span>{bomCodeRow.name ?? '—'}</span>
              <span className="muted">{bomCodeRow.spec ?? '—'}</span>
            </div>
            {bomCodeInvalid ? <div className="mf-bom-error">第 1 行：{resolvedRowBlocked(bomCodeRow)}</div> : <>
              <Field label="② 子件版本"
                hint={revisionPickHint(bomCodeRow.revisions)}>
                <select className="mf-select" value={bomCodeRow.revisionId ?? ''} data-testid="mf-bom-code-revision"
                  disabled={bomCodeRow.revisions.length === 1}
                  onChange={(event) => {
                    const next = bomCodeRow.revisions.find((rev) => rev.id === Number(event.target.value));
                    setBomCodeRow((row) => row ? { ...row, revisionId: next ? next.id : null, unit: next ? next.unit : '' } : row);
                  }}>
                  {!bomCodeRow.revisionId
                    && <option value="" disabled>请核实并选择：{revisionMix(bomCodeRow.revisions).label}</option>}
                  {bomCodeRow.revisions.map((rev) => <option key={rev.id} value={rev.id} disabled={!revisionSelectable(rev)}>
                    {revisionOptionText(rev)} · {revisionMaturityText(rev.maturity)}{`（${rev.unit}）`}
                  </option>)}
                </select>
              </Field>
              {bomCodeNeedsChoice && <div className="mf-bom-hint">该子件有 {revisionMix(bomCodeRow.revisions).label}：请核实并选择具体版本后再保存。</div>}
              <div className="mf-bom-grid">
                <Field label="数量" required>
                  <Input type="number" min="0.01" step="0.01" value={bomCodeRow.qty} data-testid="mf-bom-code-qty"
                    onChange={(event) => setBomCodeRow((row) => row ? { ...row, qty: event.target.value } : row)} />
                </Field>
                <Field label="单位" hint="默认跟随子件版本">
                  <Input value={bomCodeRow.unit} data-testid="mf-bom-code-unit"
                    onChange={(event) => setBomCodeRow((row) => row ? { ...row, unit: event.target.value } : row)} />
                </Field>
                <Field label="位号" hint="选填，可留空">
                  <Input value={bomCodeRow.position} data-testid="mf-bom-code-position" placeholder="留空即不填位号"
                    onChange={(event) => setBomCodeRow((row) => row ? { ...row, position: event.target.value } : row)} />
                </Field>
              </div>
            </>}
          </div>}
        </>}

        {bomMode === 'batch' && <>
          <Field label="① 粘贴料号" hint={`${BOM_BATCH_FORMAT}。示例：Z000002,2,10`}>
            <textarea className="mf-bom-textarea" rows={5} value={bomBatchText} data-testid="mf-bom-batch-text"
              placeholder={'Z000002,2,10\nP0000100,1\nP0000100'} 
              onChange={(event) => { setBomBatchText(event.target.value); setBomBatchRows(null); setBomBatchErrors([]); }} />
          </Field>
          <div className="mf-bom-batch-actions">
            <Button size="sm" variant="secondary" loading={bomBatchResolving}
              data-testid="mf-bom-batch-resolve" onClick={() => void resolveBomBatch()}>解析全部</Button>
            <span className="muted">
              {bomBatchPreview.errors.length > 0
                ? `${bomBatchPreview.rows.length} 行可用 / ${bomBatchPreview.errors.length} 行格式不支持；修正后再解析`
                : `共 ${bomBatchPreview.rows.length} 行；服务端整批校验，任一行有错不写入`}
            </span>
          </div>
          {bomBatchErrors.length > 0 && <div className="mf-bom-batch-parse" data-testid="mf-bom-batch-parse-errors">
            <p><b>有 {bomBatchErrors.length} 行格式不支持，未解析、未写入任何一行：</b></p>
            <ul>
              {bomBatchErrors.map((error) => <li key={error.line} data-testid={`mf-bom-batch-parse-error-${error.line}`}>
                第 {error.line} 行（{error.columnCount} 列）：{error.message}
              </li>)}
            </ul>
          </div>}
          {bomBatchRows && <div className="mf-bom-batch-wrap">
            <table className="mf-bom-batch-table" data-testid="mf-bom-batch-table">
              <thead><tr>
                <th>行</th><th>料号</th><th>子件</th><th>版本</th><th>数量</th><th>位号</th><th>状态</th>
              </tr></thead>
              <tbody>
                {bomBatchRows.map((row) => {
                  const blocked = resolvedRowBlocked(row);
                  const needsChoice = row.status === 'ok' && !row.uiStatus && !row.revisionId;
                  return <tr key={row.index} className={blocked ? (needsChoice ? 'is-warning' : 'is-error') : ''} data-testid={`mf-bom-batch-row-${row.index}`}>
                    <td className="mono">{row.line}</td>
                    <td className="mono">{row.code || '—'}</td>
                    <td>{row.displayNo ? <><b className="mono">{row.displayNo}</b> {row.name}</> : '—'}</td>
                    <td>
                      {row.status === 'ok' ? <select className="mf-select mf-bom-batch-version"
                        value={row.revisionId ?? ''} data-testid={`mf-bom-batch-revision-${row.index}`}
                        disabled={row.revisions.length === 1}
                        onChange={(event) => {
                          const next = row.revisions.find((rev) => rev.id === Number(event.target.value));
                          patchBatchRow(row.index, {
                            revisionId: next ? next.id : null, unit: next ? next.unit : '',
                          });
                        }}>
                        {!row.revisionId
                          && <option value="" disabled>请选择版本：{revisionMix(row.revisions).label}</option>}
                        {row.revisions.map((rev) => <option key={rev.id} value={rev.id} disabled={!revisionSelectable(rev)}>
                          {revisionOptionText(rev)} · {revisionMaturityText(rev.maturity)}
                        </option>)}
                      </select> : '—'}
                    </td>
                    <td>{row.status === 'ok' ? <input className="mf-inline-input" type="number" min="0.01" step="0.01"
                      value={row.qty} data-testid={`mf-bom-batch-qty-${row.index}`}
                      onChange={(event) => patchBatchRow(row.index, { qty: event.target.value })} /> : '—'}</td>
                    <td>{row.status === 'ok' ? <input className="mf-inline-input" value={row.position}
                      data-testid={`mf-bom-batch-position-${row.index}`} placeholder="选填"
                      onChange={(event) => patchBatchRow(row.index, { position: event.target.value })} /> : '—'}</td>
                    <td className={blocked ? (needsChoice ? 'mf-bom-warn' : 'mf-bom-error') : 'mf-bom-ok'} data-testid={`mf-bom-batch-status-${row.index}`}>
                      {blocked ?? `可加入 · ${row.revisions.find((rev) => rev.id === row.revisionId)?.label ?? '—'}`}
                    </td>
                  </tr>;
                })}
              </tbody>
            </table>
            {bomBatchBlocked && <p className="mf-bom-hint">有行未通过：请按“行号”修正料号或核实版本；修正后重新解析/确认。服务端只在全部通过时一次写入。</p>}
          </div>}
        </>}

        <p className="mf-bom-hint">
          位号不做必填/唯一校验（Q2=A）；保存后写入本草稿，发布时随 BOM 一起冻结。同一子件只允许一个版本（Q1=B）。
          多版本不默认取最新：需操作者核实具体已发布版或当前草稿；在审冻结件不能作为新引用，系统不会静默换版。
        </p>
      </div>
    </Modal>

    {activeVersion && activeVersion.status === 'published' && canExport && <ExportHistoryDialog
      open={historyOpen}
      onClose={() => setHistoryOpen(false)}
      materialId={materialId}
      revisionId={activeVersion.revisionId}
      parentLabel={`${material?.displayNo ?? ''} ${activeVersion.name} / ${activeVersion.revisionLabel ?? ''}`.trim()}
    />}

    {activeVersion && activeVersion.status === 'published' && canExport && <BomHierarchyDialog
      open={hierarchyOpen}
      onClose={() => setHierarchyOpen(false)}
      materialId={materialId}
      revisionId={activeVersion.revisionId}
      parentLabel={`${material?.displayNo ?? ''} ${activeVersion.name} / ${activeVersion.revisionLabel ?? ''}`.trim()}
    />}

    {activeVersion && activeVersion.status === 'published' && canExport && <KingdeeBomDialog
      open={kingdeeOpen}
      onClose={() => setKingdeeOpen(false)}
      materialId={materialId}
      revisionId={activeVersion.revisionId}
      parentLabel={`${material?.displayNo ?? ''} ${activeVersion.name} / ${activeVersion.revisionLabel ?? ''}`.trim()}
    />}



    {activeVersion && activeVersion.status === 'draft' && isMaintainer && <JointReleaseDialog
      open={jointOpen}
      onClose={() => { setJointOpen(false); void refreshCurrent(); }}
      materialId={materialId}
      revisionId={activeVersion.revisionId}
      entry="物料文件夹 · BOM 区"
      onSubmitted={() => { /* 结果留在弹窗里；关闭时再刷新，避免 activeVersion 变冻结导致弹窗被卸载 */ }}
    />}

    <FilePreviewDialog
      open={preview !== null}
      materialId={materialId}
      revisionId={preview?.revisionId ?? 0}
      file={preview?.file ?? null}
      canDownload={preview?.canDownload ?? false}
      onDownload={(file) => { void downloadFile(file); }}
      onClose={() => {
        const target = preview?.file;
        setPreview(null);
        if (!target) return;
        window.setTimeout(() => {
          const row = document.querySelector<HTMLElement>(`[data-testid="mf-file-${target.id}"]`);
          row?.scrollIntoView({ block: 'nearest' });
          row?.focus();
        }, 0);
      }}
    />

    <MaterialUploadDialog
      open={uploadOpen}
      target={uploadTarget}
      ownerName={material?.maintainer ?? '本人'}
      pending={uploadPending}
      error={uploadError}
      results={uploadResults}
      onClose={() => {
        if (uploadPending) return;
        setUploadOpen(false); setUploadResults(null); setUploadError(null);
      }}
      onSubmit={(items) => void submitUploads(items)}
    />

    {entryMenu && <div className="mf-menu" role="menu" style={{ left: entryMenu.x, top: entryMenu.y }}
      onClick={(event) => event.stopPropagation()}>
      <button type="button" role="menuitem" onClick={() => {
        setClip({ mode: 'copy', items: entryMenu.items });
        setNotice(`已复制 ${entryMenu.items.length} 项（${describeEntries(entryMenu.items)}）：双击进入目标目录后 Ctrl+V 粘贴`);
        setEntryMenu(null);
      }}>复制 {entryMenu.items.length} 项</button>
      <button type="button" role="menuitem" onClick={() => {
        setClip({ mode: 'cut', items: entryMenu.items });
        setNotice(`已剪切 ${entryMenu.items.length} 项（${describeEntries(entryMenu.items)}）：到目标目录后 Ctrl+V 粘贴完成移动`);
        setEntryMenu(null);
      }}>剪切 {entryMenu.items.length} 项</button>
      {clip && <button type="button" role="menuitem" onClick={() => void doPaste()}>粘贴 {clip.items.length} 项到此目录</button>}
      {entryMenu.items.length === 1 && <>
        <button type="button" role="menuitem" onClick={() => {
          const only = entryMenu.items[0];
          setRenaming({ kind: only.kind, id: only.id, name: only.name });
          setRenameValue(only.name);
          setEntryMenu(null);
        }}>重命名…</button>
        <button type="button" role="menuitem" className="danger" onClick={() => {
          const only = entryMenu.items[0];
          void doDelete({ kind: only.kind, id: only.id, name: only.name });
        }}>
          删除…
        </button>
      </>}
      <span className="mf-menu-hint">
        固定区域（研发资料/采购资料）与冻结版本不可整理；多选时只提供复制/剪切。
      </span>
    </div>}
  </div>;
}
