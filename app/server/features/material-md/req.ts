import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { checkDuplicate, batchCheckDuplicate } from './dup-check';
import { getDictItems } from './dict';
import { assertUsableCategory } from './category';
import { createMaterial, type CreateMaterialInput } from './service';
import { readAssetForCreate, resolveNewMaterial } from './erp-attribute';
import { assertManagedCreateAllowed, describeManagedFolder, resolveManagedFolder } from '../ownership/managed-folder';
import { effectiveFolderProject } from '../workspace/acl';
import { targetFolderIdOf } from './req-access';
import { isAdminUser, type Subject } from './perm';
import { assertSubjectCoversProjects } from './req-access';
import { audit } from './audit';
import { randomUUID } from 'node:crypto';

 

export type MaterialReq = {
  id: number;
  req_no: string;
  applicant: string;
  dept: string | null;
  reason: string | null;
  project_no: string | null;
  status: string;
  reviewer: string | null;
  reviewed_at: string | null;
  export_batch: string | null;
  created_at: string;
   
  default_folder_id?: number | null;
  applicant_user_id?: number | null;
  project_id?: number | null;
};

export type MaterialReqLine = {
  id: number;
  req_id: number;
  line_no: number;
  payload: string;
  dup_result: string | null;
  dup_hit_mat: number | null;
  mat_code: string | null;
  import_result: string | null;
  fail_reason: string | null;
  created_at: string;
};

/** 生成申请单号：MR-YYYYMMDD-### */
function generateReqNo(db: Db): string {
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const count = (db.prepare('SELECT COUNT(*) c FROM md_material_req WHERE req_no LIKE $1').get(`MR-${date}-%`) as { c: number }).c;
  return `MR-${date}-${String(count + 1).padStart(3, '0')}`;
}

