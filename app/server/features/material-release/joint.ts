import { createHash } from 'node:crypto';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { monthPrefix, nextNumber } from '../../core/numbers';
import { canReadEntity } from '../workspace/material-visibility';
import { materialDisplayNo } from '../material-workspace/material-display';
import { maintainerOf } from '../material-identity/maintainer';
import {
  approverShortfallOf, buildSnapshot, draftOf, freezeRevision, frozenDigestOf, materialOf,
  precheckMaterial, recordSubmission, resolveApprover,
  type Actor, type MaterialCandidate, type StorageDirs,
} from './service';

/**
 * JOINT-01（09）· 父件带出 BOM 子件的联合申请。
 *
 * ## 与普通发布的关系
 * - 普通单料发布、互不关联的多选发布仍走 `/mr/requests`，本模块不替换；
 * - 联合申请只在**一次用户操作**里，把父件当前草稿与它 BOM 里引用的草稿子件
 *   放进同一张申请；已发布子件只作为依赖事实，不新建申请。
 *
 * ## 硬约束（都在服务端）
 * 1. 只从**当前草稿父件**带入；已发布父件 / 历史 BOM 只读；
 * 2. 每一处 BOM 引用都按**确切版本**展开；同一个版本多处出现只办一条，但路径全保留；
 * 3. 已发布引用直接复用，不因该物料另有新草稿而换成新草稿；已发布子树按权展开**只读明细**，
 *    只用于看清结构，不进本申请、不建依赖；
 * 4. 必需草稿未勾、无权、状态不满足 → 整个预览/提交列明阻断，不自动补选；
 * 5. 提交前重算整棵树并与预览摘要比对，BOM/子件/资料任何变化都整批不写；
 * 6. 保存每条父子依赖，审批/ERP 确认/发布都逐层检查，子件退回时父件显示等待原因。
 *
 * ## 版本集合必须完整且一致（复核项 1）
 * 初版 `collect`（找草稿）和 `expand`（建树）对深度处理不同：`collect` 不设上限、
 * `expand` 到 12 层直接 return。于是第 13 层的草稿进了"允许集合"却不在节点/边里，
 * 既不进快照也不进依赖，却仍能提交——**静默漏版本**。
 * 现在两者共用同一组护栏（层数/边数/节点数），超限一律记为**阻断**并拒绝提交，
 * 不再有"看不见但放行"的分支；预览还会核对"草稿集合 ⊆ 节点集合"，不一致同样阻断。
 */

export type JointPath = {
  path: string;
  parentRevisionId: number;
  bomLineId: number;
  position: string | null;
  qty: number;
  unit: string;
  depth: number;
};

export type JointNode = {
  revisionId: number;
  materialId: number;
  plmNo: string | null;
  displayNo: string;
  /** 按**该确切版本**取名称/规格（版本快照），不是物料当前名 */
  name: string;
  spec: string | null;
  revisionLabel: string | null;
  status: string;
  maturity: string | null;
  unit: string;
  depth: number;
  paths: JointPath[];
  /** 已发布引用：只复用，不新建申请 */
  published: boolean;
  /** 已发布子树内的只读明细：不进本申请、不建依赖、不参与放行 */
  readonly: boolean;
  /** 同一已发布版本的子树已在别的路径展开过，这里只保留出现位置 */
  detailCollapsed: boolean;
  required: boolean;
  selectable: boolean;
  selected: boolean;
  eligible: boolean;
  reason: string | null;
  flowKind: 'first' | 'revision';
  /** 已发布引用另有新草稿时，明确提示“不随本 BOM 引用”，防静默换版 */
  otherDraft: { revisionId: number; label: string | null } | null;
  /** 该草稿在某个申请里被退回：只能回原单重提，不能另开联合单 */
  returnedIn: { requestId: number; requestNo: string; itemId: number; kind: 'joint' | 'normal' } | null;
};

export type JointEdge = {
  parentRevisionId: number;
  childRevisionId: number;
  bomLineId: number;
  position: string | null;
  qty: number;
  unit: string;
  path: string;
  depth: number;
  childKind: 'item' | 'published';
  /** 位于已发布子树内：只读明细，不写依赖表 */
  readonly: boolean;
};

export type JointPreview = {
  format: 'rel-joint/v1';
  root: { materialId: number; revisionId: number; displayNo: string; name: string; revisionLabel: string | null };
  nodes: JointNode[];
  edges: JointEdge[];
  selectedRevisionIds: number[];
  requiredDraftRevisionIds: number[];
  blockers: Array<{ revisionId: number | null; message: string }>;
  /** 不影响本批完整性、但需要看懂结构的提示（如只读子树超层） */
  warnings: string[];
  canSubmit: boolean;
  previewDigest: string;
  summary: {
    nodes: number; drafts: number; published: number; shared: number; maxDepth: number;
    selectedDrafts: number; requiredDrafts: number; readonly: number;
  };
};

export type JointSubmitResult = {
  duplicate: boolean;
  requestId: number;
  requestNo: string;
  flowKind: 'joint';
  items: Array<{
    itemId: number; materialId: number; revisionId: number; status: string;
    digest: string; jointRole: 'root' | 'component'; flowKind: 'first' | 'revision';
    approverName: string | null;
  }>;
  dependencies: number;
};

