import { download } from '../../api';
import { canRequestMaterialRelease, canDraftOwnRevision } from '../../../shared/release-submit-permission';
/**
 * 新物料库（stable_v1）——独立、默认关闭的物料库视图（B3D）。
 *
 * 三条边界与后端一致：
 *  1. **创建入口在这里**（物料库），Home 只做维护与整理；不设 Home 新建按钮。
 *  2. 左栏**只展示分类目录**；选中末级分类后中栏才显示该分类下的物料，
 *     不在左树展开海量物料。选中非末级只展开/收起，不过滤。
 *  3. 读走 `/api/md/v2/*`；不静默切换全量老台账（老台账/历史物料库仍各自独立）。
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import { ChevronDown, ChevronRight, Copy, Download, FileSpreadsheet, FolderOpen, History, Info, Layers, Plus, RefreshCw, Send, Upload } from 'lucide-react';
import { Badge, Button, PageHeader, SearchInput, useToast } from '../../components/ui';
import { useWorkspaceSession } from '../workspace/WorkspaceSession';
import { isEditableTarget, materialClipboard, shortcutOf } from '../workspace/clipboard';
import { useTabs } from '../../components/tabs';
import MaterialDrawer, { type MaterialDrawerItem } from './MaterialDrawer';
import { useDebouncedValue } from '../../hooks';
import type {
  V2Detail,
  V2ListItem,
  V2ListPage,
  V2Options,
  V2TreeNode,
} from './types';
import { describeError, clearLegacyPending, readPending, v2Api, writePending, type PendingScope, type PendingWork } from './api';
import { useAuth } from '../../auth';
import CreateMaterialDialog from './CreateMaterialDialog';
import BatchCreateDialog from './BatchCreateDialog';
import MaterialV2DetailPanel from './MaterialV2DetailPanel';
import { useStartMaterialRelease } from '../release/openReleaseCenter';
import { subscribeReleaseChanged } from '../release/events';
import { MaterialImportModal } from '../materials/MaterialImport';
import {
  MATERIAL_TABLE_DEFAULT_WIDTHS,
  MATERIAL_TABLE_MAX_WIDTH,
  MATERIAL_TABLE_MIN_WIDTHS,
  materialColumnStorageKey,
  materialColumnTableWidth,
  readMaterialColumnWidths,
  resizeMaterialColumn,
  type MaterialColumnResize,
} from './materialTableColumns';
import './materialLibraryV2.css';

const PAGE_SIZE = 50;
const MATERIAL_TABLE_LABELS = ['名称 / 永久号', '规格型号', '类型', '状态', '分类', '更新时间'] as const;

export type LeafMaterial = { materialId: number; plmNo: string; name: string };

/** 历史物料（旧 `materials` 表）：**只读**，身份与统一物料库不同，禁止按整数 ID 互跳 */
type LegacyMaterial = {
  id: number;
  materialNo: string | null;
  name: string;
  spec: string;
  level: string;
  supplyType: string;
  unit: string;
  latestRevision: string | null;
  latestMaturity: string | null;
  lifecycle: string;
  categoryId: number | null;
  categoryName?: string | null;
};