/** 创建申请单（含明细） */
export function createReq(db: Db, input: {
  applicant: string;
  dept?: string;
  reason?: string;
  project_no?: string;
  lines: Array<CreateMaterialInput & { target_folder_id?: number | null }>;
   
  default_folder_id?: number | null;
   
  applicant_user_id?: number | null;
}): MaterialReq {
   
  // 被全局兜底转成 500「服务器内部错误」，调用方看不出是自己少传了字段。
  // 缺字段属于请求校验问题，必须给结构化 400。
  if (!Array.isArray(input?.lines)) {
    throw AppError.badRequest('申请单缺少明细：lines 必须是非空数组，且每行是物料对象');
  }
  if (input.lines.length === 0) throw AppError.badRequest('申请单至少包含一条物料');
  input.lines.forEach((line, index) => {
    if (!line || typeof line !== 'object' || Array.isArray(line)) {
      throw AppError.badRequest(`第 ${index + 1} 行明细必须是对象`);
    }
  });

  const at = now();
  const req_no = generateReqNo(db);

  // 分类必须是「存在的末级分类」——原来前端把它默认成 1（生产类物料根节点），
  // 后端也不校验，结果一整批申请单全挂在根节点上，分类统计直接失真。
  // 这里逐行断言，报错带行号，填表的人知道改第几行。
  for (let index = 0; index < input.lines.length; index += 1) {
    const line = input.lines[index];
    assertUsableCategory(db, line.mat_group_id, `第 ${index + 1} 行（${line.mat_name || '未填名称'}）`);
  }

  /**
   * 单位与资产：**与台账、目录建料走同一个解析器**（`resolveNewMaterial`）。
   *
   * 旧实现查的是 29 项字典，等于留了两条旁路：
   * - 新口径的 `tao/zu/sqm` 不在旧字典里 → 合法的新单位反而被拒；
   * - 旧写法 `件/台`、甚至任意字典项都能过 → 存进申请单，绕过 7 项口径。
   * 现在统一：别名归并成编码、未知写法按行号拒绝、资产+自制/委外当场报冲突。
   * 一次把整批的行号都收集起来再抛，别让人改一行重提一次。
   */
  const problems: string[] = [];
  const lines = input.lines.map((line, index) => {
    const label = `第 ${index + 1} 行（${line.mat_name || '未填名称'}）`;
    try {
      const asset = readAssetForCreate(line as unknown as Record<string, unknown>);
      const resolved = resolveNewMaterial({
        base_uom: line.base_uom, sup_type: line.sup_type, is_fixed_asset: asset,
        material_name: line.mat_name,
      });
      // 存归一后的编码与 0/1：申请单是"请求快照"，但快照里不能留 m2/件 这种待解释的写法，
      // 否则后面转料、导出、组织表三处都要各自再解释一遍，迟早不一致。
      return { ...line, base_uom: resolved.unit_code, is_fixed_asset: asset };
    } catch (error) {
      problems.push(`${label}${error instanceof AppError ? error.detail : String(error)}`);
      return { ...line, base_uom: line.base_uom, is_fixed_asset: 0 };
    }
  });
  if (problems.length) {
    throw AppError.badRequest(`申请单有 ${problems.length} 行未通过校验：\n${problems.join('\n')}`);
  }

  // 批量查重（含申请单内部重复）
  const dupResults = batchCheckDuplicate(db, lines.map((line) => ({ matType: line.mat_type, matName: line.mat_name, matSpec: line.mat_spec })));

  // 检查是否有命中禁止的行
  const blocked = dupResults.filter((r) => r.result === 'block' || r.internalDuplicate);
  if (blocked.length) {
    throw AppError.conflict(`查重命中：${blocked.length} 行物料与已有物料重复或申请单内部重复，禁止提交`);
  }

   
  //
  // 旧实现用 `Number(applicant_user_id ?? 0) || 1` 兜底成 1 号用户去判目录可见性——
  // 那是拿管理员身份替调用方猜，等于把"谁建的"和"谁有权限"一起抹掉。
   
  const applicantUserId = Number(input.applicant_user_id);
  if (!Number.isInteger(applicantUserId) || applicantUserId <= 0) {
    throw AppError.badRequest(
      '新建申请单必须带真实申请人账号（applicant_user_id）：不接受空身份，也不按显示名猜补；'
      + '内部调用请显式传入申请人 id',
    );
  }
  const defaultFolderId = input.default_folder_id ?? null;
  if (defaultFolderId === null) {
    throw AppError.badRequest(
      '新建申请单必须选择默认管理目录：单据的每一行最终都要落成有归属的物料，'
      + '不接受"先建单、落料时再说"。请在资料库中选择一个已绑定项目、且你有新增/读取/编辑权限的目录。',
    );
  }
  const folder = resolveManagedFolder(db, applicantUserId, defaultFolderId);
  assertManagedCreateAllowed(db, applicantUserId, defaultFolderId, 'material');
  const projectId: number = folder.projectId;
  let projectNo = input.project_no ?? null;
  const projectRow = db.prepare('SELECT project_no FROM ws_project WHERE id = $1').get(projectId) as
    | { project_no: string } | undefined;
  if (projectRow) projectNo = projectRow.project_no;

   
  const involvedProjects = new Set<number>([projectId]);
  for (let index = 0; index < lines.length; index += 1) {
    const target = Number((lines[index] as { target_folder_id?: number | null }).target_folder_id ?? 0);
    if (!target) continue;
    const lineFolder = resolveManagedFolder(db, applicantUserId, target);
    assertManagedCreateAllowed(db, applicantUserId, target, 'material');
    involvedProjects.add(lineFolder.projectId);
  }
  assertSubjectCoversProjects(db, { userId: applicantUserId }, [...involvedProjects], '建单');

  return db.transaction(() => {
    // 创建申请单（身份列可空：历史/内部调用不补造身份）
    const reqResult = db.prepare(`
      INSERT INTO md_material_req (req_no, applicant, dept, reason, project_no, status, created_at,
        default_folder_id, applicant_user_id, project_id)
      VALUES ($1, $2, $3, $4, $5, 'submitted', $6, $7, $8, $9)
    `).run(req_no, input.applicant, input.dept ?? null, input.reason ?? null, projectNo, at,
      defaultFolderId, input.applicant_user_id ?? null, projectId);

    const reqId = Number(reqResult.lastInsertRowid);

    // 创建明细
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const dup = dupResults[i];
      db.prepare(`
        INSERT INTO md_material_req_line (req_id, line_no, payload, dup_result, created_at, target_folder_id)
        VALUES ($1, $2, $3, $4, $5, $6)
      `).run(reqId, i + 1, JSON.stringify(line), dup.result, at, line.target_folder_id ?? null);
    }

    return findReq(db, reqId);
  })();
}