type TreeLine = {
  lineId: number; position: string | null; qty: number; unit: string;
  child_revision_id: number; revision_label: string | null; revision_status: string;
  revision_seq: number; maturity: string | null; child_unit: string;
  revision_name: string | null; revision_spec: string | null;
  material_id: number; plm_no: string | null; mat_code: string | null; identity_model: string;
  mat_name: string; mat_spec: string | null; material_status: string; deleted_at: string | null;
};

type InternalNode = JointNode & { candidate: MaterialCandidate | null; fingerprint: string | null };

/** 层数护栏：远高于实际 BOM；超限是**阻断**而不是静默截断 */
const MAX_DEPTH = 32;
/** 一次联合申请的边数/节点数护栏；超限同样是阻断 */
const MAX_EDGES = 4000;
const MAX_NODES = 1200;

const REQUEST_STATUS_LABEL: Record<string, string> = { open: '办理中', closed: '已办结' };

function linesOf(db: Db, revisionId: number): TreeLine[] {
  return db.prepare(`
    SELECT b.id AS lineId, b.position, b.qty, b.unit, b.child_revision_id,
           cr.revision_label, cr.status AS revision_status, cr.revision_seq, cr.maturity,
           cr.unit AS child_unit,
           NULLIF(cr.name_key, '') AS revision_name, cr.spec AS revision_spec,
           m.id AS material_id, m.plm_no, m.mat_code, m.identity_model,
           m.mat_name, m.mat_spec, m.status AS material_status, m.deleted_at
      FROM md_revision_bom_line b
      JOIN md_material_revision cr ON cr.id = b.child_revision_id
      JOIN md_material m ON m.id = cr.material_id
     WHERE b.parent_revision_id = ?
     ORDER BY b.position IS NULL, b.position, b.id
  `).all(revisionId) as TreeLine[];
}

function displayOf(row: { identity_model: string; plm_no: string | null; mat_code: string | null }): string {
  return materialDisplayNo({
    identityModel: row.identity_model,
    plmNo: row.plm_no,
    matCode: row.mat_code,
  });
}

function versionOf(status: string, label: string | null): string {
  if (status === 'published') return label ?? '已发布';
  if (status === 'draft') return label ?? '草稿';
  return label ?? status;
}

