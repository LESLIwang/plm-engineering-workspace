import { limitedWorkspaceRole } from '../../../shared/library-policy';
import { isHomeUploadRole, isReadOnlyFileRole, isResearchFileRole } from '../../../shared/file-role-policy';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import {
  ClipboardPaste,
  ChevronDown,
  PackagePlus,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FolderOpen,
  FolderPlus,
  Info,
  Layers,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Scissors,
  ShieldCheck,
  Trash2,
  Unlink,
  Upload,
  X,
} from 'lucide-react';
import { formatBytes, formatDate } from '../../api';
import { Badge, Button, ConfirmDialog, PageHeader, SearchInput, Select } from '../../components/ui';
import { FileName } from '../../components/FileName';
import FilePreviewDialog from '../materialFolder/FilePreviewDialog';
import { useAction } from '../common';
import { useAuth, useCan } from '../../auth';
import { useTabs } from '../../components/tabs';
import { WorkspaceTree } from './WorkspaceTree';
import { WorkspaceGrantsDialog } from './WorkspaceGrantsDialog';
import { MaterialDetailPanel } from './MaterialDetailPanel';
import { useRefList } from './useRefList';
import { useWorkspaceTree } from './useWorkspaceTree';
import { batchRequest, workspaceApi, type BatchResult, type RefRemovalPreview } from './api';
import { tracePaste } from './paste-debug';
import type { MaterialFolderTarget } from '../materialFolder/MaterialInlineTree';
import MaterialDrawer, { type MaterialDrawerItem } from '../materialLibraryV2/MaterialDrawer';
import { revisionMaturityText, revisionStatusText } from '../revisionPresentation';
import MaterialUploadDialog, { type MaterialUploadItem as MaterialUploadDialogItem, type MaterialUploadResult } from '../materialFolder/MaterialUploadDialog';
import RevisionErpIdentityCard from '../materialFolder/RevisionErpIdentityCard';
import { materialFolderApi } from '../materialFolder/api';
import { classifyError } from './errors';
import { batchRejectionNotice, type BatchRejectionNotice } from './batch-rejection';
import { canDownload, canObsolete, canPublish, copyGate, cutGate, documentVersionGate, pasteGate } from './gates';
import { useWorkspaceSession } from './WorkspaceSession';
import { engineeringRows, type WorkspaceListRow as ListRow } from './treeTable';
import { countLabel, pasteLabel, pruneSelection, rangeKeys, selectionAfterContextMenu, toggleKey } from './selection';
import { useNestedRefs } from './useNestedRefs';
import {
  hasMaterialItems,
  isEditableTarget,
  itemKey,
  newRequestId,
  shortcutOf,
  toBatchItems,
  topLevelFolderIds,
  type ClipboardItem,
} from './clipboard';
import { AddMaterialRefDialog, CreateMaterialDialog, materialEntryReason } from './MaterialDialogs';
import { subscribeReleaseChanged } from '../release/events';
import { materialErpTargetForSelection } from './erpSelection';
import {
  DocumentMetadataDialog,
  NameConflictDialog,
  NewFolderDialog,
  BatchRejectionDialog,
  PasteReceiptDialog,
  RemoveRefDialog,
  RenameDialog,
  UploadDialog,
  type UploadItemInput,
  type UploadItemResult,
} from './WorkspaceDialogs';
import type { DocumentHistory } from './api';
import {
  CAPABILITY_LABELS,
  OBJECT_TYPE_LABELS,
  ROOT_SELECTION,
  SCOPE_TEXT,
  type FolderNode,
  type ObjectType,
  type RefItem,
  type Selection,
  type WorkspaceScope,
} from './types';
import '../../workspaces.css';

 

const TYPE_OPTIONS: Array<{ value: ObjectType | ''; label: string }> = [
  { value: '', label: '全部类型' },
  { value: 'document', label: '文档' },
  { value: 'material', label: '物料' },
  { value: 'bom', label: '清单' },
];

type ObjectTab = { key: string; objectType: ObjectType; objectId: number; name: string; folderId: number | null; refId: number };

type DialogState =
  | { kind: 'newFolder'; material?: MaterialFolderTarget; targetFolderId?: number | null; targetName?: string }
  | { kind: 'rename'; folder: FolderNode }
  | { kind: 'upload'; targetFolderId?: number | null; targetName?: string; versionOf?: RefItem }
  | { kind: 'documentMetadata'; ref: RefItem }
  | { kind: 'nameConflict'; folders: Array<{ folderId: number; name: string }>; targetFolderId: number }
  | { kind: 'deleteFolder'; folder: FolderNode }
  | { kind: 'removeRef'; ref: RefItem; folderId: number; preview: RefRemovalPreview | null }
  | { kind: 'transition'; ref: RefItem; action: 'publish' | 'obsolete' }
  | { kind: 'receipt' }
  | { kind: 'batchRejected' }
  | null;

type MenuItem = { label: string; icon?: ReactNode; disabled?: boolean; reason?: string; run?: () => void };

/**
 * 右键菜单的状态。
 *
 * 必须把"这次右键落在哪、粘贴要去哪"一起存下来：
 * 只存坐标的话，粘贴就只能猜目标（当前目录？上一个右键的目录？），
 * 一旦与选择态不同步就会贴错地方。`pasteFolderId` 在开菜单那一刻定死。
 */
type MenuState = {
  x: number;
  y: number;
  /** 落在哪一类上下文：行、中间空白区、左侧目录树 */
  kind: 'row' | 'blank' | 'tree';
  /** 右键命中的行（kind==='row' 时有值） */
  rowKey?: string;
  /** 粘贴的目的目录；空白区取当前目录，行/左树取命中的目录 */
  pasteFolderId: number | null;
};

/**
 * 引用行的版本文案（08）：物料与文档共用一列，但来源不同——
 * 物料取服务端给的当前版本上下文（草稿没有正式 A 号时明确写「草稿」），文档仍取自身 version。
 * 都没有才显示「—」，不用空白或猜测代替。
 */
/**
 * 物料文件夹的定向地址（补修1）：
 * 右栏点「打开物料文件夹」必须落到**看到的那一版**，所以带上服务端返回的 revision_id；
 * 只知道版号时退回不带版本，由页面按草稿优先选中，绝不拿别的版本顶替。
 */
function materialFolderRoute(ref: RefItem): string {
  const base = `/material/${ref.object_id}`;
  const revisionId = ref.navigation?.revision_id ?? ref.material?.revision_id ?? null;
  return revisionId ? `${base}?revision=${revisionId}` : base;
}

function materialBomRoute(ref: RefItem): string {
  const folderRoute = materialFolderRoute(ref);
  return `${folderRoute}${folderRoute.includes('?') ? '&' : '?'}section=bom`;
}

function versionTextOf(ref: RefItem): string {
  if (ref.object_type === 'material') {
    if (ref.material?.version) return ref.material.version;
    if (ref.material?.status === 'frozen') return '草稿（在审）';
    if (ref.material?.status === 'draft') return '草稿';
    return '—';
  }
  return ref.meta?.version ?? '—';
}

/**
 * 物料行状态统一中文口径（第 10 轮）。
 *
 * 之前外层行直接显示版本状态原值（`draft` / `frozen`），与版本行的「草稿（在审）」并存，
 * 提交后看起来"还是草稿"。这里只做**展示归一**，判定仍用服务端返回的 status。
 */
function materialStatusText(ref: RefItem): string | null {
  if (ref.object_type !== 'material') return ref.status;
  const status = ref.material?.status ?? ref.status;
  if (!status) return null;
  return revisionStatusText(status);
}

function statusTone(status: string | null): 'green' | 'orange' | 'red' | 'gray' {
  if (status === '已发布') return 'green';
  if (status === '草稿') return 'orange';
  if (status === '在审（已冻结）' || status === '冻结（在审）') return 'orange';
  if (status === '已作废' || status === '已废止') return 'red';
  return 'gray';
}

function capabilityLabels(capabilities: readonly string[]): string[] {
  const labels = capabilities.flatMap((code) => CAPABILITY_LABELS[code] ? [CAPABILITY_LABELS[code]] : []);
  return labels.length ? labels : ['无可用操作'];
}