/** 查询申请单列表 */
export function listReqs(db: Db): MaterialReq[] {
  return db.prepare('SELECT * FROM md_material_req ORDER BY id DESC').all() as MaterialReq[];
}

/** 查询申请单 */
export function findReq(db: Db, id: number): MaterialReq {
  const req = db.prepare('SELECT * FROM md_material_req WHERE id = $1').get(id) as MaterialReq | undefined;
  if (!req) throw AppError.notFound('申请单不存在');
  return req;
}

/** 查询申请单明细 */
export function listReqLines(db: Db, reqId: number): MaterialReqLine[] {
  return db.prepare('SELECT * FROM md_material_req_line WHERE req_id = $1 ORDER BY line_no').all(reqId) as MaterialReqLine[];
}

 
export function reviewReq(
  db: Db, id: number, reviewer: string, approved: boolean, reason?: string, subject?: Subject,
): MaterialReq {
  const req = findReq(db, id);
  if (req.status !== 'submitted') throw AppError.conflict('仅 submitted 状态可审核');
  if (!approved && (typeof reason !== 'string' || !reason.trim())) throw AppError.badRequest('驳回必须填写原因');
  if (subject) assertReviewFolders(db, subject, req);

  const status = approved ? 'approved' : 'rejected';
  const at = now();
  db.prepare('UPDATE md_material_req SET status = $1, reviewer = $2, reviewed_at = $3 WHERE id = $4')
    .run(status, reviewer, at, id);
  // 审核人身份不新增列（不改 schema），但要留下可追溯的审计：谁在什么状态下审的
  audit(db, {
    entity_type: 'md_material_req', entity_id: id,
    action: approved ? 'req_approved' : 'req_rejected',
    after_value: {
      status, reviewer, reviewer_user_id: subject?.userId ?? null,
      reason: reason ?? null,
    },
    operator: reviewer, entry_point: 'req.review',
  });

  return findReq(db, id);
}

function assertReviewFolders(db: Db, subject: Subject, req: MaterialReq): void {
  const lines = listReqLines(db, req.id);
  const folderIds = new Set<number>();
  const def = Number((req as unknown as { default_folder_id?: number | null }).default_folder_id ?? 0);
  if (def > 0) folderIds.add(def);
  for (const line of lines) {
    const target = Number((line as unknown as { target_folder_id?: number | null }).target_folder_id ?? 0);
    if (target > 0) folderIds.add(target);
  }
  const admin = isAdminUser(db, subject.userId);
  if (!folderIds.size) {
    if (admin) return;
    throw AppError.forbidden('该单据没有可核验的目标目录，只有管理员可以审核；请先补目录');
  }
  const projects = new Set<number>();
  for (const folderId of folderIds) {
    const folder = describeManagedFolder(db, folderId);
    projects.add(folder.projectId);
    if (!admin) assertManagedCreateAllowed(db, subject.userId, folderId, 'material');
  }
  // 审核也是"整单操作"：跨项目单据要求审核人对每个涉及项目都有成员资格
  assertSubjectCoversProjects(db, subject, [...projects], '审核');
}

/** 标记导出（生成导出批次号） */
/**
 * 标记「基础表已导出」。**幂等**：重复调用不报错、不换批次号。
 *
 * 为什么必须幂等：这个动作现在挂在导出面板的按钮上（"确认基础表已导出"）。
 * 人会重复点——手滑、刷新后忘了点过、两个人同时确认。旧实现第二次直接 409
 * 「仅 approved 状态可导出」，用户看到的是"我明明已经导出过了，它说我没导出"；
 * 更糟的是有人会因此去数据库里"修一下状态"。
 *
 * 重复确认的正确语义是"还是那个批次，什么都没变"：既不新开批次（否则
 * export_batch 一换，之前的回执就对不上号），也不把状态往回退。
 */