function evaluateNode(
  db: Db, actor: Actor, storage: StorageDirs, revisionId: number,
  draftIds: ReadonlySet<number>, depth: number, paths: JointPath[], rootRevisionId: number,
  readonly: boolean,
): { node: InternalNode; candidate: MaterialCandidate | null } {
  const row = db.prepare(`
    SELECT r.id, r.material_id, r.status, r.revision_label, r.maturity, r.unit, r.source_revision_id,
           NULLIF(r.name_key, '') AS revision_name, r.spec AS revision_spec,
           m.plm_no, m.mat_code, m.identity_model, m.mat_name, m.mat_spec, m.status AS material_status,
           m.deleted_at
      FROM md_material_revision r JOIN md_material m ON m.id = r.material_id
     WHERE r.id = ?
  `).get(revisionId) as {
    id: number; material_id: number; status: string; revision_label: string | null; maturity: string | null;
    unit: string; source_revision_id: number | null; revision_name: string | null; revision_spec: string | null;
    plm_no: string | null; mat_code: string | null;
    identity_model: string; mat_name: string; mat_spec: string | null;
    material_status: string; deleted_at: string | null;
  } | undefined;
  if (!row) throw AppError.conflict('BOM 引用的子件版本已不存在，整批未提交；请先修正 BOM');
  const isRoot = Number(row.id) === rootRevisionId;
  const published = String(row.status) === 'published';
  const canRead = canReadEntity(db, { userId: actor.userId }, 'material', Number(row.material_id));
  const displayNo = displayOf(row);
  const pointer = db.prepare('SELECT current_draft_revision_id FROM md_material_pointer WHERE material_id = ?')
    .get(Number(row.material_id)) as { current_draft_revision_id: number | null } | undefined;
  const otherDraftId = published && pointer?.current_draft_revision_id && Number(pointer.current_draft_revision_id) !== Number(row.id)
    ? Number(pointer.current_draft_revision_id) : null;
  const otherDraftRow = otherDraftId
    ? db.prepare('SELECT revision_label FROM md_material_revision WHERE id = ?').get(otherDraftId) as { revision_label: string | null } | undefined
    : undefined;
  /**
   * 被退回的条目：**任何申请**里的退回都算。
   *
   * 只看联合申请是不够的：一颗子件在**普通单**被退回后，如果从整机联合入口还能勾选，
   * 就会另造一条联合申请，而那张普通单永远停在“已退回”没人管——留下悬挂老单。
   * 所以普通退回与联合退回一样：只能在原单重提，联合入口只给引导。
   */
  const returned = readonly ? undefined : db.prepare(`
    SELECT i.id AS item_id, i.request_id, r.request_no, r.flow_kind
      FROM md_release_request_item i
      JOIN md_release_request r ON r.id = i.request_id
     WHERE i.revision_id = ? AND i.status = 'returned'
     ORDER BY i.id DESC LIMIT 1
  `).get(Number(row.id)) as {
    item_id: number; request_id: number; request_no: string; flow_kind: string;
  } | undefined;

  let candidate: MaterialCandidate | null = null;
  let reason: string | null = null;
  let eligible = false;
  if (readonly) {
    reason = '已发布子树内的引用：只读明细，不随本申请处理';
  } else if (published) {
    if (row.deleted_at) reason = '该子件物料已删除：不能进入新发布';
    else if (String(row.material_status) === 'disabled' || String(row.material_status) === 'scrapped') reason = `该子件物料已${row.material_status === 'scrapped' ? '报废' : '停用'}：不能进入新发布`;
    else reason = '已发布版本：直接复用，不新建申请';
  } else if (String(row.status) !== 'draft') {
    reason = `版本状态是${row.status === 'frozen' ? '在审冻结' : row.status === 'abandoned' ? '已废止' : row.status}，不能随父件联合提交`;
  } else if (!canRead) {
    reason = '没有该子件的对象读取权限：请先向维护人或管理员申请授权，再带入联合申请';
  } else if (returned) {
    reason = returned.flow_kind === 'joint'
      ? `该草稿在联合申请 ${returned.request_no} 中被退回：请到原申请重提（重提会接回原条目，不新建联合单）`
      : `该草稿在普通申请 ${returned.request_no} 中被退回：请到原单重提（发布与待办/发布弹窗），不要拉进新的联合单，否则会遗留未结普通单`;
  } else if (!pointer || Number(pointer.current_draft_revision_id) !== Number(row.id)) {
    reason = '该版本不是该物料的当前草稿（可能已被新草稿替代），不能提交';
  } else {
    try {
      candidate = precheckMaterial(db, actor, storage, Number(row.material_id), { allowedDraftRevisionIds: draftIds });
      eligible = candidate.ready;
      reason = candidate.ready ? '可加入联合申请' : (candidate.missing[0] ?? candidate.hint ?? '不满足提交条件');
    } catch (error) {
      reason = error instanceof Error ? error.message : '预检失败';
    }
  }

  const node: InternalNode = {
    revisionId: Number(row.id),
    materialId: Number(row.material_id),
    plmNo: canRead ? row.plm_no ?? null : null,
    displayNo: canRead ? displayNo : `受限子件 #${row.id}`,
    name: canRead ? String(row.revision_name ?? row.mat_name) : '受限子件',
    spec: canRead ? (row.revision_spec ?? row.mat_spec ?? null) : null,
    revisionLabel: row.revision_label,
    status: String(row.status),
    maturity: row.maturity ?? null,
    unit: String(row.unit),
    depth,
    paths,
    published,
    readonly,
    detailCollapsed: false,
    required: !readonly && !published && String(row.status) === 'draft',
    selectable: !readonly && !published && String(row.status) === 'draft' && canRead && !returned,
    selected: false,
    eligible: readonly ? false : eligible,
    reason,
    flowKind: row.source_revision_id === null || row.source_revision_id === undefined ? 'first' : 'revision',
    otherDraft: otherDraftId
      ? { revisionId: otherDraftId, label: otherDraftRow?.revision_label ?? null }
      : null,
    returnedIn: returned
      ? {
        requestId: Number(returned.request_id), requestNo: String(returned.request_no), itemId: Number(returned.item_id),
        kind: returned.flow_kind === 'joint' ? 'joint' : 'normal',
      }
      : null,
    candidate,
    fingerprint: null,
  };
  if (!readonly && !published && candidate) {
    const material = materialOf(db, Number(row.material_id));
    const revision = db.prepare('SELECT * FROM md_material_revision WHERE id = ?').get(Number(row.id)) as
      import('./service').RevisionRow | undefined;
    if (material && revision) {
      node.fingerprint = frozenDigestOf(buildSnapshot(db, actor, material, revision, '1970-01-01T00:00:00.000Z', candidate.purchaseIssues));
    }
  }
  if (isRoot) {
    node.selectable = false;
    node.required = true;
    node.eligible = candidate?.ready ?? false;
    node.reason = candidate?.ready ? '父件草稿：随本联合申请冻结' : (candidate?.missing[0] ?? candidate?.hint ?? '父件不满足提交条件');
    if (!canRead) node.reason = '没有父件的对象读取权限';
  }
  return { node, candidate };
}

/**
 * 展开整棵 BOM。
 *
 * - 草稿父件继续展开；已发布引用**只读展开明细**（不进申请、不建依赖）；
 * - 同一条路径上重复出现同一版本 = 成环，记阻断；
 * - 超过层数/边数/节点数：草稿侧记**阻断**（不允许静默漏掉后提交），
 *   已发布只读侧记提示（不影响本批完整性）。
 */
