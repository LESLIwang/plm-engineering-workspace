import type { NextFunction, Request, Response } from 'express';
import type { Db } from '../../core/database';
import type { ObjectType } from '../workspace/acl';
import {
  assertEntityEditable,
  assertEntityLifecycle,
  assertEntityReadable,
  type Subject,
} from '../workspace/material-visibility';

 

/** 请求主体；未登录（内部 outbox token 等）返回 null，此时不做对象级判定 */
export function subjectOf(req: Request): Subject | null {
  const user = (req as unknown as { user?: { id?: number } }).user;
  const id = Number(user?.id);
  return Number.isInteger(id) && id > 0 ? { userId: id } : null;
}

/**
 * 三种模式，语义不同，不能合并：
 * - `read`：只看；
 * - `content`：改内容（名称/规格/分类…），受状态白名单约束（由服务层判）；
 * - `lifecycle`：状态转换（提交/发号/发布/升版/停用/恢复/报废），不看状态白名单。
 *
 * 端点的全局业务权限（如 `material.publish`）仍由 `guardWrites` 先判，这里是第二道闸。
 */
type Mode = 'read' | 'content' | 'lifecycle';
type Target = { type: ObjectType; id: number; mode: Mode };

const MATERIAL_ROUTE = /^\/md\/materials\/(\d+)(?:\/([\w\-/]+))?$/i;
const BOM_ROUTE = /^\/md\/boms\/(\d+)(?:\/([\w\-/]+))?$/i;
const MATERIAL_CHANGE_ROUTE = /^\/md\/material-changes\/(\d+)(?:\/execute)?$/i;
const BOM_CHANGE_ROUTE = /^\/md\/bom-changes\/(\d+)(?:\/execute)?$/i;
const AUDIT_ROUTE = /^\/md\/audit\/(material|bom)\/(\d+)$/i;

/** 只复制内容、不改源对象：save-as 对源只要求"可读" */
const MATERIAL_READ_ONLY_SUBPATHS = new Set(['save-as']);

 
/** 状态转换用独立模式，与内容编辑分开 */
const MATERIAL_LIFECYCLE_SUBPATHS = new Set([
  'submit', 'receive-code', 'publish', 'revise', 'disable', 'enable', 'scrap',
]);

/** 物料变更单执行只改字段 → 内容通道；BOM 变更单执行生成新版本 → 生命周期通道 */
const MATERIAL_CHANGE_EXECUTE = /\/execute$/i;

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function materialChangeTarget(db: Db, id: number): number | null {
  const row = db.prepare('SELECT mat_id FROM md_material_change WHERE id = $1').get(id) as
    | { mat_id: number }
    | undefined;
  return row ? Number(row.mat_id) : null;
}

function bomChangeTarget(db: Db, id: number): number | null {
  const row = db.prepare('SELECT bom_id FROM bom_change WHERE id = $1').get(id) as
    | { bom_id: number }
    | undefined;
  return row ? Number(row.bom_id) : null;
}

/** 解析本次请求要访问的对象；返回 null 表示不在本闸门范围内 */
export function resolveTarget(db: Db, req: Request): Target | null {
  const path = req.path.replace(/\/+$/, '') || '/';
  const method = req.method.toUpperCase();
  const write = WRITE_METHODS.has(method);

  const material = MATERIAL_ROUTE.exec(path);
  if (material) {
    const sub = (material[2] ?? '').toLowerCase();
    let mode: Mode = write ? 'content' : 'read';
    if (sub && MATERIAL_READ_ONLY_SUBPATHS.has(sub)) mode = 'read';
    else if (sub && MATERIAL_LIFECYCLE_SUBPATHS.has(sub)) mode = 'lifecycle';
    return { type: 'material', id: Number(material[1]), mode };
  }

  const bom = BOM_ROUTE.exec(path);
  if (bom) {
    const sub = (bom[2] ?? '').toLowerCase();
    const mode: Mode = !write ? 'read' : (sub === 'publish' ? 'lifecycle' : 'content');
    return { type: 'bom', id: Number(bom[1]), mode };
  }

  const matChange = MATERIAL_CHANGE_ROUTE.exec(path);
  if (matChange) {
    const materialId = materialChangeTarget(db, Number(matChange[1]));
    if (materialId === null) return null;          // 不存在：交给业务层给 404
    // 物料变更单只改字段（字段白名单内没有状态字段）→ 内容通道
    return { type: 'material', id: materialId, mode: write ? 'content' : 'read' };
  }

  const bomChange = BOM_CHANGE_ROUTE.exec(path);
  if (bomChange) {
    const bomId = bomChangeTarget(db, Number(bomChange[1]));
    if (bomId === null) return null;
    // BOM 变更单执行 = 生成新版本（等价升版）→ 生命周期通道；
    // 创建变更单只是登记，仍是内容通道。
    const executing = write && MATERIAL_CHANGE_EXECUTE.test(path);
    return { type: 'bom', id: bomId, mode: executing ? 'lifecycle' : (write ? 'content' : 'read') };
  }

  const audit = AUDIT_ROUTE.exec(path);
  if (audit) {
    return { type: audit[1].toLowerCase() as ObjectType, id: Number(audit[2]), mode: 'read' };
  }

  return null;
}

export function mdAccessGuard(db: Db) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      const target = resolveTarget(db, req);
      if (!target) return next();
      const subject = subjectOf(req);
      if (!subject) return next();                 // 无用户主体：内部通道，另行按出口保护
      if (target.mode === 'lifecycle') assertEntityLifecycle(db, subject, target.type, target.id);
      else if (target.mode === 'content') assertEntityEditable(db, subject, target.type, target.id);
      else assertEntityReadable(db, subject, target.type, target.id);
      next();
    } catch (error) {
      next(error);
    }
  };
}
