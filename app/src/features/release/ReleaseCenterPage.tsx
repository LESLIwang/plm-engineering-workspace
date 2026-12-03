import { canRequestMaterialRelease } from '../../../shared/release-submit-permission';
import { canStartCustomFlow } from '../../../shared/flow-center';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, BadgeCheck, CheckCircle2, ClipboardCheck, GitBranch, Layers, RotateCcw, Send, ShieldCheck, Tag, Undo2 } from 'lucide-react';
import { ApiError, download } from '../../api';
import { Badge, Button, EmptyState, Field, Input, LoadingBlock, Modal, PageHeader, useToast } from '../../components/ui';
import { clearDraft, draftKey, readDraft, writeDraft } from '../../components/formDraft';
import { useAuth } from '../../auth';
import ReleaseDialog from './ReleaseDialog';
import { useTabs } from '../../components/tabs';
import { releaseApi } from './api';
import { notifyReleaseChanged, subscribeReleaseChanged } from './events';
import { ReleaseLoadController, type ReleaseLoadSnapshot } from './loadState';
import { maturityErpApi, type ErpDetail, type ErpQueueItem } from './maturityErpApi';
import {
  maturityApi,
  revisionTargetOf,
  type ChildTaskQueue,
  type MaturityRevisionChoice,
  type MaturityRevisionMaterial,
  type MaturityTask,
  type MaturityTaskBoard,
} from '../materialFolder/maturityApi';
import { parentBomApi, type ParentBomQueue, type ParentBomTask } from './parentBomApi';
import SwitchReadinessDialog from './SwitchReadinessDialog';
import SwitchExecuteDialog from './SwitchExecuteDialog';
import FirstCodeDialog from './FirstCodeDialog';
import { switchApi, type SwitchExecutionQueueItem, type SwitchQueueItem } from './switchApi';
import { revisionMaturityText, revisionStatusText } from '../revisionPresentation';
import {
  ITEM_STATUS_LABEL, type ErpRecheckQueueItem, type LegacyFirstQueueItem, type ReleaseItem,
  type ReleasePublishQueueItem, type ReleaseRequest, type ReleaseTodos,
} from './types';
import ErpBatchPage from '../erp/ErpBatchPage';
import { WorkflowStudio } from './WorkflowStudio';
import MaturityPanel from '../materialFolder/MaturityPanel';
import { ApplicantProgressTrail } from './ApplicantProgressTrail';
import './release.css';

const fmt = (value?: string | null) => value
  ? new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value))
  : '—';

/** 试产 ERP 核对表单：业务时点用 datetime-local，提交前转 ISO */
type CheckForm = {
  requestKey: string;
  validationOk: boolean;
  productionState: 'missing' | 'existing';
  productionCode: string;
  /** 续核时必须重新选择，空串表示“还没选” */
  result: '' | 'verified' | 'pending_evidence' | 'mismatch';
  basis: string;
  note: string;
  businessAt: string;
};

