import { RevisionImpactButton } from './RevisionImpactButton';
import {feedbackObject} from '../feedbackContext';
import { canRequestMaterialRelease, canDraftOwnRevision } from '../../../shared/release-submit-permission';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Download, FilePlus2, FileText, FolderOpen, FolderPlus, GitBranch, Info, Pencil, Send, Trash2 } from 'lucide-react';
import { download, formatBytes } from '../../api';
import { FileName } from '../../components/FileName';
import { useAuth } from '../../auth';
import { classifyError } from '../workspace/errors';
import { materialFolderApi, type Area, type ContentRights, type VersionLimit, type VersionNode, type WorkspaceNode } from './api';
import { revisionEntryState } from './revisionEntry';
import MaterialUploadDialog, { type MaterialUploadItem, type MaterialUploadResult } from './MaterialUploadDialog';
import FilePreviewDialog from './FilePreviewDialog';
import { useStartMaterialRelease } from '../release/openReleaseCenter';
import { inlineRevisionNumberText, revisionIdentityText, revisionStatusText } from '../revisionPresentation';
import './materialFolder.css';

/** 选中/剪贴板的条目：文件与目录共用一个形状 */
type Entry = { kind: 'folder' | 'file'; id: number; name: string };
const entryKey = (entry: { kind: string; id: number }) => `${entry.kind}:${entry.id}`;

/**
 * 传给工作区的"当前操作目标"。
 *
 * 为什么要把物料/版本/区域/目录一起回传：
 * 顶部上传、新建目录与粘贴都必须落在**这个**目录里，不能再落回外层 Home。
 */
export type MaterialFolderTarget = {
  materialId: number;
  materialLabel: string;
  revisionId: number;
  revisionLabel: string;
  /** 版本状态（draft/frozen/published）：右栏据此在提交后立即显示「在审（已冻结）」 */
  revisionStatus?: string;
  /** 当前具体修订自己的成熟度；空值由界面明确报缺失 */
  maturity?: string | null;
  /** null = 版本根（不能上传，只能选区域） */
  area: Area | null;
  /** null = 区域根；有值 = 区域内的具体子目录 */
  folderId: number | null;
  pathNames: string[];
  canMaintain: boolean;
  reason: string | null;
};

type Props = {
  materialId: number;
  /** 物料号 · 名称；列表页可省略 */
  materialLabel?: string;
   
  materialNo?: string;
  /**
   * 工作区传下来的当前目标（由工作区统一持有，顶部上传/新建目录也认它）。
   * 不传时（物料库/资料库的行内展开）组件自己保留一份目标，操作条照常可用。
   */
  selected?: MaterialFolderTarget | null;
  onSelect?: (target: MaterialFolderTarget | null) => void;
  onChanged?: () => void;
  onOpenPage?: (revisionId: number) => void;
  /**
   * 草稿 BOM 的办理入口（第 10 轮）：一次点击定位到**这颗料、这一版**的 BOM。
   * `add=true` 表示空 BOM 直接打开「新增子件」，false 表示打开已有结构编辑。
   */
  onOpenBom?: (revisionId: number, add: boolean) => void;
  /** 已发布 BOM：交给独立 PublishedBomDialog，不在这里另造导出与树。 */
  onOpenPublishedBom?: (revisionId: number, opener: HTMLElement) => void;
  /** 外部写入（顶部上传/新建目录）后递增：让展开层重新取数，不靠用户手点刷新 */
  refreshToken?: number;
   
  ownerName?: string;
  /**
   * 主抽屉模式：自动展开所有版本、四个版本根项，以及研发/采购下的全部目录。
   * 其他入口保持原来的按需展开，避免每次行内查看都发起整树请求。
   */
  autoExpandAll?: boolean;
};