function collectTree(
  db: Db, actor: Actor, storage: StorageDirs, rootMaterialId: number, rootRevisionId: number,
): {
  nodes: InternalNode[]; edges: JointEdge[]; cycles: string[]; truncations: string[]; warnings: string[];
} {
  const draftIds = new Set<number>([rootRevisionId]);
  const seenDraft = new Set<number>([rootRevisionId]);
  const edges: JointEdge[] = [];
  const nodes = new Map<number, InternalNode>();
  const cycles: string[] = [];
  const truncations: string[] = [];
  const warnings: string[] = [];
  const expandedPublished = new Set<number>();
  let stopped = false;

  // 先把所有草稿版本收集出来，供“六项检查”把它们视为本次联合的一部分。
  // 与 expand 用同一层数上限：不允许“允许集合里有、节点里没有”。
  const collect = (revisionId: number, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    for (const line of linesOf(db, revisionId)) {
      if (String(line.revision_status) !== 'draft') continue;
      if (!canReadEntity(db, { userId: actor.userId }, 'material', Number(line.material_id))) continue;
      const childRevisionId = Number(line.child_revision_id);
      draftIds.add(childRevisionId);
      if (seenDraft.has(childRevisionId)) continue;
      seenDraft.add(childRevisionId);
      collect(childRevisionId, depth + 1);
    }
  };
  collect(rootRevisionId, 0);

  const expand = (
    revisionId: number, depth: number, parentPath: string, pathRevisions: Set<number>,
    parentReadonly: boolean,
  ): void => {
    if (stopped) return;
    if (depth > MAX_DEPTH) {
      const message = `BOM 层级超过 ${MAX_DEPTH} 层（在 ${parentPath} 以下）：为避免漏版本，本次不展开也不允许提交；请拆分结构或联系管理员`;
      if (parentReadonly) warnings.push(message);
      else truncations.push(message);
      return;
    }
    for (const line of linesOf(db, revisionId)) {
      if (edges.length >= MAX_EDGES) {
        const message = `BOM 出现位置超过 ${MAX_EDGES} 条：本次不再展开，且不允许提交；请拆分结构`;
        if (parentReadonly) warnings.push(message);
        else truncations.push(message);
        stopped = true;
        return;
      }
      if (nodes.size > MAX_NODES) {
        truncations.push(`BOM 版本节点超过 ${MAX_NODES} 个：本次不允许提交；请拆分结构`);
        stopped = true;
        return;
      }
      const childRevisionId = Number(line.child_revision_id);
      const childDisplay = displayOf(line);
      const childStatus = String(line.revision_status);
      const version = versionOf(childStatus, line.revision_label);
      const path = `${parentPath} > ${childDisplay}/${version}`;
      const childPublished = childStatus === 'published';
      const childReadonly = parentReadonly || childPublished;
      const edge: JointEdge = {
        parentRevisionId: revisionId,
        childRevisionId,
        bomLineId: Number(line.lineId),
        position: line.position,
        qty: Number(line.qty),
        unit: String(line.unit),
        path,
        depth,
        childKind: childPublished ? 'published' : 'item',
        readonly: parentReadonly,
      };
      edges.push(edge);
      const pathItem: JointPath = {
        path, parentRevisionId: revisionId, bomLineId: Number(line.lineId),
        position: line.position, qty: Number(line.qty), unit: String(line.unit), depth,
      };
      const existing = nodes.get(childRevisionId);
      if (existing) {
        existing.paths.push(pathItem);
        existing.depth = Math.min(existing.depth, depth);
      } else {
        // 节点自身是否只读，取决于**父路径**是否已在已发布子树里：
        // 草稿父件下的已发布引用是“复用依赖”（要建依赖），已发布件下面的才是只读明细。
        const { node } = evaluateNode(
          db, actor, storage, childRevisionId, draftIds, depth, [pathItem], rootRevisionId, parentReadonly,
        );
        nodes.set(childRevisionId, node);
      }
      // 已发布版本是“原子引用”：只复用。已发布子树只读展开明细，
      // 同一版本只展开一次（同一份冻结结构，展开第二遍没有新信息）。
      if (childPublished) {
        if (expandedPublished.has(childRevisionId)) {
          const node = nodes.get(childRevisionId);
          if (node) node.detailCollapsed = true;
          continue;
        }
        expandedPublished.add(childRevisionId);
      }
      // 无权读取的子件不展开其下级：界面只看到“受限子件”这一层与阻断原因
      const childNode = nodes.get(childRevisionId);
      if (!childNode || !canReadEntity(db, { userId: actor.userId }, 'material', childNode.materialId)) continue;
      if (pathRevisions.has(childRevisionId)) {
        cycles.push(`${path} → 回到 ${childDisplay}：BOM 成环，整批不能提交`);
        continue;
      }
      pathRevisions.add(childRevisionId);
      expand(childRevisionId, depth + 1, path, pathRevisions, childReadonly);
      pathRevisions.delete(childRevisionId);
    }
  };

  // 根节点自身
  const rootRow = db.prepare(`
    SELECT r.id, r.material_id, r.status, r.revision_label, r.maturity, r.unit, r.source_revision_id,
           NULLIF(r.name_key, '') AS revision_name,
           m.plm_no, m.mat_code, m.identity_model, m.mat_name
      FROM md_material_revision r JOIN md_material m ON m.id = r.material_id
     WHERE r.id = ? AND r.material_id = ?
  `).get(rootRevisionId, rootMaterialId) as {
    revision_label: string | null; status: string; revision_name: string | null;
    plm_no: string | null; mat_code: string | null; identity_model: string; mat_name: string;
  } | undefined;
  if (!rootRow) throw AppError.notFound('父件版本不存在或不属于该物料');
  if (String(rootRow.status) !== 'draft') {
    throw AppError.conflict('只有父件的当前草稿可以带出 BOM 子件；已发布父件/历史 BOM 只读，如需改版请先升版');
  }
  const rootDisplay = materialDisplayNo({
    identityModel: rootRow.identity_model, plmNo: rootRow.plm_no, matCode: rootRow.mat_code,
  });
  const rootPath = `${rootDisplay}/${rootRow.revision_label ?? '草稿'}`;
  const rootNode = evaluateNode(db, actor, storage, rootRevisionId, draftIds, 0, [], rootRevisionId, false).node;
  nodes.set(rootRevisionId, rootNode);
  expand(rootRevisionId, 1, rootPath, new Set<number>([rootRevisionId]), false);
  return { nodes: [...nodes.values()], edges, cycles, truncations, warnings };
}