export default function WorkspacePage({ scope, route }: { scope: WorkspaceScope; route?: string }) {
  const text = SCOPE_TEXT[scope];
  const { user: authUser } = useAuth();
  const tree = useWorkspaceTree(scope, text.rootLabel);
  const { open: openTab, activeId: activeTabId } = useTabs();
  const [openFolderId, setOpenFolderId] = useState<number | null>(null);
  const [selected, setSelected] = useState<Selection>(ROOT_SELECTION);
  const [multi, setMulti] = useState<string[]>([]);
  const [anchorKey, setAnchorKey] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<ObjectType | ''>('');
  const [tableExpanded, setTableExpanded] = useState<ReadonlySet<number>>(new Set());
  const [readRevision, setReadRevision] = useState(0);
  const session = useWorkspaceSession();
  const { clipboard, setClipboard } = session;
  const [dialog, setDialog] = useState<DialogState>(null);
  const [uploadResults, setUploadResults] = useState<UploadItemResult[] | null>(null);
  const uploadTickets = useRef<Map<string, string>>(new Map());
  const maintenanceTickets = useRef<Map<string, string>>(new Map());
  const [previewFile, setPreviewFile] = useState<{id:number; name:string} | null>(null);
  const [documentHistory, setDocumentHistory] = useState<DocumentHistory | null>(null);
  const [documentHistoryLoading, setDocumentHistoryLoading] = useState(false);
  const [documentHistoryError, setDocumentHistoryError] = useState<string | null>(null);
  const [grantsFolder, setGrantsFolder] = useState<FolderNode | null>(null);
  /** 左树目录搜索（UX-S2）：结果来自服务端授权过滤，不是"只搜已加载" */
  const rootRef = useRef<HTMLDivElement>(null);
  /** 弹窗真正的操作来源；异步 disabled 后 document.activeElement 可能已经是 BODY。 */
  const dialogOpenerRef = useRef<HTMLElement | null>(null);
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  const pageVisible = () => Boolean(rootRef.current && rootRef.current.offsetParent !== null);
  /** Home 与公共资料库共用的右侧物料抽屉；连点物料只替换这里的内容。 */
  const [drawerMaterial, setDrawerMaterial] = useState<MaterialDrawerItem | null>(null);
  /**
   * 行内树选中的"当前操作目标"（HOME-WRITE 第 2 项）。
   * 顶部上传、新建目录、粘贴都认它；为 null 时回到原来按当前 Home 目录操作。
   */
  const [materialTarget, setMaterialTarget] = useState<MaterialFolderTarget | null>(null);
  useEffect(() => {
    // 页签被隐藏时组件仍挂载；抽屉在 portal 中，必须主动收起，不能压到别的页签上。
    if (!drawerMaterial || pageVisible()) return;
    setDrawerMaterial(null);
    setMaterialTarget(null);
  }, [activeTabId, drawerMaterial]);
  /** 物料上传确认（反馈 3）：打开对话框即绑定目标，取消零写入 */
  const [materialUpload, setMaterialUpload] = useState<{ target: MaterialFolderTarget } | null>(null);
  const [materialUploadResults, setMaterialUploadResults] = useState<MaterialUploadResult[] | null>(null);
  const [materialUploadError, setMaterialUploadError] = useState<string | null>(null);
  const [materialUploadPending, setMaterialUploadPending] = useState(false);
  const [folderQuery, setFolderQuery] = useState('');
  const [folderHits, setFolderHits] = useState<Array<{ folder_id: number; name: string; path: string; ancestors: Array<{ id: number; name: string }> }> | null>(null);
  const [folderSearching, setFolderSearching] = useState(false);
  const [materialDialog, setMaterialDialog] = useState<'create' | 'refs' | null>(null);
  const can = useCan();
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [tabs, setTabs] = useState<ObjectTab[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<BatchResult | null>(null);
  const [batchRejection, setBatchRejection] = useState<BatchRejectionNotice | null>(null);
  /** 回执里的对象名：粘完再回查剪贴板可能已被清空，所以在发起时留存 */
  const [receiptNames, setReceiptNames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const folderTicket = useRef<{ key: string; id: string } | null>(null);
  const uploadTicket = useRef<{ key: string; file: File; id: string } | null>(null);

  function workspaceFocusFallback(): HTMLElement | null {
    const selectedKey = multi.length === 1 ? multi[0] : null;
    const rows = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('tr[data-workspace-row]') ?? []);
    const selectedRow = selectedKey
      ? rows.find((row) => row.getAttribute('data-workspace-row') === selectedKey) ?? null
      : null;
    const main = rootRef.current?.querySelector<HTMLElement>('.wb-home-main') ?? null;
    return selectedRow ?? main;
  }

  function resolveDialogRestoreFocus(): HTMLElement | null {
    const candidates = [dialogOpenerRef.current, lastFocusedRef.current];
    for (const candidate of candidates) {
      if (candidate?.isConnected && !candidate.matches('[disabled]')) return candidate;
    }
    return workspaceFocusFallback();
  }

  function rememberDialogOpener(source?: HTMLElement | null) {
    // 弹窗内的后续提交（例如同名改名后重试）沿用最初来源，不把已卸载的窗内按钮当 opener。
    const active = document.activeElement;
    if (active instanceof HTMLElement && rootRef.current?.querySelector('[role="dialog"]')?.contains(active)) return;
    const candidate = source
      ?? (active instanceof HTMLElement && active !== document.body ? active : null)
      ?? lastFocusedRef.current;
    if (candidate && candidate !== document.body) dialogOpenerRef.current = candidate;
  }
   
  const homeRootId = useMemo(
    () => tree.index.roots.find((node) => node.system_key === 'home_root')?.folder_id ?? null,
    [tree.index],
  );
  const listFolderId = scope === 'home' && openFolderId === null ? homeRootId : openFolderId;
  const refs = useRefList(listFolderId, typeFilter, scope);
  const nested = useNestedRefs(typeFilter, session.revision + readRevision);
  const { pending, run, toast } = useAction();
  /** 第 10 轮：别的页签提交后，本页用最新 handler 重读，不借助事件携带状态 */
  const releaseRefreshRef = useRef<() => void>(() => {});

  /**
   * 深链接：`/home?folder=<id>` 打开指定目录（新物料库的"去 Home/新建物料"用它）。
   *
   * 只设置"当前打开的目录"，**不伪造左树选中态**：目录节点还没懒加载出来时，
   * 强行选中会让右栏报"该目录已不在可见范围内"。展开由下面第二段效果在树加载后补上。
   */
  releaseRefreshRef.current = () => {
    setReadRevision((value) => value + 1);
    void refs.reload();
  };

  useEffect(() => {
    /**
     * 补修1：跨浏览器页签、切回窗口、站内页签切换都要能重读。
     * 有弹窗时不立刻重读：提交回执还开在行内树上，重读会把整行重挂、回执一起消失；
     * 订阅层会等弹窗关闭后再执行（最多 30 秒），仍然不需要手动刷新。
     */
    return subscribeReleaseChanged(() => releaseRefreshRef.current());
  }, []);

  const deepLinkFolder = useMemo(() => {
    const raw = route?.split('?')[1] ?? '';
    const value = Number(new URLSearchParams(raw).get('folder'));
    return Number.isInteger(value) && value > 0 ? value : null;
  }, [route]);
  const deepLinkPending = useRef<number | null>(null);
  const deepLinkApplied = useRef(false);
  /** 已经真正打开过的深链目录；用来区分"还没加载出来"与"用户自己回到了根" */
  const deepLinkOpenedId = useRef<number | null>(null);

  /**
   * 范围守卫（A 裁决 · Home 只呈现本人空间）。
   *
   * 深链/恢复页签里可能带着**另一个范围**的目录 id（典型：在资料库打开过某个公共目录，
   * 恢复成 `/home?folder=<公共目录>`）。只按 id 打开会让 Home 页渲染公共内容，
   * 看起来像"公共根出现在 Home 里"。这里先用一次父级读取让服务端判定范围：
   * - 能读 → 属于当前范围，照常打开；
   * - 读不到 → 不打开，显示说明并给一个"去对应页签"的入口。
   */
  const [deepLinkRejected, setDeepLinkRejected] = useState<{ folderId: number; detail: string } | null>(null);
  useEffect(() => {
    if (deepLinkFolder === null) {
      setDeepLinkRejected(null);
       
       
      deepLinkApplied.current = false;
      return;
    }
    let alive = true;
    workspaceApi.listFolders({ scope, parentId: deepLinkFolder, limit: 1 })
      .then(() => {
        if (!alive) return;
        setDeepLinkRejected(null);
        deepLinkApplied.current = true;
        deepLinkPending.current = deepLinkFolder;
        setOpenFolderId(deepLinkFolder);
        setSelected(ROOT_SELECTION);
        setMulti([]);
        setAnchorKey(null);
        setActiveTab(null);
      })
      .catch((caught: unknown) => {
        if (!alive) return;
        const info = classifyError(caught);
        deepLinkApplied.current = false;
        deepLinkPending.current = null;
        setDeepLinkRejected({ folderId: deepLinkFolder, detail: info.detail || info.title });
        setOpenFolderId(null);
        setSelected(ROOT_SELECTION);
      });
    return () => { alive = false; };
  }, [deepLinkFolder, scope]);

  useEffect(() => {
    if (!tree.rootLoaded || deepLinkPending.current === null) return;
    const target = deepLinkPending.current;
    if (!tree.index.nodes[target]) {
       
      for (const root of tree.index.roots) tree.ensureChildren(root.folder_id);
      return;
    }
    tree.expand(target);
    // 目录已经加载出来：显式再设一次"当前目录"，避免冷启动期间被根目录默认值覆盖
    setOpenFolderId(target);
    deepLinkOpenedId.current = target;
    deepLinkPending.current = null;
    // 依赖里必须带 deepLinkFolder：从别的页签切过来时树可能早就加载完，
    // 只依赖 rootLoaded/index 的话本效果不会再跑，目标目录永远补不进来。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree.rootLoaded, tree.index, deepLinkFolder]);

  /**
   * Home 首屏：自动展开本人 Home 根**这一层**，让「新建物料」直接可见。
   * 只做一次（ref 记住），之后用户自己折叠/展开的状态不被覆盖；也不递归展开子树。
   */
  const homeAutoExpanded = useRef(false);
  useEffect(() => {
    if (scope !== 'home' || !tree.rootLoaded || homeAutoExpanded.current) return;
    // 用系统目录标识找本人 Home 根：根目录被改过名也能正确定位
    const root = tree.index.roots.find((node) => node.system_key === 'home_root')
      ?? tree.index.roots.find((node) => node.name === text.rootLabel);
    if (!root) return;
    homeAutoExpanded.current = true;
    tree.ensureChildren(root.folder_id);
    tree.expand(root.folder_id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, tree.rootLoaded, tree.index]);

  useEffect(() => {
    if (!tree.rootLoaded) return;
    for (const id of tableExpanded) {
      if (!tree.index.nodes[id]) continue;
      tree.ensureChildren(id);
      nested.ensure(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tableExpanded, tree.index, tree.rootLoaded, nested.pages]);

  // A completed write invalidates both mounted tabs, including an inactive source tab.
  useEffect(() => {
    if (session.revision === 0) return;
    tree.refresh(openFolderId);
    void refs.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.revision]);

   
  const cutPrune = session.cutPrune;
  useEffect(() => {
    if (!cutPrune.revision) return;
    const parentOfFolder = (folderId: number) =>
      tree.index.nodes[folderId]?.display_parent_id ?? knownRows.current.get(`folder:${folderId}`)?.parentId ?? null;
    const folderOfRef = (refId: number) => knownRows.current.get(`ref:${refId}`)?.parentId ?? null;
    const next = pruneSelection({
      selected: multi, removedFolderIds: cutPrune.folderIds, removedRefIds: cutPrune.refIds, parentOfFolder, folderOfRef,
    });
    if (next.length === multi.length) return;
    for (const key of multi) if (!next.includes(key)) knownRows.current.delete(key);
    setMulti(next);
    setAnchorKey((anchor) => (anchor && next.includes(anchor) ? anchor : next[next.length - 1] ?? null));
    setSelected((current) => {
      const key = current.kind === 'folder' ? `folder:${current.folderId}` : current.kind === 'ref' ? `ref:${current.refId}` : null;
      if (!key || next.includes(key)) return current;
      return openFolderId === null ? ROOT_SELECTION : { kind: 'folder', folderId: openFolderId };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cutPrune]);

  // 选中目录就取回该层子目录：树与中间列表共用同一份分页结果，不重复请求
  useEffect(() => {
    if (selected.kind !== 'folder') return;
    tree.ensureChildren(selected.folderId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, tree.index]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('resize', close);
    };
  }, [menu]);

  const crumbs = tree.breadcrumb(openFolderId);
  const currentName = crumbs[crumbs.length - 1]?.name ?? text.rootLabel;
   
   
  const writeFolderId = scope === 'home' && openFolderId === null ? homeRootId : openFolderId;

  const folderItems: FolderNode[] = listFolderId === null
    ? tree.index.roots
    : tree.index.children[listFolderId] ?? [];
  const folderTotal = listFolderId === null ? tree.index.rootsTotal : tree.index.childTotals[listFolderId] ?? folderItems.length;

  const rows = useMemo(() => engineeringRows(tree.index, listFolderId, tableExpanded,
    (id) => id === listFolderId ? refs.items : nested.pages[id]?.items ?? []),
  [tree.index, listFolderId, tableExpanded, refs.items, nested.pages]);

  /**
   * 选择集按 key 保存，行数据可能因为折叠/切目录暂时不在 `rows` 里。
   * 用一份"见过的行"缓存兜底，避免选中项被静默从批次里剔除——
   * 完整批次交给服务端判权限，界面不替用户偷偷减项。
   */
  const knownRows = useRef(new Map<string, ListRow>());
  useEffect(() => {
    for (const row of rows) knownRows.current.set(row.key, row);
  }, [rows]);

  const rowByKey = useMemo(() => new Map(rows.map((row) => [row.key, row])), [rows]);
  const selectedRows = multi
    .map((key) => rowByKey.get(key) ?? knownRows.current.get(key))
    .filter((row): row is ListRow => Boolean(row));
  // A folder selected in the left tree is the current directory, not one of its own children.
  if (!selectedRows.length && selected.kind === 'folder' && multi.includes(`folder:${selected.folderId}`)) {
    const folder = tree.index.nodes[selected.folderId];
    if (folder) selectedRows.push({ key: `folder:${folder.folder_id}`, kind: 'folder', folder, parentId: folder.display_parent_id, depth: 0 });
  }
  const selectedFolders = selectedRows.filter((row): row is Extract<ListRow, { kind: 'folder' }> => row.kind === 'folder').map((row) => row.folder);
  const selectedRefs = selectedRows.filter((row): row is Extract<ListRow, { kind: 'ref' }> => row.kind === 'ref').map((row) => row.ref);
  const multiMode = selectedRows.length > 1;

  const currentCaps = openFolderId === null ? [] : tree.index.nodes[openFolderId]?.capabilities ?? [];
  // 目录建料：单位与目录都决定成败，所以"未绑定项目/缺哪项权限"要在按钮上说清，而不是点了才报错
  const currentFolderNode = openFolderId === null ? undefined : tree.index.nodes[openFolderId];
  const materialEntry = materialEntryReason({
    scope,
    folderId: openFolderId,
    projectId: currentFolderNode?.project_id ?? null,
    capabilities: currentCaps,
    canCreateMaterial: can('material.create'),
  });
   
  const selectedFolderOnly = selectedRows.length === 1 && selectedRows[0].kind === 'folder' ? selectedRows[0].folder : null;
  const targetAmbiguous = selectedRows.length > 1;
  const targetFolderId = targetAmbiguous ? null : (selectedFolderOnly ? selectedFolderOnly.folder_id : writeFolderId);
  const targetCaps = selectedFolderOnly
    ? selectedFolderOnly.capabilities
    : (writeFolderId === null ? [] : tree.index.nodes[writeFolderId]?.capabilities ?? []);
  const targetDisplayName = targetFolderId === null
    ? currentName
    : (selectedFolderOnly?.name ?? tree.index.nodes[targetFolderId]?.name ?? `#${targetFolderId}`);
   
  const targetIsHomeRoot = scope === 'home' && targetFolderId !== null && targetFolderId === homeRootId && !selectedFolderOnly;

  /**
   * 选中物料资料区后，新建/上传的目标是**那个目录**，不再是外层 Home 目录。
   * 没有选中目标时保持原有判定。
   */
  const multiBlocksTopAction = targetAmbiguous && !materialTarget;
  const canCreateHere = materialTarget
    ? Boolean(materialTarget.canMaintain)
    : targetAmbiguous ? false
      : targetFolderId === null ? false
        : targetIsHomeRoot ? !isReadOnlyFileRole(authUser?.roleCode, authUser?.homeAudience)
          : targetCaps.includes('folder.create');
   
  const newFolderHint = canCreateHere
    ? undefined
    : targetAmbiguous
      ? '已选多项：新建目录需要唯一目标（只选一个目录或双击进入）；剪切/复制/删除仍可对多选执行'
      : materialTarget
      ? (materialTarget.reason ?? '当前目标不能新建目录')
      : targetFolderId === null
      ? '请先在左侧选择一个目录（公共顶层由项目建立）'
      : scope === 'library'
        ? `目标目录「${targetDisplayName}」没有「新增内容」权限（${targetCaps.length ? '只读' : '无授权'}）：需要在目录上授予「新增内容」，请联系该目录的整理者`
        : '没有新增权限';
  const canUploadOrdinary = !isReadOnlyFileRole(authUser?.roleCode, authUser?.homeAudience) && (can('document.upload')
    || isHomeUploadRole(authUser?.roleCode, authUser?.homeAudience)
    || (scope === 'library' && authUser?.permissions.includes('library.organize')));
  const canUploadHere = materialTarget
    ? Boolean(materialTarget.canMaintain)
    : targetAmbiguous ? false
      : targetFolderId === null ? false
        : targetIsHomeRoot
          ? canUploadOrdinary
          : canUploadOrdinary && targetCaps.includes('folder.create') && targetCaps.includes('object.read');
  const uploadHint = canUploadHere
    ? undefined
    : targetAmbiguous
      ? '已选多项：上传需要唯一目标（只选一个目录或双击进入）；剪切/复制/删除仍可对多选执行'
      : materialTarget
        ? (materialTarget.reason ?? '当前目标不能上传')
        : targetFolderId === null
          ? '请先在左侧选择一个目录'
          : !canUploadOrdinary
            ? '当前账号没有新建普通文档的上传权；已有文件有内容编辑权时仍可在右侧上传下一版'
            : `目标目录「${targetDisplayName}」缺少上传所需权限（新增内容 + 读取对象）`;

  const selectedRefRows = selectedRows.filter((row): row is Extract<ListRow, { kind: 'ref' }> => row.kind === 'ref');
  const canRemoveHere = selectedRefRows.length > 0
    ? selectedRefRows.every((row) => tree.index.nodes[row.parentId]?.capabilities.includes('folder.delete'))
    : openFolderId !== null && currentCaps.includes('folder.delete');

  // 闸门：按钮能不能点 + 为什么不能点，由同一份判定给出
  const copyState = copyGate({
    folderCount: selectedFolders.length, refCount: selectedRefs.length,
    hasUnreadableRef: selectedRefs.some((ref) => !ref.capabilities.includes('object.read')),
    hasInvisibleFolder: selectedFolders.some((folder) => !folder.capabilities.includes('folder.view')),
  });
  const cutState = cutGate({
    folderCount: selectedFolders.length,
    refCount: selectedRefs.length,
    canRemoveHere,
    hasUnmovableFolder: selectedFolders.some((folder) => folder.system_key === 'home_root' || folder.system_key === 'home_inbox' || !folder.capabilities.includes('folder.edit')),
    // 说清是哪一种：系统目录受保护，普通顶层项目目录仍然可以整理
    unmovableReason: selectedFolders.some((folder) => folder.system_key === 'home_root')
      ? '「我的空间」是个人空间的容器，不能剪切；它下面的普通项目目录可以整理'
      : selectedFolders.some((folder) => folder.system_key === 'home_inbox')
        ? '「新建物料」是系统收件目录，不能剪切或移动'
        : selectedFolders.some((folder) => !folder.capabilities.includes('folder.edit'))
          ? '选中的目录里有人没有改名/移动权限'
          : null,
  });
  /**
   * 粘贴目标只有一个来源：**当前打开的目录**（openFolderId）。
   * 目录节点还没加载出来时（异步加载中）一律视为"目标未就绪"，不沿用上一次的目录。
   */
  const pasteTargetNode = targetFolderId === null ? null : (selectedFolderOnly ? null : tree.index.nodes[targetFolderId]);
  const pasteTargetReady = targetFolderId === null ? true : (selectedFolderOnly !== null || Boolean(pasteTargetNode));
  const pasteState = targetAmbiguous
    ? { allowed: false, reason: '已选多项：粘贴需要唯一目标（只选一个目录或双击进入）；剪切/复制/删除仍可对多选执行' }
    : pasteTargetReady
      ? pasteGate({ clipboard, targetFolderId, targetCaps, scope })
      : { allowed: false, reason: '目录还在加载，先等目录打开再粘贴' };

  // D1：右栏目录节点从"已加载节点表"取，左树选中的当前目录也能取到
  const panelFolder = tree.panelFolder(selected);
  const singleRef = selectedRows.length === 1 && selectedRows[0].kind === 'ref' ? selectedRows[0].ref : null;
  const singleMaterialErpTarget = materialErpTargetForSelection(singleRef, selectedRows.length);
  const singleRefFolderId = selectedRows.length === 1 && selectedRows[0].kind === 'ref' ? selectedRows[0].parentId : null;
  const selectedPasteTarget = panelFolder?.folder_id ?? singleRefFolderId ?? writeFolderId;
  const singleDocumentId = singleRef?.object_type === 'document' ? singleRef.object_id : null;
  const singleDocumentVersionState = documentVersionGate({
    capabilities: singleRef?.object_type === 'document' ? singleRef.capabilities : [],
    sourceFolderId: singleRef?.object_type === 'document' ? singleRefFolderId : null,
  });

  useEffect(() => {
    if (singleDocumentId === null) {
      setDocumentHistory(null);
      setDocumentHistoryError(null);
      return;
    }
    let cancelled = false;
    setDocumentHistoryLoading(true);
    setDocumentHistoryError(null);
    workspaceApi.documentHistory(singleDocumentId, scope)
      .then((history) => { if (!cancelled) setDocumentHistory(history); })
      .catch((error) => { if (!cancelled) setDocumentHistoryError(classifyError(error).detail || classifyError(error).title); })
      .finally(() => { if (!cancelled) setDocumentHistoryLoading(false); });
    return () => { cancelled = true; };
  }, [singleDocumentId, scope, session.revision, readRevision]);
  const selectedPasteState = pasteGate({ clipboard, targetFolderId: selectedPasteTarget,
    targetCaps: selectedPasteTarget === null ? [] : tree.index.nodes[selectedPasteTarget]?.capabilities ?? [], scope });
  const tabRef = activeTab ? tabs.find((tab) => tab.key === activeTab) ?? null : null;

  function parentOfFolder(folderId: number): number | null {
    return tree.index.nodes[folderId]?.display_parent_id ?? null;
  }

  async function searchFolders(raw: string) {
    const query = raw.trim();
    if (!query) { setFolderHits(null); return; }
    setFolderSearching(true);
    try {
      const page = await workspaceApi.searchFolders({ scope, q: query, limit: 20 });
      setFolderHits(page.items);
    } catch {
      setFolderHits([]);
      toast('目录搜索失败，请稍后重试', 'error');
    } finally {
      setFolderSearching(false);
    }
  }

  /** 命中的目录可能还没加载出来：按"可见祖先链"逐层拉取并展开，再选中 */
  async function locateFolder(hit: { folder_id: number; ancestors: Array<{ id: number; name: string }> }) {
    for (const ancestor of hit.ancestors) {
      tree.ensureChildren(ancestor.id);
      tree.expand(ancestor.id);
    }
    tree.ensureChildren(hit.folder_id);
    selectFolder(hit.folder_id);
    setFolderHits(null);
    setFolderQuery('');
  }

  function selectFolder(folderId: number | null) {
    // 换了工作区目录就清掉物料目标：目标必须与用户"当前看到的位置"一致
    setMaterialTarget(null);
    setDrawerMaterial(null);
    setOpenFolderId(folderId);
    setSelected(folderId === null ? ROOT_SELECTION : { kind: 'folder', folderId });
    setMulti(folderId === null ? [] : [`folder:${folderId}`]);
    setAnchorKey(folderId === null ? null : `folder:${folderId}`);
    setActiveTab(null);
  }

  function toggleTableFolder(folderId: number) {
    setTableExpanded((current) => {
      const next = new Set(current);
      if (next.has(folderId)) next.delete(folderId); else next.add(folderId);
      return next;
    });
  }

  function selectionOf(row: ListRow): Selection {
    return row.kind === 'folder'
      ? { kind: 'folder', folderId: row.folder.folder_id }
      : { kind: 'ref', refId: row.ref.ref_id, objectType: row.ref.object_type, objectId: row.ref.object_id };
  }

  function clickRow(row: ListRow, event: ReactMouseEvent) {
    knownRows.current.set(row.key, row);
    const additive = event.metaKey || event.ctrlKey;
    if (event.shiftKey && anchorKey) {
      // Shift 的区段按**当前可见顺序**算；锚点或目标已不可见时退化为单选，不制造隐形选择
      const range = rangeKeys(rows.map((item) => item.key), anchorKey, row.key);
      setMulti(range ?? [row.key]);
      if (!range) setAnchorKey(row.key);
    } else if (additive) {
      setMulti((current) => toggleKey(current, row.key));
      setAnchorKey(row.key);
    } else {
      setMulti([row.key]);
      setAnchorKey(row.key);
      /**
       * WS-FILING 第一段：**单击只选中，不进入**。
       *
       * 进入目录只由双击（或左树点选、Enter）触发；单击把这一行设成操作目标，
       * 于是"选中新建物料 → 直接粘贴/上传"不需要先进去再退出。
       * Ctrl/Shift 多选时不改目标；多选后目标不明确，由 targetAmbiguous 统一拦截。
       */
       if (row.kind === 'folder' || (row.kind === 'ref' && row.ref.object_type === 'material')) {
         // 外层物料行是本次单击的新上下文；不能让行内留下的旧目录目标继续占右栏。
         setMaterialTarget(null);
       }
    }
    setActiveTab(null);
    setSelected(selectionOf(row));
    if (row.kind === 'ref' && row.ref.object_type === 'material') {
      // 即使按住 Ctrl/Shift 连选另一颗料，当前目录目标也必须跟随抽屉里的新物料清空。
      setMaterialTarget(null);
      setDrawerMaterial({
        materialId: row.ref.object_id,
        materialLabel: row.ref.name,
        materialNo: row.ref.code ?? undefined,
        rowKey: row.key,
      });
    } else {
      setDrawerMaterial(null);
    }
  }

  /**
   * 右键行：已选中的行**原样保留集合**，只在未选中时收敛为这一行。
   * 粘贴目标在开菜单这一刻就定下来，之后不看选择态，避免"贴到上一次右键的目录"。
   */
  function openRowMenu(row: ListRow, event: ReactMouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    knownRows.current.set(row.key, row);
    const keepSelection = multi.includes(row.key);
    setMulti((current) => selectionAfterContextMenu(current, row.key));
    if (!keepSelection) {
      setAnchorKey(row.key);
      setActiveTab(null);
    }
    setSelected(selectionOf(row));
    setMenu({
      x: event.clientX, y: event.clientY, kind: 'row', rowKey: row.key,
      pasteFolderId: row.kind === 'folder' ? row.folder.folder_id : row.parentId,
    });
  }

  // 切页签/切目录时关掉旧菜单，避免菜单里留着上一个目标目录
  useEffect(() => { setMenu(null); }, [scope, openFolderId]);

  /** 中间空白区右键：粘到当前目录，不沿用上一次右键的目录 */
  function openBlankMenu(event: ReactMouseEvent) {
    event.preventDefault();
    setMenu({ x: event.clientX, y: event.clientY, kind: 'blank', pasteFolderId: targetFolderId });
  }

  /** 左树目录右键：只做目录级动作，不把左树节点塞进多选集 */
  function openTreeFolderMenu(folderId: number, event: ReactMouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    setMenu({ x: event.clientX, y: event.clientY, kind: 'tree', pasteFolderId: folderId });
  }

  function openRow(row: ListRow) {
    if (row.kind === 'folder') {
      selectFolder(row.folder.folder_id);
      tree.expand(row.folder.folder_id);
      return;
    }
    clickRow(row, { metaKey: false, ctrlKey: false, shiftKey: false } as ReactMouseEvent);
     
    if (row.ref.object_type === 'material') return;
    if (row.ref.object_type === 'document' && can('document.view') && row.ref.capabilities.includes('object.read')) {
      setPreviewFile({id:row.ref.object_id, name:row.ref.meta?.file_name ?? row.ref.name});
      return;
    }
    const key = `${row.ref.object_type}:${row.ref.object_id}`;
    setTabs((current) => {
      const next = current.filter((tab) => tab.key !== key);
      next.push({ key, objectType: row.ref.object_type, objectId: row.ref.object_id, name: row.ref.name, folderId: row.parentId, refId: row.ref.ref_id });
      return next;
    });
    setActiveTab(key);
  }

  function activateTab(tab: ObjectTab) {
    setActiveTab(tab.key);
    setOpenFolderId(tab.folderId);
    setSelected({ kind: 'ref', refId: tab.refId, objectType: tab.objectType, objectId: tab.objectId });
    setMulti([`ref:${tab.refId}`]);
    setAnchorKey(`ref:${tab.refId}`);
  }

  function currentClipboardItems(): ClipboardItem[] {
    const folderIds = topLevelFolderIds(selectedFolders.map((folder) => folder.folder_id), parentOfFolder);
    const folders = selectedFolders
      .filter((folder) => folderIds.includes(folder.folder_id))
      .map((folder) => ({ kind: 'folder' as const, folderId: folder.folder_id, name: folder.name }));
    const items = selectedRefs.map((ref) => ({
      kind: 'ref' as const,
      refId: ref.ref_id,
      objectType: ref.object_type,
      objectId: ref.object_id,
      name: ref.name,
    }));
    return [...folders, ...items];
  }

  function doCopy() {
    // 隐藏页签里的同名按钮不得改动剪贴板
    if (!pageVisible()) { toast('当前页签不可见，操作已取消', 'error'); return; }
    const items = currentClipboardItems();
    if (!copyState.allowed) { toast(copyState.reason ?? '当前不能复制', 'error'); return; }
    setClipboard({ mode: 'copy', items, sourceFolderId: openFolderId, sourceScope: scope });
    toast(`已复制 ${items.length} 项，选择目标目录后粘贴`);
    setMenu(null);
  }

  function doCut() {
    if (!pageVisible()) { toast('当前页签不可见，操作已取消', 'error'); return; }
    const items = currentClipboardItems();
    if (!cutState.allowed) { toast(cutState.reason ?? '当前不能剪切', 'error'); return; }
    setClipboard({ mode: 'cut', items, sourceFolderId: openFolderId, sourceScope: scope });
    toast(`已剪切 ${items.length} 项，选择目标目录后粘贴（源文件未移动）`);
    setMenu(null);
  }

  /**
   * 物料剪贴板粘贴（UX-C1）：只新增引用，不建物料、不改号、不移锚点。
   *
   * 与位置批量不同，物料引用走 `/ws/folders/:id/material-refs`（一次一条），
   * 因此结果是**逐项**的：成功/已存在/失败分别报，不做"整批原子"的假象。
   */
  async function pasteMaterialRefs(targetFolderId: number, items: Extract<ClipboardItem, { kind: 'material' }>[], trigger: 'toolbar' | 'shortcut' | 'menu' | 'inspector') {
    const caps = tree.index.nodes[targetFolderId]?.capabilities ?? [];
    // 与服务端 assertRefAllowed 同一口径：新增内容 + 读对象；不是 content.edit 的简单 OR
    if (!caps.includes('folder.create') || !caps.includes('object.read')) {
      toast('目标目录不允许新增引用（需要「新增内容 + 读取对象」权限）', 'error');
      return;
    }
    const targetName = tree.index.nodes[targetFolderId]?.name ?? `#${targetFolderId}`;
    setBusy(true);
    let added = 0; const existed: string[] = []; const failed: string[] = [];
    try {
      for (const item of items) {
        try {
          const result = await workspaceApi.addMaterialRef({ folderId: targetFolderId, objectId: item.materialId });
          if (result.already_exists) existed.push(item.plmNo); else added += 1;
        } catch (error) {
          failed.push(`${item.plmNo}：${classifyError(error).detail || classifyError(error).title}`);
        }
      }
      tree.refresh(targetFolderId);
      void refs.reload();
      tracePaste({
        trigger: 'material-refs', scope, openFolderId, targetFolderId, targetName,
      }, rootRef.current);
      if (failed.length === 0) {
        toast(`已粘贴到「${targetName}」：新增 ${added} 条${existed.length ? `，已存在 ${existed.length} 条` : ''}`);
      } else {
        toast(`粘贴到「${targetName}」：新增 ${added} 条，已存在 ${existed.length} 条，失败 ${failed.length} 条`, 'error');
        setDialogError(failed.join('；'));
      }
    } finally {
      setBusy(false);
      // 复制不是剪切：粘贴成功后**保留**剪贴板，允许继续粘到其它目录。
      // 只有换账号（组件卸载）、用户主动清空或重新复制才会替换它。
    }
  }

  async function doPaste(
    targetFolderId: number | null,
    nameMap?: Record<string, string>,
    trigger: 'toolbar' | 'shortcut' | 'menu' | 'inspector' = 'toolbar',
    triggerElement?: HTMLElement | null,
  ) {
    rememberDialogOpener(triggerElement);
    /**
     * 多页签同时挂载：隐藏页签里的按钮仍可能被脚本/误操作点到。
     * 隐藏页签一律不执行写操作——这比"点错了也照做"安全得多。
     */
    tracePaste({
      trigger, scope, openFolderId,
      targetFolderId,
      targetName: targetFolderId === null ? null : tree.index.nodes[targetFolderId]?.name ?? null,
    }, rootRef.current);
    if (!pageVisible()) {
      toast('当前页签不可见，粘贴已取消', 'error');
      return;
    }
     
    if (clipboard?.mode === 'cut' && targetFolderId !== null && clipboard.sourceScope === scope) {
      const sourceResolved = scope === 'home' && clipboard.sourceFolderId === null ? homeRootId : clipboard.sourceFolderId;
      if (sourceResolved === targetFolderId) {
        toast(`目标目录就是剪切时的源目录（${targetDisplayName}）：不会发生移动。请选择另一个目录再粘贴`, 'error');
        return;
      }
    }
    if (clipboard && hasMaterialItems(clipboard)) {
      // 物料剪贴板只支持"复制引用"；目标目录必须已选中
      if (targetFolderId === null) { toast('请先选择要粘贴到的目录', 'error'); return; }
      const items = clipboard.items.filter((item): item is Extract<ClipboardItem, { kind: 'material' }> => item.kind === 'material');
      await pasteMaterialRefs(targetFolderId, items, trigger);
      return;
    }
    const gate = pasteGate({
      clipboard,
      targetFolderId,
      targetCaps: targetFolderId === null ? [] : tree.index.nodes[targetFolderId]?.capabilities ?? [],
      scope,
    });
    if (!gate.allowed) { toast(gate.reason ?? '当前不能粘贴到该目录', 'error'); return; }
    // 闸门已拦过 null 与空剪贴板；这里只是给类型收窄，不改变行为
    if (targetFolderId === null || !clipboard) return;

    const ticket = session.beginPaste(clipboard, targetFolderId, tree.aclVersion ?? undefined, nameMap);
    if (!ticket) return;

    // 粘贴是写操作：允许它自己管理 loading，不复用对话框的 pending
    setDialogError(null);
    try {
      const result = await batchRequest({
        action: clipboard.mode,
        requestId: ticket.id,
        items: toBatchItems(clipboard.items),
        destinationFolderId: targetFolderId,
        nameMap: ticket.nameMap,
        aclVersion: ticket.aclVersion,
      });
      session.finishPaste(clipboard, result);
      const names: Record<string, string> = {};
      for (const item of clipboard.items) {
        if (item.kind === 'folder') names[`folder:${item.folderId}`] = item.name;
        else if (item.kind === 'ref') names[`ref:${item.refId}`] = item.name;
      }
      setReceiptNames(names);
      setReceipt(result);
      setDialog({ kind: 'receipt' });
    } catch (error) {
      session.finishPaste(clipboard);
      const info = classifyError(error);
      const rejection = batchRejectionNotice(clipboard, error);
      if (rejection) {
        setBatchRejection(rejection);
        setDialog({ kind: 'batchRejected' });
        return;
      }
      if (info.kind === 'conflict' && info.detail.includes('同名目录')) {
        const folders = clipboard.items.filter((item): item is Extract<ClipboardItem, { kind: 'folder' }> => item.kind === 'folder')
          .map((item) => ({ folderId: item.folderId, name: item.name }));
        session.resetTicket(); // 改名重提是新操作，必须换 request_id
        // D3：服务端原文里带 name_map 这类内部参数名，不能直接给用户看
        setDialogError('目标目录下已存在同名目录。请换一个名称后重试，不会自动覆盖或合并。');
        setDialog({ kind: 'nameConflict', folders, targetFolderId });
        return;
      }
      if (dialog?.kind === 'nameConflict') setDialogError(info.detail || info.title);
      toast(info.detail || info.title, 'error');
      if (info.kind === 'forbidden' || info.kind === 'stale') {
        session.resetTicket(); // Explicit denial made no write; retry must use the new ACL epoch.
        // 权限或授权版本变了：重新读取，保留剪贴内容与选择，由用户再点一次
        tree.refresh(openFolderId);
        refs.reload();
      }
    }
  }

  /** 建料/加引用成功：刷新本层并把新引用选中，让人看到"东西确实进来了" */
  function focusMaterialRef(result: { refId: number; materialId: number }) {
    tree.refresh(openFolderId);
    void refs.reload();
    setSelected({ kind: 'ref', refId: result.refId, objectType: 'material', objectId: result.materialId });
    setMulti([`ref:${result.refId}`]);
    setMaterialDialog(null);
  }

  function refreshAll() {
    setReadRevision((value) => value + 1);
    // D2：把"当前打开的目录"并进重载集合，否则刷新后中栏会变成假的空目录
    tree.refresh(openFolderId);
    if (openFolderId !== null) refs.reload();
  }

  function closeDialog() {
    if (dialog?.kind === 'upload') setUploadResults(null);
    setDialog(null);
    setDialogError(null);
    folderTicket.current = null;
    uploadTicket.current = null;
  }

  async function submitNewFolder(name: string) {
    /**
     * 物料资料区里建目录：目标在打开对话框时就定死（dialog.material），
     * 不再读 openFolderId —— 那会把目录建到外层 Home 上。
     */
    if (dialog?.kind === 'newFolder' && dialog.material) {
      const bound = dialog.material;
      setDialogError(null);
      setBusy(true);
      try {
        await materialFolderApi.createFolder(bound.materialId, bound.revisionId, {
          area: bound.area!, parentId: bound.folderId, name,
        });
        closeDialog();
        setReadRevision((value) => value + 1);
        toast(`已在「${bound.pathNames.join(' / ') || '资料区'}」建立目录：${name}`);
      } catch (error) {
        setDialogError(classifyError(error).detail || classifyError(error).title);
      } finally {
        setBusy(false);
      }
      return;
    }
    // 对话框打开时已绑定目标（targetFolderId）；这里只做兜底，不重新读界面状态
    const folderTarget = dialog?.kind === 'newFolder' ? dialog.targetFolderId ?? targetFolderId : targetFolderId;
    const key = JSON.stringify([scope, folderTarget, name]);
    if (!folderTicket.current || folderTicket.current.key !== key) folderTicket.current = { key, id: newRequestId() };
    setDialogError(null);
    setBusy(true);
    try {
      await workspaceApi.createFolder({ scope, name, parentId: folderTarget, requestId: folderTicket.current.id });
      closeDialog();
      session.notifyChanged();
      toast('目录已建立');
    } catch (error) {
      setDialogError(classifyError(error).detail);
    } finally {
      setBusy(false);
    }
  }

  async function submitRename(name: string) {
    if (dialog?.kind !== 'rename') return;
    const target = dialog.folder;
    setDialogError(null);
    setBusy(true);
    try {
      await workspaceApi.renameFolder({ folderId: target.folder_id, name, aclVersion: tree.aclVersion ?? undefined });
      tree.renameLocal(target.folder_id, name);
      closeDialog();
      session.notifyChanged();
      toast('目录已改名');
    } catch (error) {
      setDialogError(classifyError(error).detail);
    } finally {
      setBusy(false);
    }
  }

  async function submitDocumentMetadata(value: { name: string; documentType: string; originalClass?: string }) {
    if (dialog?.kind !== 'documentMetadata') return;
    const source = dialog.ref;
    const revision = source.meta?.metadata_revision;
    if (!revision) {
      setDialogError('文件属性修订信息尚未加载，请刷新后重试');
      return;
    }
    const ticketKey = `metadata:${source.object_id}:${revision}:${value.name}:${value.documentType}:${value.originalClass ?? ''}`;
    if (!maintenanceTickets.current.has(ticketKey)) maintenanceTickets.current.set(ticketKey, newRequestId());
    setDialogError(null);
    setBusy(true);
    try {
      await workspaceApi.updateDocumentMetadata({
        documentId: source.object_id,
        scope,
        name: value.name,
        documentType: value.documentType,
        originalClass: value.originalClass,
        expectedRevision: revision,
        requestId: maintenanceTickets.current.get(ticketKey),
      });
      closeDialog();
      session.notifyChanged();
      setReadRevision((current) => current + 1);
      toast('文件显示名与类型已更新');
    } catch (error) {
      setDialogError(classifyError(error).detail || classifyError(error).title);
      if (classifyError(error).kind === 'stale') session.notifyChanged();
    } finally {
      setBusy(false);
    }
  }

  /**
   * 多文件上传（UX-U1）：逐个走既有单文件接口，最多 2 个并发。
   *
   * 三条纪律：
   *  - 逐项结果：一项失败不会被说成"全部失败"，也不会被"全部成功"掩盖；
   *  - 重试只针对失败项：请求号按"文件键 + 当前名称"稳定，重试沿用同一个，不重复建单；
   *  - 名称默认取各自原名，修改某一个不会把其它文件一起改名。
   */
  async function submitUpload(items: UploadItemInput[]) {
    if (!items.length) return;
    if (dialog?.kind === 'upload' && dialog.versionOf) {
      const item = items[0];
      const source = dialog.versionOf;
      const ticketKey = `version:${source.object_id}:${dialog.targetFolderId ?? 'root'}:${item.key}:${item.name}:${item.version}`;
      if (!maintenanceTickets.current.has(ticketKey)) maintenanceTickets.current.set(ticketKey, newRequestId());
      setDialogError(null);
      setBusy(true);
      try {
        await workspaceApi.uploadNextVersion({
          documentId: source.object_id,
          sourceRefId: source.ref_id,
          scope,
          file: item.file,
          name: item.name,
          documentType: item.documentType,
          version: item.version,
          requestId: maintenanceTickets.current.get(ticketKey),
        });
        setUploadResults([{ key: item.key, name: item.name, ok: true }]);
        session.notifyChanged();
        setReadRevision((value) => value + 1);
        toast(`已为 ${source.code ?? '原文件'} 登记版本 ${item.version}；旧版仍可下载`);
      } catch (error) {
        const info = classifyError(error);
        setUploadResults([{ key: item.key, name: item.name, ok: false, error: info.detail || info.title }]);
        setDialogError(info.detail || info.title);
      } finally {
        setBusy(false);
      }
      return;
    }
    // 对话框打开时已绑定目标；确认时再兜底一次
    const uploadTarget = dialog?.kind === 'upload' ? dialog.targetFolderId ?? targetFolderId : targetFolderId;
    setDialogError(null);
    setBusy(true);
    const previous = uploadResults ?? [];
    const merged = new Map(previous.map((item) => [item.key, item]));
    const runOne = async (item: UploadItemInput): Promise<UploadItemResult> => {
      const ticketKey = `${item.key}|${item.name}|${item.originalClass}|${scope}|${uploadTarget ?? 'root'}`;
      if (!uploadTickets.current.has(ticketKey)) uploadTickets.current.set(ticketKey, newRequestId());
      try {
        await workspaceApi.uploadDocument({
          scope, folderId: uploadTarget, file: item.file, name: item.name,
          documentType: item.documentType, originalClass: item.originalClass, version: item.version,
          documentNo: item.documentNo || undefined, requestId: uploadTickets.current.get(ticketKey)!,
        });
        return { key: item.key, name: item.name, ok: true };
      } catch (error) {
        const info = classifyError(error);
        return { key: item.key, name: item.name, ok: false, error: info.detail || info.title };
      }
    };
    const queue = [...items];
    const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
      while (queue.length) {
        const item = queue.shift()!;
        merged.set(item.key, await runOne(item));
      }
    });
    await Promise.all(workers);
    const results = [...merged.values()];
    setUploadResults(results);
    const failed = results.filter((item) => !item.ok);
    if (failed.length === 0) {
       
      session.notifyChanged();
      toast(`${results.length} 个文件已上传`);
    } else {
      setDialogError(`有 ${failed.length} 个文件未上传成功：只重试这些文件即可，已成功的不会重复上传`);
      toast(`上传完成：成功 ${results.length - failed.length}，失败 ${failed.length}`, 'error');
    }
    setBusy(false);
  }

   
  async function submitMaterialUploadItems(items: MaterialUploadDialogItem[]) {
    const bound = materialUpload?.target;
    if (!bound || !bound.area || items.length === 0) return;
    setMaterialUploadPending(true);
    setMaterialUploadError(null);
    const results: MaterialUploadResult[] = [];
    for (const item of items) {
      try {
        const renamed = item.name === item.file.name
          ? item.file
          : new File([item.file], item.name, { type: item.file.type, lastModified: item.file.lastModified });
        await materialFolderApi.upload(bound.materialId, bound.revisionId, { area: bound.area, folderId: bound.folderId, file: renamed });
        results.push({ key: item.key, name: item.name, ok: true });
      } catch (caught) {
        const info = classifyError(caught);
        results.push({ key: item.key, name: item.name, ok: false, error: info.detail || info.title });
      }
    }
    setMaterialUploadResults(results);
    setMaterialUploadPending(false);
    const failed = results.filter((row) => !row.ok);
    if (failed.length === 0) {
      toast(`${results.length} 个文件已上传到「${bound.pathNames.join(' / ') || '资料区'}」`);
      setReadRevision((value) => value + 1);
    } else {
      setMaterialUploadError(`有 ${failed.length} 个文件未上传：只重试这些文件即可`);
      toast(`上传完成：成功 ${results.length - failed.length}，失败 ${failed.length}`, 'error');
    }
  }

  async function submitDeleteFolder() {
    if (dialog?.kind !== 'deleteFolder') return;
    setDialogError(null);
    setBusy(true);
    try {
      await workspaceApi.deleteFolder(dialog.folder.folder_id);
      tree.dropLocal(dialog.folder.folder_id);
      if (openFolderId === dialog.folder.folder_id) {
        selectFolder(dialog.folder.display_parent_id);
      } else if (selected.kind === 'folder' && selected.folderId === dialog.folder.folder_id) {
        // 左树/右键选中态可能不是当前打开目录；节点已从本地树移除后必须同步清掉，
        // 否则右栏会残留“该目录已不在可见范围内”的伪报错。
        const parentId = dialog.folder.display_parent_id;
        setSelected(parentId === null ? ROOT_SELECTION : { kind: 'folder', folderId: parentId });
        setMulti(parentId === null ? [] : [`folder:${parentId}`]);
        setAnchorKey(parentId === null ? null : `folder:${parentId}`);
      }
      closeDialog();
      session.notifyChanged();
      toast('目录已删除');
    } catch (error) {
      setDialogError(classifyError(error).detail);
    } finally {
      setBusy(false);
    }
  }


  /**
   * 打开"移除位置"前先问服务端：还有几处引用、是不是最后一份、能不能动本体。
   * 弹窗先出现（带"正在核对"），拿到结果再决定按钮与文案——
   * 这样最后一份引用不会因为前端数错而静默删掉文件。
   */
  async function openRemoveRef(ref: RefItem, folderId: number) {
    setDialogError(null);
    setDialog({ kind: 'removeRef', ref, folderId, preview: null });
    try {
      const preview = await workspaceApi.removalPreview({ folderId, refId: ref.ref_id });
      setDialog((current) => (current?.kind === 'removeRef' && current.ref.ref_id === ref.ref_id
        ? { ...current, preview }
        : current));
    } catch (error) {
      setDialogError(classifyError(error).detail);
    }
  }

  async function submitRemoveRef(confirm?: 'recycle' | 'keep-file') {
    if (dialog?.kind !== 'removeRef') return;
    setDialogError(null);
    setBusy(true);
    try {
      const result = await workspaceApi.removeRef({
        folderId: dialog.folderId, refId: dialog.ref.ref_id,
        aclVersion: tree.aclVersion ?? undefined, confirm,
      });
      closeDialog();
      setMulti([]);
      setSelected(openFolderId === null ? ROOT_SELECTION : { kind: 'folder', folderId: openFolderId });
      session.notifyChanged();
      if (result.action === 'position_removed') {
        toast(result.remaining_refs > 0
          ? `已移除该位置；全 PLM 还有 ${result.remaining_refs} 处引用，文件保留`
          : '已移除该位置；文件本体没有被删除');
      } else {
        const recycle = result.recycle;
        if (recycle?.retained_reason) toast('已移除最后一份引用与文档记录；服务器文件按规则保留');
        else if (recycle?.status === 'failed') toast('文档记录已删除，但服务器文件回收失败：可在回收记录里重试', 'error');
        else toast('已移除最后一份引用，服务器文件已回收');
      }
    } catch (error) {
      setDialogError(classifyError(error).detail);
    } finally {
      setBusy(false);
    }
  }

  async function submitTransition() {
    if (dialog?.kind !== 'transition') return;
    setDialogError(null);
    setBusy(true);
    try {
      await workspaceApi.transition(dialog.ref.object_id, dialog.action);
      closeDialog();
      session.notifyChanged();
      toast(dialog.action === 'publish' ? '文件已发布' : '文件已作废');
    } catch (error) {
      setDialogError(classifyError(error).detail);
    } finally {
      setBusy(false);
    }
  }

  function onKeyDown(event: ReactKeyboardEvent) {
    // 容器内只处理 Esc（关菜单/清剪贴板）；快捷键统一在 window 上处理
    if (event.key !== 'Escape') return;
    if (isEditableTarget(event.target)) return;
    setMenu(null);
    if (!dialog) setClipboard(null);
  }

  /**
   * 快捷键必须挂在 window 上：
   * 多页签同时挂载时，焦点经常落在 body（不在任何页签容器内），
   * 挂在容器上的 onKeyDown 收不到这类按键——表现就是"Ctrl+V 没反应"。
   * 用 `pageVisible()` 保证只有活动页签响应。
   */
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (!pageVisible()) return;
      if (isEditableTarget(event.target)) return;
      const shortcut = shortcutOf({ key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey });
      if (!shortcut) return;
      event.preventDefault();
      if (shortcut === 'copy') doCopy();
      else if (shortcut === 'cut') doCut();
      else void doPaste(targetFolderId, undefined, 'shortcut');
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  });

  /** 复制/剪切实际会提交的条目（父子目录已收敛），菜单与工具栏共用这一个数 */
  const batchItems = currentClipboardItems();
  const clipboardCount = clipboard?.items.length ?? 0;

  /**
   * 菜单按**右键上下文**生成：动作作用于当前选择集，粘贴去 `state.pasteFolderId` 那一刻定下的目录。
   * 不再用"当前选中目录"猜粘贴目标，所以不会因为选择态或上一次菜单而贴错。
   */
  function buildMenu(state: MenuState): MenuItem[] {
    const items: MenuItem[] = [];
    const target = state.pasteFolderId;
    const targetName = target === null ? null : tree.index.nodes[target]?.name ?? null;
    const targetCaps = target === null ? [] : tree.index.nodes[target]?.capabilities ?? [];
    const paste = pasteGate({ clipboard, targetFolderId: target, targetCaps, scope });
    const pasteItem: MenuItem = {
      label: pasteLabel(state.kind === 'blank' ? null : targetName, clipboardCount),
      icon: <ClipboardPaste size={13} />,
      disabled: !paste.allowed || session.pasting,
      reason: paste.reason,
      run: () => void doPaste(target, undefined, 'menu'),
    };

    // 空白区只做一件事：粘贴到当前目录。把复制/剪切也塞进来只会让人以为"复制的空白"。
    if (state.kind === 'blank') return [pasteItem];

    // 左树是目录级上下文：只给目录动作，不把中间列表的选择集"藏"进导航树里操作
    if (state.kind === 'tree') {
      items.push(pasteItem);
    } else {
      items.push({ label: countLabel('复制', batchItems.length), icon: <Copy size={13} />, disabled: !copyState.allowed, reason: copyState.reason, run: doCopy });
      items.push({ label: countLabel('剪切', batchItems.length), icon: <Scissors size={13} />, disabled: !cutState.allowed, reason: cutState.reason, run: doCut });
      items.push(pasteItem);
    }

    const row = state.rowKey ? rowByKey.get(state.rowKey) ?? knownRows.current.get(state.rowKey) ?? null : null;
    const rowRef = row?.kind === 'ref' && selectedRows.length === 1 ? row.ref : null;
    const rowFolderId = row?.kind === 'ref' ? row.parentId : null;
    if (rowRef) {
      items.push({
        label: '从本目录移除',
        icon: <Unlink size={13} />,
        disabled: !canRemoveHere,
        reason: canRemoveHere ? undefined : '没有从该目录移除内容的权限',
        run: () => { if (rowFolderId !== null) void openRemoveRef(rowRef, rowFolderId); },
      });
      if (rowRef.object_type === 'document') {
        items.push({
          label: '预览', icon: <Eye size={13}/>,
          disabled: !can('document.view') || !rowRef.capabilities.includes('object.read'),
          run: () => setPreviewFile({id:rowRef.object_id, name:rowRef.meta?.file_name ?? rowRef.name}),
        });
        items.push({
          label: '下载',
          icon: <Download size={13} />,
          disabled: !(canDownload(rowRef.capabilities) && rowRef.meta?.can_download_original === true),
          reason: (canDownload(rowRef.capabilities) && rowRef.meta?.can_download_original === true) ? undefined : '当前岗位无此原件下载权，可查看支持的派生预览',
          run: () => void run(() => workspaceApi.downloadDocument(rowRef.object_id, rowRef.meta?.file_name ?? rowRef.name), '文件已开始下载'),
        });
        items.push({
          label: '编辑文件属性',
          icon: <Pencil size={13} />,
          disabled: !rowRef.capabilities.includes('content.edit'),
          reason: rowRef.capabilities.includes('content.edit') ? undefined : '当前状态或权限不允许编辑文件属性',
          run: () => { setDialogError(null); setDialog({ kind: 'documentMetadata', ref: rowRef }); },
        });
        const versionState = documentVersionGate({ capabilities: rowRef.capabilities, sourceFolderId: rowFolderId });
        items.push({
          label: '上传下一版本',
          icon: <Upload size={13} />,
          disabled: !versionState.allowed,
          reason: versionState.reason,
          run: () => {
            if (rowFolderId === null) return;
            setDialogError(null);
            setUploadResults(null);
            setDialog({ kind: 'upload', targetFolderId: rowFolderId, targetName: tree.index.nodes[rowFolderId]?.name, versionOf: rowRef });
          },
        });
      }
    }

    const menuFolder = target === null ? null : tree.index.nodes[target] ?? null;
    // 目录破坏性动作只在与"这个目录本身"明确对应时出现：
    // 左树右键该目录，或中间列表里单选了这一个目录行。
    // 引用行右键（目标是它的父目录）、以及多选状态，都不混入单目录的重命名/删除。
    const rowFolder = row?.kind === 'folder' ? row.folder : null;
    const folderActions = state.kind === 'tree'
      || (rowFolder !== null && selectedRows.length === 1 && selectedRows[0].key === state.rowKey);
    if (menuFolder && folderActions) {
      items.push({
        label: '重命名目录',
        icon: <Pencil size={13} />,
        disabled: !menuFolder.capabilities.includes('folder.edit'),
        reason: menuFolder.capabilities.includes('folder.edit') ? undefined : '没有修改该目录的权限',
        run: () => { setDialogError(null); setDialog({ kind: 'rename', folder: menuFolder }); },
      });
      items.push({
        label: '删除目录',
        icon: <Trash2 size={13} />,
        disabled: !menuFolder.capabilities.includes('folder.delete') || menuFolder.system_key === 'home_inbox' || menuFolder.system_key === 'home_root',
        reason: menuFolder.system_key === 'home_inbox' ? '「新建物料」是系统收件目录，不能删除'
          : menuFolder.system_key === 'home_root' ? '「我的空间」是个人空间根目录，不能删除'
            : !menuFolder.capabilities.includes('folder.delete') ? '没有删除该目录的权限' : undefined,
        run: () => { setDialogError(null); setDialog({ kind: 'deleteFolder', folder: menuFolder }); },
      });
    }
    return items;
  }

  const menuItems: MenuItem[] = menu ? buildMenu(menu) : [];
  const menuCount = menuItems.length;

   
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [menuBox, setMenuBox] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    if (!menu) { setMenuBox(null); return; }
    const element = menuRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const margin = 8;
    setMenuBox({
      left: Math.max(margin, Math.min(menu.x, window.innerWidth - rect.width - margin)),
      top: Math.max(margin, Math.min(menu.y, window.innerHeight - rect.height - margin)),
    });
  }, [menu, menuCount]);

  // 打开即聚焦第一个可用项，右键菜单因此可以全程键盘操作
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')?.focus();
  }, [menu]);

  function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') { event.stopPropagation(); setMenu(null); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const nodes = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'));
    if (!nodes.length) return;
    const index = nodes.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? nodes.length - 1
        : index < 0 ? 0
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + nodes.length) % nodes.length;
    nodes[next]?.focus();
  }

  const folderHasMore = folderItems.length < folderTotal;
  const folderError = tree.errorOf(openFolderId ?? 'root');
  const listError = refs.error ?? (folderError ? { title: '目录读取失败', detail: folderError, hint: '请重试，读取失败不表示目录为空。' } : null);
  const folderLoading = !tree.rootLoaded || tree.loadingOf(openFolderId ?? 'root');
  const nothingHere = folderItems.length === 0 && refs.items.length === 0 && !refs.loading && !folderLoading && !listError;
  const dialogPending = pending || busy || session.pasting;

  function onRowKeyDown(row: ListRow, event: ReactKeyboardEvent<HTMLTableRowElement>) {
    if (event.target !== event.currentTarget) return;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); event.stopPropagation();
      const elements = Array.from(event.currentTarget.parentElement?.querySelectorAll<HTMLTableRowElement>('tr[data-workspace-row]') ?? []);
      const index = elements.indexOf(event.currentTarget);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? elements.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1);
      elements[Math.max(0, Math.min(next, elements.length - 1))]?.focus();
    } else if (event.key === 'Enter') {
      // Enter 等同双击：目录进入、对象打开；空格只选中（与鼠标单击一致）
      event.preventDefault(); event.stopPropagation();
      openRow(row);
    } else if (event.key === ' ') {
      event.preventDefault(); event.stopPropagation();
      clickRow(row, { metaKey: event.metaKey, ctrlKey: event.ctrlKey, shiftKey: event.shiftKey } as ReactMouseEvent);
    } else if (row.kind === 'folder' && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
      event.preventDefault(); event.stopPropagation();
      if (tableExpanded.has(row.folder.folder_id) !== (event.key === 'ArrowRight')) toggleTableFolder(row.folder.folder_id);
    }
  }

  const afterRows = new Map<string, ReactNode[]>();
  rows.forEach((row, index) => {
    if (row.kind !== 'folder' || !tableExpanded.has(row.folder.folder_id)) return;
    const id = row.folder.folder_id;
    const page = nested.pages[id];
    const folderError = tree.errorOf(id);
    const loading = tree.loadingOf(id) || !page || page.loading;
    const moreFolders = tree.remaining(id);
    const moreRefs = page ? page.total - page.items.length : 0;
    const empty = !loading && !folderError && !page?.error && !tree.index.children[id]?.length && !page?.items.length;
    if (!loading && !folderError && !page?.error && !moreFolders && !moreRefs && !empty) return;
    let end = index;
    while (end + 1 < rows.length && rows[end + 1].depth > row.depth) end += 1;
    const controls = afterRows.get(rows[end].key) ?? [];
    controls.unshift(<tr key={`contents:${id}`} role="row"><td colSpan={6}>
      <div className="wb-engineering-more" style={{ paddingLeft: (row.depth + 1) * 18 }}>
        {loading && <span role="status">正在读取 {row.folder.name}…</span>}
        {empty && <span className="muted">此目录暂无内容</span>}
        {folderError && <button type="button" className="link-button" title={folderError} onClick={() => tree.refreshFolder(id)}>目录读取失败，重试</button>}
        {page?.error && <button type="button" className="link-button" title={page.error} onClick={() => void nested.load(id)}>文件读取失败，重试</button>}
        {moreFolders > 0 && <button type="button" className="link-button" disabled={tree.loadingOf(id)} onClick={() => tree.loadMore(id)} aria-label={`加载更多 ${row.folder.name} 子目录`}>加载更多目录（还有 {moreFolders} 个）</button>}
        {moreRefs > 0 && <button type="button" className="link-button" disabled={page?.loading} onClick={() => void nested.load(id, true)} aria-label={`加载更多 ${row.folder.name} 文件`}>加载更多文件（还有 {moreRefs} 个）</button>}
      </div>
    </td></tr>);
    afterRows.set(rows[end].key, controls);
  });

  return <div ref={rootRef} className="relay-workspace-page" onKeyDown={onKeyDown} onClick={() => setMenu(null)}
    onFocusCapture={(event) => {
      if (event.target instanceof HTMLElement && event.target !== document.body) lastFocusedRef.current = event.target;
    }}
    onContextMenu={(event) => {
      // 输入框里保留浏览器菜单（复制/粘贴文字）；已经选中文本时也保留，方便复制名称
      if (isEditableTarget(event.target)) return;
      if (window.getSelection()?.toString()) return;
      // 行、左树、列表区各自已有更具体的处理并已阻止冒泡；到这里的是工具栏/页头/属性栏
      event.preventDefault();
      setMenu({ x: event.clientX, y: event.clientY, kind: 'blank', pasteFolderId: targetFolderId });
    }}>
    <div className="wb-home">
      <aside className="wb-home-tree" aria-label={scope === 'home' ? '我的目录' : '公共目录'}>
        <div className="wb-pane-head">
          <h2>{scope === 'home' ? '我的目录' : '目录'}</h2>
          <span className="wb-home-count">
            {scope === 'home' && openFolderId === null ? `${folderTotal} 个目录` : `${tree.index.rootsTotal} 个顶层`}
          </span>
        </div>
        <div className="wb-tree-search" onKeyDown={(event) => {
          // 回车与「搜索」按钮同一动作，避免用户以为没反应
          if (event.key === 'Enter' && folderQuery.trim() && !folderSearching) {
            event.preventDefault();
            void searchFolders(folderQuery);
          }
        }}>
          <SearchInput
            value={folderQuery}
            onChange={(value) => { setFolderQuery(value); if (!value.trim()) setFolderHits(null); }}
            placeholder={scope === 'home' ? '搜索我的目录名称' : '搜索目录名称'}
          />
          <Button size="sm" variant="secondary" loading={folderSearching} disabled={!folderQuery.trim()}
            onClick={() => void searchFolders(folderQuery)}>搜索</Button>
        </div>
        {folderHits && <div className="wb-tree-hits">
          <div className="wb-tree-hits-head">
            <span>{folderHits.length ? `命中 ${folderHits.length} 个目录（含未加载的授权目录）` : '没有匹配的目录'}</span>
            <button type="button" className="link-button" onClick={() => { setFolderHits(null); setFolderQuery(''); }}>清除</button>
          </div>
          {folderHits.map((hit) => <button key={hit.folder_id} type="button" className="wb-tree-hit" title={hit.path}
            onClick={() => void locateFolder(hit)}>
            <span className="wb-tree-hit-name">{hit.name}</span>
            <span className="wb-tree-hit-path">{hit.path}</span>
          </button>)}
        </div>}
        <WorkspaceTree
          rows={tree.rows}
          selection={selected}
          rootCount={tree.index.rootsTotal}
          onSelect={selectFolder}
          onToggle={tree.toggle}
          loadingOf={(folderId) => tree.loadingOf(folderId === null ? 'root' : folderId)}
          errorOf={(folderId) => tree.errorOf(folderId === null ? 'root' : folderId)}
          onRetry={(folderId) => { if (folderId === null) tree.refresh(openFolderId); else tree.refreshFolder(folderId); }}
          remaining={tree.remaining}
          onLoadMore={tree.loadMore}
          onContextMenu={openTreeFolderMenu}
        />
      </aside>

      <section className="wb-home-main" tabIndex={-1} aria-label="工作区内容">
    <PageHeader
      eyebrow="工作区"
      title={text.title}
      description={text.description}
      actions={<>
        {scope === 'home' && limitedWorkspaceRole(authUser?.roleCode) && <Button variant="secondary" onClick={() => openTab({kind:'home',title:'Home',route:'/home?view=tasks',closable:false})}>我的待办</Button>}
        <Button variant="secondary" onClick={refreshAll} loading={tree.loadingOf('root')}>
          <RefreshCw size={15} />刷新
        </Button>
        <Button
          variant="secondary"
          disabled={!canCreateHere}
          title={canCreateHere ? undefined : newFolderHint}
          onClick={(event) => {
            rememberDialogOpener(event.currentTarget);
            setDialogError(null);
            // 选中物料资料区时，目录建在那个区/子目录里；否则仍按当前 Home 目录
            setDialog(materialTarget
              ? { kind: 'newFolder', material: materialTarget }
              : { kind: 'newFolder', targetFolderId, targetName: targetDisplayName });
          }}
        ><FolderPlus size={15} />新建目录</Button>
        <Button
          disabled={!canUploadHere}
          title={canUploadHere
            ? (materialTarget
              ? `上传到「${materialTarget.pathNames.join(' / ') || '资料区'}」`
              : `上传到「${targetDisplayName}」`)
            : uploadHint}
          onClick={() => {
            setDialogError(null);
            if (materialTarget) {
              // 打开确认对话框即固定目标；确认前不写任何内容
              setMaterialUploadResults(null);
              setMaterialUploadError(null);
              setMaterialUpload({ target: materialTarget });
            } else {
              // 打开对话框那一刻绑定目标；用户在后台上切目录不会改变这次上传的落点
              setDialog({ kind: 'upload', targetFolderId, targetName: targetDisplayName });
            }
          }}
        ><Upload size={15} />上传</Button>

        {scope === 'library' && <>
          <Button
            variant="secondary"
            disabled={!materialEntry.canCreate}
            title={materialEntry.reason || '在当前目录新建一份物料草稿，建好后可继续编辑、提交'}
            onClick={() => setMaterialDialog('create')}
          ><PackagePlus size={15} />新建物料</Button>
          <Button
            variant="secondary"
            disabled={!materialEntry.canAddRef}
            title={materialEntry.reason || '把已有物料引用到当前目录（共用同一物料，不复制本体）'}
            onClick={() => setMaterialDialog('refs')}
          ><Plus size={15} />添加已有物料</Button>
        </>}
      </>}
    />


        {deepLinkRejected && !limitedWorkspaceRole(authUser?.roleCode) && <div className="wb-scope-notice" role="alert" data-testid="scope-notice">
          <Info size={15} />
          <div>
            <b>这个位置不在当前范围，已停在根目录</b>
            <p>{deepLinkRejected.detail}</p>
          </div>
          <Button size="sm" variant="secondary" onClick={() => {
            if (scope === 'home') {
              openTab({ kind: 'library', title: '资料库', route: `/documents?folder=${deepLinkRejected.folderId}`, closable: true });
            } else {
              openTab({ kind: 'home', title: 'Home', route: `/home?folder=${deepLinkRejected.folderId}`, closable: false });
            }
            setDeepLinkRejected(null);
          }}>{scope === 'home' ? '到资料库打开' : '到 Home 打开'}</Button>
        </div>}

        <nav className="wb-home-crumbs" aria-label="当前位置">
          {crumbs.map((crumb, index) => <span key={`${crumb.id ?? 'root'}-${index}`}>
            {index > 0 && <span aria-hidden> / </span>}
            <button type="button" aria-current={index === crumbs.length - 1 ? 'page' : undefined} onClick={() => selectFolder(crumb.id)}>{crumb.name}</button>
          </span>)}
        </nav>

        {materialTarget && <div className="wb-material-target" data-testid="material-target" role="status">
          <span>
            当前操作目标：<b>{materialTarget.materialLabel}</b>
            <span aria-hidden> / </span>{materialTarget.revisionLabel}
            {materialTarget.pathNames.length > 0 && <><span aria-hidden> / </span>{materialTarget.pathNames.join(' / ')}</>}
          </span>
          <span className="muted">
            {materialTarget.canMaintain ? '顶部上传与新建目录直接落到这里' : (materialTarget.reason ?? '只读目标')}
          </span>
          <button type="button" className="link-button" onClick={() => setMaterialTarget(null)}>退出物料目录</button>
        </div>}

        {tabs.length > 0 && <div className="wb-object-tabs" role="tablist" aria-label="已打开的对象">
          {tabs.map((tab) => <div key={tab.key} className="wb-object-tab" role="tab" aria-selected={activeTab === tab.key}>
            <button type="button" className="wb-object-tab-main" onClick={() => activateTab(tab)} title={`${OBJECT_TYPE_LABELS[tab.objectType]} #${tab.objectId}`}>
              {tab.name}
              <span className="wb-object-tab-pos">位置 #{tab.refId}</span>
            </button>
            <button
              type="button"
              className="wb-object-tab-close"
              aria-label={`关闭 ${tab.name}`}
              onClick={() => {
                setTabs((current) => current.filter((item) => item.key !== tab.key));
                if (activeTab === tab.key) setActiveTab(null);
              }}
            ><X size={11} /></button>
          </div>)}
        </div>}

        <div className="wb-home-toolbar">
          <Select className="filter-select" value={typeFilter} onChange={(event) => setTypeFilter(event.target.value as ObjectType | '')} aria-label="按对象类型筛选">
            {TYPE_OPTIONS.map((option) => <option key={option.value || 'all'} value={option.value}>{option.label}</option>)}
          </Select>
          <Button size="sm" variant="ghost" onClick={doCopy} disabled={!copyState.allowed} title={copyState.reason}><Copy size={13} />{countLabel('复制', batchItems.length)}</Button>
          <Button size="sm" variant="ghost" onClick={doCut} disabled={!cutState.allowed} title={cutState.reason}><Scissors size={13} />{countLabel('剪切', batchItems.length)}</Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={(event) => void doPaste(targetFolderId, undefined, 'toolbar', event.currentTarget)}
            disabled={!pasteState.allowed || session.pasting || Boolean(materialTarget)}
            title={materialTarget
              ? '物料目录内请用行内树的「粘贴」：工作区剪贴板只装工作区对象，不跨层'
              : pasteState.allowed ? `粘贴 ${clipboardCount} 项` : pasteState.reason}
          ><ClipboardPaste size={13} />粘贴{clipboardCount ? `（${clipboardCount}）` : ''}</Button>
          {selectedRows.length > 1 && <span className="wb-selection-count" role="status">
            已选 {selectedRows.length} 项
            <button type="button" className="link-button" onClick={() => selectFolder(openFolderId)}>清除</button>
          </span>}
          <div className="toolbar-spacer" style={{ flex: 1 }} />
          <span className="wb-home-count">{currentName} · 目录 {folderTotal} 个 · 文件 {refs.total} 个</span>
        </div>

        {clipboard && <div className="wb-clip-note" role="status">
          {clipboard.mode === 'copy' ? <Copy size={13} /> : <Scissors size={13} />}
          <span>{clipboard.mode === 'copy' ? '已复制' : '已剪切'} {clipboard.items.length} 项：{clipboard.items.map((item) => item.name).join('、')}</span>
          <button type="button" className="link-button" onClick={() => setClipboard(null)}>清空</button>
          {clipboard.mode === 'cut' && <span className="muted">（剪切只是标记，源文件还没移动；整批失败时源保持原位）</span>}
        </div>}

        {listError
          ? <div className="wb-home-table-wrap" onContextMenu={openBlankMenu}><div className="state-card error-state" role="alert">
            <Info size={20} />
            <h3>{listError.title}</h3>
            <p>{listError.detail || '读取失败'}</p>
            <p className="muted">{listError.hint}</p>
            <Button size="sm" variant="secondary" onClick={() => { refs.reload(); tree.refresh(openFolderId); }}>重新读取</Button>
          </div></div>
          : (refs.loading || folderLoading) && folderItems.length === 0
            ? <div className="wb-home-table-wrap" onContextMenu={openBlankMenu}><div className="state-card"><LoaderCircle className="spin" size={20} /><h3>正在读取目录内容</h3><p>按当前权限取回可见的目录与文件。</p></div></div>
            : nothingHere
              ? <div className="wb-home-table-wrap" onContextMenu={openBlankMenu}><div className="empty-state">
                <FolderOpen size={22} />
                <h3>{openFolderId === null ? '这里还没有可见的目录' : '这个目录是空的'}</h3>
                <p>{openFolderId === null
                  ? (scope === 'home'
                    ? 'Home 的目录由你自己建立；第一次上传文件时会自动有「我的空间」收件目录。'
                    : '公共资料库的目录来自项目：需要先加入项目并取得目录权限，才会在这里出现。')
                  : materialTarget && !materialTarget.canMaintain
                    ? '这个区域是只读的：版本已提交冻结（或你不是草稿负责人），被审批人退回后才能修改。'
                    : '可以上传文件，或把已有文件引用到这个位置。'}</p>
              </div></div>
              : <div className="wb-home-table-wrap" onContextMenu={openBlankMenu}>
                <table className="wb-home-table" role="treegrid" aria-label="工程目录与对象">
                  <thead><tr>
                    <th>名称</th><th>编号 / 版本</th><th>类型</th><th>状态</th><th>大小</th><th>位置</th>
                  </tr></thead>
                  <tbody>
                    {rows.map((row) => {
                      const isCut = clipboard?.mode === 'cut' && clipboard.items.some((item) => itemKey(item) === row.key);
                      if (row.kind === 'folder') {
                        const folder = row.folder;
                        return <Fragment key={row.key}><tr
                          role="row"
                          data-workspace-row={row.key}
                          aria-level={row.depth + 1}
                          aria-expanded={tableExpanded.has(folder.folder_id)}
                          tabIndex={0}
                          onKeyDown={(event) => onRowKeyDown(row, event)}
                          className="wb-home-doc"
                          data-cutting={isCut || undefined}
                          aria-selected={multi.includes(row.key)}
                          onClick={(event) => { event.stopPropagation(); clickRow(row, event); }}
                          onDoubleClick={() => openRow(row)}
                          onContextMenu={(event) => openRowMenu(row, event)}
                        >
                          <td><div className="wb-engineering-name" style={{ display: 'flex', alignItems: 'center', gap: 5, paddingLeft: row.depth * 18 }}>
                            <button type="button" className="wb-tree-toggle wb-tree-table-toggle" aria-label={`${tableExpanded.has(folder.folder_id) ? '收起' : '展开'} ${folder.name}`}
                              onClick={(event) => { event.stopPropagation(); toggleTableFolder(folder.folder_id); }} onDoubleClick={(event) => event.stopPropagation()}>
                              {tableExpanded.has(folder.folder_id) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                            </button>
                            <FolderOpen size={14} aria-hidden style={{ flexShrink: 0 }} />
                            <strong title={folder.name}>{folder.name}</strong>
                          </div></td>
                          <td className="muted">—</td>
                          <td><span className="wb-kind-chip">目录</span></td>
                          <td className="muted">—</td>
                          <td className="muted">—</td>
                          <td className="muted">{row.parentId === null ? '顶层' : tree.index.nodes[row.parentId]?.name ?? '当前目录'}</td>
                        </tr>{afterRows.get(row.key)}</Fragment>;
                      }
                      const ref = row.ref;
                      return <Fragment key={row.key}><tr
                        role="row"
                        data-workspace-row={row.key}
                        aria-level={row.depth + 1}
                        tabIndex={0}
                        onKeyDown={(event) => onRowKeyDown(row, event)}
                        className="wb-home-doc"
                        data-cutting={isCut || undefined}
                        aria-selected={multi.includes(row.key)}
                        data-drawer-active={drawerMaterial?.materialId === ref.object_id || undefined}
                        onClick={(event) => { event.stopPropagation(); clickRow(row, event); }}
                        onDoubleClick={() => openRow(row)}
                        onContextMenu={(event) => openRowMenu(row, event)}
                      >
                        <td><div className="wb-engineering-name" style={{ paddingLeft: row.depth * 18 + 22 }}>
                          {ref.object_type === 'material' && <button type="button" className="wb-tree-toggle wb-tree-table-toggle"
                            aria-label={`${drawerMaterial?.materialId === ref.object_id ? '关闭' : '打开'} ${ref.name} 的物料资料抽屉`}
                            aria-expanded={drawerMaterial?.materialId === ref.object_id}
                            onDoubleClick={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              event.stopPropagation();
                              if (drawerMaterial?.materialId === ref.object_id) {
                                setDrawerMaterial(null);
                                setMaterialTarget(null);
                              } else {
                                setMaterialTarget(null);
                                setDrawerMaterial({
                                  materialId: ref.object_id,
                                  materialLabel: ref.name,
                                  materialNo: ref.code ?? undefined,
                                  rowKey: row.key,
                                });
                              }
                            }}>
                            {drawerMaterial?.materialId === ref.object_id ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          </button>}
                          <strong title={ref.meta?.file_name ?? ref.name}><FileName name={ref.name} /></strong>
                          {ref.navigation_only && <span
                            className="wb-kind-chip"
                            data-kind="navigation"
                            title="你是该物料的当前维护人；此处只提供到本人当前草稿的导航，未授予通用对象读、项目读或内容导出"
                          >当前草稿</span>}
                        </div></td>
                        <td className="mono" title={`${ref.code ?? '—'} / ${versionTextOf(ref)}`}
                          aria-label={`编号 ${ref.code ?? '—'}，版本 ${versionTextOf(ref)}`}>{ref.code ?? '—'}<span className="cell-sub">{versionTextOf(ref)}</span></td>
                        <td><span className="wb-kind-chip" data-kind={ref.object_type}>{OBJECT_TYPE_LABELS[ref.object_type]}</span></td>
                        <td>{materialStatusText(ref) ? <Badge tone={statusTone(materialStatusText(ref))}>{materialStatusText(ref)}</Badge> : <span className="muted">—</span>}</td>
                        <td className="nowrap">{ref.meta ? formatBytes(ref.meta.file_size) : <span className="muted">—</span>}</td>
                        <td className="muted">{tree.index.nodes[row.parentId]?.name ?? '当前目录'}</td>
                      </tr>
                      {afterRows.get(row.key)}</Fragment>;
                    })}
                  </tbody>
                </table>

                {(folderHasMore || refs.hasMore) && <div className="wb-list-more">
                  {folderHasMore && <Button size="sm" variant="ghost" loading={tree.loadingOf(openFolderId ?? 'root')} onClick={() => tree.loadMore(openFolderId)}>
                    加载更多目录（还有 {folderTotal - folderItems.length} 个）
                  </Button>}
                  {refs.hasMore && <Button size="sm" variant="ghost" loading={refs.loadingMore} onClick={refs.loadMore}>
                    加载更多文件（还有 {refs.total - refs.items.length} 个）
                  </Button>}
                </div>}
              </div>}
      </section>

      <aside className="wb-home-detail" aria-label="选中项属性">
        <div className="wb-pane-head"><h2>属性</h2></div>
        <div className="wb-home-detail-body">
          {materialTarget ? <>
            <div className="wb-inspector-title">{materialTarget.materialLabel}</div>
            <div className="wb-inspector-subtitle">
              {materialTarget.revisionLabel}{materialTarget.pathNames.length > 0 ? ` / ${materialTarget.pathNames.join(' / ')}` : ''}
            </div>
            <dl className="wb-detail-list">
              <dt>版本成熟度</dt><dd data-testid="workspace-revision-maturity">
                <Badge tone={materialTarget.maturity ? 'teal' : 'red'}>{revisionMaturityText(materialTarget.maturity)}</Badge>
              </dd>
              <dt>版本状态</dt><dd>
                <Badge tone={statusTone(materialTarget.revisionStatus ? revisionStatusText(materialTarget.revisionStatus) : null)}>
                  {materialTarget.revisionStatus ? revisionStatusText(materialTarget.revisionStatus) : '—'}
                </Badge>
              </dd>
              <dt>资料区</dt><dd>{materialTarget.area === 'rd' ? '研发资料' : materialTarget.area === 'purchase' ? '采购资料' : '未选择（版本根）'}</dd>
              <dt>目录</dt><dd>{materialTarget.folderId === null ? '区域根' : `#${materialTarget.folderId}`}</dd>
              <dt>可维护</dt><dd>{materialTarget.canMaintain ? '是（草稿负责人）' : '否'}</dd>
            </dl>
            {materialTarget.reason
              ? <div className="notice"><Info size={14} /><span>{materialTarget.reason}</span></div>
              : <div className="notice"><Info size={14} /><span>顶部「上传」「新建目录」直接落在该目录；外层 Home 不会新增文件。</span></div>}
            <div className="wb-inspector-actions">
              <Button size="sm" variant="secondary" onClick={() => openTab({ kind: 'page', title: '物料文件夹', route: `/material/${materialTarget.materialId}?revision=${materialTarget.revisionId}`, closable: true })}>
                打开物料文件夹页
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setMaterialTarget(null)}>退出物料目录</Button>
            </div>
          </> : null}
          {!materialTarget && multiMode ? <>
            <div className="wb-inspector-title">已选 {selectedRows.length} 项</div>
            <div className="wb-inspector-subtitle">目录 {selectedFolders.length} 个 · 文件 {selectedRefs.length} 个</div>
            <div className="notice" style={{ marginTop: 14 }}><Info size={14} /><span>
              批量操作以已选项目为准；父子同时选中时会只处理父目录，子项不重复处理。
            </span></div>
            <div className="wb-inspector-actions" style={{ marginTop: 12 }}>
              <Button size="sm" variant="secondary" onClick={doCopy} disabled={!copyState.allowed} title={copyState.reason}><Copy size={13} />复制</Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={!cutState.allowed}
                title={cutState.allowed ? undefined : cutState.reason}
                onClick={doCut}
              ><Scissors size={13} />剪切</Button>
            </div>
          </> : null}

          {!materialTarget && !multiMode && selected.kind === 'root' && <>
            <div className="wb-inspector-title">{text.rootLabel}</div>
            <div className="wb-inspector-subtitle">顶层目录</div>
            <dl className="wb-detail-list">
              <dt>可见顶层目录</dt><dd>{tree.index.rootsTotal} 个</dd>
              <dt>当前文件</dt><dd>{refs.total} 个</dd>
            </dl>
            <div className="notice"><Info size={14} /><span>选中左侧或中间的具体目录/文件后，这里显示它的属性。</span></div>
          </>}

          {!materialTarget && !multiMode && panelFolder && <>
            <div className="wb-inspector-title">{panelFolder.name}</div>
            <div className="wb-inspector-subtitle">{tree.breadcrumb(panelFolder.folder_id).map((part) => part.name).join(' / ')}</div>
            <dl className="wb-detail-list">
              <dt>类型</dt><dd>目录</dd>
              <dt>上级</dt><dd>{panelFolder.display_parent_id === null
                ? '顶层目录'
                : tree.index.nodes[panelFolder.display_parent_id]?.name ?? '—'}</dd>
              <dt>子目录</dt><dd>{tree.index.childTotals[panelFolder.folder_id] ?? (panelFolder.has_children ? '未加载' : 0)} 个</dd>
              <dt>你的权限</dt><dd className="wb-chips">{capabilityLabels(panelFolder.capabilities).map((label) => <span key={label} className="wb-chip">{label}</span>)}</dd>
            </dl>
            <div className="wb-inspector-actions">
              <Button size="sm" variant="secondary" onClick={doCopy} disabled={!copyState.allowed} title={copyState.reason}><Copy size={13} />复制</Button>
              <Button size="sm" variant="secondary" onClick={doCut} disabled={!cutState.allowed} title={cutState.reason}><Scissors size={13} />剪切</Button>
              <Button size="sm" variant="secondary" disabled={!selectedPasteState.allowed || session.pasting} title={selectedPasteState.reason}
                onClick={(event) => void doPaste(panelFolder.folder_id, undefined, 'inspector', event.currentTarget)}><ClipboardPaste size={13} />粘贴到此目录</Button>
              <Button size="sm" variant="secondary" disabled={!panelFolder.capabilities.includes('folder.create')} title={panelFolder.capabilities.includes('folder.create') ? undefined : '没有在此目录新增内容的权限'}
                onClick={(event) => {
                  rememberDialogOpener(event.currentTarget);
                  selectFolder(panelFolder.folder_id);
                  setDialogError(null);
                  setDialog({ kind: 'newFolder' });
                }}><FolderPlus size={13} />新建子目录</Button>
              <Button size="sm" variant="ghost" disabled={!panelFolder.capabilities.includes('folder.edit')} title={panelFolder.capabilities.includes('folder.edit') ? undefined : '没有修改此目录的权限'} onClick={() => { setDialogError(null); setDialog({ kind: 'rename', folder: panelFolder }); }}>
                <Pencil size={13} />重命名
              </Button>
              <Button size="sm" variant="ghost" disabled={!panelFolder.capabilities.includes('folder.delete') || panelFolder.system_key !== undefined && panelFolder.system_key !== null}
                title={panelFolder.system_key === 'home_inbox' ? '「新建物料」是系统收件目录，不能删除'
                  : panelFolder.system_key === 'home_root' ? '「我的空间」是个人空间根目录，不能删除'
                    : !panelFolder.capabilities.includes('folder.delete') ? '没有删除此目录的权限' : '仅删除空目录'}
                onClick={() => { setDialogError(null); setDialog({ kind: 'deleteFolder', folder: panelFolder }); }}><Trash2 size={13} />删除目录</Button>
            </div>
            <div className="wb-inspector-actions" style={{ marginTop: 8 }}>
              <Button
                size="sm"
                variant="secondary"
                disabled={!panelFolder.capabilities.includes('folder.grant') || panelFolder.project_id === null}
                title={panelFolder.capabilities.includes('folder.grant')
                  ? (panelFolder.project_id === null ? '该目录还没有绑定项目，无法按项目授权' : '管理这个目录的直接授权')
                  : '没有管理该目录授权的权限'}
                onClick={() => { setGrantsFolder(panelFolder); }}
              ><ShieldCheck size={13} />目录授权</Button>
            </div>
            <p className="muted" style={{ marginTop: 8 }}>
              {scope === 'home'
                ? 'Home 是个人空间，不按项目授权：这里的目录与文件只对你自己可见。'
                : panelFolder.project_id === null
                  ? '该目录还没有绑定项目。授权按项目生效，未绑定前不提供授权入口。'
                  : '目录授权按项目成员生效；项目成员管理：待建设。'}
            </p>
            <details style={{ marginTop: 12 }}><summary>详细信息</summary><dl className="wb-detail-list"><dt>目录编号</dt><dd>{panelFolder.folder_id}</dd>{panelFolder.project_id !== null && <><dt>所属项目</dt><dd>#{panelFolder.project_id}</dd></>}</dl></details>
          </>}

          {!materialTarget && !multiMode && singleRef && <>
            <div className="wb-inspector-title">{singleRef.name}</div>
            <div className="wb-inspector-subtitle">{singleRef.meta?.file_name ?? OBJECT_TYPE_LABELS[singleRef.object_type]}</div>
            <div className="wb-inspector-badges">
              {singleRef.status && <Badge tone={statusTone(singleRef.status)}>{singleRef.status}</Badge>}
              <Badge tone="gray">{OBJECT_TYPE_LABELS[singleRef.object_type]}</Badge>
              {singleRef.meta?.version && <Badge tone="gray">{singleRef.meta.version}</Badge>}
            </div>
            {singleMaterialErpTarget && <div className="wb-material-erp-card">
              <RevisionErpIdentityCard
                materialId={singleMaterialErpTarget.materialId}
                revisionId={singleMaterialErpTarget.revisionId}
              />
            </div>}
            {singleRef.object_type === 'material' && singleRef.identity === 'stable_v1'
              // 新模型物料：Home 只做维护与整理，不在这里给旧编辑/发布动作；
              // 点开走新物料库详情（旧入口的守卫也会拒绝，但界面不该先把人带错路）。
              ? <>
                <dl className="wb-detail-list">
                  <dt>物料名称</dt><dd>{singleRef.name}</dd>
                  <dt>永久 PLM 号</dt><dd className="mono">{singleRef.code ?? '—'}</dd>
                  <dt>当前版本</dt><dd>
                    <Badge tone={singleRef.material?.status === 'published' ? 'green' : singleRef.material?.status === 'frozen' ? 'blue' : 'orange'}>
                      {versionTextOf(singleRef)}
                    </Badge>
                    {singleRef.material?.maturity ? <span className="muted"> · 成熟度 {singleRef.material.maturity}</span> : null}
                  </dd>
                  <dt>所在目录</dt><dd>{singleRefFolderId === null ? '—' : tree.index.nodes[singleRefFolderId]?.name ?? '当前目录'}</dd>
                  <dt>你的权限</dt><dd className="wb-chips">{capabilityLabels(singleRef.capabilities).map((label) => <span key={label} className="wb-chip">{label}</span>)}</dd>
                </dl>
                <p className="muted" style={{ marginTop: 8 }}>
                  版本行直接给「升版 / 打开草稿」；展开草稿后，BOM 行给「新增子件 / 编辑 BOM」。
                  提交成功后这一行、版本行与本栏一起更新为「在审（已冻结）」，不需要刷新整页。
                </p>
                <div className="wb-inspector-actions">
                  <Button size="sm" onClick={() => openTab({
                    kind: 'page',
                    title: `${singleRef.code ?? ''} ${singleRef.name}`.trim() || '物料文件夹',
                    route: materialFolderRoute(singleRef),
                    closable: true,
                  })}><ExternalLink size={13} />打开物料文件夹</Button>
                  {singleRef.material?.revision_id && <Button size="sm" variant="secondary" onClick={() => openTab({
                    kind: 'page',
                    title: `${singleRef.code ?? ''} BOM`.trim() || 'BOM',
                    route: materialBomRoute(singleRef),
                    closable: true,
                  })}><Layers size={13} />{singleRef.material.status === 'draft' ? '编辑当前草稿 BOM' : singleRef.material.status === 'frozen' ? '查看在审 BOM' : '查看 BOM'}</Button>}
                  <Button size="sm" variant="secondary" onClick={doCopy} disabled={!copyState.allowed} title={copyState.reason}><Copy size={13} />复制</Button>
                  <Button size="sm" variant="secondary" onClick={doCut} disabled={!cutState.allowed} title={cutState.reason}><Scissors size={13} />剪切</Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!canRemoveHere}
                    title={canRemoveHere ? '只移除这个位置' : '没有从该目录移除内容的权限'}
                    onClick={() => { if (singleRefFolderId !== null) void openRemoveRef(singleRef, singleRefFolderId); }}
                  ><Unlink size={13} />移除位置</Button>
                </div>
              </>
              : singleRef.object_type === 'material'
              // 旧（legacy）物料：维持原行为（详情 + 四动作 + 位置动作）
              ? <MaterialDetailPanel
                refItem={singleRef}
                notify={toast}
                onChanged={() => { tree.refresh(openFolderId); void refs.reload(); }}
                extraActions={<>
                  <Button size="sm" variant="secondary" onClick={doCopy} disabled={!copyState.allowed} title={copyState.reason}><Copy size={13} />复制</Button>
                  <Button size="sm" variant="secondary" onClick={doCut} disabled={!cutState.allowed} title={cutState.reason}><Scissors size={13} />剪切</Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!canRemoveHere}
                    title={canRemoveHere ? '只移除这个位置' : '没有从该目录移除内容的权限'}
                    onClick={() => { if (singleRefFolderId !== null) void openRemoveRef(singleRef, singleRefFolderId); }}
                  ><Unlink size={13} />移除位置</Button>
                </>}
              />
              : <>
            <dl className="wb-detail-list">
              <dt>编号</dt><dd className="mono">{singleRef.code ?? '—'}</dd>
              <dt>文件类型</dt><dd>{singleRef.meta?.family_id ? `普通文档 · 第 ${singleRef.meta.revision_no ?? 1} 版` : '普通文档'}</dd>
              {singleRef.meta && <>
                <dt>文件大小</dt><dd>{formatBytes(singleRef.meta.file_size)}</dd>
                <dt>负责人</dt><dd>{singleRef.meta.owner}</dd>
                <dt>登记时间</dt><dd>{formatDate(singleRef.meta.created_at)}</dd>
              </>}
              <dt>所在目录</dt><dd>{singleRefFolderId === null ? '—' : tree.index.nodes[singleRefFolderId]?.name ?? '当前目录'}</dd>
              <dt>你的权限</dt><dd className="wb-chips">{capabilityLabels(singleRef.capabilities).map((label) => <span key={label} className="wb-chip">{label}</span>)}</dd>
            </dl>
            <div className="wb-inspector-actions">
              {singleRef.object_type === 'document' && <Button
                size="sm"
                variant="secondary"
                disabled={!singleRef.capabilities.includes('content.edit') || pending}
                title={singleRef.capabilities.includes('content.edit') ? '只修改显示名和文件类型' : '当前状态或权限不允许编辑文件属性'}
                onClick={(event) => {
                  rememberDialogOpener(event.currentTarget);
                  setDialogError(null);
                  setDialog({ kind: 'documentMetadata', ref: singleRef });
                }}
              ><Pencil size={13} />编辑属性</Button>}
              {singleRef.object_type === 'document' && <Button
                size="sm"
                disabled={!singleDocumentVersionState.allowed || pending}
                title={singleDocumentVersionState.allowed
                  ? '在原文件位置追加草稿版本；旧版本与原引用保持不变'
                  : singleDocumentVersionState.reason}
                onClick={(event) => {
                  if (singleRefFolderId === null) return;
                  rememberDialogOpener(event.currentTarget);
                  setDialogError(null);
                  setUploadResults(null);
                  setDialog({
                    kind: 'upload', targetFolderId: singleRefFolderId,
                    targetName: tree.index.nodes[singleRefFolderId]?.name,
                    versionOf: singleRef,
                  });
                }}
              ><Upload size={13} />上传下一版</Button>}
              <Button size="sm" variant="secondary" onClick={doCopy} disabled={!copyState.allowed} title={copyState.reason}><Copy size={13} />复制</Button>
              <Button size="sm" variant="secondary" onClick={doCut} disabled={!cutState.allowed} title={cutState.reason}><Scissors size={13} />剪切</Button>
              {singleRef.object_type === 'document' && <Button size="sm" variant="secondary"
                data-testid="ws-preview" disabled={!can('document.view') || !singleRef.capabilities.includes('object.read')}
                onClick={() => setPreviewFile({id:singleRef.object_id, name:singleRef.meta?.file_name ?? singleRef.name})}
              ><Eye size={13}/>预览</Button>}
              {singleRef.object_type === 'document' && <Button
                size="sm"
                variant="secondary"
                disabled={pending || !(canDownload(singleRef.capabilities) && singleRef.meta?.can_download_original === true)}
                onClick={() => void run(() => workspaceApi.downloadDocument(singleRef.object_id, singleRef.meta?.file_name ?? singleRef.name), '文件已开始下载')}
              ><Download size={13} />下载</Button>}
              <Button
                size="sm"
                variant="ghost"
                disabled={!canRemoveHere}
                title={canRemoveHere ? '只移除这个位置' : '没有从该目录移除内容的权限'}
                onClick={() => { if (singleRefFolderId !== null) void openRemoveRef(singleRef, singleRefFolderId); }}
              ><Unlink size={13} />移除位置</Button>
              {singleRef.object_type === 'document' && singleRef.status === '草稿' && <Button
                size="sm"
                disabled={!canPublish(singleRef.status, singleRef.capabilities)}
                title={canPublish(singleRef.status, singleRef.capabilities) ? undefined : '没有发布权限'}
                onClick={() => { setDialogError(null); setDialog({ kind: 'transition', ref: singleRef, action: 'publish' }); }}
              >发布</Button>}
              {singleRef.object_type === 'document' && singleRef.status === '已发布' && <Button
                size="sm"
                variant="secondary"
                disabled={!canObsolete(singleRef.status, singleRef.capabilities)}
                title={canObsolete(singleRef.status, singleRef.capabilities) ? '作废后内容冻结，文件与记录保留' : '没有作废权限'}
                onClick={() => { setDialogError(null); setDialog({ kind: 'transition', ref: singleRef, action: 'obsolete' }); }}
              >作废</Button>}
            </div>
            <details style={{ marginTop: 12 }}><summary>详细信息</summary><dl className="wb-detail-list">
              <dt>位置编号</dt><dd className="mono">#{singleRef.ref_id}</dd>
              <dt>对象标识</dt><dd className="mono">{singleRef.object_type} #{singleRef.object_id}</dd>
            </dl></details>
            {singleRef.object_type === 'document' && <section style={{ marginTop: 12 }} aria-label="文档版本历史">
              <div className="wb-inspector-subtitle">版本历史与旧文件</div>
              {documentHistoryLoading && <p className="muted">正在读取版本历史…</p>}
              {documentHistoryError && <div className="notice danger"><Info size={14} /><span>{documentHistoryError}</span></div>}
              {!documentHistoryLoading && !documentHistoryError && documentHistory?.selected_document_id === singleRef.object_id
                && <div className="upload-list">
                  {documentHistory.versions.map((version) => <div className="upload-row" key={version.document_id}>
                    <div className="upload-row-main">
                      <strong>{version.version} · {version.name}</strong>
                      <span className="upload-row-meta">
                        {version.status}
                        {version.retention === 'referenced-history' ? ` · 旧版保留（${version.reference_count} 处位置引用）`
                          : version.retention === 'fixed-history' ? ' · 已固定的历史版本' : ' · 当前末版'}
                      </span>
                      <span className="upload-row-meta mono" title={version.sha256 ?? '历史文件摘要不可用'}>
                        {version.byte_identity === 'sha256' ? `SHA-256 ${version.sha256?.slice(0, 12)}…` : '文件摘要待核对'} · {formatBytes(version.file_size)}
                      </span>
                    </div>
                    <div className="upload-row-state">
                      <Button size="sm" variant="ghost" disabled={!can('document.view')}
                        onClick={() => setPreviewFile({id:version.document_id, name:version.file_name})}>
                        <Eye size={13}/>预览此版
                      </Button>
                      <Button size="sm" variant="ghost" disabled={pending || !version.can_download_original}
                        onClick={() => void run(() => workspaceApi.downloadDocument(version.document_id, version.file_name), '文件已开始下载')}>
                        <Download size={13} />下载此版
                      </Button>
                    </div>
                  </div>)}
                </div>}
            </section>}
            {singleRef.object_type === 'document'
              ? <div className="notice" style={{ marginTop: 10 }}><Info size={14} /><span>每个版本是独立文件对象；下载旧版不会改变已有引用，上传新版也不会覆盖旧字节。</span></div>
              : <div className="notice" style={{ marginTop: 10 }}><Info size={14} /><span>此对象的详情、版本与附件入口待建设，当前可查看属性和整理位置。</span></div>}
              </>}
          </>}

          {!materialTarget && !multiMode && selected.kind === 'folder' && !panelFolder && <div className="wb-home-detail-empty"><p>该目录已不在当前可见范围内，请刷新后重试。</p></div>}
          {!multiMode && selected.kind === 'ref' && !singleRef && tabRef && <div className="wb-home-detail-empty"><p>这个位置已不在当前目录，请切回它所在的目录查看。</p></div>}
        </div>
      </aside>
    </div>

    <MaterialDrawer
      material={drawerMaterial}
      sourceLabel={scope === 'home' ? 'Home · 物料资料' : '资料库 · 物料资料'}
      selected={drawerMaterial && materialTarget?.materialId === drawerMaterial.materialId ? materialTarget : null}
      onSelect={(target) => setMaterialTarget(target)}
      onClose={() => {
        setDrawerMaterial(null);
        setMaterialTarget(null);
      }}
      onChanged={() => {
        setReadRevision((value) => value + 1);
        void refs.reload();
      }}
      onOpenBom={(materialId, revisionId, add) => openTab({
        kind: 'page',
        title: 'BOM',
        route: `/material/${materialId}?revision=${revisionId}&section=bom${add ? '&add=1' : ''}`,
        closable: true,
      })}
      refreshToken={readRevision}
      ownerName={authUser?.displayName || authUser?.username || '本人'}
      restoreFocus={() => {
        const key = drawerMaterial?.rowKey;
        if (!key) return lastFocusedRef.current;
        return Array.from(rootRef.current?.querySelectorAll<HTMLElement>('tr[data-workspace-row]') ?? [])
          .find((row) => row.dataset.workspaceRow === key) ?? lastFocusedRef.current;
      }}
    />

    {menu && <div className="wb-ctx-menu" ref={menuRef} style={{ left: menuBox?.left ?? menu.x, top: menuBox?.top ?? menu.y }}
      role="menu" aria-label="操作菜单" onKeyDown={onMenuKeyDown} onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}>
      {menuItems.length === 0 && <div className="wb-ctx-empty">没有可用操作</div>}
      {menuItems.map((item) => <button
        key={item.label}
        type="button"
        role="menuitem"
        className="wb-ctx-item"
        disabled={item.disabled}
        title={item.reason}
        onClick={() => { setMenu(null); item.run?.(); }}
      >
        {item.icon}
        <span>{item.label}</span>
        {item.disabled && item.reason && <em>{item.reason}</em>}
      </button>)}
    </div>}

    {grantsFolder && <WorkspaceGrantsDialog
      // 按目录强制重挂：换目录时连组件状态一起重建，候选/草稿/身份缓存不可能跨目录残留
      key={`grants-${grantsFolder.folder_id}`}
      open
      onClose={() => setGrantsFolder(null)}
      folderId={grantsFolder.folder_id}
      folderName={grantsFolder.name}
      projectId={grantsFolder.project_id ?? 0}
      aclVersion={tree.aclVersion ?? 0}
      actorCapabilities={grantsFolder.capabilities}
      onChanged={() => { tree.refresh(openFolderId); void refs.reload(); }}
    />}

    <CreateMaterialDialog
      open={materialDialog === 'create'}
      folderId={openFolderId}
      folderName={currentFolderNode?.name ?? ''}
      onClose={() => setMaterialDialog(null)}
      onCreated={focusMaterialRef}
    />
    <AddMaterialRefDialog
      open={materialDialog === 'refs'}
      folderId={openFolderId}
      folderName={currentFolderNode?.name ?? ''}
      onClose={() => setMaterialDialog(null)}
      onAdded={focusMaterialRef}
    />

    <MaterialUploadDialog
      open={materialUpload !== null}
      target={materialUpload?.target ?? null}
      ownerName={authUser?.displayName || authUser?.username || '本人'}
      pending={materialUploadPending}
      error={materialUploadError}
      results={materialUploadResults}
      onClose={() => { setMaterialUpload(null); setMaterialUploadResults(null); setMaterialUploadError(null); }}
      onSubmit={(items) => void submitMaterialUploadItems(items)}
    />
    <NewFolderDialog
      open={dialog?.kind === 'newFolder'}
      parentName={dialog?.kind === 'newFolder'
        ? (dialog.material
          ? `${dialog.material.materialLabel} · ${dialog.material.pathNames.join(' / ') || '资料区'}`
          : dialog.targetName ?? currentName)
        : currentName}
      pending={dialogPending}
      error={dialogError}
      onClose={closeDialog}
      onSubmit={(name) => void submitNewFolder(name)}
      restoreFocus={resolveDialogRestoreFocus}
    />
    <RenameDialog
      open={dialog?.kind === 'rename'}
      currentName={dialog?.kind === 'rename' ? dialog.folder.name : ''}
      pending={dialogPending}
      error={dialogError}
      onClose={closeDialog}
      onSubmit={(name) => void submitRename(name)}
    />
    <FilePreviewDialog document open={Boolean(previewFile)} file={previewFile} canDownload={false}
      onDownload={file => void run(() => workspaceApi.downloadDocument(file.id, file.name), '文件已开始下载')}
      onClose={() => { setPreviewFile(null); requestAnimationFrame(() => resolveDialogRestoreFocus()?.focus()); }}
    />
    <DocumentMetadataDialog
      open={dialog?.kind === 'documentMetadata'}
      document={dialog?.kind === 'documentMetadata' && dialog.ref.meta ? {
        name: dialog.ref.name,
        documentType: documentHistory?.selected_document_id === dialog.ref.object_id
          ? documentHistory.versions.find((item) => item.document_id === dialog.ref.object_id)?.document_type ?? '图纸'
          : '图纸',
        documentNo: dialog.ref.code ?? '',
        version: dialog.ref.meta.version,
        status: dialog.ref.status ?? '',
        metadataRevision: dialog.ref.meta.metadata_revision ?? 0,
        classifyLegacy: dialog.ref.meta.original_class === 'unclassified' && isResearchFileRole(authUser?.roleCode),
      } : null}
      pending={busy}
      error={dialogError}
      onClose={closeDialog}
      onSubmit={(value) => void submitDocumentMetadata(value)}
    />
    <UploadDialog
      open={dialog?.kind === 'upload'}
      folderName={dialog?.kind === 'upload' ? dialog.targetName ?? currentName : currentName}
      isHomeRoot={scope === 'home' && (dialog?.kind === 'upload' ? dialog.targetFolderId ?? writeFolderId : writeFolderId) === homeRootId}
      ownerName={authUser?.displayName?.trim() || authUser?.username || '本人'}
      results={uploadResults}
      pending={dialogPending}
      error={dialogError}
      onClose={closeDialog}
      onSubmit={(input) => void submitUpload(input)}
      versionOf={dialog?.kind === 'upload' && dialog.versionOf ? {
        name: dialog.versionOf.name,
        documentType: dialog.versionOf.meta?.document_type ?? '图纸',
        documentNo: dialog.versionOf.code ?? '',
        version: dialog.versionOf.meta?.version ?? 'V1.0',
      } : undefined}
    />
    <NameConflictDialog
      open={dialog?.kind === 'nameConflict'}
      folders={dialog?.kind === 'nameConflict' ? dialog.folders : []}
      pending={dialogPending}
      error={dialogError}
      onClose={closeDialog}
      onSubmit={(nameMap) => { if (dialog?.kind === 'nameConflict') void doPaste(dialog.targetFolderId, nameMap); }}
    />
    <BatchRejectionDialog
      open={dialog?.kind === 'batchRejected'}
      notice={batchRejection}
      onClose={closeDialog}
      restoreFocus={resolveDialogRestoreFocus}
    />
    <PasteReceiptDialog open={dialog?.kind === 'receipt'} result={receipt} names={receiptNames} onClose={closeDialog} />

    <ConfirmDialog
      open={dialog?.kind === 'deleteFolder'}
      onClose={closeDialog}
      title="删除目录"
      description={dialog?.kind === 'deleteFolder'
        ? `确认删除「${dialog.folder.name}」？只有空目录能删除。若是旧版本剪切后留下的空夹，服务端会先核对原上传、同一操作者的精确移动记录、本人唯一新位置与权限；可证明时同一事务整理管理位置后删除，证据不足或仍有依赖则保留。${dialogError ? `（${dialogError}）` : ''}`
        : ''}
      confirmText="删除目录"
      danger
      loading={dialogPending}
      onConfirm={() => void submitDeleteFolder()}
    />
    <RemoveRefDialog
      open={dialog?.kind === 'removeRef'}
      preview={dialog?.kind === 'removeRef' ? dialog.preview : null}
      loading={dialog?.kind === 'removeRef' && dialog.preview === null && dialogError === null}
      pending={dialogPending}
      error={dialogError}
      onClose={closeDialog}
      onConfirm={(confirm) => void submitRemoveRef(confirm)}
    />
    <ConfirmDialog
      open={dialog?.kind === 'transition'}
      onClose={closeDialog}
      title={dialog?.kind === 'transition' && dialog.action === 'publish' ? '发布文件' : '作废文件'}
      description={dialog?.kind === 'transition'
        ? (dialog.action === 'publish'
          ? `发布后「${dialog.ref.name}」变为已发布，内容将冻结（不可再直接编辑）。`
          : `作废后「${dialog.ref.name}」变为已作废，文件与历史记录仍保留。`)
        : ''}
      confirmText={dialog?.kind === 'transition' && dialog.action === 'publish' ? '发布' : '作废'}
      danger={dialog?.kind === 'transition' && dialog.action === 'obsolete'}
      loading={dialogPending}
      onConfirm={() => void submitTransition()}
    />
  </div>;

}