const AREA_LABEL: Record<Area, string> = { rd: '研发资料', purchase: '采购资料' };

 
export default function MaterialInlineTree({
  materialId, materialLabel, materialNo, selected, onSelect, onChanged, onOpenPage, onOpenBom,
  onOpenPublishedBom, refreshToken, ownerName, autoExpandAll = false,
}: Props) {
  const [localTarget, setLocalTarget] = useState<MaterialFolderTarget | null>(null);
  const [versions, setVersions] = useState<VersionNode[] | null>(null);
  const [versionLimit, setVersionLimit] = useState<VersionLimit | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, { revisionId: number; area: Area | null; folderId: number | null }>>({});
  const [children, setChildren] = useState<Record<string, WorkspaceNode[]>>({});
  const [rights, setRights] = useState<Record<string, ContentRights>>({});
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [selection, setSelection] = useState<Entry[]>([]);
  const [clip, setClip] = useState<{ mode: 'copy' | 'cut'; items: Entry[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{ kind: 'folder'; parentId: number | null; area: Area; value: string } | null>(null);
  const [renaming, setRenaming] = useState<{ entry: Entry; value: string } | null>(null);
  const [upload, setUpload] = useState<{ target: MaterialFolderTarget } | null>(null);
  const [uploadResults, setUploadResults] = useState<MaterialUploadResult[] | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadPending, setUploadPending] = useState(false);
  /** 发布入口：与物料库/物料文件夹页同一个对话框、同一套服务端规则 */
  const startMaterialRelease = useStartMaterialRelease();
  const [preview, setPreview] = useState<{
    revisionId: number;
    file: { id: number; name: string };
    canDownload: boolean;
  } | null>(null);
  const [autoRevealing, setAutoRevealing] = useState(false);
  /**
   * 提交成功后先别重读外层：外层重读会让行内树重新渲染，回执弹窗随之消失。
   * 等用户关掉回执再同步物料行/右栏，仍然不需要手动刷新。
   */

  /** 正在起草的发布版（同一时刻只允许一个请求，防双击建两份） */
  const [revising, setRevising] = useState<number | null>(null);
  /** 版本列表请求序号：换物料/连点刷新时，迟到的旧响应不得覆盖新列表 */
  const versionsEpoch = useRef(0);
  /** 父级 refreshToken 的首次渲染不算"外部写入" */
  const refreshSeen = useRef(false);
  const autoRevealSignature = useRef<string | null>(null);
  const rightsKey = (revisionId: number, area: Area) => `${revisionId}:${area}`;

  const selectedKeys = useMemo(() => new Set(selection.map(entryKey)), [selection]);

  const loadVersions = useCallback(async (mode: 'initial' | 'refresh' = 'initial'): Promise<VersionNode[] | null> => {
    const mine = ++versionsEpoch.current;
    if (mode === 'initial') { setVersions(null); setError(null); }
    try {
      const data = await materialFolderApi.versions(materialId);
      if (mine !== versionsEpoch.current) return null;
      setVersions(data.versions);
      setVersionLimit(data.material.versionLimit);
      setError(null);
      return data.versions;
    } catch (caught) {
      if (mine !== versionsEpoch.current) return null;
      const info = classifyError(caught);
      if (mode === 'initial') setError(info.detail || info.title);
      else setNotice(`版本列表未能刷新：${info.detail || info.title}`);
      return null;
    }
  }, [materialId]);

  useEffect(() => { void loadVersions('initial'); }, [loadVersions]);

   
  useEffect(() => {
    if (!autoExpandAll || !versions) return;
    const signature = `${materialId}:${versions.map((version) => version.revisionId).join(',')}`;
    if (autoRevealSignature.current === signature) return;
    autoRevealSignature.current = signature;
    let cancelled = false;
    setAutoRevealing(true);

    const loadLevel = async (revisionId: number, area: Area | null, folderId: number | null): Promise<WorkspaceNode[]> => {
      const key = `${revisionId}|${area ?? ''}|${folderId ?? ''}`;
      setLoading((current) => new Set(current).add(key));
      try {
        const data = await materialFolderApi.children(materialId, revisionId, {
          area: area ?? undefined,
          folderId,
        });
        if (cancelled) return [];
        setChildren((current) => ({ ...current, [key]: data.nodes }));
        if (area) setRights((current) => ({ ...current, [rightsKey(revisionId, area)]: data.rights }));
        return data.nodes;
      } catch (caught) {
        if (!cancelled) {
          const info = classifyError(caught);
          setNotice(`自动展开未完成：${info.detail || info.title}`);
        }
        return [];
      } finally {
        if (!cancelled) {
          setLoading((current) => {
            const next = new Set(current);
            next.delete(key);
            return next;
          });
        }
      }
    };

    void (async () => {
      try {
        for (const version of versions) {
          if (cancelled) return;
          const versionKey = `v:${version.revisionId}`;
          setExpanded((current) => ({
            ...current,
            [versionKey]: { revisionId: version.revisionId, area: null, folderId: null },
          }));
          const roots = await loadLevel(version.revisionId, null, null);
          const areas = roots
            .filter((node): node is Extract<WorkspaceNode, { kind: 'folder' }> =>
              node.kind === 'folder' && node.system && Boolean(node.area))
            .map((node) => (node.area ?? 'rd') as Area);
          for (const area of [...new Set(areas)]) {
            if (cancelled) return;
            const areaKey = `a:${version.revisionId}:${area}`;
            setExpanded((current) => ({
              ...current,
              [areaKey]: { revisionId: version.revisionId, area, folderId: null },
            }));
            const areaNodes = await loadLevel(version.revisionId, area, null);
            const queue = areaNodes
              .filter((node): node is Extract<WorkspaceNode, { kind: 'folder' }> => node.kind === 'folder')
              .map((node) => node.id);
            while (queue.length > 0 && !cancelled) {
              const folderId = queue.shift()!;
              const nodes = await loadLevel(version.revisionId, area, folderId);
              setExpanded((current) => ({
                ...current,
                [`f:${folderId}`]: { revisionId: version.revisionId, area, folderId },
              }));
              for (const node of nodes) {
                if (node.kind === 'folder') queue.push(node.id);
              }
            }
          }
        }
      } finally {
        if (!cancelled) setAutoRevealing(false);
      }
    })();

    return () => { cancelled = true; };
  }, [autoExpandAll, materialId, versions]);

  const contentKey = (revisionId: number, area: Area | null, folderId: number | null) => `${revisionId}|${area ?? ''}|${folderId ?? ''}`;

  async function ensure(revisionId: number, area: Area | null, folderId: number | null, force = false) {
    const key = contentKey(revisionId, area, folderId);
    if (!force && children[key] !== undefined) return;
    setLoading((current) => new Set(current).add(key));
    try {
      const data = await materialFolderApi.children(materialId, revisionId, { area: area ?? undefined, folderId });
      setChildren((current) => ({ ...current, [key]: data.nodes }));
      if (area) setRights((current) => ({ ...current, [rightsKey(revisionId, area)]: data.rights }));
    } catch (caught) {
      setNotice(classifyError(caught).detail || classifyError(caught).title);
    } finally {
      setLoading((current) => { const next = new Set(current); next.delete(key); return next; });
    }
  }

  async function refresh(revisionId: number, area: Area | null, folderId: number | null) {
    const key = contentKey(revisionId, area, folderId);
    setChildren((current) => { const next = { ...current }; delete next[key]; return next; });
    await ensure(revisionId, area, folderId);
    onChanged?.();
  }

  async function toggle(nodeKey: string, revisionId: number, area: Area | null, folderId: number | null) {
    const open = Boolean(expanded[nodeKey]);
    setExpanded((current) => {
      const next = { ...current };
      if (open) delete next[nodeKey]; else next[nodeKey] = { revisionId, area, folderId };
      return next;
    });
    if (!open) await ensure(revisionId, area, folderId);
  }

  /**
   * 外部写入（提交发布、顶部上传、新建目录）后：
   * - **版本列表一并重读**——第 10 轮反馈：只重读子目录会让同一物料同时显示「草稿」和「冻结（在审）」；
   * - 展开层保留，用户视野不跳。
   */
  useEffect(() => {
    if (refreshToken === undefined) return;
    if (!refreshSeen.current) { refreshSeen.current = true; return; }
    void loadVersions('refresh');
    const entries = Object.values(expanded);
    if (entries.length === 0) return;
    // 保留已展开的内容边读边换：不清空 children，避免切页签/后台同步时树先塌一下
    for (const item of entries) void ensure(item.revisionId, item.area, item.folderId, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshToken]);

  function emit(revisionId: number, area: Area | null, folderId: number | null, pathNames: string[]) {
    const version = versions?.find((item) => item.revisionId === revisionId);
    const editable = Boolean(version?.editable);
    const reason = !editable
      ? (version?.status === 'published' ? '已发布版本只读，不能整理资料' : version?.status === 'frozen' ? '冻结版本只读，不能整理资料' : '当前账号不能维护这个版本')
      : !area ? '请先选择研发资料或采购资料区' : null;
    const next: MaterialFolderTarget = {
      materialId, materialLabel: materialLabel ?? String(materialId),
      revisionId,
      revisionLabel: inlineRevisionNumberText(version?.revisionLabel, version?.status),
      revisionStatus: version?.status,
      maturity: version?.maturity ?? null,
      area, folderId, pathNames,
      canMaintain: editable && area !== null,
      reason,
    };
    setLocalTarget(next);
    onSelect?.(next);
  }

  function selectEntry(entry: Entry, additive: boolean) {
    setSelection((current) => {
      const key = entryKey(entry);
      const exists = current.some((row) => entryKey(row) === key);
      if (!additive) return exists && current.length === 1 ? current : [entry];
      return exists ? current.filter((row) => entryKey(row) !== key) : [...current, entry];
    });
  }

  /** 当前可操作目录：以工作区传下来的目标为准（顶部上传/新建目录也认它） */
  const active = selected === undefined ? localTarget : selected;
  const target = active && active.materialId === materialId ? active : null;
  const targetArea = target?.area ?? null;
  const targetFolder = target?.folderId ?? null;
  const canWrite = Boolean(target?.canMaintain);
  /** 行内树与其它入口同一判据：升版看 material.revise，提交草稿另看动作权限。 */
  const { user: currentUser } = useAuth();
  const canSubmitDraft = canRequestMaterialRelease(currentUser);
  const canRevise = canDraftOwnRevision(currentUser);

  /**
   * 第 10 轮：版本行直接给「升版 / 打开草稿」。
   * - 只对**最新发布版**给升版；历史版只说明"从哪一版起草"，不给假入口；
   * - 已有草稿时按钮改成「打开草稿」，点击只展开该草稿，不再发第二次起草请求；
   * - 权限/维护人/在审的原因就地显示，不藏在 title 里。
   */
  /**
   * 已存在的草稿（含在审冻结）。
   * 有它时不再提供第二次「升版」：草稿可直接打开，冻结的只能查看并等退回，
   * 否则界面会暗示"还能再起一版"，与服务端"同一物料只允许一份草稿"相矛盾。
   */
  const existingDraft = useMemo(
    () => versions?.find((item) => item.status === 'draft' || item.status === 'frozen') ?? null,
    [versions],
  );
  const draftInReview = existingDraft?.status === 'frozen';
  const latestPublished = useMemo(() => {
    const list = (versions ?? []).filter((item) => item.status === 'published');
    if (list.length === 0) return null;
    return list.reduce((best, item) => (item.revisionSeq > best.revisionSeq ? item : best), list[0]!);
  }, [versions]);

  /**
   * 与物料文件夹页、物料库右栏共用同一个资格函数。
   * 行内树只负责把当前版本的版本事实喂给 shared 判据，不再维护第二套文案/优先级。
   */
  const reviseEntry = revisionEntryState({
    canRevise,
    isMaintainer: Boolean(latestPublished?.isMaintainer ?? versions?.find((version) => version.isMaintainer)?.isMaintainer ?? false),
    maintainer: latestPublished?.maintainer ?? versions?.[0]?.maintainer ?? '',
    versions: versions ?? [],
    limitReached: Boolean(versionLimit?.reached),
    limitMessage: versionLimit?.message ?? null,
  });
  const reviseDisabledReason = reviseEntry.reason;

  /**
   * 提交/退回后版本状态会变（草稿→冻结），当前操作目标必须跟着改：
   * 否则右栏还写着「草稿 / 可维护 是」，与行上的「在审（已冻结）」自相矛盾。
   */
  useEffect(() => {
    if (!versions) return;
    const current = selected === undefined ? localTarget : selected;
    if (!current || current.materialId !== materialId) return;
    const version = versions.find((item) => item.revisionId === current.revisionId);
    if (!version) return;
    const label = inlineRevisionNumberText(version.revisionLabel, version.status);
    const editable = version.status === 'draft' && version.isMaintainer;
    const reason = editable
      ? (current.area === null ? '请先选择研发资料或采购资料区' : null)
      : version.status === 'frozen' ? '冻结版本只读，不能整理资料'
        : version.status === 'published' ? '已发布版本只读，不能整理资料'
          : '当前账号不能维护这个版本';
    const next: MaterialFolderTarget = {
      ...current,
      revisionLabel: label,
      revisionStatus: version.status,
      maturity: version.maturity ?? null,
      canMaintain: editable && current.area !== null,
      reason,
    };
    if (label === current.revisionLabel && next.revisionStatus === current.revisionStatus
      && next.maturity === current.maturity
      && next.canMaintain === current.canMaintain && next.reason === current.reason) return;
    setLocalTarget(next);
    onSelect?.(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [versions]);

  function openDraftInline(draft: VersionNode) {
    const key = `v:${draft.revisionId}`;
    setExpanded((current) => ({ ...current, [key]: { revisionId: draft.revisionId, area: null, folderId: null } }));
    void ensure(draft.revisionId, null, null);
    emit(draft.revisionId, null, null, []);
    setNotice(`这颗料已有一份草稿（${draft.revisionLabel ?? `第 ${draft.revisionSeq} 版草稿`}）：已展开；在 BOM 行点「新增子件 / 编辑 BOM」继续。同一颗料同时只允许一份草稿。`);
  }

  async function reviseFrom(version: VersionNode) {
    if (revising !== null) return;
    const blocked = reviseDisabledReason;
    if (blocked) { setNotice(blocked); return; }
    setRevising(version.revisionId); setNotice(null);
    try {
      const result = await materialFolderApi.revise(materialId);
      const list = await loadVersions('refresh');
      const targetId = Number(result.draft.revisionId);
      const targetVersion = list?.find((item) => item.revisionId === targetId);
      setExpanded((current) => ({ ...current, [`v:${targetId}`]: { revisionId: targetId, area: null, folderId: null } }));
      void ensure(targetId, null, null);
      // 起草原位选中新草稿（不靠下一次渲染猜标签）：后续「新增子件」就落在这一版
      const nextTarget: MaterialFolderTarget = {
        materialId,
        materialLabel: materialLabel ?? String(materialId),
        revisionId: targetId,
        revisionLabel: inlineRevisionNumberText(targetVersion?.revisionLabel, targetVersion?.status ?? 'draft'),
        revisionStatus: targetVersion?.status,
        maturity: targetVersion?.maturity ?? null,
        area: null,
        folderId: null,
        pathNames: [],
        canMaintain: true,
        reason: null,
      };
      setLocalTarget(nextTarget);
      onSelect?.(nextTarget);
      if (result.reused) {
        setNotice(`这颗料已有一份草稿（第 ${result.draft.revisionSeq} 版草稿）：已展开继续维护；同一颗料同时只允许一份草稿`);
      } else {
        const from = result.source?.revisionLabel ?? `第 ${result.source?.revisionSeq ?? '?'} 版`;
        setNotice(`已从 ${from} 起草：BOM 带入 ${result.bom?.total ?? 0} 行；研发与采购资料从空开始，正式发布才分配新 A 号`);
      }
    } catch (caught) {
      const info = classifyError(caught);
      setNotice(info.detail || info.title);
    } finally {
      setRevising(null);
    }
  }

  async function createFolder() {
    if (!draft || busy) return;
    const name = draft.value.trim();
    if (!name) { setNotice('目录名不能为空'); return; }
    setBusy(true); setNotice(null);
    try {
      await materialFolderApi.createFolder(materialId, target!.revisionId, { area: draft.area, parentId: draft.parentId, name });
      setDraft(null);
      await refresh(target!.revisionId, draft.area, draft.parentId);
      setNotice(`已建立目录「${name}」`);
    } catch (caught) {
      setNotice(classifyError(caught).detail || classifyError(caught).title);
    } finally { setBusy(false); }
  }

  async function submitUploads(items: MaterialUploadItem[]) {
    const bound = upload?.target;
    if (!bound || !bound.area || items.length === 0) return;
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
        results.push({ key: item.key, name: item.name, ok: false, error: classifyError(caught).detail || classifyError(caught).title });
      }
    }
    setUploadResults(results);
    setUploadPending(false);
    const failed = results.filter((row) => !row.ok);
    if (failed.length === 0) {
      // 文件已落库：先把结果关闭并给出提示；展开层重读失败不能把"上传成功"变成一直挂着的弹窗
      setUpload(null); setUploadResults(null);
      setNotice(`${results.length} 个文件已上传到${bound.pathNames.join(' / ') || '资料区'}`);
      try { await refresh(bound.revisionId, bound.area, bound.folderId); } catch { /* 展开层下次刷新再对齐 */ }
    } else {
      setUploadError(`有 ${failed.length} 个文件未上传：只重试这些文件即可`);
    }
  }

  async function doPaste() {
    if (!clip || !target?.area || busy) return;
    setBusy(true); setNotice(null);
    try {
      const result = await materialFolderApi.transfer(materialId, target.revisionId, {
        mode: clip.mode, targetFolderId: target.folderId, items: clip.items.map(({ kind, id }) => ({ kind, id })),
      });
      if (result.mode === 'cut') setClip(null);
      await refresh(target.revisionId, target.area, target.folderId);
      setNotice(result.mode === 'copy'
        ? `已复制 ${result.requested} 项到当前目录（新增 ${result.folders} 个目录、${result.files} 个文件引用）`
        : `已剪切 ${result.requested} 项到当前目录`);
    } catch (caught) {
      setNotice(classifyError(caught).detail || classifyError(caught).title);
    } finally { setBusy(false); }
  }

  async function doRename() {
    if (!renaming || !target?.area || busy) return;
    const name = renaming.value.trim();
    if (!name) { setNotice('名称不能为空：已保留原名'); return; }
    setBusy(true); setNotice(null);
    try {
      if (renaming.entry.kind === 'folder') await materialFolderApi.renameFolder(materialId, target.revisionId, renaming.entry.id, name);
      else await materialFolderApi.renameFile(materialId, target.revisionId, renaming.entry.id, name);
      setRenaming(null);
      await refresh(target.revisionId, target.area, target.folderId);
      setNotice('已改名');
    } catch (caught) {
      setNotice(classifyError(caught).detail || classifyError(caught).title);
    } finally { setBusy(false); }
  }

  async function doDelete(entry: Entry) {
    if (!target?.area || busy) return;
    if (!window.confirm(`确认删除「${entry.name}」？此操作不可撤销。`)) return;
    setBusy(true); setNotice(null);
    try {
      if (entry.kind === 'folder') await materialFolderApi.deleteFolder(materialId, target.revisionId, entry.id);
      else await materialFolderApi.deleteFile(materialId, target.revisionId, entry.id);
      setSelection((current) => current.filter((row) => entryKey(row) !== entryKey(entry)));
      await refresh(target.revisionId, target.area, target.folderId);
      setNotice('已删除');
    } catch (caught) {
      setNotice(classifyError(caught).detail || classifyError(caught).title);
    } finally { setBusy(false); }
  }

  async function downloadFile(node: { id: number; name: string }, revisionId: number) {
    setNotice(null);
    try {
      await download(materialFolderApi.downloadUrl(materialId, revisionId, node.id), node.name);
    } catch (caught) {
      const info = classifyError(caught);
      setNotice(`下载被拒绝：${info.detail || info.title}`);
      if (target?.area) await refresh(revisionId, target.area, target.folderId);
    }
  }

  if (error) return <div className="mf-inline"><span className="field-error">{error}</span></div>;
  if (!versions) return <div className="mf-inline muted">正在展开…</div>;

  const rowStyle = (depth: number) => ({ paddingLeft: 6 + depth * 16 });
  const arrow = (open: boolean, onClick: () => void, label: string) => (
    <button type="button" className="link-button mf-inline-arrow" aria-label={label} aria-expanded={open}
      onClick={(event) => { event.stopPropagation(); onClick(); }}>
      {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
    </button>
  );

  return <div className="mf-inline">
    {notice && <div className="mf-inline-row" role="status" data-testid="inline-notice"><Info size={13} /><span>{notice}</span></div>}
    {autoRevealing && <div className="mf-inline-row mf-inline-auto-reveal" role="status" data-testid="inline-auto-revealing">
      <Info size={13} /><span>正在展开各版本、四类根项与研发/采购深目录…</span>
    </div>}

    {/* 当前操作目标 + 直接操作条：与顶部上传/新建目录共用同一个目标 */}
    <div className="mf-inline-toolbar" data-testid="inline-toolbar">
      <span className="mf-inline-target">
        {target
          ? <>目标：<b>{target.revisionLabel}</b>{target.pathNames.length > 0 && <> / {target.pathNames.join(' / ')}</>}{target.folderId === null && target.area ? '（区域根）' : ''}</>
          : '未选择目录：点一下研发/采购资料或其中的子目录'}
      </span>
      {target?.reason && <span className="muted">{target.reason}</span>}
      {target && canSubmitDraft && <button type="button" className="link-button" data-testid="inline-publish"
        onClick={() => startMaterialRelease(materialId)}><Send size={12} />发布</button>}
      {canWrite && <>
        <button type="button" className="link-button" disabled={busy}
          onClick={() => setDraft({ kind: 'folder', parentId: targetFolder, area: targetArea!, value: '' })}><FolderPlus size={12} />新建目录</button>
        <button type="button" className="link-button" disabled={busy}
          onClick={() => { setUploadResults(null); setUploadError(null); setUpload({ target: target! }); }}><FilePlus2 size={12} />上传</button>
      </>}
      {selection.length > 0 && <>
        <span className="muted">已选 {selection.length} 项</span>
        <button type="button" className="link-button" disabled={!canWrite || busy}
          onClick={() => { setClip({ mode: 'copy', items: selection }); setNotice(`已复制 ${selection.length} 项`); }}>复制</button>
        <button type="button" className="link-button" disabled={!canWrite || busy}
          onClick={() => { setClip({ mode: 'cut', items: selection }); setNotice(`已剪切 ${selection.length} 项`); }}>剪切</button>
        {selection.length === 1 && <>
          <button type="button" className="link-button" disabled={!canWrite || busy}
            onClick={() => setRenaming({ entry: selection[0], value: selection[0].name })}><Pencil size={12} />改名</button>
          <button type="button" className="link-button" disabled={!canWrite || busy}
            onClick={() => void doDelete(selection[0])}><Trash2 size={12} />删除</button>
        </>}
      </>}
      {clip && <button type="button" className="link-button" disabled={!canWrite || busy} onClick={() => void doPaste()}>
        粘贴 {clip.items.length} 项{targetFolder === null ? '到区域根' : '到当前目录'}
      </button>}
    </div>

    {draft && <div className="mf-inline-row" data-testid="inline-new-folder">
      <FolderPlus size={13} />
      <input className="mf-inline-input" autoFocus value={draft.value} placeholder="新目录名称"
        onChange={(event) => setDraft({ ...draft, value: event.target.value })}
        onKeyDown={(event) => { if (event.key === 'Enter') void createFolder(); if (event.key === 'Escape') setDraft(null); }} />
      <button type="button" className="link-button" disabled={busy} onClick={() => void createFolder()}>确定</button>
      <button type="button" className="link-button" onClick={() => setDraft(null)}>取消</button>
    </div>}

    {renaming && <div className="mf-inline-row" data-testid="inline-rename">
      <Pencil size={13} />
      <input className="mf-inline-input" autoFocus value={renaming.value}
        onChange={(event) => setRenaming({ ...renaming, value: event.target.value })}
        onKeyDown={(event) => { if (event.key === 'Enter') void doRename(); if (event.key === 'Escape') setRenaming(null); }} />
      <button type="button" className="link-button" disabled={busy} onClick={() => void doRename()}>确定</button>
      <button type="button" className="link-button" onClick={() => setRenaming(null)}>取消</button>
    </div>}

    {versions.map((version) => {
      const vk = `v:${version.revisionId}`;
      const vOpen = Boolean(expanded[vk]);
      const isTarget = target?.revisionId === version.revisionId && target.area === null;
      return <div key={vk} className="mf-inline-block">
        <div className={`mf-inline-row mf-inline-version-row ${isTarget ? 'mf-inline-selected' : ''}`} role="button" tabIndex={0} data-testid={`inline-version-${version.revisionId}`} data-feedback-object={feedbackObject(materialId,version.revisionId)}
          onClick={() => { emit(version.revisionId, null, null, []); void ensure(version.revisionId, null, null); setExpanded((cur) => ({ ...cur, [vk]: { revisionId: version.revisionId, area: null, folderId: null } })); setSelection([]); }}>
          {arrow(vOpen, () => void toggle(vk, version.revisionId, null, null), `${vOpen ? '收起' : '展开'}版本`)}
          <FolderOpen size={13} />
          {/*
            版本行：当前版本的真永久号、实际修订号和自身成熟度一次显示为
            `P00001 A010 T1`。草稿没有 A 号时只写“草稿”，不从物料或父版推断。
          */}
          <b>{version.name || materialLabel || '（无名称）'}</b>
          <span className="mono mf-inline-no" data-testid={`inline-version-no-${version.revisionId}`}>
            {revisionIdentityText({
              materialNo,
              revisionLabel: version.revisionLabel,
              status: version.status,
              maturity: version.maturity,
            })}
          </span>
          <span className="muted" data-testid={`inline-version-status-${version.revisionId}`}>
            {[revisionStatusText(version.status),
              `文件 ${version.fileCount}/${version.fileLimit}`].filter(Boolean).join(' · ')}
          </span>
          {/*
            R10：版本行直接给本版 ERP 码，和版本号/T 成熟度分开呈现。
            没有本版码时也说“无本版码”，不拿物料其它版本的码冒充。
          */}
          <span className="mf-inline-erp" data-testid={`inline-version-erp-${version.revisionId}`}>
            {[
              version.erpCodes?.validation
                ? `${version.erpCodes.validation.label} ${version.erpCodes.validation.code}`
                  + (version.erpCodes.validation.role === 'history' ? '（历史）' : '')
                : null,
              version.erpCodes?.production
                ? `${version.erpCodes.production.label} ${version.erpCodes.production.code}`
                  + (version.erpCodes.production.role === 'history' ? '（历史）' : '')
                : null,
            ].filter(Boolean).join(' · ') || '本版无 ERP 码'}
          </span>
          {version.status === 'published' && latestPublished?.revisionId === version.revisionId && (
            existingDraft
              ? <button type="button" className="link-button mf-inline-action" data-testid={`inline-open-draft-${version.revisionId}`}
                onClick={(event) => {
                  event.stopPropagation();
                  if (draftInReview) {
                    if (onOpenPage) onOpenPage(existingDraft.revisionId);
                    else openDraftInline(existingDraft);
                  }
                  else openDraftInline(existingDraft);
                }}>
                  <FileText size={12} />{draftInReview ? '查看在审草稿' : '打开草稿'}
                </button>
              : <button type="button" className="link-button mf-inline-action" data-testid={`inline-revise-${version.revisionId}`}
                disabled={reviseEntry.action !== 'revise' || revising !== null}
                onClick={(event) => { event.stopPropagation(); void reviseFrom(version); }}>
                  <GitBranch size={12} />{revising === version.revisionId ? '起草中…' : reviseEntry.label}
                </button>
          )}
          {version.status === 'published' && latestPublished && latestPublished.revisionId !== version.revisionId
            && <span className="mf-inline-hint">历史版本只读；从最新版 {latestPublished.revisionLabel ?? '（未发号）'} 的「升版」起草</span>}
          {version.status === 'frozen' && <span className="mf-inline-hint">在审冻结：退回后可继续，不能直接修改</span>}
          {version.status === 'draft' && <span className="mf-inline-hint">草稿：展开后在 BOM 行新增/编辑</span>}
          {version.status === 'published' && latestPublished?.revisionId === version.revisionId && !existingDraft && !reviseDisabledReason
            && <span className="mf-inline-hint">从这一版起草：BOM 带入，资料从空开始</span>}
        </div>
        {version.status === 'published' && latestPublished?.revisionId === version.revisionId && !existingDraft && reviseDisabledReason
          && <div className="mf-inline-reason" data-testid={`inline-revise-reason-${version.revisionId}`}>{reviseDisabledReason}</div>}
        {vOpen && <div className="mf-inline-children" style={{ marginLeft: 16 }}>
          {(children[contentKey(version.revisionId, null, null)] ?? []).map((node) => {
            if (node.kind === 'bom' || node.kind === 'parents') {
              const isBom = node.kind === 'bom';
              const canEditBom = isBom && version.status === 'draft' && version.editable && node.readable !== false && Boolean(onOpenBom);
              const canViewPublishedBom = isBom && version.status === 'published' && node.available
                && node.readable !== false && Boolean(onOpenPublishedBom);
              const bomRows = node.count ?? 0;
              return <div key={node.kind} className={`mf-inline-row ${node.available ? '' : 'muted'}`} style={rowStyle(0)}
                data-node-kind={node.kind}>
                <span>{node.name}：{node.available ? `${bomRows} 行` : node.gap}</span>
                {!isBom && node.readable !== false && <RevisionImpactButton materialId={materialId} revisionId={version.revisionId} />}
                {canEditBom && <button type="button" className="link-button mf-inline-action"
                  data-testid={`inline-bom-${version.revisionId}`}
                  onClick={(event) => { event.stopPropagation(); onOpenBom!(version.revisionId, bomRows === 0); }}>
                  {bomRows === 0 ? <><FilePlus2 size={12} />新增子件</> : <><Pencil size={12} />编辑 BOM</>}
                </button>}
                {canViewPublishedBom && <button type="button" className="link-button mf-inline-action"
                  data-testid={`inline-published-bom-${version.revisionId}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenPublishedBom!(version.revisionId, event.currentTarget);
                  }}>
                  <GitBranch size={12} />查看已发布 BOM
                </button>}
                {isBom && version.status === 'draft' && !version.editable
                  && <span className="mf-inline-hint">只读：你不是当前维护人</span>}
                {isBom && version.status === 'frozen' && <span className="mf-inline-hint">在审冻结，退回后可继续</span>}
              </div>;
            }
            if (node.kind !== 'folder') return null;
            if (!node.system) return null; // 版本根下只有两个固定区域
            const area = (node.area ?? 'rd') as Area;
            const ak = `a:${version.revisionId}:${area}`;
            const aOpen = Boolean(expanded[ak]);
            const areaTarget = target?.revisionId === version.revisionId && target.area === area && target.folderId === null;
            const areaRight = rights[rightsKey(version.revisionId, area)];
            const areaReason = areaRight?.areas[area]?.visible === false ? areaRight.areas[area].reason : null;
            return <div key={ak} className="mf-inline-block" data-feedback-object={feedbackObject(materialId,version.revisionId,area)}>
              <div className={`mf-inline-row ${areaTarget ? 'mf-inline-selected' : ''}`} role="button" tabIndex={0} data-testid={`inline-area-${area}`}
                data-node-kind="area"
                onClick={() => { emit(version.revisionId, area, null, [AREA_LABEL[area]]); void ensure(version.revisionId, area, null); setExpanded((cur) => ({ ...cur, [ak]: { revisionId: version.revisionId, area, folderId: null } })); setSelection([]); }}>
                {arrow(aOpen, () => void toggle(ak, version.revisionId, area, null), `${aOpen ? '收起' : '展开'}${AREA_LABEL[area]}`)}
                <FolderOpen size={13} />
                <b>{node.name}</b>
                <span className="muted">{node.locked ? (node.reason ?? '无内容权限') : `${node.fileCount} 个文件`}</span>
                {areaReason && <span className="mf-inline-hint">{areaReason}</span>}
              </div>
              {aOpen && <div className="mf-inline-children" style={{ marginLeft: 16 }}>
                {renderChildren(version.revisionId, area, null, 0)}
                {(children[contentKey(version.revisionId, area, null)] ?? []).length === 0 && !loading.has(contentKey(version.revisionId, area, null))
                  && <div className="mf-inline-empty">该区域为空；选中它后可直接用顶部「上传」，第一份文件会落在这里。</div>}
              </div>}
            </div>;
          })}
        </div>}
      </div>;
    })}
    {versions.length === 0 && <div className="mf-inline muted">该物料还没有版本</div>}



    <MaterialUploadDialog
      open={upload !== null}
      target={upload?.target ?? null}
      ownerName={ownerName ?? '本人'}
      pending={uploadPending}
      error={uploadError}
      results={uploadResults}
      onClose={() => { setUpload(null); setUploadResults(null); setUploadError(null); }}
      onSubmit={(items) => void submitUploads(items)}
    />
    <FilePreviewDialog
      open={preview !== null}
      materialId={materialId}
      revisionId={preview?.revisionId ?? 0}
      file={preview?.file ?? null}
      canDownload={preview?.canDownload ?? false}
      onDownload={(file) => {
        if (preview) void downloadFile(file, preview.revisionId);
      }}
      onClose={() => {
        const fileId = preview?.file.id;
        setPreview(null);
        if (fileId === undefined) return;
        window.setTimeout(() => {
          document.querySelector<HTMLElement>(`[data-testid="inline-file-${fileId}"]`)?.focus();
        }, 0);
      }}
    />
  </div>;

  function renderChildren(revisionId: number, area: Area, folderId: number | null, depth: number): ReactNode {
    const key = contentKey(revisionId, area, folderId);
    const nodes = children[key] ?? [];
    if (loading.has(key) && nodes.length === 0) return <div className="mf-inline-empty">正在读取…</div>;
    return nodes.map((node) => {
      if (node.kind !== 'folder' && node.kind !== 'file') return null;
      if (node.kind === 'folder') {
        const fk = `f:${node.id}`;
        const open = Boolean(expanded[fk]);
        const isTarget = target?.revisionId === revisionId && target.area === area && target.folderId === node.id;
        return <div key={fk} className="mf-inline-block">
          <div className={`mf-inline-row ${isTarget ? 'mf-inline-selected' : ''}`} role="button" tabIndex={0} data-testid={`inline-folder-${node.id}`}
            data-node-kind="folder"
            style={rowStyle(depth)}
            onClick={() => {
              emit(revisionId, area, node.id, [AREA_LABEL[area], node.name]);
              void ensure(revisionId, area, node.id);
              setExpanded((cur) => ({ ...cur, [fk]: { revisionId, area, folderId: node.id } }));
              setSelection([]);
            }}>
            {arrow(open, () => void toggle(fk, revisionId, area, node.id), `${open ? '收起' : '展开'}${node.name}`)}
            <FolderOpen size={13} />
            <span>{node.name}</span>
            <span className="muted">{node.locked ? (node.reason ?? '无内容权限') : `${node.fileCount} 个文件`}</span>
          </div>
          {open && <div className="mf-inline-children" style={{ marginLeft: 16 }}>
            {renderChildren(revisionId, area, node.id, depth + 1)}
            {(children[contentKey(revisionId, area, node.id)] ?? []).length === 0 && !loading.has(contentKey(revisionId, area, node.id))
              && <div className="mf-inline-empty">空目录</div>}
          </div>}
        </div>;
      }
      const entry: Entry = { kind: 'file', id: node.id, name: node.name };
      const picked = selectedKeys.has(entryKey(entry));
      const areaRight = rights[rightsKey(revisionId, area)];
      const canDownload = areaRight ? areaRight.areas[area]?.download !== false : true;
      const canPreview = node.capabilities.preview && (areaRight ? areaRight.areas[area]?.preview !== false : true);
      return <div key={`file-${node.id}`} className={`mf-inline-row ${picked ? 'mf-inline-selected' : ''}`} role="button" tabIndex={0}
        style={rowStyle(depth)} data-testid={`inline-file-${node.id}`} data-feedback-object={feedbackObject(materialId,revisionId,area,node.id)}
        data-node-kind="file"
        onClick={(event) => { selectEntry(entry, event.ctrlKey || event.metaKey); }}
        onDoubleClick={() => {
          if (canPreview) setPreview({ revisionId, file: node, canDownload });
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && canPreview) {
            event.preventDefault();
            setPreview({ revisionId, file: node, canDownload });
          }
        }}>
        <FileText size={13} />
        <FileName name={node.name} />
        <span className="muted">{formatBytes(node.size)}</span>
        {canPreview
          ? <button type="button" className="link-button" data-testid={`inline-preview-${node.id}`}
            onClick={(event) => {
              event.stopPropagation();
              setPreview({ revisionId, file: node, canDownload });
            }}>
            <FileText size={12} />预览
          </button>
          : <span className="mf-inline-hint">只读元数据，当前无权预览内容</span>}
        {canDownload
          ? <button type="button" className="link-button" onClick={(event) => { event.stopPropagation(); void downloadFile(node, revisionId); }}>
            <Download size={12} />下载
          </button>
          : <span className="mf-inline-hint">{areaRight?.areas[area]?.reason ?? '无下载授权'}</span>}
      </div>;
    });
  }
}