function TreeBranch({
  node, depth, expanded, activePath, keep, onToggle, onSelect, leafOpen, leafData, onToggleLeaf, onOpenMaterial,
}: {
  node: V2TreeNode;
  depth: number;
  expanded: Set<string>;
  activePath: string;
  /** 搜索命中的路径集合（含祖先）；为空表示不过滤 */
  keep?: ReadonlySet<string> | null;
  onToggle: (path: string) => void;
  onSelect: (node: V2TreeNode) => void;
  /** 末级分类按需展开到物料主文件夹（FIX1-2） */
  leafOpen?: ReadonlySet<string>;
  leafData?: Record<string, { loading?: boolean; items?: LeafMaterial[]; error?: string }>;
  onToggleLeaf?: (node: V2TreeNode) => void;
  onOpenMaterial?: (materialId: number, title: string) => void;
}) {
  const open = expanded.has(node.path);
  const active = activePath === node.path;
  const leafExpanded = node.leaf && Boolean(leafOpen?.has(node.path));
  return <div className="ml2-tree-branch">
    <div className="ml2-tree-line">
      {node.leaf && <button type="button" className="wb-tree-toggle ml2-leaf-toggle"
        aria-label={`${leafExpanded ? '收起' : '展开'} ${node.label} 下的物料`}
        onClick={(event) => { event.stopPropagation(); onToggleLeaf?.(node); }}>
        {leafExpanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
      </button>}
      <button
        type="button"
        className={`ml2-tree-node ${active ? 'active' : ''}`}
        style={{ paddingLeft: (node.leaf ? 2 : 8) + depth * 14 }}
        onClick={() => (node.leaf ? onSelect(node) : onToggle(node.path))}
        aria-expanded={node.leaf ? leafExpanded : open}
        title={node.path}
      >
        {node.leaf
          ? <Layers size={13} className="ml2-tree-icon" aria-hidden="true" />
          : <ChevronRight size={13} className={`ml2-tree-caret ${open ? 'open' : ''}`} aria-hidden="true" />}
        <span className="ml2-tree-label">{node.label}</span>
        <span className="ml2-tree-count">{node.count}</span>
      </button>
    </div>
    {leafExpanded && <div className="ml2-leaf-materials">
      {leafData?.[node.path]?.loading && <span className="muted ml2-leaf-hint">正在读取物料…</span>}
      {leafData?.[node.path]?.error && <span className="field-error ml2-leaf-hint">{leafData[node.path]!.error}</span>}
      {leafData?.[node.path]?.items?.map((item) => <button key={item.materialId} type="button" className="ml2-leaf-material"
        title={`${item.plmNo} · ${item.name}（打开物料主文件夹）`} onClick={() => onOpenMaterial?.(item.materialId, item.plmNo)}>
        <FolderOpen size={12} aria-hidden="true" />
        <span className="mono ml2-leaf-code">{item.plmNo}</span>
        <span className="ml2-leaf-name">{item.name}</span>
      </button>)}
      {leafData?.[node.path]?.items?.length === 0 && <span className="muted ml2-leaf-hint">该分类下暂无可见物料</span>}
    </div>}
    {!node.leaf && open && node.children
      .filter((child) => !keep || keep.has(child.path))
      .map((child) => <TreeBranch
        key={child.key}
        node={child}
        depth={depth + 1}
        expanded={expanded}
        activePath={activePath}
        keep={keep}
        onToggle={onToggle}
        onSelect={onSelect}
        leafOpen={leafOpen}
        leafData={leafData}
        onToggleLeaf={onToggleLeaf}
        onOpenMaterial={onOpenMaterial}
      />)}
  </div>;
}

function initialExpanded(tree: V2TreeNode[]): Set<string> {
  const set = new Set<string>();
  for (const root of tree) set.add(root.path);
  return set;
}

export default function MaterialLibraryV2Page({ route = '' }: { route?: string }) {
  const { open, activeId: activeTabId } = useTabs();
  /** 补修1：提交/退回/升版后，本页行与详情按服务端重读（事件只作信号，跨页签与切回也覆盖） */
  useEffect(() => {
    return subscribeReleaseChanged(() => setRefreshToken((value) => value + 1));
  }, []);
  const { user } = useAuth();
  /**
   * 升版权：与 Layout 的 can() 同一判据，也与服务端 `material.revise` 一致。
   * 发布、审批与升版是三个独立动作，不能拿其中一个代替另一个。
   */
  const canSubmitDraft = canRequestMaterialRelease(user);
  const canRevise = canDraftOwnRevision(user);
  const { toast } = useToast();
  async function exportLedger(legacyView:boolean){
    const q=new URLSearchParams({format:'csv'});
    if(debouncedQuery.trim())q.set('q',debouncedQuery.trim());
    if(legacyView){q.set('page',String(legacyPage));q.set('size','50');}
    else{q.set('limit',String(PAGE_SIZE));q.set('offset',String((page-1)*PAGE_SIZE));if(categoryPath)q.set('categoryPath',categoryPath);}
    try{await download((legacyView?'/materials?':'/md/v2/materials?')+q,'物料库.csv');}
    catch(error){toast(error instanceof Error?error.message:'导出失败','error');}
  }
  const session = useWorkspaceSession();
  const [options, setOptions] = useState<V2Options | null>(null);
  const columnStorageKey = materialColumnStorageKey(user?.id, options?.dataScope);
  const [materialColumnWidths, setMaterialColumnWidths] = useState<number[]>(
    () => readMaterialColumnWidths(columnStorageKey),
  );
  const materialColumnResizeRef = useRef<MaterialColumnResize | null>(null);
  const lastColumnStorageKey = useRef(columnStorageKey);
  const [optionsError, setOptionsError] = useState<unknown>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [categoryPath, setCategoryPath] = useState('');
  const [query, setQuery] = useState('');
  const debouncedQuery = useDebouncedValue(query, 260);
  const [page, setPage] = useState(1);
  const [list, setList] = useState<V2ListPage | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<unknown>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<V2Detail | null>(null);
  const [detailError, setDetailError] = useState<unknown>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
   
  const [pending, setPending] = useState<PendingWork | null>(null);
  const [legacyNotice, setLegacyNotice] = useState(false);
  const [discardAsk, setDiscardAsk] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  /**
   * 多选（UX-C1）：只记 materialId，不记下标——翻页/换筛选后下标会错位。
   * 选择范围始终限制在"当前这一页已加载的行"，不会偷选未加载的行。
   */
  const [picked, setPicked] = useState<number[]>([]);
  const [anchorId, setAnchorId] = useState<number | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [treeQuery, setTreeQuery] = useState('');
  /** 与 Home/资料库同一宿主：点击物料只在右侧抽屉切换，不新开页面。 */
  const [drawerMaterial, setDrawerMaterial] = useState<MaterialDrawerItem | null>(null);
  /** 左树末级分类按需展开到物料主文件夹：按分类路径懒加载，缓存命中不重复请求 */
  const [leafOpen, setLeafOpen] = useState<string[]>([]);
  /**
   * 两个视图（A 裁决：旧数据可查、功能有替代入口）：
   * - `v2`：统一物料库（stable_v1 草稿）；
   * - `legacy`：历史物料（旧 `materials` 表，只读），用于查旧编号、导出、对照。
   * 两者**身份不同**：同一整数 id 不保证指向同一颗料，所以不做互跳。
   */
  const [view, setView] = useState<'v2' | 'legacy'>('v2');
  const [legacy, setLegacy] = useState<{ items: LegacyMaterial[]; total: number } | null>(null);
  const [legacyLoading, setLegacyLoading] = useState(false);
  const [legacyError, setLegacyError] = useState<unknown>(null);
  const [legacyPage, setLegacyPage] = useState(1);
  const [legacyToken, setLegacyToken] = useState(0);
  const [legacySelected, setLegacySelected] = useState<LegacyMaterial | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const startMaterialRelease = useStartMaterialRelease();
  const [leafData, setLeafData] = useState<Record<string, { loading?: boolean; items?: LeafMaterial[]; error?: string }>>({});

  useEffect(() => {
    if (lastColumnStorageKey.current === columnStorageKey) return;
    lastColumnStorageKey.current = columnStorageKey;
    setMaterialColumnWidths(readMaterialColumnWidths(columnStorageKey));
  }, [columnStorageKey]);

  useEffect(() => () => {
    document.body.classList.remove('is-ml2-column-resizing');
  }, []);

  async function toggleLeaf(node: V2TreeNode) {
    const path = node.path;
    const willOpen = !leafOpen.includes(path);
    setLeafOpen((current) => (willOpen ? [...current, path] : current.filter((item) => item !== path)));
    if (!willOpen || leafData[path]?.items) return;
    setLeafData((current) => ({ ...current, [path]: { loading: true } }));
    try {
      const page = await v2Api.list({ categoryPath: path, limit: 50 });
      setLeafData((current) => ({
        ...current,
        [path]: {
          items: page.items.map((item) => ({ materialId: item.materialId, plmNo: item.plmNo, name: item.displayName ?? item.plmNo })),
        },
      }));
    } catch (error) {
      setLeafData((current) => ({ ...current, [path]: { error: describeError(error).text } }));
    }
  }
  const rootRef = useRef<HTMLDivElement>(null);
  const pageVisible = () => Boolean(rootRef.current && rootRef.current.offsetParent !== null);
  useEffect(() => {
    // 物料库页签隐藏后，portal 抽屉不能继续覆盖其它工作区。
    if (!drawerMaterial || pageVisible()) return;
    setDrawerMaterial(null);
  }, [activeTabId, drawerMaterial]);

  const scope: PendingScope | null = useMemo(() => (
    user && options?.dataScope ? { userId: user.id, dataScope: options.dataScope } : null
  ), [user, options?.dataScope]);

  // 身份或数据集变化：重新读本账号本环境的记录；旧无归属缓存只清一次并提示
  useEffect(() => {
    if (!scope) { setPending(null); return; }
    setPending(readPending(scope));
    setDiscardAsk(false);
    if (clearLegacyPending()) setLegacyNotice(true);
  }, [scope?.userId, scope?.dataScope]);

  // 换账号：把上一账号打开的表单和列表选中态一起清掉，不留在屏幕上
  const lastUserRef = useRef<number | null>(null);
  useEffect(() => {
    const nextId = user?.id ?? null;
    if (lastUserRef.current !== null && nextId !== null && lastUserRef.current !== nextId) {
      setCreateOpen(false);
      setBatchOpen(false);
      setSelectedId(null);
      setDetail(null);
      setPending(null);
    }
    lastUserRef.current = nextId;
  }, [user?.id]);

  /**
   * 两种 id 要分开：
   * - `/material-v2?id=N`：统一物料的**新身份**，直接选中；
   * - `/materials?id=N`、`/ledger?id=N`：旧台账编号，**不能**当新 id 用（同数字不同身份）。
   *   只显示说明 + 回库入口，绝不按整数盲选。
   */
  const legacyNoticeId = useMemo(() => {
    const path = route.split('?')[0];
    if (path !== '/materials' && path !== '/ledger') return null;
    const value = new URLSearchParams(route.split('?')[1] ?? '').get('id');
    return value && /^\d+$/.test(value) ? value : null;
  }, [route]);
  const deepLinkId = useMemo(() => {
    if (legacyNoticeId) return null;
    const raw = route.split('?')[1] ?? '';
    const value = Number(new URLSearchParams(raw).get('id'));
    return Number.isInteger(value) && value > 0 ? value : null;
  }, [route, legacyNoticeId]);

  const loadOptions = useCallback(() => {
    setOptionsError(null);
    v2Api.options()
      .then((data) => {
        setOptions(data);
        setExpanded(initialExpanded(data.categoryTree));
      })
      .catch((error: unknown) => setOptionsError(error));
  }, []);

  // 建料/改名之后要连分类计数一起刷新：否则左边树还停在旧数字，看起来像"没建成"。
  useEffect(() => { loadOptions(); }, [loadOptions, refreshToken]);

  useEffect(() => {
    let alive = true;
    setListLoading(true);
    setListError(null);
    v2Api.list({ categoryPath: categoryPath || undefined, q: debouncedQuery.trim() || undefined, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE })
      .then((data) => { if (alive) setList(data); })
      .catch((error: unknown) => { if (alive) setListError(error); })
      .finally(() => { if (alive) setListLoading(false); });
    return () => { alive = false; };
  }, [categoryPath, debouncedQuery, page, refreshToken]);

  /**
   * 历史物料读取（只读）。`/materials` 是旧台账接口，按旧分类/关键字分页；
   * 不向服务端发写请求，也不把它并进统一列表——两套身份必须能一眼分清。
   */
  useEffect(() => {
    if (view !== 'legacy') return;
    let alive = true;
    setLegacyLoading(true);
    setLegacyError(null);
    const params = new URLSearchParams({ page: String(legacyPage), size: '50' });
    if (debouncedQuery.trim()) params.set('q', debouncedQuery.trim());
    fetch(`/api/materials?${params.toString()}`)
      .then(async (response) => {
        if (!response.ok) throw new Error(`读取失败（HTTP ${response.status}）`);
        const payload = await response.json() as { data?: { items?: LegacyMaterial[]; total?: number } };
        if (!alive) return;
        setLegacy({ items: payload.data?.items ?? [], total: payload.data?.total ?? 0 });
      })
      .catch((error: unknown) => { if (alive) setLegacyError(error); })
      .finally(() => { if (alive) setLegacyLoading(false); });
    return () => { alive = false; };
  }, [view, legacyPage, debouncedQuery, legacyToken]);

  useEffect(() => {
    if (deepLinkId === null) return;
    setSelectedId(deepLinkId);
    /**
     * 深链要把**可见行的选中态**一起点亮（T 反馈：右栏有详情、列表行没高亮）。
     * 这里与单击走同一份选择集，避免"两个真相"。
     */
    setPicked([deepLinkId]);
    setAnchorId(deepLinkId);
  }, [deepLinkId]);

  useEffect(() => {
    if (deepLinkId === null) return;
    const row = list?.items.find((item) => item.materialId === deepLinkId);
    if (!row) return;
    setDrawerMaterial({
      materialId: row.materialId,
      materialLabel: row.displayName ?? row.plmNo,
      materialNo: row.plmNo,
      rowKey: `material:${row.materialId}`,
    });
  }, [deepLinkId, list]);

  useEffect(() => {
    if (selectedId === null) { setDetail(null); setDetailError(null); return; }
    let alive = true;
    setDetailError(null);
    v2Api.detail(selectedId)
      .then((data) => { if (alive) setDetail(data); })
      .catch((error: unknown) => { if (alive) { setDetail(null); setDetailError(error); } });
    return () => { alive = false; };
  }, [selectedId, refreshToken]);

  const activeLeaf = useMemo(() => {
    if (!categoryPath) return null;
    return options?.categoryLeaves.find((leaf) => leaf.path === categoryPath) ?? null;
  }, [options, categoryPath]);

  const writeReady = options?.readiness.write.ready ?? false;
  const canCreate = Boolean(options?.canCreate);
  const createReason = !canCreate
    ? '当前账号没有建料权限（material.create）'
    : !writeReady
      ? '服务端写入尚未就绪（分类批准/历史准备未完成），本次不能建料'
      : undefined;

  /**
   * 分类树搜索（UX-S1）：按节点名称或路径匹配，**保留祖先**并把命中链路展开。
   * 分类树是随 options 一次性下发的，前端过滤即可覆盖全树，不涉及"只搜已加载"。
   */
  const treeKeep = useMemo(() => {
    const query = treeQuery.trim().toLowerCase();
    if (!query) return null;
    const keep = new Set<string>();
    const walk = (nodes: V2TreeNode[]): boolean => {
      let hit = false;
      for (const node of nodes) {
        const selfHit = node.label.toLowerCase().includes(query) || node.path.toLowerCase().includes(query);
        const childHit = walk(node.children);
        if (selfHit || childHit) { keep.add(node.path); hit = true; }
      }
      return hit;
    };
    walk(options?.categoryTree ?? []);
    return keep;
  }, [options, treeQuery]);

  /** 当前页的行（多选只能在这一批里发生） */
  const pageIds = useMemo(() => (list?.items ?? []).map((item) => item.materialId), [list]);

  // 换筛选/搜索/翻页：清空选择，避免"选中了看不见的行"
  useEffect(() => { setPicked([]); setAnchorId(null); setMenu(null); },
    [categoryPath, debouncedQuery, page, refreshToken]);

  function togglePick(materialId: number, event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) {
    const indexed = pageIds.indexOf(materialId);
    if (event.shiftKey && anchorId !== null) {
      const start = pageIds.indexOf(anchorId);
      if (start >= 0 && indexed >= 0) {
        const [from, to] = start <= indexed ? [start, indexed] : [indexed, start];
        setPicked(pageIds.slice(from, to + 1));
        return;
      }
    }
    if (event.ctrlKey || event.metaKey) {
      setPicked((current) => current.includes(materialId) ? current.filter((id) => id !== materialId) : [...current, materialId]);
      setAnchorId(materialId);
      return;
    }
    setPicked([materialId]);
    setAnchorId(materialId);
  }

  function pickedMaterials() {
    const rows = list?.items ?? [];
    return picked
      .map((id) => rows.find((row) => row.materialId === id))
      .filter((row): row is V2ListItem => Boolean(row))
      .map((row) => ({ materialId: row.materialId, plmNo: row.plmNo, name: row.displayName ?? row.plmNo }));
  }

  /** 复制选中行到工作区剪贴板（只复制引用，不建物料、不改号） */
  function copyPicked() {
    const items = pickedMaterials();
    if (!items.length) { toast('先选中要复制的物料', 'error'); return; }
    session.setClipboard(materialClipboard(items));
    toast(`已复制 ${items.length} 条物料引用；切到 Home 或资料库，选目录后粘贴`);
    setMenu(null);
  }

  async function copyOnePlmNo() {
    const items = pickedMaterials();
    if (!items.length) return;
    try {
      await navigator.clipboard.writeText(items.map((item) => item.plmNo).join('\n'));
      toast(items.length === 1 ? `已复制永久号 ${items[0]!.plmNo}` : `已复制 ${items.length} 个永久号`);
    } catch { toast('浏览器不允许写剪贴板，请手动选择文本', 'error'); }
    setMenu(null);
  }

  // Ctrl/Cmd+C 复制选中物料；在输入框里一律交还给系统
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (shortcutOf({ key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey }) !== 'copy') return;
      if (isEditableTarget(event.target)) return;
      // 多页签同时挂载：隐藏页签不响应快捷键，避免把它的选择集复制走
      if (!pageVisible()) return;
      if (!picked.length) return;
      event.preventDefault();
      copyPicked();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  function persistMaterialColumnWidths(next: number[]) {
    const normalized = resizeMaterialColumn(next, 0, 0) ?? [...MATERIAL_TABLE_DEFAULT_WIDTHS];
    setMaterialColumnWidths(normalized);
    try {
      window.localStorage.setItem(columnStorageKey, JSON.stringify(normalized));
    } catch {
      // 浏览器禁用存储时仍保留本次页面内的列宽。
    }
  }

  function headerCellWidths(button: HTMLButtonElement): number[] | null {
    const header = button.closest('.ml2-material-cols-head');
    const cells = header
      ? Array.from(header.querySelectorAll<HTMLElement>('.ml2-material-head-cell'))
      : [];
    return cells.length === MATERIAL_TABLE_LABELS.length
      ? cells.map((cell) => cell.getBoundingClientRect().width)
      : null;
  }

  function beginMaterialColumnResize(event: ReactPointerEvent<HTMLButtonElement>, index: number) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const startWidths = headerCellWidths(event.currentTarget);
    if (!startWidths) return;
    materialColumnResizeRef.current = {
      index,
      startX: event.clientX,
      startWidths,
      pointerId: event.pointerId,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    document.body.classList.add('is-ml2-column-resizing');
  }

  function moveMaterialColumnResize(event: ReactPointerEvent<HTMLButtonElement>) {
    const resize = materialColumnResizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    event.preventDefault();
    const next = resizeMaterialColumn(resize.startWidths, resize.index, event.clientX - resize.startX);
    if (next) setMaterialColumnWidths(next);
  }

  function endMaterialColumnResize(event: ReactPointerEvent<HTMLButtonElement>) {
    const resize = materialColumnResizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    const next = headerCellWidths(event.currentTarget);
    materialColumnResizeRef.current = null;
    document.body.classList.remove('is-ml2-column-resizing');
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    persistMaterialColumnWidths(next ?? materialColumnWidths);
  }

  function resizeMaterialColumnWithKeyboard(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    const widths = headerCellWidths(event.currentTarget) ?? materialColumnWidths;
    const step = event.shiftKey ? 24 : 8;
    const next = resizeMaterialColumn(
      widths,
      index,
      event.key === 'ArrowLeft' ? -step : step,
    );
    if (next) persistMaterialColumnWidths(next);
  }

  function selectNode(node: V2TreeNode) {
    setCategoryPath(node.path);
    setPage(1);
  }

  function toggle(path: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path); else next.add(path);
      return next;
    });
  }

  function afterCreated(materialId: number) {
    setRefreshToken((value) => value + 1);
    setSelectedId(materialId);
    setPending(null);
    writePending(scope, null);
  }

  /** 对话框写入/清除未决记录后同步页面状态，保证横幅与表单始终一致 */
  function syncPending(work: PendingWork | null) {
    setPending(work);
  }

  function discardPending() {
    setPending(null);
    writePending(scope, null);
    setDiscardAsk(false);
    setCreateOpen(false);
    setBatchOpen(false);
  }

  function openHomeFolder(folderId: number) {
    open({ kind: 'home', title: 'Home', route: `/home?folder=${folderId}`, closable: false });
  }

  const trial = options?.trial ?? false;
  const classificationMode = options?.context.classification.mode ?? 'none';

  const pendingHint = pending?.kind === 'single'
    ? '上一次单建结果未知（网络中断或响应丢失）。原请求号已保留：可以原样重试，也可以先退出稍后再来；结果确认前不能再改内容另起一单。'
    : pending?.kind === 'batch'
      ? `上一次批量结果未知（${pending.lines.length} 行）。批次键与每行行键已保留：可以原样重试，也可以先退出稍后再来。`
      : null;

  return <div ref={rootRef} className="ml2-page" onClick={() => menu && setMenu(null)}>
    {optionsError !== null && <div className="card ml2-blocked">
      <h2>物料库暂不可用</h2>
      <p>{describeError(optionsError).text}</p>
      <Button size="sm" variant="secondary" onClick={loadOptions}>重新加载</Button>
    </div>}

    {options && <div className="wb-home ml2-home">
      <aside className="wb-home-tree" aria-label="分类目录">
        <div className="wb-pane-head"><h2>分类目录</h2><span className="wb-home-count">{options.categoryLeaves.length} 个末级</span></div>
        <div className="wb-tree-search ml2-tree-search">
          <SearchInput value={treeQuery} onChange={setTreeQuery} placeholder="搜索分类名称 / 路径" />
          {treeQuery.trim() && (
            <div className="ml2-tree-search-hint">
              {treeKeep && treeKeep.size > 0 ? '匹配到分类节点，已展开命中路径' : '没有匹配的分类'}
              <button type="button" className="link-button" onClick={() => setTreeQuery('')}>清除</button>
            </div>
          )}
        </div>
        <div className="wb-folder-tree ml2-tree">
          <button type="button" className={`ml2-tree-node ${view === 'v2' && categoryPath === '' ? 'active' : ''}`}
            onClick={() => { setView('v2'); setCategoryPath(''); setPage(1); }}>
            <FolderOpen size={13} className="ml2-tree-icon" /><span className="ml2-tree-label">全部物料</span>
          </button>
          {options.categoryTree
            .filter((node) => !treeKeep || treeKeep.has(node.path))
            .map((node) => <TreeBranch
              key={node.key}
              node={node}
              depth={0}
              expanded={treeKeep ?? expanded}
              activePath={view === 'v2' ? categoryPath : ''}
              keep={treeKeep}
              onToggle={toggle}
              onSelect={selectNode}
              leafOpen={new Set(leafOpen)}
              leafData={leafData}
              onToggleLeaf={toggleLeaf}
              onOpenMaterial={(materialId, title) => {
                const listed = list?.items.find((item) => item.materialId === materialId);
                setSelectedId(materialId);
                setPicked([materialId]);
                setAnchorId(materialId);
                setDrawerMaterial({
                  materialId,
                  materialLabel: listed?.displayName ?? title,
                  materialNo: listed?.plmNo ?? title,
                  rowKey: `material:${materialId}`,
                });
              }}
            />)}
          {options.categoryTree.length === 0 && <p className="muted ml2-empty-hint">还没有可用的分类目录。</p>}
          <div className="ml2-tree-divider" role="separator" />
          <button type="button" data-testid="tree-legacy"
            className={`ml2-tree-node ml2-tree-legacy ${view === 'legacy' ? 'active' : ''}`}
            title="历史物料：旧台账数据，只读；与统一物料不是同一身份"
            onClick={() => { setView('legacy'); setSelectedId(null); setPicked([]); setLegacyPage(1); }}>
            <History size={13} className="ml2-tree-icon" />
            <span className="ml2-tree-label">历史物料</span>
            <span className="ml2-tree-count">只读</span>
          </button>
        </div>
      </aside>

      <section className="wb-home-main">
        <PageHeader
          eyebrow="工作区"
          title="物料库"
          description="按分类浏览与新建物料；Home 与资料库负责把物料放到项目位置，发布入口在各处一致。"
          actions={<>
            <Button variant="secondary" size="sm" onClick={() => { loadOptions(); setRefreshToken((v) => v + 1); }}><RefreshCw size={14} />刷新</Button>
            {view === 'v2' ? <>
              <Button variant="secondary" size="sm" disabled={Boolean(createReason)} title={createReason} onClick={() => setBatchOpen(true)}><Upload size={14} />批量新建</Button>
              <Button size="sm" disabled={Boolean(createReason)} title={createReason} onClick={() => setCreateOpen(true)}><Plus size={14} />新建物料</Button>
            </> : <>
              <Button size="sm" onClick={() => setImportOpen(true)} title="按台账模板导入历史模型物料（可预览、可逐行看错误）">
                <FileSpreadsheet size={14} />导入台账
              </Button>
            </>}
          </>}
        />

        {legacyNotice && <div className="ml2-pending-banner ml2-pending-banner--info" role="status">
          <b>旧版本留下了一条无归属记录</b>
          <span>它是在"按账号隔离"之前写的，无法判断属于哪个账号或哪个环境；已安全清除，不会展示也不会并入当前账号。</span>
          <Button size="sm" variant="ghost" onClick={() => setLegacyNotice(false)}>知道了</Button>
        </div>}

        {pendingHint && <div className="ml2-pending-banner" role="alert">
          <b>有待确认的提交</b>
          <span>{pendingHint}</span>
          <Button size="sm" variant="secondary" onClick={() => {
            if (pending?.kind === 'single') setCreateOpen(true);
            else if (pending?.kind === 'batch') setBatchOpen(true);
          }}>回到该对话框</Button>
          {discardAsk
            ? <>
              <span className="ml2-hint">放弃后将失去原请求号，若服务端其实已写入，需要到列表里人工核对。</span>
              <Button size="sm" variant="ghost" onClick={discardPending}>确认放弃</Button>
              <Button size="sm" variant="ghost" onClick={() => setDiscardAsk(false)}>取消</Button>
            </>
            : <Button size="sm" variant="ghost" onClick={() => setDiscardAsk(true)}>放弃这条未决记录…</Button>}
        </div>}

        <nav className="wb-home-crumbs" aria-label="当前位置">
          <span><button type="button" onClick={() => { setView('v2'); setCategoryPath(''); setPage(1); }}>物料库</button></span>
          {view === 'v2'
            ? (activeLeaf ? <span aria-hidden> / {activeLeaf.path}</span> : <span aria-hidden> / 全部物料</span>)
            : <span aria-hidden> / 历史物料（只读）</span>}
        </nav>

        {legacyNoticeId && <div className="wb-scope-notice" role="alert" data-testid="legacy-id-notice">
          <Info size={15} />
          <div>
            <b>旧编号 #{legacyNoticeId} 不能直接定位</b>
            <p>旧台账编号与统一物料库不是同一身份，相同数字不一定是同一颗料。请在下方按永久号、名称或规格检索。</p>
          </div>
          <Button size="sm" variant="secondary" onClick={() => open({ kind: 'page', title: '物料库', route: '/material-v2', closable: true })}>
            回到物料库
          </Button>
        </div>}

        <div className="wb-home-toolbar">
          <SearchInput value={query} onChange={(value) => { setQuery(value); setPage(1); setLegacyPage(1); }}
            placeholder={view === 'v2' ? '搜索永久号 / 名称 / 规格 / ERP 料号' : '搜索旧料号 / 名称 / 规格'} />
          {view === 'v2' && <>
            <Button size="sm" variant="ghost" disabled={picked.length === 0}
              title={picked.length ? `复制 ${picked.length} 条物料引用` : '先在列表里选中物料'}
              onClick={copyPicked}><Copy size={13} />复制{picked.length ? `（${picked.length}）` : ''}</Button>
            <Button size="sm" variant="ghost" disabled={listLoading||!list?.items.length}
              title="导出当前这一页可见行（CSV，Excel 可直接打开）"
              onClick={() => exportLedger(false)}>
              <Download size={13} />导出
            </Button>
          </>}
          {view === 'legacy' && <Button size="sm" variant="ghost" disabled={legacyLoading||!legacy?.items.length}
            title="导出当前这一页可见行（CSV）"
            onClick={() => exportLedger(true)}>
            <Download size={13} />导出
          </Button>}
          <div className="toolbar-spacer" style={{ flex: 1 }} />
          <span className="wb-home-count">
            {view === 'v2' ? `共 ${list?.total ?? 0} 条 · 第 ${page} 页` : `旧数据共 ${legacy?.total ?? 0} 条 · 第 ${legacyPage} 页`}
          </span>
          {view === 'v2' && <>
            <Button size="sm" variant="ghost" disabled={page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>上一页</Button>
            <Button size="sm" variant="ghost" disabled={(list?.items.length ?? 0) < PAGE_SIZE} onClick={() => setPage((value) => value + 1)}>下一页</Button>
          </>}
          {view === 'legacy' && <>
            <Button size="sm" variant="ghost" disabled={legacyPage <= 1} onClick={() => setLegacyPage((value) => Math.max(1, value - 1))}>上一页</Button>
            <Button size="sm" variant="ghost" disabled={(legacy?.items.length ?? 0) < 50} onClick={() => setLegacyPage((value) => value + 1)}>下一页</Button>
          </>}
        </div>

        {view === 'v2' && listError !== null && <div className="wb-home-table-wrap"><div className="state-card error-state" role="alert">
          <Info size={20} />
          <h3>读取失败</h3>
          <p>{describeError(listError).text}</p>
          <Button size="sm" variant="secondary" onClick={() => setRefreshToken((value) => value + 1)}>重试</Button>
        </div></div>}

        {view === 'v2' && listError === null && list && list.items.length === 0 && <div className="wb-home-table-wrap"><div className="empty-state">
          <Layers size={22} />
          <h3>{debouncedQuery.trim() || categoryPath ? '没有匹配的物料' : '还没有新建的物料'}</h3>
          <p>{canCreate && writeReady ? '点右上角「新建物料」创建第一颗草稿。' : '当前账号只能查看；建料需要 material.create 权限且服务端写入就绪。'}</p>
        </div></div>}

        {view === 'v2' && listError === null && list && list.items.length > 0 && <div className="wb-home-table-wrap">
          <table id="ml2-material-grid" className="wb-home-table ml2-table ml2-resizable-table" role="grid"
            aria-label="统一物料；列宽可用表头分隔线拖动，方向键微调"
            style={{ width: `${materialColumnTableWidth(materialColumnWidths)}px` }}>
            <colgroup>
              {materialColumnWidths.map((width, index) => <col key={MATERIAL_TABLE_LABELS[index]}
                style={{ width: `${width}px` }} />)}
            </colgroup>
            <thead className="ml2-material-cols-head">
              <tr>
                {MATERIAL_TABLE_LABELS.map((label, index) => <th key={label} scope="col"
                  className="ml2-material-head-cell"
                  style={{ zIndex: MATERIAL_TABLE_LABELS.length - index + 1 }}
                  aria-label={`${label}；右侧分隔线可拖动调整本列宽`}>
                  <span>{label}</span>
                  <button
                    type="button"
                    className={`ml2-material-column-resizer${index === MATERIAL_TABLE_LABELS.length - 1 ? ' is-last' : ''}`}
                    role="separator"
                    aria-orientation="vertical"
                    aria-controls="ml2-material-grid"
                    aria-label={`调整「${label}」列宽；左右方向键微调，Shift 加速，双击恢复默认`}
                    aria-valuemin={Math.round(MATERIAL_TABLE_MIN_WIDTHS[index])}
                    aria-valuenow={Math.round(materialColumnWidths[index])}
                    aria-valuemax={MATERIAL_TABLE_MAX_WIDTH}
                    title="拖动调整列宽；双击恢复默认"
                    data-testid={`ml2-material-col-resizer-${index}`}
                    onPointerDown={(event) => beginMaterialColumnResize(event, index)}
                    onPointerMove={moveMaterialColumnResize}
                    onPointerUp={endMaterialColumnResize}
                    onPointerCancel={endMaterialColumnResize}
                    onLostPointerCapture={() => {
                      materialColumnResizeRef.current = null;
                      document.body.classList.remove('is-ml2-column-resizing');
                    }}
                    onClick={(event) => event.stopPropagation()}
                    onDoubleClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      persistMaterialColumnWidths([...MATERIAL_TABLE_DEFAULT_WIDTHS]);
                    }}
                    onKeyDown={(event) => resizeMaterialColumnWithKeyboard(event, index)}
                  />
                </th>)}
              </tr>
            </thead>
            <tbody>
              {list.items.map((row: V2ListItem) => {
                const expanded = drawerMaterial?.materialId === row.materialId;
                const openDrawer = () => setDrawerMaterial({
                  materialId: row.materialId,
                  materialLabel: row.displayName ?? row.plmNo,
                  materialNo: row.plmNo,
                  rowKey: `material:${row.materialId}`,
                });
                return <Fragment key={row.materialId}>
                  <tr
                    className="wb-home-doc"
                    tabIndex={0}
                    data-material-row={row.materialId}
                    aria-label={`${row.displayName ?? row.plmNo}，永久号 ${row.plmNo}；空格选中，回车在右侧抽屉查看`}
                    aria-selected={picked.includes(row.materialId) || selectedId === row.materialId}
                    aria-expanded={expanded}
                    data-drawer-active={expanded || undefined}
                    onClick={(event) => {
                      setSelectedId(row.materialId);
                      setMenu(null);
                      togglePick(row.materialId, event);
                      openDrawer();
                    }}
                    onDoubleClick={openDrawer}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key === ' ') {
                        event.preventDefault();
                        event.stopPropagation();
                        setSelectedId(row.materialId);
                        setMenu(null);
                        togglePick(row.materialId, event);
                        openDrawer();
                      } else if (event.key === 'Enter') {
                        event.preventDefault();
                        event.stopPropagation();
                        openDrawer();
                      }
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      if (!picked.includes(row.materialId)) { setPicked([row.materialId]); setAnchorId(row.materialId); }
                      setSelectedId(row.materialId);
                      setMenu({ x: event.clientX, y: event.clientY });
                    }}
                  >
                    <td>
                      <div className="wb-engineering-name">
                        <button type="button" className="wb-tree-toggle wb-tree-table-toggle"
                          aria-label={`${expanded ? '关闭' : '打开'} ${row.plmNo} 的物料资料抽屉`}
                          aria-expanded={expanded}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (expanded) setDrawerMaterial(null);
                            else openDrawer();
                          }}
                          onDoubleClick={(event) => event.stopPropagation()}>
                          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </button>
                        <FolderOpen size={14} aria-hidden="true" />
                        <strong title={row.displayName ?? row.plmNo}>{row.displayName ?? '（无名称）'}</strong>
                        <span className="mono ml2-sub-code" title={row.plmNo}>{row.plmNo}</span>
                      </div>
                    </td>
                    <td title={row.displaySpec ?? undefined}>{row.displaySpec ?? '—'}</td>
                    <td><span className="wb-kind-chip">物料</span></td>
                    <td><Badge tone={row.draft ? (row.draft.status === 'frozen' ? 'blue' : 'orange') : row.published ? 'green' : 'gray'}>{row.draft ? (row.draft.status === 'frozen' ? '冻结（在审）' : '草稿') : row.published ? `已发布 ${row.published.revisionLabel ?? ''}`.trim() : row.status}</Badge></td>
                    <td className="ml2-cell-muted" title={row.categoryPath ?? undefined}>{row.categoryPath ?? '—'}</td>
                    <td className="ml2-cell-muted">{(row.draft?.updatedAt ?? row.published?.updatedAt) ? new Date((row.draft?.updatedAt ?? row.published?.updatedAt) as string).toLocaleString('zh-CN') : '—'}</td>
                  </tr>
                </Fragment>;
              })}
            </tbody>
          </table>
        </div>}

        {view === 'legacy' && legacyError !== null && <div className="wb-home-table-wrap"><div className="state-card error-state" role="alert">
          <Info size={20} />
          <h3>历史物料读取失败</h3>
          <p>{(legacyError as Error).message || '请稍后重试'}</p>
          <Button size="sm" variant="secondary" onClick={() => setLegacyPage((value) => value)}>重试</Button>
        </div></div>}

        {view === 'legacy' && legacyError === null && legacyLoading && !legacy && <div className="wb-home-table-wrap"><div className="state-card">
          <RefreshCw className="spin" size={20} /><h3>正在读取历史物料</h3><p>旧台账数据只读加载。</p>
        </div></div>}

        {view === 'legacy' && legacyError === null && legacy && legacy.items.length === 0 && <div className="wb-home-table-wrap"><div className="empty-state">
          <Layers size={22} />
          <h3>{debouncedQuery.trim() ? '没有匹配的历史物料' : '历史台账里还没有物料'}</h3>
          <p>旧台账为空时可忽略此视图；需要新增请回到「统一物料」。</p>
        </div></div>}

        {view === 'legacy' && legacyError === null && legacy && legacy.items.length > 0 && <div className="wb-home-table-wrap">
          <table className="wb-home-table ml2-table" role="grid" aria-label="历史物料（只读）">
            <thead><tr><th>名称 / 旧料号</th><th>规格型号</th><th>级别</th><th>供应属性</th><th>最新版本</th><th>生命周期</th></tr></thead>
            <tbody>
              {legacy.items.map((row) => <tr key={row.id} className="wb-home-doc" aria-selected={legacySelected?.id === row.id}
                onClick={() => setLegacySelected(row)}
                onDoubleClick={() => open({ kind: 'object', title: row.materialNo ? `${row.materialNo} ${row.name}` : row.name, route: `/object?id=${row.id}`, closable: true })}>
                <td><div className="wb-engineering-name">
                  <FolderOpen size={14} aria-hidden />
                  <strong title={row.name}>{row.name}</strong>
                  <span className="mono ml2-sub-code">{row.materialNo ?? '待取号'}</span>
                </div></td>
                <td>{row.spec || '—'}</td>
                <td>{row.level}</td>
                <td>{row.supplyType}</td>
                <td className="mono">{row.latestRevision ? `${row.latestRevision}-${row.latestMaturity ?? ''}` : '未发布'}</td>
                <td><Badge>{row.lifecycle}</Badge></td>
              </tr>)}
            </tbody>
          </table>
        </div>}

        {view === 'v2' && listLoading && <span className="muted ml2-loading-hint">读取中…</span>}
      </section>

      <aside className="wb-home-detail" aria-label="物料详情">
        <div className="wb-pane-head">
          <h2>{view === 'v2' ? '物料详情' : '历史物料详情'}</h2>
          {view === 'v2' && selectedId !== null && <button type="button" className="wb-inspector-close" onClick={() => setSelectedId(null)}>关闭</button>}
          {view === 'legacy' && legacySelected && <button type="button" className="wb-inspector-close" onClick={() => setLegacySelected(null)}>关闭</button>}
        </div>
        <div className="wb-pane-scroll">
          {view === 'v2' && <>
            {selectedId === null && <p className="muted ml2-empty-hint">在中间列表点一行，查看该物料的草稿详情。</p>}
            {selectedId !== null && detailError !== null && <div className="ml2-error">
              <p>{describeError(detailError).text}</p>
              <Button size="sm" variant="secondary" onClick={() => setRefreshToken((value) => value + 1)}>重试</Button>
            </div>}
            {selectedId !== null && detailError === null && !detail && <p className="muted">读取中…</p>}
            {detail && <MaterialV2DetailPanel
              detail={detail}
              options={options}
              onRefresh={() => setRefreshToken((value) => value + 1)}
              onOpenHome={openHomeFolder}
              onOpenMaterial={(materialId) => {
                const listed = list?.items.find((item) => item.materialId === materialId);
                setDrawerMaterial({
                  materialId,
                  materialLabel: listed?.displayName ?? detail?.displayName ?? String(materialId),
                  materialNo: listed?.plmNo ?? detail?.plmNo,
                  rowKey: `material:${materialId}`,
                });
              }}
              onOpenBom={(materialId, revisionId, add) => open({
                kind: 'page',
                title: 'BOM',
                route: `/material/${materialId}?revision=${revisionId}&section=bom${add ? '&add=1' : ''}`,
                closable: true,
              })}
              onPublish={() => startMaterialRelease(detail?.materialId)}
              canRevise={canRevise} canSubmitDraft={canSubmitDraft}
            />}
          </>}
          {view === 'legacy' && <>
            {!legacySelected && <div className="ml2-empty-hint">
              <p>在「历史物料」列表点一行查看只读详情。</p>
              <p>历史物料来自旧台账表，<b>只能查和导出</b>；它与统一物料不是同一身份（同一数字 id 不保证是同一颗料），因此不提供"跳到统一物料"的按钮。</p>
            </div>}
            {legacySelected && <div className="ml2-detail">
              <div className="wb-inspector-title">{legacySelected.name}</div>
              <div className="wb-inspector-subtitle mono">{legacySelected.materialNo ?? '待取号'}</div>
              <div className="ml2-badges"><Badge>{legacySelected.lifecycle}</Badge><Badge tone="gray">历史模型</Badge></div>
              <dl className="wb-detail-list">
                <dt>规格型号</dt><dd>{legacySelected.spec || '—'}</dd>
                <dt>级别 / 供应</dt><dd>{legacySelected.level} / {legacySelected.supplyType}</dd>
                <dt>单位</dt><dd>{legacySelected.unit || '—'}</dd>
                <dt>最新版本</dt><dd>{legacySelected.latestRevision ? `${legacySelected.latestRevision}-${legacySelected.latestMaturity ?? ''}` : '未发布'}</dd>
              </dl>
              <div className="wb-inspector-actions">
                <Button size="sm" variant="secondary" onClick={() => open({ kind: 'object', title: legacySelected.materialNo ? `${legacySelected.materialNo} ${legacySelected.name}` : legacySelected.name, route: `/object?id=${legacySelected.id}`, closable: true })}>
                  <FolderOpen size={13} />打开历史料号对象
                </Button>
              </div>
              <p className="ml2-note"><Info size={14} />历史对象按旧模型只读展示；它的整数 id 与统一物料库的 id 无关，不能互相跳转。</p>
            </div>}
          </>}
        </div>
      </aside>
    </div>}

    <MaterialDrawer
      material={drawerMaterial}
      sourceLabel="物料库 · 物料资料"
      onClose={() => setDrawerMaterial(null)}
      onChanged={() => setRefreshToken((value) => value + 1)}
      onOpenBom={(materialId, revisionId, add) => open({
        kind: 'page',
        title: 'BOM',
        route: `/material/${materialId}?revision=${revisionId}&section=bom${add ? '&add=1' : ''}`,
        closable: true,
      })}
      refreshToken={refreshToken}
      ownerName={user?.displayName || user?.username || '本人'}
      restoreFocus={() => {
        const key = drawerMaterial?.materialId;
        if (key === undefined) return null;
        return Array.from(rootRef.current?.querySelectorAll<HTMLElement>('tr[data-material-row]') ?? [])
          .find((row) => Number(row.dataset.materialRow) === key) ?? null;
      }}
    />



    {options && <MaterialImportModal
      open={importOpen}
      onClose={() => setImportOpen(false)}
      onImported={() => { setImportOpen(false); setLegacyPage(1); setLegacyToken((value) => value + 1); }}
      notify={(message, tone) => toast(message, tone)}
    />}

    {menu && <div className="ml2-context-menu" style={{ left: menu.x, top: menu.y }} role="menu"
      onClick={(event) => event.stopPropagation()}>
      <button type="button" role="menuitem" onClick={copyPicked}>复制引用（{picked.length}）</button>
      <button type="button" role="menuitem" onClick={() => void copyOnePlmNo()}>复制永久号</button>
      <span className="ml2-context-hint">剪切不支持：物料库不移动对象本体</span>
    </div>}

    {options && createOpen && <CreateMaterialDialog
      options={options}
      scope={scope}
      defaultCategory={activeLeaf ?? null}
      pending={pending?.kind === 'single' ? pending : null}
      onPendingChange={syncPending}
      onClose={() => setCreateOpen(false)}
      onOpenHome={openHomeFolder}
      onCreated={(result) => { setCreateOpen(false); afterCreated(result.materialId); }}
    />}

    {options && batchOpen && <BatchCreateDialog
      options={options}
      scope={scope}
      pending={pending?.kind === 'batch' ? pending : null}
      onPendingChange={syncPending}
      onClose={() => setBatchOpen(false)}
      onSubmitted={(result) => {
        setBatchOpen(false);
        setPending(null);
        writePending(scope, null);
        setRefreshToken((value) => value + 1);
        if (result.items[0]) setSelectedId(result.items[0].materialId);
      }}
    />}
  </div>;
}