function digestOf(
  rootMaterialId: number, rootRevisionId: number, nodes: InternalNode[], edges: JointEdge[], selected: number[],
): string {
  const payload = {
    format: 'rel-joint/v2',
    root: { materialId: rootMaterialId, revisionId: rootRevisionId },
    nodes: nodes.slice().sort((a, b) => a.revisionId - b.revisionId).map((node) => ({
      revisionId: node.revisionId,
      status: node.status,
      flowKind: node.flowKind,
      published: node.published,
      readonly: node.readonly,
      required: node.required,
      eligible: node.eligible,
      fingerprint: node.fingerprint,
    })),
    edges: edges.slice().sort((a, b) => a.path.localeCompare(b.path) || a.bomLineId - b.bomLineId).map((edge) => [
      edge.parentRevisionId, edge.childRevisionId, edge.bomLineId, edge.position, edge.qty, edge.unit, edge.path, edge.readonly,
    ]),
    selected: selected.slice().sort((a, b) => a - b),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * 统一的阻断判定：预览与提交（事务内）共用，避免两处口径分叉。
 */
function assess(
  nodes: InternalNode[], cycles: string[], truncations: string[],
  selectedIds: number[], rootRevisionId: number,
): {
  blockers: Array<{ revisionId: number | null; message: string }>;
  draftNodes: InternalNode[];
  requiredDraftRevisionIds: number[];
  selected: Set<number>;
} {
  const draftNodes = nodes.filter((node) => !node.readonly && node.status === 'draft');
  const draftIds = new Set(draftNodes.map((node) => node.revisionId));
  const selected = new Set<number>(selectedIds.map(Number));
  selected.add(rootRevisionId);
  const blockers: Array<{ revisionId: number | null; message: string }> = [];
  for (const message of truncations) blockers.push({ revisionId: null, message });
  for (const cycle of cycles) blockers.push({ revisionId: null, message: cycle });
  // 完整性自检：草稿集合必须全部出现在节点里（防任何“允许集合比树多”的回归）
  for (const id of draftIds) {
    if (!nodes.some((node) => node.revisionId === id)) {
      blockers.push({ revisionId: id, message: `版本 #${id} 在草稿集合里却没有出现在 BOM 树中：本次不允许提交` });
    }
  }
  for (const id of selected) {
    if (!draftIds.has(id)) blockers.push({ revisionId: id, message: `所选版本 #${id} 不属于该父件的 BOM，不能加入本次联合申请` });
  }
  for (const node of draftNodes) {
    node.selected = selected.has(node.revisionId);
    if (node.returnedIn) {
      blockers.push({
        revisionId: node.revisionId,
        message: node.returnedIn.kind === 'joint'
          ? `${node.displayNo} ${node.name}：该草稿在联合申请 ${node.returnedIn.requestNo} 中被退回，请到原申请重提；不要另开联合单`
          : `${node.displayNo} ${node.name}：该草稿在普通申请 ${node.returnedIn.requestNo} 中被退回，请回原单重提；不要拉进新的联合单`,
      });
      continue;
    }
    if (!node.eligible) blockers.push({ revisionId: node.revisionId, message: `${node.displayNo} ${node.name}：${node.reason ?? '不满足提交条件'}` });
    if (node.required && !node.selected) blockers.push({ revisionId: node.revisionId, message: `必需草稿未勾选：${node.displayNo} ${node.name}（${node.revisionLabel ?? '草稿'}）` });
  }
  return {
    blockers,
    draftNodes,
    requiredDraftRevisionIds: draftNodes.filter((node) => node.required).map((node) => node.revisionId),
    selected,
  };
}

/**
 * 预览/重算共用：给定父件与已选草稿集合，返回多级结构、阻断与提交摘要。
 * `selectedRevisionIds` 不传时按“只选父件”返回，供界面展示未勾选的阻断。
 */
export function previewJoint(
  db: Db, actor: Actor, storage: StorageDirs,
  input: { materialId: number; revisionId: number; selectedRevisionIds?: number[] },
): JointPreview {
  const rootMaterialId = Number(input.materialId);
  const rootRevisionId = Number(input.revisionId);
  const material = materialOf(db, rootMaterialId);
  if (!material || material.deleted_at) throw AppError.notFound('父件物料不存在或已删除');
  if (maintainerOf(db, rootMaterialId) !== actor.username) {
    throw AppError.forbidden('只有父件当前维护人可以发起联合申请；移交需由有交接权的人办理');
  }
  const rootDraft = draftOf(db, rootMaterialId);
  if (!rootDraft || Number(rootDraft.id) !== rootRevisionId) {
    throw AppError.conflict('父件的当前草稿已变化，请刷新后按最新草稿重试');
  }
  const { nodes, edges, cycles, truncations, warnings } = collectTree(db, actor, storage, rootMaterialId, rootRevisionId);
  const { blockers, requiredDraftRevisionIds, selected } = assess(
    nodes, cycles, truncations, input.selectedRevisionIds ?? [], rootRevisionId,
  );
  const rootNode = nodes.find((node) => node.revisionId === rootRevisionId)!;
  const digest = digestOf(rootMaterialId, rootRevisionId, nodes, edges, [...selected]);
  const draftNodes = nodes.filter((node) => !node.readonly && node.status === 'draft');
  return {
    format: 'rel-joint/v1',
    root: {
      materialId: rootMaterialId, revisionId: rootRevisionId,
      displayNo: rootNode.displayNo, name: rootNode.name, revisionLabel: rootNode.revisionLabel,
    },
    nodes: nodes.map(({ candidate: _candidate, ...node }) => node),
    edges,
    selectedRevisionIds: [...selected],
    requiredDraftRevisionIds,
    blockers,
    warnings,
    canSubmit: blockers.length === 0,
    previewDigest: digest,
    summary: {
      nodes: nodes.length,
      drafts: draftNodes.length,
      published: nodes.filter((node) => node.published).length,
      shared: nodes.filter((node) => node.paths.length > 1).length,
      maxDepth: edges.reduce((max, edge) => Math.max(max, edge.depth), 0),
      selectedDrafts: draftNodes.filter((node) => node.selected).length,
      requiredDrafts: requiredDraftRevisionIds.length,
      readonly: nodes.filter((node) => node.readonly).length,
    },
  };
}

function activeItemsOf(db: Db, revisionIds: number[]) {
  if (!revisionIds.length) return [];
  const placeholders = revisionIds.map(() => '?').join(',');
  return db.prepare(`
    SELECT i.id, i.revision_id, i.request_id, i.status, r.request_no, r.flow_kind
      FROM md_release_request_item i
      JOIN md_release_request r ON r.id = i.request_id
     WHERE i.revision_id IN (${placeholders}) AND i.status IN ('submitted','resubmitted')
  `).all(...revisionIds) as Array<{
    id: number; revision_id: number; request_id: number; status: string; request_no: string; flow_kind: string;
  }>;
}

function latestJointRootOf(db: Db, revisionId: number) {
  return db.prepare(`
    SELECT jr.request_id, jr.preview_digest, r.request_no, r.status
      FROM md_release_joint_root jr
      JOIN md_release_request r ON r.id = jr.request_id
     WHERE jr.revision_id = ?
     ORDER BY jr.id DESC LIMIT 1
  `).get(revisionId) as { request_id: number; preview_digest: string; request_no: string; status: string } | undefined;
}

/**
 * 同请求幂等重放（复核项 3）。
 *
 * 判定条件全部命中才复用旧单：
 * - 同一个申请人、同一颗父件、同一根版本、**同一份预览摘要**；
 * - 该单里的条目集合与本次所选完全一致；
 * - 该单没有被退回的条目（有退回就不是"重放"，得走重提）；
 *   已被审批/已发布的条目仍算同一张单——子件审批后再点一次提交，也要回原单而不是报错。
 *
 * 关键：这一步必须在任何"父件还得是草稿"的判断**之前**。
 * 首次提交成功会把父件冻结，若先查草稿状态，重试永远报"草稿已变化"，
 * 用户会以为没提交成功而反复点（甚至换个入口再建一单）。
 */
function replayOf(
  db: Db, actor: Actor,
  input: { materialId: number; revisionId: number; selectedRevisionIds: number[]; previewDigest: string },
): JointSubmitResult | null {
  const rows = db.prepare(`
    SELECT jr.request_id, jr.revision_id, r.request_no, r.status AS request_status
      FROM md_release_joint_root jr
      JOIN md_release_request r ON r.id = jr.request_id
     WHERE jr.material_id = ? AND jr.revision_id = ? AND jr.preview_digest = ? AND r.submitted_by = ?
     ORDER BY jr.id DESC
  `).all(Number(input.materialId), Number(input.revisionId), String(input.previewDigest), actor.userId) as Array<{
    request_id: number; revision_id: number; request_no: string; request_status: string;
  }>;
  const wanted = [...new Set([Number(input.revisionId), ...input.selectedRevisionIds.map(Number)])].sort((a, b) => a - b);
  for (const row of rows) {
    const items = db.prepare(`
      SELECT i.id, i.material_id, i.revision_id, i.status, i.frozen_digest, i.flow_kind, i.joint_role, i.approver_name
        FROM md_release_request_item i
       WHERE i.request_id = ? ORDER BY i.id
    `).all(Number(row.request_id)) as Array<Record<string, unknown>>;
    if (items.length === 0) continue;
    const have = [...new Set(items.map((item) => Number(item.revision_id)))].sort((a, b) => a - b);
    if (have.length !== wanted.length || have.some((id, index) => id !== wanted[index])) continue;
    // 退回即“不再是同一次提交”，必须走重提；已审批/已发布仍算同一张单（重试要回原单）
    if (items.some((item) => String(item.status) === 'returned')) continue;
    const dependencies = db.prepare('SELECT COUNT(*) AS c FROM md_release_item_dependency WHERE request_id = ?')
      .get(Number(row.request_id)) as { c: number };
    return {
      duplicate: true,
      requestId: Number(row.request_id),
      requestNo: String(row.request_no),
      flowKind: 'joint',
      items: items.map((item) => ({
        itemId: Number(item.id),
        materialId: Number(item.material_id),
        revisionId: Number(item.revision_id),
        status: String(item.status),
        digest: String(item.frozen_digest ?? ''),
        jointRole: String(item.joint_role) === 'root' ? 'root' as const : 'component' as const,
        flowKind: String(item.flow_kind) === 'revision' ? 'revision' as const : 'first' as const,
        approverName: (item.approver_name as string | null) ?? null,
      })),
      dependencies: Number(dependencies.c),
    };
  }
  return null;
}

/**
 * 一次提交联合申请：整批事务，任何一项不成立就零写入。
 *
 * 客户端必须带回预览摘要；服务端**在同一写事务里**重新展开整棵树并重算摘要，
 * 不一致就整批回滚（BOM、子件、资料、权限任何变化都会变摘要）。
 */
export function submitJoint(
  db: Db, actor: Actor, storage: StorageDirs,
  input: { materialId: number; revisionId: number; selectedRevisionIds: number[]; previewDigest: string; note?: string | null },
): JointSubmitResult {
  const rootMaterialId = Number(input.materialId);
  const rootRevisionId = Number(input.revisionId);

  // 1) 幂等重放：必须在草稿状态判断之前
  const replay = replayOf(db, actor, {
    materialId: rootMaterialId, revisionId: rootRevisionId,
    selectedRevisionIds: input.selectedRevisionIds, previewDigest: input.previewDigest,
  });
  if (replay) return replay;

  // 2) 父件已不在可提交的草稿：如果已经有一张联合单，直接指向它，别让用户以为没提交成功
  const material = materialOf(db, rootMaterialId);
  if (!material || material.deleted_at) throw AppError.notFound('父件物料不存在或已删除');
  const rootDraft = draftOf(db, rootMaterialId);
  const rootUsable = Boolean(rootDraft)
    && Number(rootDraft!.id) === rootRevisionId
    && String(rootDraft!.status) === 'draft';
  if (!rootUsable) {
    const existing = latestJointRootOf(db, rootRevisionId);
    if (existing) {
      throw AppError.conflict(
        `父件 ${material.plm_no ?? `#${rootMaterialId}`} 的该草稿已在联合申请 ${existing.request_no}（${REQUEST_STATUS_LABEL[existing.status] ?? existing.status}）中，本次没有新建；请到该申请继续或重提`,
      );
    }
    if (rootDraft && Number(rootDraft.id) === rootRevisionId) {
      throw AppError.conflict(`父件的该草稿当前是 ${rootDraft.status}（冻结/在审），本次没有新建；请到原申请继续或等退回后重提`);
    }
    throw AppError.conflict('父件的当前草稿已变化，请刷新后按最新草稿重试');
  }

  // 3) 预览（含维护人、可选性、阻断）；摘要不一致直接拒绝
  const preview = previewJoint(db, actor, storage, {
    materialId: rootMaterialId, revisionId: rootRevisionId, selectedRevisionIds: input.selectedRevisionIds,
  });
  if (String(input.previewDigest ?? '') !== preview.previewDigest) {
    throw AppError.conflict('预览后 BOM、子件版本或资料已变化，整批未提交；请重新展开并确认后再提交');
  }
  if (!preview.canSubmit) {
    throw AppError.conflict(
      `联合申请还有 ${preview.blockers.length} 项未满足，整批未提交`,
      preview.blockers.map((blocker) => ({ field: `joint:${blocker.revisionId ?? 'cycle'}`, message: blocker.message })),
    );
  }
  const approver = resolveApprover(db, actor.userId);
  if (!approver) {
    throw AppError.conflict('没有可接单的首审人，整批未提交，草稿保持原样', [
      { field: 'approver', message: approverShortfallOf(db, actor.userId) ?? '除申请人外没有其他持有审批权的账号' },
    ]);
  }

  const at = new Date().toISOString();
  const note = input.note === undefined || input.note === null ? null : String(input.note).trim().slice(0, 500) || null;

  return db.transaction((): JointSubmitResult => {
    // 事务内重算版本图：预览与提交之间任何人改了 BOM/资料/状态，都整批不写
    const fresh = collectTree(db, actor, storage, rootMaterialId, rootRevisionId);
    const digest = digestOf(rootMaterialId, rootRevisionId, fresh.nodes, fresh.edges, preview.selectedRevisionIds);
    if (digest !== input.previewDigest) {
      throw AppError.conflict('预览后 BOM、子件版本或资料已变化，整批未提交；请重新展开并确认后再提交');
    }
    const verdict = assess(
      fresh.nodes, fresh.cycles, fresh.truncations, preview.selectedRevisionIds, rootRevisionId,
    );
    if (verdict.blockers.length > 0) {
      throw AppError.conflict(
        `联合申请还有 ${verdict.blockers.length} 项未满足，整批未提交`,
        verdict.blockers.map((blocker) => ({ field: `joint:${blocker.revisionId ?? 'cycle'}`, message: blocker.message })),
      );
    }
    const revisionIds = verdict.draftNodes.map((node) => node.revisionId);
    // 并发兜底：两个窗口同时提交，先落地的那一笔赢；后一笔整批回滚
    const raced = activeItemsOf(db, revisionIds);
    if (raced.length > 0) {
      throw AppError.conflict('同一批草稿刚被另一个窗口提交，本次未写入；请刷新后在原申请继续', raced.map((row) => ({
        field: `joint:${row.revision_id}`,
        message: `版本 #${row.revision_id} 已在 ${row.request_no}（${row.status}）`,
      })));
    }
    const requestNo = nextNumber(db, 'md_release_request', 'request_no', monthPrefix('REL'), 4);
    const requestId = Number(db.prepare(`
      INSERT INTO md_release_request (request_no, status, submitted_by, submitted_by_name, submitted_at, note, flow_kind)
      VALUES (?, 'open', ?, ?, ?, ?, 'joint')
    `).run(requestNo, actor.userId, actor.username, at, note).lastInsertRowid);

    const itemIds = new Map<number, number>();
    const items: JointSubmitResult['items'] = [];
    const ordered = [
      verdict.draftNodes.find((node) => node.revisionId === rootRevisionId)!,
      ...verdict.draftNodes.filter((node) => node.revisionId !== rootRevisionId)
        .sort((a, b) => a.depth - b.depth || a.revisionId - b.revisionId),
    ];
    for (const node of ordered) {
      const nodeMaterial = materialOf(db, node.materialId);
      const revision = db.prepare('SELECT * FROM md_material_revision WHERE id = ?').get(node.revisionId) as
        import('./service').RevisionRow | undefined;
      if (!nodeMaterial || !revision) throw AppError.conflict('联合申请期间物料或版本被删除，整批未提交');
      const snapshot = buildSnapshot(db, actor, nodeMaterial, revision, at, node.candidate?.purchaseIssues ?? []);
      const nodeDigest = freezeRevision(db, nodeMaterial, revision, snapshot, at);
      const itemId = Number(db.prepare(`
        INSERT INTO md_release_request_item
          (request_id, material_id, revision_id, status, frozen_digest, snapshot_json,
           submit_count, submitted_at, last_event_at, approver_user_id, approver_name, approver_group,
           flow_kind, joint_role)
        VALUES (?, ?, ?, 'submitted', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        requestId, node.materialId, node.revisionId, nodeDigest, JSON.stringify(snapshot), at, at,
        approver.id, approver.name, approver.group, node.flowKind,
        node.revisionId === rootRevisionId ? 'root' : 'component',
      ).lastInsertRowid);
      recordSubmission(db, itemId, 1, actor, snapshot, nodeDigest, at);
      db.prepare(`
        INSERT INTO md_release_item_event (item_id, request_id, revision_id, action, actor_id, actor_name, comment, digest, at)
        VALUES (?, ?, ?, 'submit', ?, ?, ?, ?, ?)
      `).run(itemId, requestId, node.revisionId, actor.userId, actor.username, note ?? '联合申请', nodeDigest, at);
      itemIds.set(node.revisionId, itemId);
      items.push({
        itemId, materialId: node.materialId, revisionId: node.revisionId, status: 'submitted',
        digest: nodeDigest, jointRole: node.revisionId === rootRevisionId ? 'root' : 'component',
        flowKind: node.flowKind, approverName: approver.name,
      });
    }

    const rootItemId = itemIds.get(rootRevisionId);
    if (!rootItemId) throw AppError.conflict('联合申请缺少父件条目，整批未提交');
    db.prepare(`
      INSERT INTO md_release_joint_root (request_id, item_id, material_id, revision_id, preview_digest, tree_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      requestId, rootItemId, rootMaterialId, rootRevisionId, digest,
      JSON.stringify({
        format: 'rel-joint-tree/v1',
        root: preview.root,
        nodes: fresh.nodes.map(({ candidate: _candidate, ...node }) => node),
        edges: fresh.edges,
        selectedRevisionIds: [...verdict.selected].sort((a, b) => a - b),
        generatedAt: at,
      }), at,
    );

    let dependencies = 0;
    for (const edge of fresh.edges) {
      // 已发布子树内的边只进快照，不建依赖：它们不是本申请的放行条件
      if (edge.readonly) continue;
      const parentItemId = itemIds.get(edge.parentRevisionId);
      if (!parentItemId) continue;
      const childItemId = itemIds.get(edge.childRevisionId) ?? null;
      db.prepare(`
        INSERT INTO md_release_item_dependency
          (request_id, parent_item_id, child_item_id, parent_revision_id, child_revision_id,
           bom_line_id, position, qty, unit, path, depth, child_kind, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        requestId, parentItemId, childItemId, edge.parentRevisionId, edge.childRevisionId,
        edge.bomLineId, edge.position, edge.qty, edge.unit, edge.path, edge.depth,
        childItemId === null ? 'published' : 'item', at,
      );
      dependencies += 1;
    }

    return { duplicate: false, requestId, requestNo, flowKind: 'joint', items, dependencies };
  }).immediate();
}

/** 申请详情里的联合树（历史回看用；不随后续 BOM 修改变化） */
export function jointViewOf(db: Db, requestId: number): {
  isJoint: boolean;
  roots: Array<{ itemId: number; materialId: number; revisionId: number; previewDigest: string; tree: unknown; createdAt: string }>;
  dependencies: Array<Record<string, unknown>>;
} {
  const roots = db.prepare('SELECT * FROM md_release_joint_root WHERE request_id = ? ORDER BY id').all(requestId) as Array<Record<string, unknown>>;
  const dependencies = db.prepare('SELECT * FROM md_release_item_dependency WHERE request_id = ? ORDER BY id').all(requestId) as Array<Record<string, unknown>>;
  return {
    isJoint: roots.length > 0,
    roots: roots.map((row) => ({
      itemId: Number(row.item_id), materialId: Number(row.material_id), revisionId: Number(row.revision_id),
      previewDigest: String(row.preview_digest), tree: (() => { try { return JSON.parse(String(row.tree_json)); } catch { return null; } })(),
      createdAt: String(row.created_at),
    })),
    dependencies,
  };
}