const pad2 = (value: number) => String(value).padStart(2, '0');
const toLocalInput = (date: Date) => `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;

/** 右侧「选中对象」面板的数据；只由当前队列行构造，不另存业务状态 */
type InspectView = {
  /** 选中行的唯一键：用于表格行高亮与后台重读后回填，不靠标题猜 */
  key?: string;
  title: string; sub?: string; queue: string;
  facts: Array<[string, string]>;
  actions?: Array<{ label: string; run: () => void; tone?: 'primary' | 'danger' | 'secondary'; disabled?: boolean }>;
};

 
export default function ReleaseCenterPage({ route = '' }: { route?: string }) {
  /**
   * G3：发起动作只给有 `material.publish` 的账号。
   * 待办页本身对只读账号仍然可读（他们能看到自己没有任何提交），但不会出现"点了才报 403"的按钮。
   */
  const { user } = useAuth();
  const canSubmitDraft = canRequestMaterialRelease(user);
  const canPublish = Boolean(user && (user.isAdmin || user.permissions.includes('material.publish')));
  const canStartCustom = canStartCustomFlow(user);
  const { toast } = useToast();
  const [data, setData] = useState<ReleaseTodos | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [composeOpen, setComposeOpen] = useState(false);
  const { open: openTab } = useTabs();
  type Area = 'start' | 'mine' | 'tasks' | 'erp' | 'design';
  const [pickedArea, setArea] = useState<Area | null>(null);
  const [originMaterial, setOriginMaterial] = useState<number | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(route.split('?')[1]);
    if (params.get('action') !== 'release') return;
    const id = Number(params.get('materialId'));
    if (Number.isSafeInteger(id) && id > 0) {
      setOriginMaterial(id); setArea('start'); setComposeOpen(true);
      openTab({kind:'page', title:'流程中心', route:'/release-center', closable:true});
    }
  }, [route, openTab]);
  function startRelease() { setOriginMaterial(null); setComposeOpen(true); }
  const [returning, setReturning] = useState<ReleaseItem | null>(null);
  const [returnComment, setReturnComment] = useState('');
  const returnDraftKey = draftKey('plm.draft.returnComment.v1', returning?.itemId ?? 'none');

  function openReturn(item: ReleaseItem) {
    setReturning(item);
    setReturnComment(readDraft<string>(draftKey('plm.draft.returnComment.v1', item.itemId)) ?? '');
  }

  useEffect(() => {
    if (!returning) return;
    writeDraft(returnDraftKey, returnComment);
  }, [returnDraftKey, returnComment, returning]);
  const [returnError, setReturnError] = useState<string | null>(null);
  const [approving, setApproving] = useState<ReleaseItem | null>(null);
  const [approveComment, setApproveComment] = useState('');
  const [approveError, setApproveError] = useState<string | null>(null);
  const [publishing, setPublishing] = useState<ReleasePublishQueueItem | null>(null);
  const [publishComment, setPublishComment] = useState('');
  const [rechecking, setRechecking] = useState<ErpRecheckQueueItem | null>(null);
  const [recheckBasis, setRecheckBasis] = useState('');
  const [recheckError, setRecheckError] = useState<string | null>(null);
  const [erpReturning, setErpReturning] = useState<ErpRecheckQueueItem | null>(null);
  const [erpReturnComment, setErpReturnComment] = useState('');
  const [erpReturnError, setErpReturnError] = useState<string | null>(null);
  const [legacyFirsting, setLegacyFirsting] = useState<LegacyFirstQueueItem | null>(null);
  const [legacyFirstBasis, setLegacyFirstBasis] = useState('');
  const [legacyFirstError, setLegacyFirstError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState<number | null>(null);
  /**
   * 补修1：正式工作页改成「分区队列 → 列表 → 选中对象详情」。
   * 队列只切显示，不改任何数据与动作；默认落在当前账号最该办的那一队。
   */
  const [queue, setQueue] = useState<string>('approve');
  const [inspect, setInspect] = useState<InspectView | null>(null);
  /** 后台重读中（不清空列表，不打断选中与滚动） */
  const [refreshing, setRefreshing] = useState(false);
  /** 首屏读取和后台重读会重叠；请求顺序与加载状态分别管理。 */
  const loadController = useRef<ReleaseLoadController<ReleaseTodos> | null>(null);
  if (loadController.current === null) loadController.current = new ReleaseLoadController<ReleaseTodos>();
  /** 当前选中的键；后台重读后据此在新数据里重建右栏 */
  const inspectRef = useRef<InspectView | null>(null);
  inspectRef.current = inspect;

  /**
   * 试产核对 / 换绑核查 / 执行切换只给**角色**具备 erp.confirm 的物料管理员。
   * 以服务端 `/mr/todos` 的 `canRecheck`（按 role_permissions 严格判）为准，
   * 不在端侧用 isAdmin/permissions 猜——否则 isAdmin 会先渲染区块再吃 403（step2/T 的 O2）。
   */
  const canErpCheck = Boolean(data?.canRecheck);
  const [maturityQueue, setMaturityQueue] = useState<ErpQueueItem[] | null>(null);
  /** 第八段：父 BOM 同步待办（物料管理员；只登记人工回读） */
  const [parentBomQueue, setParentBomQueue] = useState<ParentBomQueue | null>(null);
  const [parentBomError, setParentBomError] = useState<string | null>(null);
  const [parentBomTarget, setParentBomTarget] = useState<ParentBomTask | null>(null);
  const [parentBomForm, setParentBomForm] = useState({ receiptNo: '', readback: '' });
  const [parentBomFormError, setParentBomFormError] = useState<string | null>(null);
  const [parentBomBusy, setParentBomBusy] = useState(false);
  const [maturityDenied, setMaturityDenied] = useState(false);
  const [maturityError, setMaturityError] = useState<string | null>(null);
  const [checking, setChecking] = useState<ErpDetail | null>(null);
  const [checkForm, setCheckForm] = useState<CheckForm>({
    requestKey: '', validationOk: true, productionState: 'missing', productionCode: '',
    result: 'verified', basis: '', note: '', businessAt: toLocalInput(new Date()),
  });
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checkBusy, setCheckBusy] = useState(false);
  const [viewingCheck, setViewingCheck] = useState<ErpDetail | null>(null);

  /** 其他类别生产码：可见表单（替代逐个 window.prompt）。 */
  const [manualCodeRow, setManualCodeRow] = useState<ErpQueueItem | null>(null);
  const [manualCodeForm, setManualCodeForm] = useState({ erpCode: '', basis: '', businessAt: '' });
  const [manualCodeError, setManualCodeError] = useState<string | null>(null);
  const [manualCodeBusy, setManualCodeBusy] = useState(false);

  /** 第三段：§9 换绑前核查（物料管理员登记；NPI 记处置） */
  const canDispose = Boolean(user && (user.isAdmin || user.permissions.includes('material.approve')));
  const roleLooksSqe = /(^|[-_\s])sqe($|[-_\s])|质量/i.test(`${user?.roleCode ?? ''} ${user?.roleName ?? ''}`);
  const canUseMaturityChanges = Boolean(user && (canDispose || canPublish || roleLooksSqe));
  const canOpenStartArea = Boolean(canStartCustom || canSubmitDraft || canDispose);
  const [maturityChangeSummary, setMaturityChangeSummary] = useState({ initiated: 0, sqe: 0 });
  const applyMaturityChangeSummary = useCallback((summary: { initiated: number; sqe: number }) => {
    setMaturityChangeSummary(summary);
  }, []);
  const [switchAppId, setSwitchAppId] = useState<number | null>(null);
  const [switchQueue, setSwitchQueue] = useState<SwitchQueueItem[] | null>(null);
  const [childQueue, setChildQueue] = useState<ChildTaskQueue | null>(null);
  const [childQueueError, setChildQueueError] = useState<string | null>(null);
  const [childBusy, setChildBusy] = useState<number | null>(null);
  const [switchQueueError, setSwitchQueueError] = useState<string | null>(null);

  /** 第四段：生产执行版切换（物料管理员；隔离演练） */
  const [execQueue, setExecQueue] = useState<SwitchExecutionQueueItem[] | null>(null);
  const [execQueueError, setExecQueueError] = useState<string | null>(null);
  const [execAppId, setExecAppId] = useState<number | null>(null);

  /** 第五段：普通 3 类首次取得 1 码 */
  const [firstCodeAppId, setFirstCodeAppId] = useState<number | null>(null);

  const doPublishRevision = async (itemId: number, name: string) => {
    setBusy(true);
    try {
      const result = await releaseApi.publishRevision(itemId);
      toast(result.alreadyPublished
        ? `${name} 的 ${result.revisionLabel} 之前已发布，本次没有新建任何记录`
        : `${name} 已发布 ${result.revisionLabel}：沿用原 ERP 码 ${result.erpCode}；本颗办结（办理人：你，NPI；版本 ${result.nextStep.versionText}）`);
      notifyReleaseChanged();
      await load('refresh');
    } catch (caught) {
      const info = caught instanceof ApiError ? caught.message : (caught instanceof Error ? caught.message : '发布失败');
      toast(info, 'error');
    } finally { setBusy(false); }
  };

  /**
   * `mode='refresh'` 是**后台重读**：不清列表、不显示整页加载块，
   * 因此不会把滚动位置和"选中哪一行"打回原点；失败静默，保留上一次可用结果。
   */
  const load = useCallback(async (mode: 'initial' | 'refresh' = 'initial') => {
    const controller = loadController.current!;
    const applySnapshot = (snapshot: ReleaseLoadSnapshot<ReleaseTodos>) => {
      setData(snapshot.data);
      setLoading(snapshot.loading);
      setError(snapshot.error);
      setRefreshing(snapshot.refreshing);
    };
    const { sequence, snapshot } = controller.start(mode);
    applySnapshot(snapshot);
    try {
      const next = await releaseApi.todos();
      applySnapshot(controller.resolve(sequence, next));
    } catch (caught) {
      applySnapshot(controller.reject(sequence, caught));
    } finally {
      applySnapshot(controller.finish(sequence));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  /**
   * 补修1：待办要跟原单同步，覆盖三种入口——
   * 同页其它组件（提交回执）、**同一浏览器的另一个页签**（Home 里重提）、
   * 以及切回本窗口/本页签（审批人可能来自另一台电脑，本机没有跨页签标记可依）。
   * 一律后台重读，不整页刷新；选中行按 itemId 在新数据里回填。
   */
  useEffect(() => {
    return subscribeReleaseChanged(() => { void load('refresh'); }, { resumeAlways: true });
  }, [load]);

  /* ── 右栏详情：三处列表共用同一套构造，后台重读后按 itemId 重建 ── */

  function approveInspect(item: ReleaseItem): InspectView {
    return {
      key: `approve-${item.itemId}`,
      title: item.name,
      sub: `${item.plmNo ?? '未发号'} · 版本 ${item.revisionLabel ?? '草稿'} · ${revisionMaturityText(item.maturity)} · ${revisionStatusText(item.revisionStatus)} · ${item.requestNo}`,
      queue: 'approve',
      facts: [
        ['状态', ITEM_STATUS_LABEL[item.status] ?? item.status],
        ['版本状态', revisionStatusText(item.revisionStatus)],
        ['版本成熟度', revisionMaturityText(item.maturity)],
        ['提交人', item.submittedBy ?? '—'],
        ['提交时间', fmt(item.submittedAt)],
        ['提交次数', `第 ${item.submitCount} 次`],
        ['研发 / 采购', `${item.snapshot?.rdFiles.length ?? 0} / ${item.snapshot?.purchaseFiles.length ?? 0} 份`],
        ['首审人', item.approverName ?? '未登记'],
        ...(item.jointRole ? [['联合申请', item.jointRole === 'root' ? '父件（根）' : '子件'] as [string, string]] : []),
        ...(item.dependencies?.reason ? [['等待子件', item.dependencies.reason] as [string, string]] : []),
      ],
      actions: [
        { label: '同意这一颗', tone: 'primary', disabled: Boolean(item.dependencies?.blocked), run: () => { setApproving(item); setApproveComment(''); } },
        { label: '退回这一颗', tone: 'danger', run: () => openReturn(item) },
      ],
    };
  }

  function publishInspect(row: ReleasePublishQueueItem): InspectView {
    return {
      key: `publish-${row.itemId}`,
      title: row.erpName ?? row.name,
      sub: `${row.plmNo} · 类别 ${row.financialCategory}${row.maturity ? ` · ${row.maturity}` : ''}`,
      queue: 'publish',
      facts: [
        ['申请', row.requestNo],
        ['ERP 编码', row.erpCode],
        ['供应属性', row.supplyAttribute ?? '—'],
        ['存货类别', row.inventoryClass ?? '—'],
        ['料号用途', row.codeUsageLabel ?? '—'],
        ['来源批次', row.batchNo],
        ['将发布', row.nextLabel],
      ],
      actions: [{ label: '确认发布', tone: 'primary', run: () => { setPublishing(row); setPublishComment(''); } }],
    };
  }

  function legacyFirstInspect(row: LegacyFirstQueueItem): InspectView {
    return {
      key: `legacyfirst-${row.itemId}`,
      title: row.name,
      sub: `${row.plmNo} · ${row.spec ?? '规格为空'} · 拟发布 ${row.nextLabel}`,
      queue: 'legacyFirst',
      facts: [
        ['申请', row.requestNo],
        ['ERP 原码', row.erpCode || '缺失'],
        ['身份来源', `${row.identitySource ?? '—'} · ${row.identityStatus ?? '状态未知'}`],
        ['当前绑定', row.bindingId ? `#${row.bindingId} · ${row.bindingPurpose ?? '—'}` : '无唯一绑定'],
        ['导入证据', row.bindingEvidenceRef ?? '缺失'],
        ['类别 / 成熟度', `${row.financialCategory ?? '—'} / ${row.maturity ?? '—'}`],
        ['规则用途', row.codeUsageLabel ?? '待核'],
        ['规则依据', row.codeUsageBasis ?? '—'],
        ...(row.blockedReason ? [['待核原因', row.blockedReason] as [string, string]] : []),
      ],
      actions: row.status === 'ready' && row.actions.canConfirm
        ? [{
          label: '核对原码并发布',
          tone: 'primary',
          run: () => { setLegacyFirsting(row); setLegacyFirstBasis(''); setLegacyFirstError(null); },
        }]
        : undefined,
    };
  }

  function mineInspect(item: ReleaseItem, request: ReleaseRequest): InspectView {
    return {
      key: `mine-${item.itemId}`,
      title: item.publish?.erpName ?? item.name,
      sub: `${item.plmNo ?? '未发号'} · 版本 ${item.revisionLabel ?? '草稿'} · ${request.requestNo}`,
      queue: 'mine',
      facts: [
        ['申请', `${request.requestNo} · ${request.status === 'open' ? '办理中' : '已结束'}`],
        ['物料', item.publish && item.publish.erpName !== item.name
          ? `${item.publish.erpName}（PLM 名「${item.name}」）`
          : (item.publish?.erpName ?? item.name)],
        ['永久号 / 版本', `${item.plmNo ?? '未发号'} · ${item.revisionLabel ?? '草稿'}`],
        ['状态', ITEM_STATUS_LABEL[item.status] ?? item.status],
        ['提交', `第 ${item.submitCount} 次 · ${fmt(item.submittedAt)}`],
        ['当前审批人', item.approverName ?? '—'],
        ['最近动作', fmt(item.lastEventAt)],
        ...(item.status === 'returned'
          ? [['退回原因', item.returnReason ?? '—'] as [string, string]]
          : []),
        ...(item.publish
          ? [[
            '发布事实',
            `${item.publish.revisionLabel} · ERP ${item.publish.erpCode} · ${item.publish.supplyAttribute ?? item.publish.materialAttr} · 用途 ${item.publish.codeUsageLabel ?? '未记录（旧事实）'} · 批次 ${item.publish.batchNo}`,
          ] as [string, string]]
          : []),
      ],
    };
  }

  /**
   * 后台重读后把右栏按新数据重建：
   * 行还在就更新字段与可用动作（退回原因、提交次数、当前审批人都会变），
   * 行已经不在这个队列（例如刚被审掉）就清空右栏，而不是留一份过期说明。
   */
  useEffect(() => {
    const current = inspectRef.current;
    if (!current?.key || !data) return;
    const [kind, idText] = current.key.split('-');
    const itemId = Number(idText);
    if (!Number.isFinite(itemId)) return;
    if (kind === 'approve') {
      const item = data.awaiting.find((row) => row.itemId === itemId);
      setInspect(item ? approveInspect(item) : null);
      return;
    }
    if (kind === 'publish') {
      const row = data.publishQueue?.ready.find((entry) => entry.itemId === itemId);
      setInspect(row ? publishInspect(row) : null);
      return;
    }
    if (kind === 'legacyfirst') {
      const row = data.legacyFirstQueue?.find((entry) => entry.itemId === itemId);
      setInspect(row ? legacyFirstInspect(row) : null);
      return;
    }
    if (kind === 'mine') {
      for (const request of data.mine ?? []) {
        const item = request.items.find((entry) => entry.itemId === itemId);
        if (item) { setInspect(mineInspect(item, request)); return; }
      }
      setInspect(null);
    }
    // 只随数据变化重建；点选本身不改 data，不会覆盖刚点开的面板
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const loadMaturity = useCallback(async () => {
    if (!canErpCheck || maturityDenied) return;
    setMaturityError(null);
    try {
      const result = await maturityErpApi.queue();
      setMaturityQueue(result.items);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 403) {
        // 试用管理员是 isAdmin、但角色没有 erp.confirm：服务端按角色拒绝，界面不显示该区块
        setMaturityDenied(true);
        setMaturityQueue(null);
        return;
      }
      setMaturityError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [canErpCheck, maturityDenied]);

  useEffect(() => { void loadMaturity(); }, [loadMaturity]);

  const loadParentBom = useCallback(async () => {
    if (!canErpCheck) return;
    try {
      setParentBomQueue(await parentBomApi.queue());
      setParentBomError(null);
    } catch (caught) {
      setParentBomError(caught instanceof ApiError ? caught.message : '读取父 BOM 同步待办失败');
    }
  }, [canErpCheck]);

  useEffect(() => { void loadParentBom(); }, [loadParentBom]);

  const openParentBom = (task: ParentBomTask) => {
    setParentBomTarget(task);
    setParentBomForm({ receiptNo: '', readback: '' });
    setParentBomFormError(null);
  };

  const submitParentBom = async () => {
    if (!parentBomTarget) return;
    setParentBomBusy(true); setParentBomFormError(null);
    try {
      const result = await parentBomApi.sync(parentBomTarget.id, {
        receiptNo: parentBomForm.receiptNo.trim(),
        readback: parentBomForm.readback.trim(),
        note: null,
      });
      toast(result.already
        ? '该待办已登记同步，本次没有重复写入'
        : `已登记父 BOM 同步 ${result.task.taskNo ?? ''}：演练回读，不代表真实 ERP 已更新`);
      setParentBomTarget(null);
      await loadParentBom();
    } catch (caught) {
      setParentBomFormError(caught instanceof ApiError
        ? [caught.message, ...caught.fields.map((field) => field.message)].join('；')
        : (caught instanceof Error ? caught.message : '登记失败'));
    } finally {
      setParentBomBusy(false);
    }
  };

  const loadSwitchQueue = useCallback(async () => {
    if (!canDispose) return;
    try {
      const data = await switchApi.queue();
      setSwitchQueue(data.items);
      setSwitchQueueError(null);
    } catch (caught) {
      setSwitchQueueError(caught instanceof ApiError ? caught.message : '读取换绑处置队列失败');
    }
  }, [canDispose]);

  useEffect(() => { void loadSwitchQueue(); }, [loadSwitchQueue]);

  const loadChildQueue = useCallback(async () => {
    if (!canDispose) return;
    try {
      setChildQueue(await maturityApi.childTaskQueue());
      setChildQueueError(null);
    } catch (caught) {
      setChildQueueError(caught instanceof ApiError ? caught.message : '读取整机子件待办失败');
    }
  }, [canDispose]);

  useEffect(() => { void loadChildQueue(); }, [loadChildQueue]);

  const openChildTask = async (taskId: number) => {
    setChildBusy(taskId);
    try {
      const result = await maturityApi.openChildTask(taskId, { note: null });
      toast(result.already ? `该子件已在途：${result.childRequestNo}` : `已带出子件申请 ${result.childRequestNo}：${result.nextStep.action}`);
      await Promise.all([loadChildQueue(), loadMaturity()]);
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '领取子件任务失败', 'error');
    } finally {
      setChildBusy(null);
    }
  };

  const loadExecQueue = useCallback(async () => {
    if (!canErpCheck) return;
    try {
      const data = await switchApi.executionQueue();
      setExecQueue(data.items);
      setExecQueueError(null);
    } catch (caught) {
      setExecQueueError(caught instanceof ApiError ? caught.message : '读取切换队列失败');
    }
  }, [canErpCheck]);

  useEffect(() => { void loadExecQueue(); }, [loadExecQueue]);

  const openCheck = async (row: ErpQueueItem) => {
    setCheckError(null);
    try {
      const detail = await maturityErpApi.detail(row.applicationId);
      setChecking(detail);
      const last = detail.latestCheck;
      const key = typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `maturity-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      setCheckForm({
        requestKey: key,
        validationOk: last?.validationOk ?? true,
        productionState: last?.productionState ?? detail.productionState,
        productionCode: last?.productionCode ?? detail.productionCode ?? '',
         
        result: last ? '' : 'verified',
        basis: last?.basis ?? '',
        note: last?.note ?? '',
        businessAt: toLocalInput(new Date()),
      });
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '读取核对信息失败', 'error');
    }
  };

  const openCheckView = async (row: ErpQueueItem) => {
    try {
      setViewingCheck(await maturityErpApi.detail(row.applicationId));
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '读取核对记录失败', 'error');
    }
  };

  /**
   * 非 3/5/10 类：物料管理员在 ERP 核实实际可用生产用途码后登记。
   * 只登记人工核实事实；不猜前缀、不代创码。3/5/10 继续走首次建码/换绑。
   * R6：改为可见表单，一次性展示码/依据/业务时点，避免连续 prompt 打断。
   */
  const openManualCode = (row: ErpQueueItem) => {
    setManualCodeRow(row);
    setManualCodeForm({
      erpCode: row.productionCode ?? '',
      basis: '',
      businessAt: toLocalInput(new Date()),
    });
    setManualCodeError(null);
  };

  const closeManualCode = () => {
    setManualCodeRow(null);
    setManualCodeError(null);
  };

  const submitManualCode = async () => {
    if (!manualCodeRow) return;
    if (!manualCodeForm.erpCode.trim()) { setManualCodeError('请填写 ERP 实际生产用途码'); return; }
    if (manualCodeForm.basis.trim().length < 2) { setManualCodeError('核对依据至少 2 个字：写清 ERP 查询路径或单据号'); return; }
    if (!manualCodeForm.businessAt.trim()) { setManualCodeError('请填写业务时点'); return; }
    setManualCodeBusy(true);
    setManualCodeError(null);
    try {
      const result = await maturityApi.registerManualProductionCode(manualCodeRow.applicationId, {
        requestKey: `manual-${manualCodeRow.applicationId}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        erpCode: manualCodeForm.erpCode.trim(),
        basis: manualCodeForm.basis.trim(),
        businessAt: manualCodeForm.businessAt.trim(),
        note: null,
      });
      toast(result.already ? '该生产码已登记，本次未重复写入' : `已登记实际生产码 ${result.erpCode}，T2 生效`);
      closeManualCode();
      await loadMaturity();
    } catch (caught) {
      setManualCodeError(caught instanceof ApiError
        ? [caught.message, ...caught.fields.map((field) => field.message)].join('；')
        : '登记实际生产码失败');
    } finally {
      setManualCodeBusy(false);
    }
  };

  const submitCheck = async () => {
    if (!checking) return;
    if (!checkForm.businessAt) { setCheckError('请填写业务时点'); return; }
    if (!checkForm.result) { setCheckError('请选择本次核对结论（续核不会自动沿用上次结论）'); return; }
    if (checkForm.productionState === 'existing' && !checkForm.productionCode.trim()) {
      setCheckError('生产码状态为“已有生产码”时，必须填写 ERP 中的生产码');
      return;
    }
    const businessDate = new Date(checkForm.businessAt);
    if (Number.isNaN(businessDate.getTime())) { setCheckError('业务时点不是合法时间'); return; }
    setCheckError(null);
    setCheckBusy(true);
    try {
      const result = await maturityErpApi.record(checking.applicationId, {
        requestKey: checkForm.requestKey,
        validationOk: checkForm.validationOk,
        productionState: checkForm.productionState,
        productionCode: checkForm.productionState === 'existing' ? checkForm.productionCode.trim() : null,
        result: checkForm.result,
        basis: checkForm.basis.trim() || null,
        note: checkForm.note.trim() || null,
        businessAt: businessDate.toISOString(),
      });
      const head = result.already
        ? '本次重复提交，没有新增核对记录'
        : result.forcedPending
          ? '未填核对依据，已记为待补依据'
          : `已记录：${result.check.resultLabel}`;
      toast(`${head}；下一步 ${result.check.nextStep.action}（${result.check.nextStep.roleLabel}）`);
      setChecking(null);
      await Promise.all([load('refresh'), loadMaturity()]);
    } catch (caught) {
      const detail = caught instanceof ApiError
        ? [caught.message, ...caught.fields.map((field) => field.message)].join('；')
        : (caught instanceof Error ? caught.message : '保存核对记录失败');
      setCheckError(detail);
    } finally {
      setCheckBusy(false);
    }
  };

  const doReturn = async () => {
    if (!returning) return;
    if (returnComment.trim().length < 2) {
      setReturnError('退回必须写明原因（至少 2 个字），工程师会看到这段话。');
      return;
    }
    setReturnError(null);
    setBusy(true);
    try {
      await releaseApi.returnItem(returning.itemId, returnComment.trim());
      toast(`已退回 ${returning.name}：该颗回到草稿，其余条目继续冻结`);
      clearDraft(returnDraftKey);
      setReturning(null); setReturnComment('');
      notifyReleaseChanged();
      await load('refresh');
    } catch (caught) {
      setReturnError(caught instanceof ApiError ? caught.message : '退回失败，请稍后重试');
      // 过时页面：同一条可能已被别的窗口处理，刷新到最新状态，但弹窗保留错误说明
      await load('refresh');
    } finally { setBusy(false); }
  };

  const doApprove = async () => {
    if (!approving) return;
    setApproveError(null);
    setBusy(true);
    try {
      /**
       * 意见是**可选**的：留空就不传这个字段（不传 null，也不传空串）。
       * 服务端同样把 null/空白归一为"没写意见"，两边都不把空白当意见写进历史。
       */
      const note = approveComment.trim();
      const result = await releaseApi.approveItem(approving.itemId, note.length > 0 ? note : undefined);
      const step = result.nextStep;
      toast(step
        ? `已同意 ${approving.name}：${step.detail}（办理人 ${step.roleLabel}，版本 ${step.versionText}）`
        : `已同意 ${approving.name}：审批通过，下一步按当前流程继续`);
      setApproving(null); setApproveComment(''); setInspect(null);
      notifyReleaseChanged();
      await load('refresh');
    } catch (caught) {
      setApproveError(caught instanceof ApiError ? caught.message : '同意失败，请稍后重试');
      // 过时页面（别人已审/已退）：刷新列表，避免继续拿旧行重复操作
      await load('refresh');
    } finally { setBusy(false); }
  };

  /**
   * 确认 ERP 审核完成并发布**这一颗**。
   * 服务端是幂等的：重复点击不会建第二条版本/记录，界面按返回的 alreadyPublished 说清。
   */
  const doPublish = async () => {
    if (!publishing) return;
    setBusy(true);
    try {
      const result = await releaseApi.publishItem(publishing.itemId, publishComment.trim() || null);
      toast(result.alreadyPublished
        ? `${result.revisionLabel} 之前已发布，本次没有新建任何记录`
        : `已发布 ${result.revisionLabel}：本颗办结（办理人：你，物料管理员；版本 ${result.nextStep.versionText}）${result.requestClosed ? '；本申请内全部条目已结束，申请已结单' : '；申请内其余条目仍在待办'}`);
      setPublishing(null); setPublishComment('');
      notifyReleaseChanged();
      await load('refresh');
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '发布失败', 'error');
    } finally { setBusy(false); }
  };

  const doResubmit = async (item: ReleaseItem) => {
    setBusy(true);
    try {
      const result = await releaseApi.resubmit(item.itemId);
      toast(`已重新提交 ${item.name}（第 ${result.submitCount} 次），重新进入审核`);
      notifyReleaseChanged();
      await load('refresh');
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '重新提交失败', 'error');
    } finally { setBusy(false); }
  };

   
  const doRecheck = async () => {
    if (!rechecking) return;
    if (recheckBasis.trim().length < 2) {
      setRecheckError('核对依据至少 2 个字：写清 ERP 改了什么、依据哪张单或哪次回执。');
      return;
    }
    setRecheckError(null);
    setBusy(true);
    try {
      const result = await releaseApi.erpRecheck(rechecking.itemId, recheckBasis.trim());
      const step = result.queueItem.nextStep;
      toast(result.alreadyRecorded
        ? `这条已有核对记录 #${result.recheck.id}，本次没有新建；${step.detail}（办理人 ${step.roleLabel}，版本 ${step.versionText}）`
        : `已登记核原码结果：${result.recheck.erpCode}；${step.detail}（办理人 ${step.roleLabel}，版本 ${step.versionText}）`);
      setRechecking(null); setRecheckBasis('');
      await load('refresh');
    } catch (caught) {
      setRecheckError(caught instanceof ApiError ? caught.message : '登记失败，请稍后重试');
      await load('refresh');
    } finally { setBusy(false); }
  };

  /**
   * fix1：物料管理员逐颗确认完成。核原码登记只是前置，发布动作必须由管理员点，
   * 不再回到 NPI；重复点击按 alreadyPublished 幂等返回。
   */
  const doErpComplete = async (row: ErpRecheckQueueItem) => {
    setBusy(true);
    try {
      const result = await releaseApi.erpComplete(row.itemId);
      toast(result.alreadyPublished
        ? `${row.name} 的 ${result.revisionLabel} 之前已确认完成，本次没有新建任何记录`
        : `已确认完成 ${row.name}：发布 ${result.revisionLabel}，沿用原 ERP 码 ${result.erpCode}；本颗办结（办理人：你，物料管理员；版本 ${result.nextStep.versionText}），此后该行只读`);
      await load('refresh');
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '确认完成失败', 'error');
      // 过时页面：别处可能已确认/已退回，刷新后再看这一行是什么状态
      await load('refresh');
    } finally { setBusy(false); }
  };

  const doLegacyFirstPublish = async () => {
    if (!legacyFirsting) return;
    if (legacyFirstBasis.trim().length < 4) {
      setLegacyFirstError('核对依据至少 4 个字：写清导入批次/文件以及人工对照结果。');
      return;
    }
    setLegacyFirstError(null);
    setBusy(true);
    try {
      const result = await releaseApi.legacyFirstPublish(legacyFirsting.itemId, legacyFirstBasis.trim());
      toast(result.alreadyPublished
        ? `${legacyFirsting.name} 的 ${result.revisionLabel} 之前已确认发布，本次没有新建任何记录`
        : `${legacyFirsting.name} 已核原码 ${result.erpCode} 并发布 ${result.revisionLabel}；`
          + `复用 ${legacyFirsting.codeUsageLabel ?? '规则用途'}，未新建 ERP 码`
          + `${result.requestClosed ? '；本申请已结单' : '；同申请其余条目仍在待办'}`);
      setLegacyFirsting(null);
      setLegacyFirstBasis('');
      notifyReleaseChanged();
      await load('refresh');
    } catch (caught) {
      setLegacyFirstError(caught instanceof ApiError ? caught.message : '存量首发失败，请刷新后核对');
      await load('refresh');
    } finally {
      setBusy(false);
    }
  };

  const doErpReturn = async () => {
    if (!erpReturning) return;
    if (erpReturnComment.trim().length < 2) {
      setErpReturnError('退回必须写明原因（至少 2 个字）：旧核对记录会作废，重提后要重新登记。');
      return;
    }
    setErpReturnError(null);
    setBusy(true);
    try {
      const result = await releaseApi.erpReturn(erpReturning.itemId, erpReturnComment.trim());
      toast(`已退回 ${erpReturning.name}：该颗回到草稿${result.voidedRecheckId ? `，核对记录 #${result.voidedRecheckId} 已作废` : ''}；重提后须重新登记`);
      setErpReturning(null); setErpReturnComment('');
      notifyReleaseChanged();
      await load('refresh');
    } catch (caught) {
      setErpReturnError(caught instanceof ApiError ? caught.message : '退回失败，请稍后重试');
      // 过时页面：这一颗可能已被另一窗口确认完成（此后只读）或已退回，刷新后再看
      await load('refresh');
    } finally { setBusy(false); }
  };

  /**
   * 队列（补修1）：只影响显示，不改任何动作。
   * 计数取各自数据源；没有权限或没有数据的队列不出现。
   */
  const queues = [
    ...(data?.canApprove ? [{ id: 'approve', label: '待我审批', count: data.awaitingCount }] : []),
    ...(data?.canConfirm && data.publishQueue ? [{ id: 'publish', label: '待发布（ERP 完成）', count: data.publishQueue.ready.length }] : []),
    ...(data?.canRecheck && data.legacyFirstQueue ? [{ id: 'legacyFirst', label: '存量首发核原码', count: data.legacyFirstQueue.length }] : []),
    ...(data?.canRecheck && data.recheckQueue ? [{ id: 'recheck', label: '升版核原码', count: data.recheckQueue.length }] : []),
    ...(data?.canApprove && data.revisionQueue ? [{ id: 'revision', label: '升版待发布', count: data.revisionQueue.length }] : []),
    ...(canUseMaturityChanges ? [{ id: 'maturityChanges', label: '成熟度变更（NPI / SQE）', count: maturityChangeSummary.sqe + maturityChangeSummary.initiated }] : []),
    ...(canErpCheck && !maturityDenied ? [{ id: 'maturity', label: '试产核对（T1→T2）', count: maturityQueue?.length ?? 0 }] : []),
    ...(canErpCheck ? [{ id: 'parentBom', label: '父 BOM 同步', count: parentBomQueue?.summary.pending ?? 0 }] : []),
    ...(canDispose ? [{ id: 'child', label: '整机子件', count: childQueue?.summary.total ?? 0 }] : []),
    ...(canDispose ? [{ id: 'switch', label: '换绑前处置', count: switchQueue?.filter((row) => row.pending.length > 0).length ?? 0 }] : []),
    ...(canErpCheck ? [{ id: 'exec', label: '生产执行版切换', count: execQueue?.length ?? 0 }] : []),
    { id: 'mine', label: '物料发布申请', count: data?.mine?.length ?? 0 },
  ];
  /**
   * 默认落在第一个**当前账号真的有**的队列：工程师没有审批/ERP 权限时，
   * 不能停在空白的「待我审批」上。
   */
  const workQueues = queues.filter(q => q.id !== 'mine');
  const fallbackQueue = (workQueues.find(q => q.count > 0) ?? workQueues[0])?.id ?? 'custom';
  const leftAreas: Array<{ id: Area; label: string }> = [
    { id: 'mine', label: '我发起的' }, { id: 'tasks', label: '待我处理' },
    ...(canOpenStartArea ? [{ id: 'start' as const, label: '发起流程' }] : []),
    ...(data?.canRecheck ? [{ id: 'erp' as const, label: '物料发布办理' }] : []),
    ...(user?.isAdmin ? [{ id: 'design' as const, label: '流程设计' }] : []),
  ];
  const area = pickedArea ?? (canErpCheck ? 'erp' : data?.canApprove || roleLooksSqe ? 'tasks' : 'mine');
  const areaLabel = leftAreas.find(a => a.id === area)?.label;
  function changeArea(id: Area) { setArea(id); setInspect(null); setExpanded(null); if (id === 'tasks') setQueue(fallbackQueue); }
  function showMaturity() { setArea('tasks'); setQueue('maturityChanges'); setInspect(null); }
  /** 队列说明：右栏第一段，先讲这队是干什么的、边界在哪 */
  const queueDoc: Record<string, string> = {
    approve: '工程师提交后在这里逐颗审批。同意只推进这一颗；退回要写原因，该颗回到可编辑草稿，同申请其他条目继续冻结。',
    publish: 'ERP 侧审核完成后，由物料管理员逐颗确认：确认后发布 A010、锁定版本。组织表生成不会自动发布。',
    legacyFirst: '已从 ERP 导入、来源可核原码的首次发布：物料管理员对照 PLM 号与名称规格、原码、版本绑定和现有用途规则，逐颗确认后发布 A010；不进入 ERP 发号批次，不新建原码。',
    recheck: '升版改变了 ERP 输出字段时，先由物料管理员核原码并登记依据，核对成功才允许发布下一个 A 号，仍沿用原码。',
    revision: '仅内部资料变化的升版：审批通过后由 NPI 直接发布下一个 A 号，沿用原码。',
    maturityChanges: 'NPI 选择真实已发布版本并发起成熟度变更；SQE 只处理服务端返回给当前账号的待确认任务，确认或退回均留岗位与意见。这里的版本查询、待办和动作均不伪造。',
    maturity: 'NPI 发起试产申请后，由物料管理员核对验证码/试制码与生产码有无；登记只写 PLM 的已同步事实，不写真实 ERP。',
    parentBom: '子件首次取得生产码后，引用它的、当前为 ERP 执行版的父版本要读回父 BOM；读回完成才放行受影响的换绑与新试产入口。',
    child: '整机试产的子件待办：按子件版本逐项确认，父项放行由对应条目控制。',
    switch: '换绑前处置：旧业务库存、在途与委外要有人登记处置，才允许把生产执行版切到新版本。',
    exec: '生产执行版切换：切到新版本后旧版转历史；部分成功可接续，失败保留原因。',
    mine: '你提交过的申请与条目：进度、审批人、退回原因都在这里；旧「物料发布申请」只留历史单据查阅。',
  };

  const activeQueue = area === 'mine' ? 'mine' : area === 'tasks' ? (queue === 'custom' || workQueues.some(q => q.id === queue) ? queue : fallbackQueue) : '';
  const priorityQueues = workQueues.filter(q => q.count > 0 || q.id === activeQueue || q.id === 'approve' || q.id === 'maturityChanges');
  const secondaryQueues = workQueues.filter(q => !priorityQueues.includes(q));
  const queueButton = (q: (typeof workQueues)[number]) => <button key={q.id} type="button"
    className={`rl-queue-item ${activeQueue === q.id ? 'active' : ''}`}
    onClick={() => { setQueue(q.id); setInspect(null); }} data-testid={`rl-queue-${q.id}`}>
    <span>{q.label}</span><em>{q.count}</em></button>;
  /** 只切显示：用**实际生效**的队列，而不是用户上一次点过的 id（否则工程师会看到空白中栏） */
  const hiddenWhen = (id: string) => (id === activeQueue ? undefined : { display: 'none' as const });

  return <div className="rl-page rl-workspace-page">
    <div className="wb-context-toolbar rl-toolbar">
      <div className="rl-toolbar-main">
        <h1>流程中心</h1>
        <select className="fc-compact-nav" aria-label="切换流程工作区" value={area} onChange={e => changeArea(e.target.value as Area)}>{leftAreas.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}</select>
      </div>
      <div className="rl-toolbar-actions">
        
        <Button size="sm" variant="secondary" loading={refreshing} onClick={() => void load('refresh')} disabled={loading}>刷新</Button>
        {area !== 'start' && canOpenStartArea && <Button size="sm" onClick={() => changeArea('start')}><Send size={14} />发起流程</Button>}
      </div>
    </div>

    {loading && <LoadingBlock />}
    {!loading && error !== null && <div className="state-card error-state">
      <AlertCircle size={20} />
      <h3>发布待办读取失败</h3>
      <p>{error instanceof Error ? error.message : String(error)}</p>
      <Button size="sm" variant="secondary" onClick={() => void load()}>重新读取</Button>
    </div>}

    {!loading && data && <>
      <div className={`wb-workspace rl-workspace fc-workspace ${area === 'design' || area === 'erp' || area === 'start' || activeQueue === 'custom' ? 'fc-wide' : ''}`}>
        <section className="wb-pane wb-pane-left rl-queue-pane" aria-label="待办队列">
          <div className="wb-pane-head"><h2>流程导航</h2></div>
          <div className="wb-pane-scroll">
            {leftAreas.map(a => <button type="button" key={a.id} className={`rl-queue-item fc-nav ${area === a.id ? 'active' : ''}`} aria-current={area === a.id ? 'page' : undefined} data-testid={`fc-area-${a.id}`} onClick={() => changeArea(a.id)}>{a.label}</button>)}
            {area === 'tasks' && <div className="fc-subnav"><button className={`rl-queue-item ${activeQueue === 'custom' ? 'active' : ''}`} type="button" onClick={() => { setQueue('custom');setInspect(null); }}>流程节点签核</button>
            {priorityQueues.map(queueButton)}
            {secondaryQueues.length > 0 && <details className="fc-other-queues"><summary>其他办理队列（{secondaryQueues.length}）</summary>{secondaryQueues.map(queueButton)}</details>}</div>}
          </div>
        </section>

        <section className="wb-pane wb-pane-center rl-list-pane" aria-label="条目列表">
          <div className="wb-pane-head"><h2>{area === 'tasks' ? (workQueues.find(q => q.id === activeQueue)?.label ?? '流程节点签核') : areaLabel}</h2>
            {area === 'mine' && <span className="muted">{data.mine.length} 份物料申请</span>}</div>
          <div className="wb-pane-scroll">
      {area === 'erp' && canErpCheck && <ErpBatchPage embedded />}
            {area === 'design' && user?.isAdmin && <WorkflowStudio section="design" />}
            {area === 'start' && <section className="fc-start">
              <div className="fc-start-actions">{canSubmitDraft && <Button onClick={startRelease}><Send size={15} />物料发布申请</Button>}
              {canDispose && <Button variant="secondary" onClick={showMaturity}><GitBranch size={15} />成熟度变更申请</Button>}</div>
              <WorkflowStudio section="start" /></section>}
            {area === 'tasks' && activeQueue === 'custom' && <WorkflowStudio section="tasks" />}
            {data.canApprove && <section className="rl-section" style={hiddenWhen('approve')}>
        <h2>待我审批 <span className="rl-count">{data.awaitingCount}</span></h2>
        {data.awaiting.length === 0
          ? <EmptyState title="没有待审批的发布" description="工程师提交后会在这里出现；退回只影响所选条目。" />
          : <div className="rl-list">
            {data.awaiting.map((item) => <article
              className={`rl-card ${expanded === item.itemId ? 'expanded' : ''} ${inspect?.key === `approve-${item.itemId}` ? 'selected' : ''}`}
              key={item.itemId}
              onClick={() => setInspect(approveInspect(item))}
            >
              <header>
                <div>
                  <b>{item.name}</b>
                  <span className="rl-sub">{item.plmNo ?? '未发号'} · 版本 {item.revisionLabel ?? '草稿'} · {item.requestNo}</span>
                  <span className={`rl-sub rl-revision-maturity ${item.maturity ? '' : 'missing'}`} data-testid={`rl-approve-maturity-${item.itemId}`}>
                    {revisionMaturityText(item.maturity)}
                  </span>
                  <span className="rl-sub" data-testid={`rl-approve-revision-status-${item.itemId}`}>
                    版本状态：{revisionStatusText(item.revisionStatus)}
                  </span>
                  {item.jointRole && <span className="rl-sub">{item.jointRole === 'root' ? '联合申请 · 父件' : '联合申请 · 子件'}</span>}
                </div>
                <span className="rl-badge freeze">{ITEM_STATUS_LABEL[item.status] ?? item.status}</span>
              </header>
              <dl className="rl-meta">
                <div><dt>提交人</dt><dd>{item.submittedBy ?? '—'}</dd></div>
                <div><dt>提交时间</dt><dd>{fmt(item.submittedAt)}</dd></div>
                <div><dt>提交次数</dt><dd>第 {item.submitCount} 次</dd></div>
                <div><dt>研发 / 采购</dt><dd>{item.snapshot?.rdFiles.length ?? 0} / {item.snapshot?.purchaseFiles.length ?? 0} 份</dd></div>
                <div><dt>当前节点</dt><dd>{item.approverName ?? '未登记'}</dd></div>
              </dl>
              {item.dependencies?.blocked && <div className="rl-dependency-wait" data-testid={`rl-dep-wait-${item.itemId}`}>
                <ShieldCheck size={13} />
                <span>{item.dependencies.reason}</span>
                <span className="rl-sub">子件全部正式发布后，本颗才可同意/发布；子件被退回时会一直显示等待原因。</span>
              </div>}
              <div className="rl-actions">
                <Button size="sm" variant="secondary" onClick={() => setExpanded(expanded === item.itemId ? null : item.itemId)}>
                  {expanded === item.itemId ? '收起历史' : '查看历史与冻结内容'}
                </Button>
                <Button size="sm" disabled={item.dependencies?.blocked}
                  title={item.dependencies?.blocked ? item.dependencies.reason ?? undefined : undefined}
                  onClick={() => { setApproving(item); setApproveComment(''); }}>
                  <CheckCircle2 size={14} />同意这一颗
                </Button>
                <Button size="sm" variant="danger" onClick={() => openReturn(item)}>
                  <Undo2 size={14} />退回这一颗
                </Button>
              </div>
              {expanded === item.itemId && <ItemDetail item={item} />}
            </article>)}
          </div>}
      </section>}

      {canUseMaturityChanges && <MaturityChangeEntry
        allowInitiate={canDispose}
        style={hiddenWhen('maturityChanges')}
        onSummary={applyMaturityChangeSummary}
      />}

      {canErpCheck && !maturityDenied && (maturityQueue !== null || maturityError) && <section className="rl-section" style={hiddenWhen('maturity')} data-testid="rl-maturity-check-section">
        <h2><ShieldCheck size={15} />试产核对（成熟度 T1→T2） <span className="rl-count">{maturityQueue?.length ?? 0}</span></h2>
        <p className="rl-sub">
          NPI 发起的试产申请在这里由<strong>物料管理员</strong>核对<strong>验证码 / 试制码</strong>与<strong>生产码有无</strong>，
          记录人工 ERP 核对的依据、业务时点与结论。按说明书 §8，核对后的建号/换绑与完成确认仍由<strong>物料管理员</strong>办理；
          旧版本仍有在途业务时由 NPI 按 §9 核查处置并定责。
          本段<strong>只记录</strong>：不改 T2、不建/切生产码、不写 ERP、不换绑。
          <span className="rl-sim-note">隔离演练：ERP 核对为人工记录，不连接真实 ERP。</span>
        </p>
        {maturityError && <div className="rl-form-error" role="alert" data-testid="rl-maturity-error">
          <span>{maturityError}</span>
          <Button size="sm" variant="secondary" onClick={() => void loadMaturity()}>重新读取</Button>
        </div>}
        {maturityQueue && maturityQueue.length === 0 && <EmptyState
          title="没有待核对的试产申请"
          description="NPI 发起 T1→T2 试产申请后会出现在这里；本段只做 ERP 核对记录，T2 生效另段。" />}
        {maturityQueue && maturityQueue.length > 0 && <table className="rl-table rl-maturity-table" data-testid="rl-maturity-check-table">
          <thead><tr>
            <th>物料 / 版本</th><th>申请</th><th>类别 / 码型</th><th>试制 / 验证码</th><th>正式 / 生产码</th><th>核对状态</th><th>操作</th>
          </tr></thead>
          <tbody>
            {maturityQueue.map((row) => <Fragment key={row.applicationId}>
              <tr data-testid={`rl-maturity-row-${row.applicationId}`}>
              <td>
                <strong>{row.name}</strong>
                <span className="rl-sub">{row.plmNo ?? '未发号'} · {row.revisionLabel ?? `#${row.revisionId}`} · {row.maturity ?? '—'}</span>
                {row.parentApplication && <span className="rl-sub rl-child-source" data-testid={`rl-child-source-${row.applicationId}`}>
                  整机子件 · 来自 {row.parentApplication.requestNo}（{row.parentApplication.plmNo ?? '—'}）
                </span>}
              </td>
              <td>
                <span className="mono">{row.requestNo}</span>
                <span className="rl-sub">{row.requestedBy} · {fmt(row.requestedAt)}</span>
              </td>
              <td>
                <b>{row.categoryLabel}</b>
                <span className="rl-sub">{row.codeLabel}</span>
              </td>
              <td><span className="mono">{row.validationCode ?? '缺失'}</span></td>
              <td>
                {row.productionState === 'missing'
                  ? <><span className="rl-badge returned">未建立</span><span className="rl-sub">缺{row.codeLabel}</span></>
                  : <><span className="mono">{row.productionCode ?? '—'}</span><span className="rl-sub">已有 · 待接管</span></>}
              </td>
              <td>
                {row.latestCheck
                  ? <>
                    <span className={`rl-badge ${row.latestCheck.result === 'verified' ? 'ok' : row.latestCheck.result === 'mismatch' ? 'returned' : 'freeze'}`}>
                      {row.latestCheck.resultLabel}
                    </span>
                    <span className="rl-sub">{row.latestCheck.checkedBy} · {fmt(row.latestCheck.checkedAt)}</span>
                    {row.checkCount > 1 && <span className="rl-sub">共 {row.checkCount} 次记录</span>}
                  </>
                  : <><span className="rl-badge freeze">未核对</span><span className="rl-sub">待物料管理员核对 ERP</span></>}
              </td>
              <td>
                <div className="rl-actions inline">
                  {row.canRecord && <Button size="sm" data-testid={`rl-maturity-check-${row.applicationId}`}
                    onClick={() => void openCheck(row)}>
                    <ShieldCheck size={14} />{row.latestCheck ? '继续核对' : '核对并记录'}
                  </Button>}
                  {row.latestCheck && <Button size="sm" variant="secondary" data-testid={`rl-maturity-view-${row.applicationId}`}
                    onClick={() => void openCheckView(row)}>
                    查看记录
                  </Button>}
                  {row.productionState === 'missing' && row.firstCode?.available && <Button size="sm" variant="secondary"
                    data-testid={`rl-first-code-${row.applicationId}`}
                    title={row.category === 3
                      ? '§8：普通 3 类 T2 首次建立 1 码；码只来自 ERP 回执'
                      : `§8 + 方案 A：${row.category} 类 T2 首次建立正式码（同前缀、不同完整编码，ERP 名称加（正式版））；码只来自 ERP 回执`}
                    onClick={() => setFirstCodeAppId(row.applicationId)}>
                    <Tag size={14} />{row.category === 3 ? '首次建 1 码' : '首次建正式码'}
                  </Button>}
                  {row.productionState === 'missing' && row.category !== 3 && row.category !== 5 && row.category !== 10 && (
                    <Button size="sm" variant="secondary"
                      data-testid={`rl-manual-code-${row.applicationId}`}
                      title="非 3/5/10 类：物料管理员在 ERP 核实实际可用生产用途码后登记；不猜前缀、不代创码"
                      onClick={() => void openManualCode(row)}>
                      <Tag size={14} />登记实际生产码
                    </Button>
                  )}
                  {row.productionState === 'existing' && <Button size="sm" variant="secondary"
                    data-testid={`rl-switch-check-${row.applicationId}`}
                    title="§9：换绑前查库存与未完采购/委外/生产业务；只留证据，不执行切换"
                    onClick={() => setSwitchAppId(row.applicationId)}>
                    <ClipboardCheck size={14} />换绑前核查
                  </Button>}
                  {!row.canRecord && <span className="rl-sub">有并行冲突，暂不能核对</span>}
                </div>
              </td>
              </tr>
              <tr className="rl-maturity-next-row">
                <td colSpan={7}>
                  下一步：{row.nextStep.action}（办理人 {row.nextStep.roleLabel} · 版本 {row.nextStep.versionLabel ?? '—'}）
                  {row.conflicts.map((conflict) => <span key={conflict} className="rl-maturity-conflict"> · {conflict}</span>)}
                </td>
              </tr>
            </Fragment>)}
          </tbody>
        </table>}
      </section>}

      {canErpCheck && (parentBomQueue !== null || parentBomError) && <section className="rl-section" style={hiddenWhen('parentBom')} data-testid="pbs-section">
        <h2><Layers size={15} />父 BOM 同步待办 <span className="rl-count">{parentBomQueue?.summary.pending ?? 0}</span></h2>
        <p className="rl-sub">
          只在子件<strong>首次取得生产码</strong>后生成：判定条件是「父版本 BOM 实际引用该子版本」且「该父版本本身是当前 ERP 执行版」。
          待办只代表需要在 ERP 核对并更新，<strong>不代表 ERP 已同步</strong>；未登记回读前一直显示待同步。
        </p>
        {parentBomError && <div className="rl-form-error" role="alert"><span>{parentBomError}</span></div>}
        {parentBomQueue && parentBomQueue.items.length === 0 && <div className="rl-empty">没有父 BOM 同步待办。</div>}
        {parentBomQueue && parentBomQueue.items.length > 0 && <table className="rl-table pbs-table" data-testid="pbs-table">
          <thead><tr><th>任务</th><th>父项 / 版本</th><th>子件 / 版本</th><th>变更与来源</th><th>状态</th><th>办理</th></tr></thead>
          <tbody>
            {parentBomQueue.items.map((task) => <tr key={task.id} data-testid={`pbs-row-${task.id}`}>
              <td><b className="mono">{task.taskNo ?? '—'}</b><span className="rl-sub">{fmt(task.createdAt)}<br />{task.createdBy}</span></td>
              <td>
                <b>{task.parent.plmNo ?? '—'} {task.parent.name}</b>
                <span className="rl-sub">{task.parent.revisionLabel ?? '—'} · {task.parent.maturity ?? '—'} · ERP {task.parent.erpCode ?? '—'}</span>
              </td>
              <td>
                <b>{task.child.plmNo ?? '—'}</b>
                <span className="rl-sub">{task.child.revisionLabel ?? '—'}</span>
              </td>
              <td>
                <span className="mono">{task.child.fromCode ?? '无'} → {task.child.toCode}</span>
                <span className="rl-sub">{task.changeSummary}</span>
                <span className="rl-sub">PLM 引用 {task.reference.count} 处 · BOM 行 #{task.reference.lineIds.join('、#')}</span>
              </td>
              <td>
                {task.status === 'pending'
                  ? <><Badge tone="orange">待同步</Badge><span className="rl-sub">ERP 未读回</span></>
                  : <><Badge tone="green">已同步</Badge>
                    <span className="rl-sub">{task.synchronized?.receiptNo ?? '—'} · {task.synchronized?.by ?? '—'} · {task.synchronized?.at ? fmt(task.synchronized.at) : '—'} · 演练</span></>}
              </td>
              <td>
                {task.status === 'pending'
                  ? <Button size="sm" variant="secondary" data-testid={`pbs-sync-${task.id}`} onClick={() => openParentBom(task)}>
                    <ShieldCheck size={14} />登记 ERP 回读
                  </Button>
                  : <span className="rl-sub">已登记，不重复办理</span>}
              </td>
            </tr>)}
          </tbody>
        </table>}
      </section>}

      {canDispose && (childQueue !== null || childQueueError) && <section className="rl-section" style={hiddenWhen('child')} data-testid="rl-child-task-section">
        <h2><Layers size={15} />整机子件待办 <span className="rl-count">{childQueue?.summary.total ?? 0}</span></h2>
        <p className="rl-sub">
          整机试产申请带出的子件任务：<strong>待升 {childQueue?.summary.toRaise ?? 0}</strong>、
          <strong>已在途 {childQueue?.summary.inFlight ?? 0}</strong>、<strong>阻碍 {childQueue?.summary.blocked ?? 0}</strong>。
          从任务领取办理即可，不要求先到子件物料上手动发起；待处理子项不放行父项。
        </p>
        {childQueueError && <div className="rl-form-error" role="alert"><span>{childQueueError}</span></div>}
        {childQueue && childQueue.items.length === 0 && <div className="rl-empty">没有待处理的整机子件。</div>}
        {childQueue && childQueue.items.length > 0 && <table className="rl-table" data-testid="rl-child-task-table">
          <thead><tr><th>整机申请</th><th>子件 / 版本</th><th>成熟度</th><th>状态</th><th>说明</th><th>操作</th></tr></thead>
          <tbody>
            {childQueue.items.map((item) => <tr key={item.taskId} data-testid={`rl-child-task-${item.taskId}`}>
              <td>
                <b>{item.parentPlmNo ?? '—'} {item.parentName}</b>
                <span className="rl-sub">{item.requestNo} · {item.parentRevisionLabel ?? '—'}</span>
              </td>
              <td>
                <b>{item.childPlmNo ?? '—'} {item.childName}</b>
                <span className="rl-sub">{item.childRevisionLabel ?? '—'}{item.depth > 1 ? ` · 第 ${item.depth} 层` : ''}{item.sharedCount > 1 ? ` · 共享 ${item.sharedCount} 处` : ''}</span>
              </td>
              <td>{item.childMaturity ?? '—'}</td>
              <td><span className={`mf-child-state ${item.state}`}>{item.stateLabel}</span></td>
              <td>
                {item.reason}
                {item.linkedRequestNo && <span className="rl-sub">关联 {item.linkedRequestNo}</span>}
              </td>
              <td>
                {item.canOpen
                  ? <Button size="sm" variant="secondary" loading={childBusy === item.taskId}
                    data-testid={`rl-child-open-${item.taskId}`} onClick={() => void openChildTask(item.taskId)}>
                    <Send size={13} />办理子件
                  </Button>
                  : item.linkedApplicationId
                    ? <span className="rl-sub">已在 {item.linkedRequestNo ?? '子件申请'}</span>
                    : <span className="rl-sub">先按说明解阻碍</span>}
              </td>
            </tr>)}
          </tbody>
        </table>}
      </section>}

      {canDispose && (switchQueue !== null || switchQueueError) && <section className="rl-section" style={hiddenWhen('switch')} data-testid="rl-switch-section">
        <h2><ClipboardCheck size={15} />换绑前处置（§9 旧业务） <span className="rl-count">
          {switchQueue?.filter((row) => row.pending.length > 0).length ?? 0}
        </span></h2>
        <p className="rl-sub">
          物料管理员按 §9 登记当前生产码的库存与未完采购、委外、生产业务；这里由 <strong>NPI</strong> 对发现的旧业务
          记录处置方式与责任人。<strong>未知不当 0</strong>，有旧业务未定处置不能切换；本段只留证据，不执行切换。
        </p>
        {switchQueueError && <div className="rl-form-error" role="alert" data-testid="rl-switch-error">
          <span>{switchQueueError}</span>
          <Button size="sm" variant="secondary" onClick={() => void loadSwitchQueue()}>重新读取</Button>
        </div>}
        {switchQueue && switchQueue.filter((row) => row.pending.length > 0).length === 0 && <EmptyState
          title="没有待处置的旧业务"
          description="物料管理员登记核查后，若有库存/未完采购/委外/生产业务，会出现在这里等 NPI 定处置与责任人。" />}
        {switchQueue && switchQueue.filter((row) => row.pending.length > 0).length > 0 && <table className="rl-table rl-maturity-table" data-testid="rl-switch-table">
          <thead><tr>
            <th>物料 / 版本</th><th>申请</th><th>生产码</th><th>核查</th><th>待处置</th><th>操作</th>
          </tr></thead>
          <tbody>
            {switchQueue.filter((row) => row.pending.length > 0).map((row) => <tr key={row.applicationId}
              data-testid={`rl-switch-row-${row.applicationId}`}>
              <td>
                <strong>{row.name}</strong>
                <span className="rl-sub">{row.plmNo ?? '未发号'} · {row.fromRevisionLabel ?? '—'} → {row.toRevisionLabel ?? '—'}</span>
              </td>
              <td><span className="mono">{row.requestNo}</span></td>
              <td><span className="mono">{row.productionCode ?? '—'}</span></td>
              <td>{row.check?.overallLabel ?? '—'}<span className="rl-sub">{row.check ? `${row.check.checkedBy} · ${fmt(row.check.checkedAt)}` : ''}</span></td>
              <td>{row.pending.map((item) => <span key={item.category} className="rl-sub">{item.categoryLabel} {item.qtyText ?? '—'}</span>)}</td>
              <td><Button size="sm" variant="secondary" data-testid={`rl-switch-dispose-${row.applicationId}`}
                onClick={() => setSwitchAppId(row.applicationId)}>查看并处置</Button></td>
            </tr>)}
          </tbody>
        </table>}
      </section>}

      {canErpCheck && (execQueue !== null || execQueueError) && <section className="rl-section" style={hiddenWhen('exec')} data-testid="sx-section">
        <h2><ShieldCheck size={15} />生产执行版切换（§9 完成） <span className="rl-count">
          {execQueue?.filter((row) => row.canExecute && row.executionStatus !== 'completed').length ?? 0}
        </span></h2>
        <p className="rl-sub">
          核查证据齐备后，由<strong>物料管理员</strong>把已有生产码从旧版接管到目标 T2 版本。
          <strong>隔离演练</strong>：ERP 回执来自 drill-erp 适配器，不写真实 ERP；失败、码不一致或版本不一致都不会完成。
        </p>
        {execQueueError && <div className="rl-form-error" role="alert" data-testid="sx-queue-error">
          <span>{execQueueError}</span>
          <Button size="sm" variant="secondary" onClick={() => void loadExecQueue()}>重新读取</Button>
        </div>}
        {execQueue && execQueue.length === 0 && <EmptyState
          title="没有可切换的申请"
          description="试产申请完成 §9 核查与处置后，这里会出现待接管的物料。" />}
        {execQueue && execQueue.length > 0 && <table className="rl-table rl-maturity-table" data-testid="sx-table">
          <thead><tr>
            <th>物料 / 版本</th><th>生产码</th><th>核查</th><th>影响</th><th>状态</th><th>操作</th>
          </tr></thead>
          <tbody>
            {execQueue.map((row) => <tr key={row.applicationId} data-testid={`sx-row-${row.applicationId}`}>
              <td>
                <strong>{row.name}</strong>
                <span className="rl-sub">{row.plmNo ?? '未发号'} · {row.fromRevisionLabel ?? '—'} → {row.toRevisionLabel ?? '—'}</span>
              </td>
              <td><span className="mono">{row.productionCode ?? '—'}</span></td>
              <td>{row.readinessReady ? '证据可交接' : '未齐备'}
                {!row.readinessReady && row.reasons.length > 0 && <span className="rl-sub">{row.reasons[0]}</span>}</td>
              <td>{row.impact.tasksRequired > 0 ? `需父 BOM 任务 ${row.impact.tasksRequired}` : row.impact.uncertain ? '影响不确定' : '无须同步'}
                <span className="rl-sub">{row.impact.parents.length} 个父项</span></td>
              <td>{row.executionStatus === 'completed' ? <Badge tone="green">已完成</Badge>
                : row.executionStatus === 'pending' ? <Badge tone="orange">待重试</Badge>
                : <Badge tone="gray">可办理</Badge>}</td>
              <td><Button size="sm" variant="secondary" data-testid={`sx-open-${row.applicationId}`}
                onClick={() => setExecAppId(row.applicationId)}>
                {row.executionStatus === 'completed' ? '查看结果' : '办理切换'}
              </Button></td>
            </tr>)}
          </tbody>
        </table>}
      </section>}

      {data.canConfirm && data.publishQueue && <section className="rl-section" style={hiddenWhen('publish')}>
        <h2><BadgeCheck size={15} />待发布（ERP 审核完成） <span className="rl-count">{data.publishQueue.ready.length}</span></h2>
        <p className="rl-sub">
          这里只处理<strong>已审通过、且来源批次组织表已交 ERP</strong> 的条目。生成组织表本身<strong>不会</strong>自动发布：
          需要你按条确认 ERP 审核已通过。确认后这一颗锁定为 A010，写入永久 PLM 号、供应属性与料号用途（MATURITY-01）；同申请其他条目不受影响。
        </p>
        {data.publishQueue.ready.length === 0
          ? <EmptyState title="没有可发布的条目" description="审批通过并完成 ERP 发号、组织表生成后，会出现在这里。" />
          : <table className="rl-table rl-queue-table">
            {/* 八列宽度固定：供应属性与料号用途分开两列，不合并成一个"用途" */}
            <colgroup>
              <col style={{ width: '17%' }} /><col style={{ width: '12%' }} /><col style={{ width: '10%' }} />
              <col style={{ width: '11%' }} /><col style={{ width: '16%' }} /><col style={{ width: '12%' }} />
              <col style={{ width: '8%' }} /><col style={{ width: '14%' }} />
            </colgroup>
            <thead><tr><th>物料</th><th>申请</th><th>ERP 编码</th><th>供应属性</th><th>料号用途</th><th>来源批次</th><th>将发布</th><th>操作</th></tr></thead>
            <tbody>
              {data.publishQueue.ready.map((row) => <tr key={row.itemId}
                className={inspect?.key === `publish-${row.itemId}` ? 'selected' : ''}
                onClick={() => setInspect(publishInspect(row))}
              >
                <td>
                  <strong>{row.erpName ?? row.name}</strong>
                  <span className="rl-sub">{row.plmNo} · 类别 {row.financialCategory}{row.maturity ? ` · ${row.maturity}` : ''}</span>
                </td>
                <td><span className="mono">{row.requestNo}</span></td>
                <td><span className="mono">{row.erpCode}</span></td>
                <td>{row.supplyAttribute}<span className="rl-sub">{row.inventoryClass}</span></td>
                <td title={row.codeUsageBasis}>
                  <b>{row.codeUsageLabel}</b>
                  {/* 依据太长会把下一列挤乱：表格里截断，完整依据在 title 与确认弹窗里 */}
                  <span className="rl-sub rl-ellipsis">{row.codeUsageBasis}</span>
                </td>
                <td><span className="mono">{row.batchNo}</span><span className="rl-sub">组织表已生成</span></td>
                <td><b>{row.nextLabel}</b></td>
                <td><Button size="sm" onClick={() => { setPublishing(row); setPublishComment(''); }}>
                  <BadgeCheck size={14} />确认发布
                </Button></td>
              </tr>)}
            </tbody>
          </table>}
        {data.publishQueue.notReady.length > 0 && <p className="rl-sub">
          另有 {data.publishQueue.notReady.length} 颗已审条目还不能发布：
          {data.publishQueue.notReady.slice(0, 3).map((row) => `${row.name}（${row.reason}）`).join('；')}
          {data.publishQueue.notReady.length > 3 ? ' …' : ''}
        </p>}
      </section>}

      {data.canRecheck && data.legacyFirstQueue && <section className="rl-section" style={hiddenWhen('legacyFirst')} data-testid="rl-legacy-first-section">
        <h2><ShieldCheck size={15} />存量首发核原码 <span className="rl-count">{data.legacyFirstQueue.length}</span></h2>
        <p className="rl-sub">
          这些物料已有从 ERP 导入的<strong>原码和来源证据</strong>，但 PLM 版本尚未首发。
          请人工对照永久 PLM 号、名称规格、ERP 原码、当前版本绑定与现有用途规则；确认后逐颗发布 A010。
          <strong>不进入 ERP 发号批次，不新建 ERP 码，也不把编码前缀或名称自动当作生产/验证主码。</strong>
          身份不唯一、绑定不唯一、来源缺失或规则冲突时保持待核。
          <span className="rl-sim-note">隔离样件只作本机人工对照，不代表真实 ERP/金蝶回执。</span>
        </p>
        {data.legacyFirstQueue.length === 0
          ? <EmptyState title="没有待核原码的存量首发" description="已审通过、冻结且关联 legacy 原码身份的首次发布条目会出现在这里。" />
          : <table className="rl-table" data-testid="rl-legacy-first-table">
            <thead><tr><th>物料</th><th>申请</th><th>ERP 原码 / 来源</th><th>用途规则</th><th>版本绑定</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>
              {data.legacyFirstQueue.map((row) => <tr key={row.itemId}
                className={inspect?.key === `legacyfirst-${row.itemId}` ? 'selected' : ''}
                onClick={() => setInspect(legacyFirstInspect(row))}
                data-testid={`rl-legacy-first-row-${row.itemId}`}
              >
                <td><strong>{row.name}</strong><span className="rl-sub">{row.plmNo} · {row.spec ?? '规格为空'}</span></td>
                <td><span className="mono">{row.requestNo}</span><span className="rl-sub">NPI {row.approvedBy ?? '—'} 已审</span></td>
                <td><span className="mono">{row.erpCode || '缺失'}</span>
                  <span className="rl-sub">{row.identitySource ?? '无身份'} · {row.identityStatus ?? '状态未知'}</span>
                  <span className="rl-sub rl-ellipsis" title={row.bindingEvidenceRef ?? ''}>{row.bindingEvidenceRef ? '来源证据已登记' : '来源证据缺失'}</span>
                </td>
                <td><b>{row.codeUsageLabel ?? '待核'}</b>
                  <span className="rl-sub">{row.financialCategory ?? '—'} 类 · {row.maturity ?? '无 T 阶段'}</span>
                  <span className="rl-sub">{row.codeUsageBasis ?? '等待规则判定'}</span>
                </td>
                <td>{row.bindingId
                  ? <><span className="mono">#{row.bindingId}</span><span className="rl-sub">{row.bindingPurpose ?? '—'} · 本次冻结版本</span></>
                  : <span className="rl-sub">没有唯一当前绑定</span>}</td>
                <td>{row.status === 'ready'
                  ? <><span className="rl-badge ok">可核对</span><span className="rl-sub">将发布 {row.nextLabel}</span></>
                  : <><span className="rl-badge returned">待核</span><span className="rl-sub">{row.blockedReason}</span></>}</td>
                <td>
                  {row.status === 'ready' && row.actions.canConfirm
                    ? <Button size="sm" data-testid={`rl-legacy-first-open-${row.itemId}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        setLegacyFirsting(row); setLegacyFirstBasis(''); setLegacyFirstError(null);
                      }}>
                      <ShieldCheck size={14} />核对并发布 {row.nextLabel}
                    </Button>
                    : <span className="rl-sub">当前没有可办发布动作</span>}
                  <span className="rl-sub">下一步：{row.nextStep.action}</span>
                </td>
              </tr>)}
            </tbody>
          </table>}
      </section>}

      {data.canRecheck && data.recheckQueue && <section className="rl-section" style={hiddenWhen('recheck')} data-testid="rl-recheck-section">
        <h2><ShieldCheck size={15} />升版核原码（ERP 字段变化） <span className="rl-count"
          title={`待核对 ${data.recheckQueue.filter((row) => row.status === 'pending').length} · 已登记待确认 ${data.recheckQueue.filter((row) => row.status === 'recorded').length}`}>
          {data.recheckQueue.length}
        </span></h2>
        <p className="rl-sub">
          这些升版<strong>实际改变了 ERP 输出</strong>（规格/供应/图号/品牌/旧码），NPI 审过也不能直接发布。
          请核对<strong>已有码、用途、版本、旧值与新值</strong>，线下更新 ERP 后登记核对结果与依据；
          登记成功后由你<strong>逐颗确认完成</strong>，PLM 才发布下一个 A 号并<strong>沿用原码</strong>。
          登记后、确认完成前<strong>仍可退回</strong>（旧核对记录作废并留原因，重提后须重新登记）；确认完成即发布，此后该行只读。
          <span className="rl-sim-note">隔离演练：线下 ERP 更新为模拟动作，不操作真实 ERP。</span>
        </p>
        {data.recheckQueue.length === 0
          ? <EmptyState title="没有待核原码的升版" description="改变 ERP 输出的升版经 NPI 审核通过后会出现在这里；仅内部资料变化的不经过此节点。" />
          : <table className="rl-table" data-testid="rl-recheck-table">
            <thead><tr><th>物料</th><th>申请</th><th>版本</th><th>已有 ERP 码 / 用途</th><th>旧值 → 新值</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>
              {data.recheckQueue.map((row) => <tr key={row.itemId} data-testid={`rl-recheck-row-${row.itemId}`}>
                <td><strong>{row.name}</strong><span className="rl-sub">{row.plmNo} · 类别 {row.financialCategory ?? '—'}{row.maturity ? ` · ${row.maturity}` : ''}</span></td>
                <td><span className="mono">{row.requestNo}</span><span className="rl-sub">NPI {row.approvedBy ?? '—'} 已审</span></td>
                <td><b>{row.sourceLabel ?? '—'}</b><span className="rl-sub">拟发布 {row.targetLabel || '—'}</span></td>
                <td><span className="mono">{row.erpCode || '缺失'}</span><span className="rl-sub">{row.codeUsageLabel ?? row.codeUsage ?? '用途未记录'}{row.identityStatus ? ` · 身份 ${row.identityStatus}` : ''}</span></td>
                <td>{row.diffs.map((diff) => <div key={diff.field} className="rl-diff-line">
                  <span>{diff.label}</span>
                  <span className="muted">{diff.from ?? '—'} → <b>{diff.to ?? '—'}</b></span>
                </div>)}</td>
                <td>{row.status === 'recorded'
                  ? <><span className="rl-badge ok">已登记</span><span className="rl-sub">{row.recheck?.checkedBy} · {fmt(row.recheck?.checkedAt)}</span>
                    {row.actions.canReturn && <span className="rl-sub">确认完成前仍可退回</span>}</>
                  : <span className="rl-badge freeze">待核对</span>}</td>
                <td>
                  <div className="rl-actions inline">
                    {row.status === 'pending' && row.actions.canRegister && <Button size="sm"
                      data-testid={`rl-erp-recheck-${row.itemId}`}
                      onClick={() => { setRechecking(row); setRecheckBasis(''); }}>
                      <ShieldCheck size={14} />核对并登记
                    </Button>}
                    {row.status === 'recorded' && row.actions.canComplete && <Button size="sm" loading={busy}
                      data-testid={`rl-erp-complete-${row.itemId}`}
                      onClick={() => void doErpComplete(row)}>
                      <BadgeCheck size={14} />确认完成并发布 {row.nextStep.versionLabel ?? row.targetLabel}
                    </Button>}
                    {row.actions.canReturn && <Button size="sm" variant="danger" disabled={busy}
                      data-testid={`rl-erp-return-${row.itemId}`}
                      onClick={() => { setErpReturning(row); setErpReturnComment(''); setErpReturnError(null); }}>
                      <Undo2 size={14} />{row.status === 'recorded' ? '退回（作废旧核对）' : '退回'}
                    </Button>}
                    {!row.actions.canRegister && !row.actions.canComplete && !row.actions.canReturn
                      && <span className="rl-sub">当前状态或角色没有可办动作</span>}
                  </div>
                  {row.blockedReason && <span className="rl-sub">{row.blockedReason}</span>}
                  <span className="rl-sub">下一步：{row.nextStep.action}（办理人 {row.nextStep.roleLabel} · 版本 {row.nextStep.versionText}）</span>
                </td>
              </tr>)}
            </tbody>
          </table>}
        {data.recheckQueue.some((row) => row.history.some((item) => item.status === 'void')) && <p className="rl-sub">
          退回作废的核对记录仍保留在历史里（依据与作废原因不删），重提后需重新核对。
        </p>}
        {data.recheckHistory && data.recheckHistory.length > 0 && <details className="rl-history" data-testid="rl-recheck-history">
          <summary>最近核原码记录（含已发布 / 已作废） · {data.recheckHistory.length}</summary>
          <table className="rl-table">
            <thead><tr><th>物料</th><th>ERP 码</th><th>版本</th><th>核对人 / 时间</th><th>依据</th><th>状态</th></tr></thead>
            <tbody>
              {data.recheckHistory.map((row) => <tr key={row.id}>
                <td><strong>{row.name}</strong><span className="rl-sub">{row.plmNo}</span></td>
                <td><span className="mono">{row.erpCode}</span></td>
                <td>{row.sourceLabel ?? '—'} → {row.targetLabel}</td>
                <td>{row.checkedBy}<span className="rl-sub">{fmt(row.checkedAt)}</span></td>
                <td className="rl-ellipsis" title={row.basis}>{row.basis}</td>
                <td>{row.status === 'void'
                  ? <><span className="rl-badge returned">已作废</span><span className="rl-sub">{row.voidReason}</span></>
                  : <span className="rl-badge ok">有效{row.simulated ? ' · 模拟' : ''}</span>}</td>
              </tr>)}
            </tbody>
          </table>
        </details>}
      </section>}

      {data.canApprove && data.revisionQueue && <section className="rl-section" style={hiddenWhen('revision')}>
        <h2><BadgeCheck size={15} />升版待发布（仅内部资料变化） <span className="rl-count">{data.revisionQueue.length}</span></h2>
        <p className="rl-sub">
          这些条目来自<strong>普通升版</strong>且只改了研发/采购资料、备注等不影响 ERP 输出的内容：
          NPI 审核完成后直接发布下一个 A 号，<strong>沿用原 ERP 编码</strong>，旧版本转历史。
          改规格/供应等 ERP 字段的升版<strong>不在这个队列</strong>，由物料管理员核原码并逐颗确认完成。
        </p>
        {data.revisionQueue.length === 0
          ? <EmptyState title="没有待发布的升版" description="升版草案审批通过后，仅内部变化的直接出现；改变 ERP 输出的先由物料管理员核原码。" />
          : <table className="rl-table">
            <thead><tr><th>物料</th><th>申请</th><th>源版本</th><th>沿用 ERP 码</th><th>用途</th><th>操作</th></tr></thead>
            <tbody>
              {data.revisionQueue.map((row) => <tr key={row.itemId}>
                <td><strong>{row.name}</strong><span className="rl-sub">{row.plmNo} · 草稿 #{row.revisionSeq}</span></td>
                <td><span className="mono">{row.requestNo}</span></td>
                <td><b>{row.sourceLabel ?? '—'}</b></td>
                <td><span className="mono">{row.erpCode ?? '缺失'}</span></td>
                <td>{row.codeUsage ?? '—'}</td>
                <td><Button size="sm" loading={busy} disabled={!row.erpCode || Boolean(row.blockedReason)}
                  title={row.blockedReason ?? undefined}
                  onClick={() => void doPublishRevision(row.itemId, row.name)}>
                  <BadgeCheck size={14} />完成升版并发布 {row.nextStep.versionLabel ?? ''}
                </Button>
                <span className="rl-sub">办理人：你（NPI） · 版本：{row.nextStep.versionText}</span>
                {row.blockedReason && <span className="rl-sub" data-testid={`rl-revision-blocked-${row.itemId}`}>{row.blockedReason}</span>}</td>
              </tr>)}
            </tbody>
          </table>}
      </section>}

      <section className="rl-section" style={hiddenWhen('mine')}>
        <h2>物料发布申请</h2>
        {canDispose && maturityChangeSummary.initiated > 0 && <Button size="sm" variant="secondary" onClick={showMaturity}>查看我发起的成熟度变更（{maturityChangeSummary.initiated}）</Button>}
        {data.mine.length === 0
          ? <EmptyState title="还没有发起过发布" description={canSubmitDraft
            ? '从物料库、Home、资料库或物料文件夹都能发起，流程是同一个。'
            : '当前账号没有发布权：发起由草稿负责人操作；这里只显示与你相关的提交。'} />
          : data.mine.map((request) => <div className="rl-request" key={request.requestId}>
            <header>
              <div>
                <b>{request.requestNo}</b>
                <span className="rl-sub">{fmt(request.submittedAt)} · {request.items.length} 颗</span>
              </div>
              <span className="rl-badge">{request.status === 'open' ? '办理中' : '已结束'}</span>
            </header>
            <table className="rl-table">
              <thead><tr><th>物料</th><th>状态</th><th>提交</th><th>当前经办</th><th>最近动作</th><th>操作</th></tr></thead>
              <tbody>
                {request.items.map((item) => <tr
                  key={item.itemId}
                  data-testid={`rl-mine-row-${item.itemId}`}
                  className={inspect?.key === `mine-${item.itemId}` ? 'selected' : ''}
                  onClick={() => setInspect(mineInspect(item, request))}
                >
                  <td>
                    <strong>{item.publish?.erpName ?? item.name}</strong>
                    <span className="rl-sub">
                      {item.publish && item.publish.erpName !== item.name ? `PLM 名「${item.name}」 · ` : ''}
                      {item.plmNo ?? '未发号'} · {item.revisionLabel ?? '草稿'} · {revisionMaturityText(item.maturity)}
                    </span>
                    {item.publish && <span className="rl-sub">
                      {item.publish.revisionLabel} · ERP {item.publish.erpCode} ·
                      供应 {item.publish.supplyAttribute ?? item.publish.materialAttr} ·
                      用途 {item.publish.codeUsageLabel ?? '未记录（旧事实）'} ·
                      批次 {item.publish.batchNo}
                    </span>}</td>
                  <td><span className={`rl-badge ${item.status === 'returned' ? 'returned' : 'freeze'}`}>{ITEM_STATUS_LABEL[item.status] ?? item.status}</span>
                    {item.dependencies?.blocked && <span className="rl-sub rl-mine-wait">{item.dependencies.reason}</span>}</td>
                  <td>第 {item.submitCount} 次</td>
                  <td>{item.status === 'published' ? '已办结' : item.status === 'returned' ? '申请人' : item.status === 'approved' ? item.nextStep?.roleLabel ?? '待分派' : item.approverName ?? '待分派'}</td>
                  <td>
                    {item.status === 'returned'
                      ? <span className="rl-return-reason">退回：{item.returnReason}</span>
                      : fmt(item.lastEventAt)}
                  </td>
                  <td onClick={(event) => event.stopPropagation()}>
                    <div className="rl-actions inline">
                      <Button size="sm" variant="secondary" onClick={() => setExpanded(expanded === item.itemId ? null : item.itemId)}>
                        {expanded === item.itemId ? '收起进程' : '审批进程'}
                      </Button>
                      {item.status === 'returned' && <Button size="sm" loading={busy} onClick={() => void doResubmit(item)}>
                        <RotateCcw size={14} />重新提交
                      </Button>}
                    </div>
                    {item.status === 'returned' && <span className="rl-sub">补齐采购资料后再点；仍缺件会被拒绝并说明缺什么。</span>}
                  </td>
                </tr>)}
              </tbody>
            </table>
            {request.items.filter(item => item.itemId === expanded).map(item => <div key={item.itemId}><ApplicantProgressTrail item={item} /><details><summary>提交历史与冻结资料</summary><ItemDetail item={item} /></details></div>)}
          </div>)}
        {area === 'mine' && <WorkflowStudio section="mine" />}
      </section>
          </div>
        </section>

        <section className="wb-pane wb-pane-inspector rl-detail-pane" aria-label="说明与选中对象">
          <div className="wb-pane-head"><h2>说明与详情</h2></div>
          <div className="wb-pane-scroll">
            <p className="rl-detail-doc">{queueDoc[activeQueue] ?? ''}</p>
            {!inspect && <p className="muted" style={{ marginTop: 10 }}>在中间列表点一行，这里显示该条的字段与可办动作；不点则以列表为准。</p>}
            {inspect && <>
              <div className="wb-inspector-title">{inspect.title}</div>
              {inspect.sub && <div className="wb-inspector-subtitle">{inspect.sub}</div>}
              <dl className="wb-detail-list">
                {inspect.facts.map(([dt, dd]) => <><dt key={`dt-${dt}`}>{dt}</dt><dd key={`dd-${dt}`}>{dd}</dd></>)}
              </dl>
              {inspect.actions && inspect.actions.length > 0 && <div className="wb-inspector-actions">
                {inspect.actions.map((action) => <Button
                  key={action.label}
                  size="sm"
                  disabled={action.disabled}
                  title={action.disabled ? '直接子件尚未全部正式发布，暂不能同意' : undefined}
                  variant={action.tone === 'danger' ? 'danger' : action.tone === 'primary' ? 'primary' : 'secondary'}
                  onClick={action.run}
                >{action.label}</Button>)}
              </div>}
              {(!inspect.actions || inspect.actions.length === 0) && <p className="muted" style={{ marginTop: 8 }}>
                这一队的具体办理按钮在中间列表的对应行里；右侧只作核对，不重复一套会走神的操作。
              </p>}
            </>}
          </div>
        </section>
      </div>
    </>}

    <ReleaseDialog
      open={composeOpen && canSubmitDraft}
      onClose={() => setComposeOpen(false)}
      entry="流程中心 · 发起"
      materialId={originMaterial}
      onSubmitted={() => { setArea('mine'); void load('refresh'); }}
    />

    <Modal
      open={publishing !== null}
      onClose={() => setPublishing(null)}
      title={`确认 ERP 审核完成：${publishing?.name ?? ''}`}
      description="只发布这一颗。发布后版本锁定为 A 标签、写永久 PLM 号与 ERP 用途/映射，不能回退成草稿；其余条目仍在待办。"
      footer={<>
        <Button size="sm" variant="secondary" onClick={() => setPublishing(null)}>取消</Button>
        <Button size="sm" loading={busy} onClick={() => void doPublish()}>
          <BadgeCheck size={14} />确认并发布 {publishing?.nextLabel ?? ''}
        </Button>
      </>}
    >
      {publishing && <dl className="rl-meta">
        <div><dt>永久 PLM 号</dt><dd>{publishing.plmNo}</dd></div>
        <div><dt>ERP 名称</dt><dd><b>{publishing.erpName ?? publishing.name}</b></dd></div>
        <div><dt>A 标签</dt><dd><b>{publishing.nextLabel}</b></dd></div>
        <div><dt>ERP 编码</dt><dd className="mono">{publishing.erpCode}</dd></div>
        <div><dt>供应属性</dt><dd>{publishing.supplyAttribute} / {publishing.materialType}</dd></div>
        <div><dt>料号用途</dt><dd><b>{publishing.codeUsageLabel}</b>（{publishing.codeUsageBasis}）</dd></div>
        <div><dt>存货类别</dt><dd>{publishing.inventoryClass}</dd></div>
        <div><dt>ERP 分类</dt><dd>{publishing.categoryCode} {publishing.categoryName}</dd></div>
        <div><dt>来源批次</dt><dd>{publishing.batchNo}</dd></div>
        <div><dt>组织表</dt><dd>{publishing.orgFile ?? '—'}</dd></div>
      </dl>}
      <p className="rl-sub">
        <strong>供应属性</strong>（{publishing?.supplyAttribute}）来自送审版本的供应能力，决定组织表十个开关；
        <strong>料号用途</strong>（{publishing?.codeUsageLabel}）按 MATURITY-01 由物料类别与成熟度判定，编码只用于核对前缀是否矛盾，
        <strong>不</strong>从编码反推用途。
      </p>
      <label className="rl-note">
        <span>确认说明（可选，会记入历史）</span>
        <textarea rows={2} value={publishComment} onChange={(event) => setPublishComment(event.target.value)}
          placeholder="例如：ERP 已导入并审核通过，组织表回执已收。" />
      </label>
    </Modal>

    <Modal
      open={approving !== null}
      onClose={() => { setApproving(null); setApproveError(null); }}
      title={`同意 ${approving?.name ?? ''}`}
      description={approving?.nextStep
        ? `同意只作用于这一颗。${approving.nextStep.detail}；办理人：${approving.nextStep.roleLabel}；版本：${approving.nextStep.versionText}。`
        : '同意只作用于这一颗：审批通过后按当前流程继续。'}
      footer={<>
        <Button size="sm" variant="secondary" onClick={() => { setApproving(null); setApproveError(null); }}>取消</Button>
        <Button size="sm" loading={busy} data-testid="rl-approve-confirm" onClick={() => void doApprove()}>确认同意</Button>
      </>}
    >
      <label className="rl-note">
        <span>意见（可选，申请人可见；留空则只记"同意"）</span>
        <textarea rows={3} value={approveComment} data-testid="rl-approve-comment"
          onChange={(event) => { setApproveComment(event.target.value); if (approveError) setApproveError(null); }}
          placeholder="可留空；需要说明时再写，例如：资料齐全，同意转 ERP 建号。" />
      </label>
      {approveError && <p className="rl-form-error" role="alert" data-testid="rl-approve-error">{approveError}</p>}
    </Modal>

    <Modal
      open={returning !== null}
      closeOnMask={false}
      onClose={() => { setReturning(null); setReturnError(null); }}
      title={`退回 ${returning?.name ?? ''}`}
      description="退回只作用于这一颗：它回到可编辑草稿；同批其它条目继续冻结、留在当前节点。"
      footer={<>
        <Button size="sm" variant="secondary" onClick={() => { clearDraft(returnDraftKey); setReturning(null); setReturnError(null); }}>取消</Button>
        <Button size="sm" variant="danger" loading={busy} data-testid="rl-return-confirm" onClick={() => void doReturn()}>确认退回</Button>
      </>}
    >
      <label className="rl-note">
        <span>退回原因（必填，工程师会看到）</span>
        <textarea rows={3} value={returnComment} data-testid="rl-return-comment"
          onChange={(event) => { setReturnComment(event.target.value); if (returnError) setReturnError(null); }}
          placeholder="例如：采购资料只有报价单，缺规格书与到货周期确认，请补齐后重提。" />
      </label>
      {returnError && <p className="rl-form-error" role="alert" data-testid="rl-return-error">{returnError}</p>}
    </Modal>

    <Modal
      open={legacyFirsting !== null}
      onClose={() => { setLegacyFirsting(null); setLegacyFirstError(null); }}
      title={`核对已导入 ERP 原码：${legacyFirsting?.name ?? ''}`}
      description={legacyFirsting
        ? `只核对这一颗并逐颗发布 ${legacyFirsting.nextLabel}；复用已有 ERP 原码，不新建码。请把来源证据与人工对照结果写清。`
        : '核对已导入原码后逐颗发布 A010。'}
      footer={<>
        <Button size="sm" variant="secondary" onClick={() => { setLegacyFirsting(null); setLegacyFirstError(null); }}>取消</Button>
        <Button size="sm" loading={busy} data-testid="rl-legacy-first-submit"
          disabled={legacyFirstBasis.trim().length < 4} onClick={() => void doLegacyFirstPublish()}>
          <ShieldCheck size={14} />确认原码并发布 {legacyFirsting?.nextLabel ?? ''}
        </Button>
      </>}
    >
      {legacyFirsting && <>
        <dl className="rl-meta">
          <div><dt>永久 PLM 号</dt><dd className="mono">{legacyFirsting.plmNo}</dd></div>
          <div><dt>名称 / 规格</dt><dd><b>{legacyFirsting.name}</b> / {legacyFirsting.spec ?? '—'}</dd></div>
          <div><dt>申请</dt><dd className="mono">{legacyFirsting.requestNo}</dd></div>
          <div><dt>ERP 原码</dt><dd className="mono">{legacyFirsting.erpCode}</dd></div>
          <div><dt>身份来源</dt><dd>{legacyFirsting.identitySource} · {legacyFirsting.identityStatus} · #{legacyFirsting.erpIdentityId}</dd></div>
          <div><dt>版本绑定</dt><dd>#{legacyFirsting.bindingId} · {legacyFirsting.bindingPurpose}</dd></div>
          <div><dt>导入证据</dt><dd className="rl-digest">{legacyFirsting.bindingEvidenceRef ?? '缺失'}</dd></div>
          <div><dt>类别 / 成熟度</dt><dd>{legacyFirsting.financialCategory ?? '—'} / {legacyFirsting.maturity ?? '—'}</dd></div>
          <div><dt>规则用途</dt><dd><b>{legacyFirsting.codeUsageLabel}</b>（{legacyFirsting.codeUsageBasis}）</dd></div>
          <div><dt>将发布</dt><dd><b>{legacyFirsting.nextLabel}</b></dd></div>
        </dl>
        <p className="rl-sim-note">
          本入口不调用 ERP 发号、不新建组织表；用途由财务类别与成熟度按既有规则推导，编码只做前缀矛盾校验。
          本地样件仅为人工对照，不是金蝶回执。
        </p>
        <label className="rl-note">
          <span>核对依据（必填，会写入发布事实、条目事件和绑定证据）</span>
          <textarea rows={3} value={legacyFirstBasis} data-testid="rl-legacy-first-basis"
            onChange={(event) => { setLegacyFirstBasis(event.target.value); if (legacyFirstError) setLegacyFirstError(null); }}
            placeholder="填写独立核对依据和物料版本。" />
        </label>
        {legacyFirstError && <p className="rl-form-error" role="alert" data-testid="rl-legacy-first-error">{legacyFirstError}</p>}
      </>}
    </Modal>

    <Modal
      open={rechecking !== null}
      onClose={() => { setRechecking(null); setRecheckError(null); }}
      title={`核对已有 ERP 码：${rechecking?.name ?? ''}`}
      description={rechecking
        ? `只核对这一颗：已有码、用途、版本、旧值与新值。登记后仍在本行：${rechecking.nextStep.action}（办理人 ${rechecking.nextStep.roleLabel}，版本 ${rechecking.nextStep.versionText}）；确认前可退回作废，重提须重新登记。`
        : '只核对这一颗：已有码、用途、版本、旧值与新值。'}
      footer={<>
        <Button size="sm" variant="secondary" onClick={() => { setRechecking(null); setRecheckError(null); }}>取消</Button>
        <Button size="sm" loading={busy} data-testid="rl-erp-recheck-submit"
          disabled={recheckBasis.trim().length < 2} onClick={() => void doRecheck()}>
          <ShieldCheck size={14} />登记核对结果
        </Button>
      </>}
    >
      {rechecking && <>
        <dl className="rl-meta">
          <div><dt>永久 PLM 号</dt><dd>{rechecking.plmNo}</dd></div>
          <div><dt>申请</dt><dd className="mono">{rechecking.requestNo}</dd></div>
          <div><dt>版本</dt><dd><b>{rechecking.sourceLabel ?? '—'} → {rechecking.targetLabel || '—'}</b>（拟发布）</dd></div>
          <div><dt>已有 ERP 码</dt><dd className="mono">{rechecking.erpCode || '缺失'}</dd></div>
          <div><dt>料号用途</dt><dd>{rechecking.codeUsageLabel ?? rechecking.codeUsage ?? '未记录'}</dd></div>
          <div><dt>类别 / 成熟度</dt><dd>{rechecking.financialCategory ?? '—'} / {rechecking.maturity ?? '—'}</dd></div>
        </dl>
        <table className="rl-table rl-diff-table">
          <thead><tr><th>字段</th><th>旧值（源版本）</th><th>新值（本版本）</th></tr></thead>
          <tbody>
            {rechecking.diffs.map((diff) => <tr key={diff.field}>
              <td>{diff.label}</td><td className="mono">{diff.from ?? '—'}</td><td className="mono"><b>{diff.to ?? '—'}</b></td>
            </tr>)}
          </tbody>
        </table>
        <p className="rl-sim-note">隔离演练：这里只登记核对结果；线下更新 ERP 是模拟动作，系统不连接、也不操作真实 ERP。</p>
        <label className="rl-note">
          <span>核对依据（必填，会写入追溯历史）</span>
          <textarea rows={3} value={recheckBasis} data-testid="rl-erp-recheck-basis"
            onChange={(event) => { setRecheckBasis(event.target.value); if (recheckError) setRecheckError(null); }}
            placeholder="例如：已在 ERP 按物料变更单 ECM-20261122-03 更新规格 RV-001 → RV-001-ERP，回执已核对；码 10000007701 与用途不变。" />
        </label>
        {recheckError && <p className="rl-form-error" role="alert" data-testid="rl-erp-recheck-error">{recheckError}</p>}
      </>}
    </Modal>

    <Modal
      open={erpReturning !== null}
      onClose={() => { setErpReturning(null); setErpReturnError(null); }}
      title={`退回（核原码阶段）：${erpReturning?.name ?? ''}`}
      description="只退回这一颗：它回到可编辑草稿；已有核对记录作废但保留依据；同批其它条目不受影响。确认完成并发布后该行只读，不能再退回。"
      footer={<>
        <Button size="sm" variant="secondary" onClick={() => { setErpReturning(null); setErpReturnError(null); }}>取消</Button>
        <Button size="sm" variant="danger" loading={busy} data-testid="rl-erp-return-confirm" onClick={() => void doErpReturn()}>确认退回</Button>
      </>}
    >
      <label className="rl-note">
        <span>退回原因（必填，工程师会看到）</span>
        <textarea rows={3} value={erpReturnComment} data-testid="rl-erp-return-comment"
          onChange={(event) => { setErpReturnComment(event.target.value); if (erpReturnError) setErpReturnError(null); }}
          placeholder="例如：ERP 里该码已被另一颗料占用，规格不能再挂到这个码上；请核对后改规格或另走换码评估。" />
      </label>
      {erpReturnError && <p className="rl-form-error" role="alert" data-testid="rl-erp-return-error">{erpReturnError}</p>}
    </Modal>

    <Modal
      open={manualCodeRow !== null}
      onClose={closeManualCode}
      closeOnMask={false}
      title={`登记实际生产码：${manualCodeRow?.plmNo ?? ''} · ${manualCodeRow?.revisionLabel ?? ''}`}
      description="只登记物料管理员在 ERP 核实到的实际可用生产用途码；不猜前缀、不代创码。登记成功后本版 T2 生效，绑定 current。"
      footer={<>
        <Button size="sm" variant="secondary" onClick={closeManualCode}>取消</Button>
        <Button size="sm" loading={manualCodeBusy} data-testid="rl-manual-code-submit"
          disabled={!manualCodeRow || !manualCodeForm.erpCode.trim() || manualCodeForm.basis.trim().length < 2 || !manualCodeForm.businessAt.trim()}
          onClick={() => void submitManualCode()}>
          <ShieldCheck size={14} />登记并生效
        </Button>
      </>}
    >
      {manualCodeRow && <>
        <dl className="rl-meta">
          <div><dt>物料</dt><dd><b>{manualCodeRow.plmNo} {manualCodeRow.name}</b></dd></div>
          <div><dt>版本 / 成熟度</dt><dd><b>{manualCodeRow.revisionLabel ?? '—'} · {manualCodeRow.maturity ?? '—'}</b></dd></div>
          <div><dt>类别 / 码型</dt><dd>{manualCodeRow.categoryLabel} · 其他类别实际生产码</dd></div>
          <div><dt>申请</dt><dd><span className="mono">{manualCodeRow.requestNo}</span> · {manualCodeRow.requestedBy}</dd></div>
        </dl>
        <div className="rl-maturity-form" data-testid="rl-manual-code-form">
          <label className="rl-note">
            <span>ERP 实际生产用途码（完整码，必填）</span>
            <input className="input mono" value={manualCodeForm.erpCode} data-testid="rl-manual-code-input"
              onChange={(event) => { setManualCodeForm((form) => ({ ...form, erpCode: event.target.value })); if (manualCodeError) setManualCodeError(null); }}
              placeholder="按 ERP 实际回执填写，例如 40000007701" />
          </label>
          <label className="rl-note">
            <span>核对依据（ERP 查询路径 / 单据号，必填，会写入追溯历史）</span>
            <textarea rows={3} value={manualCodeForm.basis} data-testid="rl-manual-code-basis"
              onChange={(event) => { setManualCodeForm((form) => ({ ...form, basis: event.target.value })); if (manualCodeError) setManualCodeError(null); }}
              placeholder="例如：ERP 物料主数据按编码 40000007701 查询，用途=生产，状态=启用；变更单 ECM-20261129-01。" />
          </label>
          <label className="rl-note">
            <span>业务时点（必填）</span>
            <input className="input" value={manualCodeForm.businessAt} data-testid="rl-manual-code-time"
              onChange={(event) => { setManualCodeForm((form) => ({ ...form, businessAt: event.target.value })); if (manualCodeError) setManualCodeError(null); }} />
          </label>
        </div>
        <p className="rl-sim-note">隔离演练：这里只登记人工核实事实；不连接、也不操作真实 ERP。</p>
        {manualCodeError && <p className="rl-form-error" role="alert" data-testid="rl-manual-code-error">{manualCodeError}</p>}
      </>}
    </Modal>

    <Modal
      open={checking !== null}
      onClose={() => setChecking(null)}
      title={`试产 ERP 核对：${checking?.plmNo ?? ''} · ${checking?.revisionLabel ?? ''}`}
      description="只记录核对事实：不改成熟度、不建/切生产码、不写 ERP、不换绑。留依据与业务时点，供下一段推进 T2。"
      wide
      footer={<>
        <Button size="sm" variant="secondary" onClick={() => setChecking(null)}>取消</Button>
        <Button size="sm" loading={checkBusy} data-testid="rl-maturity-submit"
          disabled={!checking || checking.conflicts.length > 0 || !checkForm.businessAt || !checkForm.result}
          onClick={() => void submitCheck()}>
          <ShieldCheck size={14} />保存核对记录
        </Button>
      </>}
    >
      {checking && <>
        <dl className="rl-meta">
          <div><dt>物料</dt><dd><b>{checking.plmNo} {checking.name}</b></dd></div>
          <div><dt>版本 / 成熟度</dt><dd><b>{checking.revisionLabel ?? '—'} · {checking.maturity ?? '—'}</b></dd></div>
          <div><dt>类别 / 码型</dt><dd>{checking.categoryLabel} · {checking.codeLabel}</dd></div>
          <div><dt>当前{checking.category === 3 ? '验证码' : '试制码'}</dt><dd className="mono">{checking.validationCode ?? '缺失'}</dd></div>
          <div><dt>当前{checking.category === 3 ? '生产码' : '正式码'}</dt><dd>{checking.productionCode ? <span className="mono">{checking.productionCode}</span> : '未建立'}</dd></div>
          <div><dt>申请</dt><dd><span className="mono">{checking.requestNo}</span> · {checking.requestedBy} · {fmt(checking.requestedAt)}</dd></div>
        </dl>

        {checking.latestCheck && <div className="sw-last-conclusion" data-testid="rl-maturity-last-conclusion">
          <b>上次结论：{checking.latestCheck.resultLabel}</b>
          <span>{checking.latestCheck.checkedBy} · 业务时点 {fmt(checking.latestCheck.businessAt)} · 系统写入 {fmt(checking.latestCheck.checkedAt)}</span>
          <span className="muted">本次必须重新选择结论，系统不会自动沿用或升级为“核对一致”；历史记录保留。</span>
        </div>}

        {checking.conflicts.length > 0 && <div className="rl-form-error" role="alert" data-testid="rl-maturity-conflicts">
          <b>有并行冲突，本次不能记录：</b>
          <ul>{checking.conflicts.map((conflict) => <li key={conflict}>{conflict}</li>)}</ul>
        </div>}

        <div className="rl-maturity-form">
          <label className="check-label">
            <input type="checkbox" checked={checkForm.validationOk}
              data-testid="rl-maturity-validation-ok"
              onChange={(event) => setCheckForm((form) => ({ ...form, validationOk: event.target.checked }))} />
            <span>{checking.category === 3 ? '验证码' : '试制码'}与 ERP / 所选版本一致</span>
          </label>

          <div className="rl-maturity-radios">
            <span>{checking.category === 3 ? '生产码有无' : '正式码有无'}</span>
            <label><input type="radio" name="maturity-production" checked={checkForm.productionState === 'missing'}
              data-testid="rl-maturity-production-missing"
              onChange={() => setCheckForm((form) => ({ ...form, productionState: 'missing', productionCode: '' }))} />
              缺{checking.codeLabel}</label>
            <label><input type="radio" name="maturity-production" checked={checkForm.productionState === 'existing'}
              data-testid="rl-maturity-production-existing"
              onChange={() => setCheckForm((form) => ({ ...form, productionState: 'existing' }))} />
              已有{checking.codeLabel}（本次接管）</label>
          </div>

          {checkForm.productionState === 'existing' && <label className="rl-note">
            <span>ERP 中的{checking.codeLabel}</span>
            <input className="input" value={checkForm.productionCode} data-testid="rl-maturity-production-code"
              onChange={(event) => setCheckForm((form) => ({ ...form, productionCode: event.target.value }))}
              placeholder={checking.category === 3 ? '例如 10000007720' : '例如 50000007720'} />
          </label>}

          <label className="rl-note">
            <span>本次核对结论（{checking.latestCheck ? '需重新选择，不沿用上次' : '必选'}）</span>
            <select className="input" value={checkForm.result} data-testid="rl-maturity-result"
              onChange={(event) => setCheckForm((form) => ({ ...form, result: event.target.value as CheckForm['result'] }))}>
              <option value="">请选择本次结论</option>
              <option value="verified">核对一致</option>
              <option value="pending_evidence">待补依据</option>
              <option value="mismatch">有差异</option>
            </select>
          </label>

          <label className="rl-note">
            <span>核对依据（ERP 查询路径 / 单据号 / 截图说明；不填将记为待核）</span>
            <textarea rows={3} value={checkForm.basis} data-testid="rl-maturity-basis"
              onChange={(event) => setCheckForm((form) => ({ ...form, basis: event.target.value }))}
              placeholder="例如：ERP 物料查询 30000007720 与 PLM A010 一致；生产码未建立；查询人 xxx，2026-11-23 06:20。" />
          </label>

          <label className="rl-note">
            <span>业务时点（ERP 查询 / 核对时点）</span>
            <input type="datetime-local" className="input" value={checkForm.businessAt} data-testid="rl-maturity-business-at"
              onChange={(event) => setCheckForm((form) => ({ ...form, businessAt: event.target.value }))} />
          </label>

          <label className="rl-note">
            <span>备注（可选）</span>
            <textarea rows={2} value={checkForm.note} data-testid="rl-maturity-note"
              onChange={(event) => setCheckForm((form) => ({ ...form, note: event.target.value }))}
              placeholder="例如：生产码已在 ERP 由采购建好，待物料管理员换绑到本版本。" />
          </label>
        </div>
        {checkError && <p className="rl-form-error" role="alert" data-testid="rl-maturity-form-error">{checkError}</p>}
      </>}
    </Modal>

    <Modal
      open={viewingCheck !== null}
      onClose={() => setViewingCheck(null)}
      title={`核对记录：${viewingCheck?.requestNo ?? ''}`}
      description="只读记录：办理人、业务时点、系统写入时点、依据与结论均保留；本段不触发 T2。"
      wide
      footer={<Button size="sm" onClick={() => setViewingCheck(null)}>关闭</Button>}
    >
      {viewingCheck && <>
        <dl className="rl-meta">
          <div><dt>物料 / 版本</dt><dd><b>{viewingCheck.plmNo} {viewingCheck.name} · {viewingCheck.revisionLabel ?? '—'}</b></dd></div>
          <div><dt>类别 / 码型</dt><dd>{viewingCheck.categoryLabel} · {viewingCheck.codeLabel}</dd></div>
          <div><dt>核对结论</dt><dd><b>{viewingCheck.latestCheck?.resultLabel ?? '—'}</b></dd></div>
          <div><dt>验证料号</dt><dd className="mono">{viewingCheck.latestCheck?.validationCode ?? '—'}</dd></div>
          <div><dt>生产码</dt><dd>{viewingCheck.latestCheck?.productionCode ?? '未建立'}</dd></div>
          <div><dt>办理人 / 业务时点</dt><dd>{viewingCheck.latestCheck?.checkedBy ?? '—'} · {viewingCheck.latestCheck ? fmt(viewingCheck.latestCheck.businessAt) : '—'}</dd></div>
          <div><dt>系统写入</dt><dd>{viewingCheck.latestCheck ? fmt(viewingCheck.latestCheck.checkedAt) : '—'}</dd></div>
        </dl>
        <div className="rl-maturity-read">
          <div><span>核对依据</span><p>{viewingCheck.latestCheck?.basis ?? '未填（已记待核）'}</p></div>
          <div><span>备注</span><p>{viewingCheck.latestCheck?.note ?? '—'}</p></div>
          <div><span>下一步</span><p><b>{viewingCheck.nextStep.action}</b>（{viewingCheck.nextStep.roleLabel} · {viewingCheck.nextStep.versionLabel ?? '—'}）<br />{viewingCheck.nextStep.detail}</p></div>
        </div>
        <table className="rl-table" data-testid="rl-maturity-history">
          <thead><tr><th>时间</th><th>结论</th><th>生产码</th><th>办理人</th><th>依据</th></tr></thead>
          <tbody>
            {viewingCheck.checks.map((check) => <tr key={check.id}>
              <td>{fmt(check.checkedAt)}</td>
              <td><span className={`rl-badge ${check.result === 'verified' ? 'ok' : check.result === 'mismatch' ? 'returned' : 'freeze'}`}>{check.resultLabel}</span></td>
              <td>{check.productionState === 'missing' ? '未建立' : <span className="mono">{check.productionCode}</span>}</td>
              <td>{check.checkedBy}</td>
              <td className="rl-ellipsis" title={check.basis ?? ''}>{check.basis ?? '未填（待核）'}</td>
            </tr>)}
          </tbody>
        </table>
      </>}
    </Modal>

    <Modal
      open={parentBomTarget !== null}
      onClose={() => { if (!parentBomBusy) setParentBomTarget(null); }}
      title={`登记父 BOM 同步：${parentBomTarget?.taskNo ?? ''}`}
      description="只登记物料管理员在 ERP 的人工读回结果。本环境没有真实 ERP 接口，simulated=true；登记前一直算待同步。"
      wide
      footer={<>
        <Button size="sm" variant="secondary" onClick={() => setParentBomTarget(null)}>取消</Button>
        <Button size="sm" loading={parentBomBusy} data-testid="pbs-submit"
          disabled={parentBomForm.receiptNo.trim().length < 3 || parentBomForm.readback.trim().length < 6}
          onClick={() => void submitParentBom()}>
          <ShieldCheck size={14} />确认已在 ERP 读回
        </Button>
      </>}
    >
      {parentBomTarget && <div className="rl-form" data-testid="pbs-form">
        <dl className="rl-meta">
          <div><dt>父项 / 版本</dt><dd><b>{parentBomTarget.parent.plmNo} {parentBomTarget.parent.name} · {parentBomTarget.parent.revisionLabel ?? '—'}</b></dd></div>
          <div><dt>子件 / 版本</dt><dd>{parentBomTarget.child.plmNo} · {parentBomTarget.child.revisionLabel ?? '—'}</dd></div>
          <div><dt>变更</dt><dd className="mono">{parentBomTarget.child.fromCode ?? '无'} → {parentBomTarget.child.toCode}</dd></div>
          <div><dt>来源</dt><dd>PLM 引用 {parentBomTarget.reference.count} 处（BOM 行 #{parentBomTarget.reference.lineIds.join('、#')}）</dd></div>
        </dl>
        <Field label="ERP 回读单号" required hint="ERP 侧本次 BOM 更新的单据/批次号；演练环境也按真实格式填写">
          <Input value={parentBomForm.receiptNo} data-testid="pbs-receipt"
            onChange={(event) => setParentBomForm((form) => ({ ...form, receiptNo: event.target.value }))}
            placeholder="如 ERP-BOM-2611-0007" />
        </Field>
        <Field label="读回说明" required hint="写清在 ERP 看到什么：父 BOM 行、子件码、数量、生效状态；不少于 6 个字">
          <textarea rows={3} value={parentBomForm.readback} data-testid="pbs-readback"
            onChange={(event) => setParentBomForm((form) => ({ ...form, readback: event.target.value }))}
            placeholder="例：父 BOM A010 第 2 行子件已由 30000007701 改为 10000007701，数量 2，状态已生效。" />
        </Field>
        {parentBomFormError && <p className="rl-form-error" role="alert" data-testid="pbs-form-error">{parentBomFormError}</p>}
        <p className="rl-hint">登记只写 PLM 的“已同步事实”，不改父 PLM BOM、不改成熟度、不写真实 ERP；重复登记不会产生第二条事实。</p>
      </div>}
    </Modal>

    {switchAppId !== null && <SwitchReadinessDialog
      applicationId={switchAppId}
      canCheck={canErpCheck}
      canDispose={canDispose}
      onClose={() => setSwitchAppId(null)}
      onSaved={() => { void loadSwitchQueue(); void loadMaturity(); }} />}

    {firstCodeAppId !== null && <FirstCodeDialog
      applicationId={firstCodeAppId}
      onClose={() => setFirstCodeAppId(null)}
      onDone={() => { void loadMaturity(); void load('refresh'); void loadParentBom(); }} />}

    {execAppId !== null && <SwitchExecuteDialog
      applicationId={execAppId}
      onClose={() => setExecAppId(null)}
      onDone={() => { void loadExecQueue(); void loadSwitchQueue(); void loadMaturity(); }} />}
  </div>;
}

function apiMessage(caught: unknown): string {
  if (caught instanceof ApiError) {
    return `${caught.message}（HTTP ${caught.status}）`;
  }
  return caught instanceof Error ? caught.message : String(caught);
}

type SqeDecisionAction = {
  task: MaturityTask;
  decision: 'confirm' | 'return';
  requestKey: string;
};

type MaturityChangeEntryProps = {
  allowInitiate: boolean;
  style?: { display?: 'none' };
  onSummary?: (summary: { initiated: number; sqe: number }) => void;
  onlyTasks?: boolean;
};

/**
 * NPI 与 SQE 共用的成熟度变更入口，但两边的数据与动作严格分开：
 * - NPI 选定已发布版本后，在流程中心就地复用物料的成熟度面板；
 * - SQE 只处理 tasks() 返回的 sqeQueue，确认/退回调用 sqeDecision()；
 * - 任务接口不可用时直接展示错误，不从 NPI 列表或编号猜 SQE 待办。
 */
export function MaturityChangeEntry({ allowInitiate, style, onSummary, onlyTasks = false }: MaturityChangeEntryProps) {
  const { toast } = useToast();
  const [board, setBoard] = useState<MaturityTaskBoard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [permanentNo, setPermanentNo] = useState('');
  const [materials, setMaterials] = useState<MaturityRevisionMaterial[]>([]);
  const [choice, setChoice] = useState<MaturityRevisionChoice | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookedUp, setLookedUp] = useState(false);
  const [decisionAction, setDecisionAction] = useState<SqeDecisionAction | null>(null);
  const [decisionNote, setDecisionNote] = useState('');
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [decisionBusy, setDecisionBusy] = useState(false);
  const loadSeq = useRef(0);

  const loadBoard = useCallback(async (background = false) => {
    const sequence = ++loadSeq.current;
    if (!background) setLoading(true);
    setError(null);
    try {
      const next = await maturityApi.tasks();
      if (sequence === loadSeq.current) setBoard(next);
    } catch (caught) {
      if (sequence === loadSeq.current) {
        setBoard(null);
        setError(apiMessage(caught));
      }
    } finally {
      if (sequence === loadSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void loadBoard(); }, [loadBoard]);
  useEffect(() => subscribeReleaseChanged(() => { void loadBoard(true); }, { resumeAlways: true }), [loadBoard]);
  useEffect(() => {
    onSummary?.({ initiated: board?.initiated.length ?? 0, sqe: board?.sqeQueue.length ?? 0 });
  }, [board, onSummary]);

  const lookUpVersions = async () => {
    const keyword = permanentNo.trim();
    if (!keyword) {
      setLookupError('请输入完整永久号');
      return;
    }
    setLookupBusy(true);
    setLookupError(null);
    setChoice(null);
    setMaterials([]);
    try {
      const found = await maturityApi.publishedRevisions(keyword);
      setMaterials(found);
      setLookedUp(true);
      if (found.length === 0) {
        setLookupError(`未找到永久号 ${keyword} 的已发布版本；不会用名称模糊结果或最新版代替`);
      }
    } catch (caught) {
      setLookupError(apiMessage(caught));
    } finally {
      setLookupBusy(false);
    }
  };

  const choiceTarget = revisionTargetOf(choice?.maturity);
  const onMaturityChanged = useCallback((change: { kind: 'created' | 'refreshed' | 'child-opened' }) => {
    // 同一个面板也监听刷新通知；只广播真正提交的业务动作。
    if (change.kind !== 'refreshed') notifyReleaseChanged();
  }, []);

  const openDecision = (task: MaturityTask, decision: 'confirm' | 'return') => {
    const requestKey = typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `sqe-${task.applicationId}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setDecisionAction({ task, decision, requestKey });
    setDecisionNote('');
    setDecisionError(null);
  };

  const submitDecision = async () => {
    if (!decisionAction) return;
    const note = decisionNote.trim();
    if (decisionAction.decision === 'return' && note.length < 2) {
      setDecisionError('退回必须写明处理意见，便于 NPI 修改后重新提交');
      return;
    }
    setDecisionBusy(true);
    setDecisionError(null);
    try {
      const result = await maturityApi.sqeDecision(decisionAction.task.applicationId, {
        decision: decisionAction.decision,
        note,
        requestKey: decisionAction.requestKey,
      });
      const actionLabel = decisionAction.decision === 'confirm' ? '确认' : '退回';
      toast(result.already
        ? `${decisionAction.task.requestNo} 已处理过，本次没有重复写入`
        : `已${actionLabel} ${decisionAction.task.requestNo}：${result.conclusion ?? '服务端已受理'}`);
      setDecisionAction(null);
      notifyReleaseChanged();
      await loadBoard(true);
    } catch (caught) {
      setDecisionError(apiMessage(caught));
      await loadBoard(true);
    } finally {
      setDecisionBusy(false);
    }
  };

  const canInitiate = board?.canInitiate ?? allowInitiate;
  const sqeQueue = board?.sqeQueue ?? [];

  return <section className="rl-section" style={style} data-testid="rl-maturity-change-section">
    <h2><GitBranch size={15} />{onlyTasks ? '成熟度确认' : '成熟度变更（NPI / SQE）'} <span className="rl-count">{sqeQueue.length}</span></h2>
    {!onlyTasks && <p className="rl-sub">NPI 选择已发布的物料版本，在此发起变更。SQE 可在下方处理待办。</p>}

    {loading && <div className="rl-empty"><div><b>正在读取成熟度任务</b><p>等待服务端返回 NPI 在途与当前 SQE 待办。</p></div></div>}
    {error && <div className="rl-form-error" role="alert" data-testid="rl-maturity-tasks-error">
      <span><strong>成熟度任务接口不可用：</strong>{error}。当前无法证明有 SQE 待办，因此不显示伪造任务。</span>
      <Button size="sm" variant="secondary" onClick={() => void loadBoard()}>重新读取</Button>
    </div>}
    {!onlyTasks && !loading && board && <div className="rl-sub" data-testid="rl-maturity-board-summary">
      NPI 在途 {board.initiated.length} · NPI 历史 {board.npiHistory.length} · SQE 待办 {board.sqeQueue.length} ·
      SQE 历史 {board.sqeHistory.length} · 本岗位可决策：{board.canSqeDecision ? '是' : '否'}
      <Button size="sm" variant="secondary" onClick={() => void loadBoard()}>刷新任务</Button>
    </div>}

    {!onlyTasks && <div className="rl-request" data-testid="rl-maturity-initiate-entry">
      <header>
        <div>
          <b><GitBranch size={14} />发起成熟度变更</b>

        </div>
        <Badge tone={canInitiate ? 'green' : 'gray'}>{canInitiate ? 'NPI 可发起' : '当前不能发起'}</Badge>
      </header>
      <div className="rl-lookup-row">
        <Input value={permanentNo} data-testid="rl-maturity-version-no"
          placeholder="输入完整永久号，如 10000007701"
          onChange={(event) => setPermanentNo(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode!==229) void lookUpVersions(); }} />
        <Button size="sm" loading={lookupBusy} disabled={!canInitiate || !permanentNo.trim()}
          data-testid="rl-maturity-version-lookup" onClick={() => void lookUpVersions()}>
          查询已发布版本
        </Button>
      </div>
      {lookupError && <div className="rl-form-error" role="alert" data-testid="rl-maturity-version-error">{lookupError}</div>}
      {lookedUp && materials.length > 0 && <div className="rl-maturity-read" data-testid="rl-maturity-version-options">
        {materials.map((material) => <div key={material.materialId}>
          <span>{material.plmNo} · {material.name}{material.spec ? ` · ${material.spec}` : ''}</span>
          <div className="rl-actions">
            {material.publishedRevisions.map((revision) => {
              const selected = choice?.revisionId === revision.revisionId;
              return <Button key={revision.revisionId} size="sm" variant={selected ? 'primary' : 'secondary'}
                data-testid={`rl-maturity-version-${revision.revisionId}`}
                onClick={() => setChoice({
                  materialId: material.materialId,
                  plmNo: material.plmNo,
                  name: material.name,
                  spec: material.spec,
                  financialCategory: material.financialCategory,
                  ...revision,
                })}>
                {revision.revisionLabel} · {revision.maturity ?? '无 T'}
              </Button>;
            })}
          </div>
        </div>)}
      </div>}
      {choice && <div className="rl-result" data-testid="rl-maturity-version-choice">
        <div>
          <b>{choice.plmNo} · {choice.revisionLabel} · {choice.maturity ?? '无 T'} → {choiceTarget ?? '无下一目标'}</b>
        </div>
      </div>}
      {choice && <div key={choice.revisionId} data-testid="rl-maturity-version-open">
        <MaturityPanel materialId={choice.materialId} plmNo={choice.plmNo}
          revision={{revisionId:choice.revisionId,revisionLabel:choice.revisionLabel,status:'published',maturity:choice.maturity}}
          onChanged={onMaturityChanged}/>
      </div>}
    </div>}

    {board && <div data-testid="rl-sqe-maturity-queue">
      <h3>SQE 待办</h3>
      {sqeQueue.length === 0
        ? <div className="rl-empty"><div><b>当前没有待 SQE 确认的成熟度变更</b><p>收到需要你确认的变更后，将出现在这里。</p></div></div>
        : <table className="rl-table rl-maturity-table">
          <thead><tr><th>物料 / 当前版本</th><th>成熟度与目标</th><th>申请 / NPI</th><th>岗位与下一步</th><th>动作</th></tr></thead>
          <tbody>
            {sqeQueue.map((task) => <tr key={task.applicationId} data-testid={`rl-sqe-maturity-${task.applicationId}`}>
              <td>
                <strong>{task.plmNo}</strong>
                <span className="rl-sub">{task.materialName} · 版本 {task.revisionLabel}</span>
              </td>
              <td>
                <b>{task.currentMaturity} → {task.toMaturity}</b>
                <span className="rl-sub">决策前仍为 {task.currentMaturity}</span>
              </td>
              <td>
                <span className="mono">{task.requestNo}</span>
                <span className="rl-sub">{task.requestedBy} · {fmt(task.requestedAt)}</span>
              </td>
              <td>
                <Badge tone="orange">{task.statusLabel}</Badge>
                <span className="rl-sub">{task.currentRoleLabel ?? 'SQE'} · {task.nextAction ?? '确认或退回该申请'}</span>
                {task.note && <span className="rl-sub">说明：{task.note}</span>}
              </td>
              <td>
                {board.canSqeDecision && task.actionable
                  ? <div className="rl-actions inline">
                    <Button size="sm" data-testid={`rl-sqe-confirm-${task.applicationId}`}
                      onClick={() => openDecision(task, 'confirm')}>
                      <CheckCircle2 size={14} />确认
                    </Button>
                    <Button size="sm" variant="danger" data-testid={`rl-sqe-return-${task.applicationId}`}
                      onClick={() => openDecision(task, 'return')}>
                      <Undo2 size={14} />退回
                    </Button>
                  </div>
                  : <span className="rl-sub">{board.canSqeDecision ? '当前任务不可决策' : '当前账号无 SQE 决策权'}</span>}
              </td>
            </tr>)}
          </tbody>
        </table>}
    </div>}

    <Modal
      open={decisionAction !== null}
      onClose={() => { if (!decisionBusy) setDecisionAction(null); }}
      title={decisionAction?.decision === 'confirm' ? '确认成熟度变更' : '退回成熟度变更'}
      description="确认前核对待办对象。确认只推进服务端规定的下一节点；退回后仍保持当前成熟度，由 NPI 按意见处理并重新提交。"
      footer={<>
        <Button size="sm" variant="secondary" disabled={decisionBusy} onClick={() => setDecisionAction(null)}>取消</Button>
        <Button size="sm" variant={decisionAction?.decision === 'return' ? 'danger' : undefined}
          loading={decisionBusy} data-testid="rl-sqe-decision-submit" onClick={() => void submitDecision()}>
          {decisionAction?.decision === 'confirm' ? '确认该申请' : '退回该申请'}
        </Button>
      </>}
    >
      {decisionAction && <>
        <dl className="rl-meta">
          <div><dt>当前永久号</dt><dd><b>{decisionAction.task.plmNo}</b></dd></div>
          <div><dt>当前版本</dt><dd><b>{decisionAction.task.revisionLabel}</b></dd></div>
          <div><dt>当前成熟度</dt><dd><b>{decisionAction.task.currentMaturity}</b></dd></div>
          <div><dt>目标成熟度</dt><dd><b>{decisionAction.task.toMaturity}</b></dd></div>
          <div><dt>当前岗位</dt><dd><b>{decisionAction.task.currentRoleLabel ?? 'SQE'}</b></dd></div>
          <div><dt>再动作</dt><dd>{decisionAction.decision === 'confirm' ? '确认后进入服务端下一节点，不提前改 T' : '退回后由 NPI 按意见处理并重提'}</dd></div>
        </dl>
        <Field label="处理意见" required={decisionAction.decision === 'return'}
          hint={decisionAction.decision === 'return' ? '退回必须填写至少 2 个字，写明需要 NPI 补充或修正的内容' : '可选；会随本次决策留痕'}>
          <textarea rows={3} value={decisionNote} data-testid="rl-sqe-decision-note"
            onChange={(event) => setDecisionNote(event.target.value)} />
        </Field>
        {decisionError && <p className="rl-form-error" role="alert" data-testid="rl-sqe-decision-error">{decisionError}</p>}
        <p className="rl-hint">任务 {decisionAction.task.requestNo} · 请求号 {decisionAction.requestKey}。网络结果未知时保留本页并刷新任务，不另起申请。</p>
      </>}
    </Modal>
  </section>;
}

function ItemDetail({ item }: { item: ReleaseItem }) {
  const { toast } = useToast();
  const submissions = item.submissions ?? [];
  const latest = submissions.length > 0 ? submissions[submissions.length - 1] : null;
  return <div className="rl-detail">
    <div className="rl-detail-cols">
      <div>
        <h4><ClipboardCheck size={14} />提交与退回历史</h4>
        <ol className="rl-timeline">
          {item.events.map((event, index) => <li key={`${event.at}-${index}`}>
            <b>{event.action === 'submit' ? '提交'
              : event.action === 'return' ? '退回'
                : event.action === 'approve' ? '同意'
                  : event.action === 'publish' ? '发布（A 标签）' : '重新提交'}</b>
            <span>{event.actor} · {fmt(event.at)}</span>
            {event.comment && <p>{event.comment}</p>}
          </li>)}
        </ol>
      </div>
      <div>
        <h4><CheckCircle2 size={14} />每次提交的依据（独立保存）</h4>
        {submissions.length === 0 && <p className="rl-sub">
          这条记录早于"逐次快照"，只保留了最近一次的摘要与意见，不补造更早的内容。
        </p>}
        {submissions.map((submission) => <div className="rl-submission" key={submission.seq}>
          <div className="rl-submission-head">
            <b>第 {submission.seq} 次</b>
            <span>{submission.submittedBy} · {fmt(submission.at)}</span>
            <span className="rl-digest">{submission.digest.slice(0, 16)}…</span>
          </div>
          <dl className="rl-meta">
            <div><dt>研发资料</dt><dd>{submission.rdFiles} 份</dd></div>
            <div><dt>采购资料</dt><dd>{submission.purchaseFiles} 份</dd></div>
            <div><dt>BOM 行</dt><dd>{submission.bomLines} 行</dd></div>
          </dl>
          {submission.snapshot && submission.snapshot.bom.length > 0 && <details className="rl-history" data-testid={`rl-bom-history-${submission.seq}`}>
            <summary>当次 BOM 的确切子件版本 · {submission.snapshot.bom.length} 行</summary>
            <ul className="rl-files">
              {submission.snapshot.bom.map((line) => <li key={line.id}>
                <span className="rl-area">子件</span>
                版本 #{line.childRevisionId}
                <span className="rl-sub">位号 {line.position ?? '—'} · {line.qty} {line.unit}</span>
              </li>)}
            </ul>
            <p className="rl-sub">历史按当次保存的版本 ID 回看；后续换版/新草稿不会改写这里。</p>
          </details>}
          {submission.snapshot && (() => {
            /**
             * 历史件必须按**当次提交**取：
             * - 无效采购件（空文件/存储缺失）当时就没有可用字节，只标注不给按钮；
             * - 旧快照没存内容定位时，服务端给 downloadable=false 与原因，同样不给按钮；
             * - 其余文件用服务端给的 `index`（研发在前、采购在后）调按次取件端点。
             * **绝不**退回去拿现行资料区的同名文件冒充历史件。
             */
            const issues = new Map((submission.snapshot.purchaseIssues ?? []).map((issue) => [issue.id, issue.reason]));
            const files = [
              ...submission.snapshot.rdFiles.map((file) => ({ ...file, area: '研发' as const })),
              ...submission.snapshot.purchaseFiles.map((file) => ({ ...file, area: '采购' as const })),
            ];
            const seq = submission.seq;
            return <>
              <p className="rl-sub">下载核对取的是<strong>第 {seq} 次提交时</strong>保存的原件；当前资料区已替换或删除也不影响。</p>
              <ul className="rl-files">
                {files.map((file) => {
                  const invalid = file.area === '采购' ? issues.get(file.id) : undefined;
                  const blocked = invalid
                    ?? (file.downloadable === false ? (file.downloadIssue ?? '这份历史件已无法核实') : undefined)
                    ?? (file.index === undefined ? '服务端未提供这份历史件的定位，无法按历史取件' : undefined);
                  if (blocked) {
                    return <li key={`${file.area}-${file.id}`} className="rl-file-invalid">
                      <span className="rl-area">{file.area}</span>{file.name}
                      <span className="rl-sub">{file.bytes} B · {file.sha256.slice(0, 10)}…</span>
                      <span className="rl-sub">{invalid ? `无效：${blocked}` : blocked}</span>
                    </li>;
                  }
                  const index = file.index as number;
                  return <li key={`${file.area}-${file.id}`}>
                    <span className="rl-area">{file.area}</span>{file.name}
                    <span className="rl-sub">{file.bytes} B · {file.sha256.slice(0, 10)}…</span>
                    <button type="button" className="link-button"
                      onClick={() => void download(
                        `/mr/items/${item.itemId}/submissions/${seq}/files/${index}/download`,
                        file.name,
                      ).catch((error: unknown) => toast(error instanceof ApiError ? error.message : '下载失败', 'error'))}>
                      下载核对
                    </button>
                  </li>;
                })}
              </ul>
            </>;
          })()}
        </div>)}
        {submissions.length === 0 && latest === null && item.snapshot && <>
          <dl className="rl-meta">
            <div><dt>研发资料</dt><dd>{item.snapshot.rdFiles.length} 份</dd></div>
            <div><dt>采购资料</dt><dd>{item.snapshot.purchaseFiles.length} 份</dd></div>
            <div><dt>BOM 行</dt><dd>{item.snapshot.bom.length} 行</dd></div>
            <div><dt>最近摘要</dt><dd className="rl-digest">{item.frozenDigest.slice(0, 20)}…</dd></div>
          </dl>
        </>}
      </div>
    </div>
  </div>;
}