export function markExported(db: Db, id: number): MaterialReq {
  return db.transaction(() => {
    const req = findReq(db, id);
    // 已经是 exported：原样返回（含原批次号），不写库
    if (req.status === 'exported') return req;
    if (req.status !== 'approved') {
      throw AppError.conflict(
        `当前状态「${req.status}」不能标记导出：只有审核通过的申请单才能标记（先审核，再下载基础表）`,
      );
    }

    /**
     * C1：确认导出**必须绑定已经生成的基础表快照**。
     *
     * 旧实现自己造一个 `EXP-...` 批次号就改状态，等于允许"直接 POST 确认"绕过文件链：
     * 库里说已导出，实际没有任何文件发出去，之后收到回执也无法按行号映射。
     * 现在批次号取自快照，两处必须是同一个事实。
     */
    const snapshot = db.prepare('SELECT batch_no FROM md_req_export_batch WHERE req_id = $1').get(id) as
      | { batch_no: string }
      | undefined;
    if (!snapshot) {
      throw AppError.conflict(
        '还不能确认导出：这张单没有基础表快照。请先下载一次基础表（生成并冻结快照），再回来确认已导出；'
        + '确认动作不会自己造文件，也不会自己造批次号。',
      );
    }

    db.prepare('UPDATE md_material_req SET status = $1, export_batch = $2 WHERE id = $3')
      .run('exported', snapshot.batch_no, id);

    return findReq(db, id);
  }).immediate();
}

 
export function setLineTargetFolder(db: Db, input: {
  reqId: number; lineId: number; folderId: number; reason: string;
  subject: Subject; operatorName: string;
}): { line: MaterialReqLine; before: number | null; after: number } {
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw AppError.badRequest('补改目录必须填写原因：审计要能回答"为什么改"');

  return db.transaction(() => {
    const req = findReq(db, input.reqId);
    const lines = listReqLines(db, req.id);
    if (!lines.some((line) => Number(line.id) === Number(input.lineId))) {
      throw AppError.notFound('该明细不属于这张申请单');
    }
    const line = lines.find((item) => Number(item.id) === Number(input.lineId))!;

    const materialized = db.prepare(
      `SELECT 1 FROM md_material WHERE req_line_id = $1 AND deleted_at IS NULL
       UNION ALL
       SELECT 1 FROM md_req_code_receipt WHERE line_id = $1 AND material_id IS NOT NULL`,
    ).get(input.lineId);
    if (materialized) {
      throw AppError.conflict('该行已经落料，不能补改目录：物料已经建在某个目录里，搬迁属于治理动作，不在补录范围');
    }

    const folder = resolveManagedFolder(db, input.subject.userId, input.folderId);
    assertManagedCreateAllowed(db, input.subject.userId, input.folderId, 'material');

     
    const projectsBefore = new Set<number>();
    const reqProjectId = Number((req as unknown as { project_id?: number | null }).project_id ?? 0);
    if (reqProjectId > 0) projectsBefore.add(reqProjectId);
    for (const item of lines) {
      const folderId = targetFolderIdOf(req, item);
      if (folderId === null) continue;
      const projectId = effectiveFolderProject(db, folderId);
      if (projectId !== null) projectsBefore.add(projectId);
    }
    const projectsAfter = new Set(projectsBefore);
    projectsAfter.add(folder.projectId);
    assertSubjectCoversProjects(db, input.subject, [...new Set([...projectsBefore, ...projectsAfter])], '补改目录');

    const before = Number((line as unknown as { target_folder_id?: number | null }).target_folder_id ?? 0) || null;
    const at = now();
    db.prepare('UPDATE md_material_req_line SET target_folder_id = $1 WHERE id = $2')
      .run(input.folderId, input.lineId);

    audit(db, {
      entity_type: 'md_material_req_line', entity_id: input.lineId,
      action: 'line_target_folder_changed',
      before_value: { target_folder_id: before, resolved_folder_id: before },
      after_value: {
        target_folder_id: input.folderId, project_id: folder.projectId, reason,
      },
      operator: input.operatorName, entry_point: 'req.line_folder',
    });

    void at;
    return { line: listReqLines(db, req.id).find((item) => Number(item.id) === Number(input.lineId))!, before, after: input.folderId };
  }).immediate();
}
