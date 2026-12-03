import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import {
  canStartCustomFlow,
  type FlowCatalog,
  type FlowEvent,
  type FlowInstance,
  type FlowKind,
  type FlowNode,
  type FlowTemplate,
} from '../../../shared/flow-center';
import type { SessionUser } from '../auth/service';

type Actor = Pick<SessionUser, 'id' | 'username' | 'displayName' | 'roleCode' | 'isAdmin'>
  & Partial<Pick<SessionUser, 'permissions'>>;
type NativeActor = { userId: number; username: string };
type TemplateRow = { id: number; kind: FlowKind; name: string; version: number; nodes: string };
type InstanceRow = {
  id: number; template_id: number; template_name: string; template_version: number; kind: FlowKind;
  title: string; note: string; applicant_id: number; applicant_name: string; created_at: string;
  status: FlowInstance['status']; step: number; nodes: string; business_id: number | null;
};
const builtins = [
  {kind: 'first-release', name: '物料首次发布'},
  {kind: 'revision-release', name: '物料升版发布'},
  {kind: 'maturity', name: '物料成熟度变更'},
] as const;
const fixed: Record<FlowKind, string[]> = {
  custom: [],
  'first-release': ['提交并冻结', '指定审批人审核', '物料管理员处理 ERP 料号或核对存量原码', '确认发布'],
  'revision-release': ['提交并冻结', '指定审批人审核', '涉及 ERP 输出时由物料管理员核对原码', '确认发布新版本'],
  maturity: ['NPI 发起', 'SQE 确认', '物料管理员回填生产料号（T1→T2）或沿用原码（T2→T3）', '完成成熟度变更'],
};
export function initializeFlowCenter(db: Db) {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS fc_template (
        id INTEGER PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, nodes TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS fc_one_builtin ON fc_template(kind) WHERE kind <> 'custom';
      CREATE TABLE IF NOT EXISTS fc_template_version (
        template_id INTEGER NOT NULL REFERENCES fc_template(id), version INTEGER NOT NULL,
        name TEXT NOT NULL, nodes TEXT NOT NULL, published_by INTEGER, published_at TEXT NOT NULL,
        PRIMARY KEY(template_id,version)
      );
      CREATE TABLE IF NOT EXISTS fc_instance (
        id INTEGER PRIMARY KEY, template_id INTEGER NOT NULL REFERENCES fc_template(id), template_name TEXT NOT NULL,
        template_version INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, note TEXT NOT NULL,
        applicant_id INTEGER NOT NULL, applicant_name TEXT NOT NULL, created_at TEXT NOT NULL,
        status TEXT NOT NULL, step INTEGER NOT NULL, nodes TEXT NOT NULL, role_code TEXT, business_id INTEGER
      );
      CREATE INDEX IF NOT EXISTS fc_mine ON fc_instance (applicant_id,id);
      CREATE INDEX IF NOT EXISTS fc_actionable ON fc_instance (role_code,status,id);
      CREATE INDEX IF NOT EXISTS fc_native ON fc_instance (kind,business_id,id);
      CREATE TABLE IF NOT EXISTS fc_event (
        id INTEGER PRIMARY KEY, instance_id INTEGER NOT NULL REFERENCES fc_instance(id),
        action TEXT NOT NULL, step INTEGER NOT NULL, actor_id INTEGER NOT NULL, actor_name TEXT NOT NULL,
        at TEXT NOT NULL, comment TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS fc_event_instance ON fc_event(instance_id,id);
    `);
    for (const t of builtins) {
      if (db.prepare('SELECT id FROM fc_template WHERE kind=?').get(t.kind)) continue;
      const id = Number(db.prepare("INSERT INTO fc_template(kind,name,version,nodes) VALUES (?,?,1,'[]')").run(t.kind,t.name).lastInsertRowid);
      logVersion(db,id,null);
    }
  }).immediate();
}
function logVersion(db: Db, id: number, actorId: number | null) {
  db.prepare(`INSERT INTO fc_template_version(template_id,version,name,nodes,published_by,published_at)
              SELECT id,version,name,nodes,?,? FROM fc_template WHERE id=?`).run(actorId,new Date().toISOString(),id);
}
function asTemplate(row: TemplateRow): FlowTemplate {
  return {id:row.id,kind:row.kind,name:row.name,version:row.version,nodes:JSON.parse(row.nodes),fixedSteps:fixed[row.kind]};
}
function templateById(db: Db,id: number): TemplateRow {
  const row = db.prepare('SELECT * FROM fc_template WHERE id=?').get(id) as TemplateRow | undefined;
  if (!row) throw AppError.notFound('流程模板不存在');
  return row;
}
export function catalog(db: Db): FlowCatalog {
  const roles = db.prepare('SELECT code,name FROM roles ORDER BY id').all() as FlowCatalog['roles'];
  const templates = (db.prepare('SELECT * FROM fc_template ORDER BY id').all() as TemplateRow[]).map(asTemplate);
  return {roles, templates};
}
export function publishTemplate(db: Db, actor: Actor, id: number | null, name: string, nodes: FlowNode[], expectedVersion?: number) {
  if (!actor.isAdmin) throw AppError.forbidden('只有管理员可以发布流程配置');
  return db.transaction(() => {
    const prior = id === null ? null : templateById(db,id);
    if (prior && prior.version !== expectedVersion) throw AppError.conflict('模板已更新，请刷新后重新编辑');
    if ((!prior || prior.kind === 'custom') && !nodes.length) throw AppError.badRequest('自定义流程至少需要一个审批节点');
    for (const node of nodes) {
      if (!db.prepare('SELECT id FROM roles WHERE code=?').get(node.roleCode)) throw AppError.badRequest('节点岗位不存在：'+node.name);
    }
    const json = JSON.stringify(nodes);
    let templateId: number;
    if (prior) {
      templateId = prior.id;
      db.prepare('UPDATE fc_template SET name=?,nodes=?,version=version+1 WHERE id=?').run(name,json,templateId);
    } else {
      templateId = Number(db.prepare("INSERT INTO fc_template(kind,name,version,nodes) VALUES ('custom',?,1,?)").run(name,json).lastInsertRowid);
    }
    logVersion(db,templateId,actor.id);
    return asTemplate(templateById(db,templateId));
  }).immediate();
}
function asInstance(db: Db,r: InstanceRow): FlowInstance {
  const events=db.prepare('SELECT action,step,actor_name AS actorName,at,comment FROM fc_event WHERE instance_id=? ORDER BY id').all(r.id) as FlowEvent[];
  return {id:r.id,templateId:r.template_id,templateName:r.template_name,templateVersion:r.template_version,kind:r.kind,title:r.title,note:r.note,
    applicantName:r.applicant_name,createdAt:r.created_at,status:r.status,currentStep:r.step,nodes:JSON.parse(r.nodes),events,businessId:r.business_id};
}
function event(db: Db,id: number, action: FlowEvent['action'],step: number, actor: NativeActor, at: string, comment: string) {
  db.prepare('INSERT INTO fc_event(instance_id,action,step,actor_id,actor_name,at,comment) VALUES (?,?,?,?,?,?,?)')
    .run(id,action,step,actor.userId,actor.username,at,comment);
}
function instanceRow(db: Db,id: number): InstanceRow {
  const row = db.prepare('SELECT * FROM fc_instance WHERE id=?').get(id) as InstanceRow | undefined;
  if (!row) throw AppError.notFound('流程实例不存在');
  return row;
}
// 申请时保存模板快照。后续发布模板不会改变已发起实例的岗位、顺序和退回依据。
function start(db: Db,t: TemplateRow,actor: NativeActor,title: string,note: string,businessId: number | null): number {
  const nodes: FlowNode[] = JSON.parse(t.nodes);
  for (const node of nodes) {
    const eligible=db.prepare("SELECT 1 FROM users u JOIN roles r ON r.id=u.roleId WHERE r.code=? AND u.status='启用' AND u.id<>? LIMIT 1")
      .get(node.roleCode,actor.userId);
    if (!eligible) throw AppError.conflict('节点「'+node.name+'」缺少其他在职办理人，请管理员确认岗位成员');
  }
  const at = new Date().toISOString();
  const id = Number(db.prepare(`INSERT INTO fc_instance(template_id,template_name,template_version,kind,title,note,applicant_id,applicant_name,
    created_at,status,step,nodes,role_code,business_id) VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?,?)`)
    .run(t.id,t.name,t.version,t.kind,title,note,actor.userId,actor.username,at,nodes.length?'pending':'approved',t.nodes,nodes[0]?.roleCode??null,businessId).lastInsertRowid);
  event(db,id,'submit',-1,actor,at,note);
  return id;
}
export function startCustom(db: Db,actor: Actor,templateId: number,title: string,note: string) {
  if (!canStartCustomFlow(actor)) throw AppError.forbidden('当前岗位不能发起自定义流程；被指派到本岗的在办节点仍可办理');
  return db.transaction(() => {
    const t=templateById(db,templateId);
    if (t.kind !== 'custom') throw AppError.badRequest('请通过对应物料的正式业务入口发起');
    const id=start(db,t,{userId:actor.id,username:actor.displayName||actor.username},title,note,null);
    return asInstance(db,instanceRow(db,id));
  }).immediate();
}
export function queues(db: Db,actor: Actor) {
  const mine = db.prepare("SELECT * FROM fc_instance WHERE applicant_id=? AND (kind='custom' OR nodes<>'[]') ORDER BY id DESC").all(actor.id) as InstanceRow[];
  const todo = db.prepare("SELECT * FROM fc_instance WHERE role_code=? AND status='pending' AND applicant_id<>? ORDER BY id DESC").all(actor.roleCode,actor.id) as InstanceRow[];
  return {mine:mine.map(r=>asInstance(db,r)),todo:todo.map(r=>asInstance(db,r))};
}
export function bindNative(db: Db,kind: Exclude<FlowKind,'custom'>,businessId: number,actor: NativeActor,title: string,note: string,legacyResubmission=false) {
  const prior=db.prepare('SELECT * FROM fc_instance WHERE kind=? AND business_id=? ORDER BY id DESC LIMIT 1').get(kind,businessId) as InstanceRow | undefined;
  const t = prior ? {id:prior.template_id,name:prior.template_name,version:prior.template_version,kind,nodes:prior.nodes} :
    db.prepare('SELECT * FROM fc_template WHERE kind=?').get(kind) as TemplateRow;
  // 本功能上线前已存在的申请重提时，沿用最初无加签的版本。
  if (!prior && legacyResubmission) {
    const initial = db.prepare('SELECT name,nodes,version FROM fc_template_version WHERE template_id=? AND version=1').get(t.id) as Pick<TemplateRow,'name'|'nodes'|'version'>;
    Object.assign(t,initial);
  }
  start(db,t,actor,title,note,businessId);
}
// 对所有原生动作复用此判断。旧库中的在途申请没有额外签核，保持原业务路径。
export function nativeReview(db: Db,domain: 'release'|'maturity',businessId: number) {
  const filter=domain==='release'?"kind IN ('first-release','revision-release')":"kind='maturity'";
  const row=db.prepare(`SELECT id,status,step,nodes FROM fc_instance WHERE business_id=? AND ${filter} ORDER BY id DESC LIMIT 1`)
    .get(businessId) as Pick<InstanceRow,'id'|'status'|'step'|'nodes'>|undefined;
  if (!row || row.status==='approved') return null;
  const node=(JSON.parse(row.nodes) as FlowNode[])[row.step];
  const role=db.prepare('SELECT name FROM roles WHERE code=?').get(node.roleCode) as {name:string}|undefined;
  const returned=row.status==='returned';
  const reason=returned ? db.prepare("SELECT comment FROM fc_event WHERE instance_id=? AND action='return' ORDER BY id DESC LIMIT 1").get(row.id) as {comment:string}|undefined : undefined;
  return {name:node.name,roleName:role?.name ?? node.roleCode,returned,reason:reason?.comment ?? ''};
}

export function guardNative(db: Db,domain: 'release'|'maturity',businessId: number) {
  const row=db.prepare(`SELECT nodes,step FROM fc_instance WHERE business_id=? AND
    ${domain==='release'?"kind IN ('first-release','revision-release')":"kind='maturity'"} AND status='pending' LIMIT 1`).get(businessId) as {nodes:string;step:number}|undefined;
  if (row) throw AppError.conflict('等待流程中心办理「'+JSON.parse(row.nodes)[row.step].name+'」');
}
export function decide(db: Db,actor: Actor,id: number,decision: 'approve'|'return',comment: string,expectedStep: number,
  returnNative: (kind: FlowKind,businessId: number) => void) {
  return db.transaction(() => {
    const r=instanceRow(db,id);
    if (r.status!=='pending' || r.step!==expectedStep) throw AppError.conflict('该节点已被处理，请刷新流程进度');
    const nodes: FlowNode[]=JSON.parse(r.nodes);
    if (r.applicant_id===actor.id || nodes[r.step].roleCode!==actor.roleCode) throw AppError.forbidden('仅当前节点对应岗位的其他人员可以办理');
    if (decision==='return' && comment.trim().length<2) throw AppError.badRequest('请填写退回原因（至少两字）');
    const next=decision==='approve'?r.step+1:r.step;
    const status=decision==='return'?'returned':(next===nodes.length?'approved':'pending');
    db.prepare('UPDATE fc_instance SET step=?,status=?,role_code=? WHERE id=?').run(next,status,status==='pending'?nodes[next].roleCode:null,id);
    event(db,id,decision,r.step,{userId:actor.id,username:actor.displayName||actor.username},new Date().toISOString(),comment);
    if (decision==='return' && r.business_id!==null) returnNative(r.kind,r.business_id);
    return asInstance(db,instanceRow(db,id));
  }).immediate();
}
