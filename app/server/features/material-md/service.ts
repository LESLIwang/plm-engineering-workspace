import type { Db } from '../../core/database';
import { AppError, CONFLICT_CODES } from '../../core/errors';
import { now } from '../../core/http';
import { allocateCode, allocateTempCode, isTempCode } from '../../core/code-engine';
import { assertUsableCategory } from './category';
import { checkDuplicate, type DupCheckResult } from './dup-check';
import { assertLegacyWritable } from './identity-guard';
import { hiddenPredicate } from '../workspace/material-visibility';
import { getDictItemName, getDictItems } from './dict';
import { randomUUID } from 'node:crypto';
import { skipExternalSyncIfAnchored, syncMaterialPublished, toSyncPayload } from './sync';

 

export type Material = {
  id: number;
  mat_code: string | null;
  code_prefix: string;
  code_ver: string;
  mat_name: string;
  mat_spec: string;
  mat_type: string;
  mat_group_id: number | null;
  sup_type: string;
  mat_prop: string;
  base_uom: string;
  stock_uom: string | null;
  ctrl_level: string;
  drawing_no: string | null;
  drawing_ver: string | null;
  brand: string | null;
  is_key_part: number;
  /** 1=是 0=否 null=历史未确认（ERP-R2 · schema v15） */
  is_fixed_asset: number | null;
  lc_stage: string;
  current_version: string | null;
  legacy_code: string | null;
  biz_attrs: string | null;
  ext_attrs: string | null;
  status: string;
  erp_synced: number;
  req_line_id: number | null;
  owner_id: number | null;
  created_by: string | null;
  created_at: string;
  updated_by: string | null;
  updated_at: string;
  deleted_at: string | null;
};

/** 物料创建输入（A 档必填） */
export type CreateMaterialInput = {
  code_prefix: string;          // 财务大类 1-9
  req_line_id?: number;         // 来源申请单明细，幂等键
  mat_name: string;
  mat_spec: string;
  mat_type: string;
  mat_group_id: number;
  sup_type: string;
  mat_prop: string;
  base_uom?: string;            // 默认 pcs
  ctrl_level: string;           // A/B/C
  lc_stage?: string;            // 默认研发
  drawing_no?: string;
  drawing_ver?: string;
  brand?: string;
  /** 是否关键件：布尔或 0/1 都收，落库前统一成 0/1（不用真值判断，`0` 也要是 0） */
  is_key_part?: boolean | number;
  legacy_code?: string;
  /** 是否固定资产：1=是 0=否 null/undefined=历史未确认（新对象由调用方显式给 0/1） */
  is_fixed_asset?: number | null;
  owner_id?: number;
  created_by?: string;
};

/** 创建物料（草稿） */
export function createMaterial(db: Db, input: CreateMaterialInput): Material {
  const at = now();
  if (input.lc_stage !== undefined && !getDictItems(db, 'LC_STAGE').some(item => item.item_code === input.lc_stage)) {
    throw AppError.badRequest('生命周期阶段不在有效字典中');
  }

  // A 档必填校验
  if (!input.code_prefix || !input.mat_name || !input.mat_spec || !input.mat_type || !input.mat_group_id || !input.sup_type || !input.mat_prop || !input.ctrl_level) {
    throw AppError.badRequest('A 档必填字段缺失');
  }

  // 分类必须是存在的末级分类：挂到中间层会让「按分类统计」失去意义。
  // 申请单、批量导入、界面建料共用同一条判定，避免三处各写一套。
  assertUsableCategory(db, input.mat_group_id, '建料');

  // 查重：名称 + 规格完全一致禁止新建
  const dup = checkDuplicate(db, input.mat_type, input.mat_name, input.mat_spec);
  if (dup.result === 'block') {
     
    throw AppError.conflict('与已有物料重复（名称+规格完全相同），禁止新建。如确认不重复，请核对名称与规格的写法。');
  }

  // 临时号（ERP 反传后替换为正式号）
  const mat_code = allocateTempCode();

  const result = db.prepare(`
    INSERT INTO md_material (
      mat_code, code_prefix, code_ver, mat_name, mat_spec, mat_type, mat_group_id,
      sup_type, mat_prop, base_uom, ctrl_level, drawing_no, drawing_ver, brand,
      is_key_part, legacy_code, status, req_line_id, owner_id, created_by, created_at, updated_at, lc_stage,
      is_fixed_asset
    ) VALUES ($1, $2, 'v2', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'draft', $16, $17, $18, $19, $20, $21, $22)
  `).run(
    mat_code, input.code_prefix, input.mat_name, input.mat_spec, input.mat_type, input.mat_group_id,
    input.sup_type, input.mat_prop, input.base_uom ?? 'pcs', input.ctrl_level,
    input.drawing_no ?? null, input.drawing_ver ?? null, input.brand ?? null,
    input.is_key_part === true || input.is_key_part === 1 ? 1 : 0, input.legacy_code ?? null,
    input.req_line_id ?? null, input.owner_id ?? null, input.created_by ?? null, at, at, input.lc_stage ?? '研发',
    input.is_fixed_asset ?? null,
  );

  return findMaterial(db, Number(result.lastInsertRowid));
}

/** 查询物料 */
export function findMaterial(db: Db, id: number): Material {
  const material = db.prepare('SELECT * FROM md_material WHERE id = $1 AND deleted_at IS NULL').get(id) as Material | undefined;
  if (!material) throw AppError.notFound('物料不存在');
  return material;
}

/** 列表查询（分页 + 筛选） */
export function listMaterials(db: Db, query: {
   
  subject?: { userId: number };
  page?: number;
  size?: number;
  keyword?: string;
  mat_type?: string;
  status?: string;
  mat_group_id?: number;
  ctrl_level?: string;
}): { items: Material[]; total: number; page: number; size: number } {
  const page = query.page ?? 1;
  const size = query.size ?? 50;
  const offset = (page - 1) * size;

  const conditions: string[] = ['deleted_at IS NULL'];
  const params: any[] = [];
  /** 追加一个绑定值并返回其 PostgreSQL 位置占位符（$1 起，与 params 下标严格对齐） */
  const bind = (value: any): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (query.keyword) {
    const kw = `%${query.keyword}%`;
    conditions.push(`(mat_code LIKE ${bind(kw)} OR mat_name LIKE ${bind(kw)} OR mat_spec LIKE ${bind(kw)})`);
  }
  if (query.mat_type) { conditions.push(`mat_type = ${bind(query.mat_type)}`); }
  if (query.status) { conditions.push(`status = ${bind(query.status)}`); }
  if (query.mat_group_id) { conditions.push(`mat_group_id = ${bind(query.mat_group_id)}`); }
  if (query.ctrl_level) { conditions.push(`ctrl_level = ${bind(query.ctrl_level)}`); }

   
  if (query.subject) {
    conditions.push(hiddenPredicate(db, query.subject, 'material', 'md_material', bind));
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  // LIMIT/OFFSET 接在 where 参数之后，编号随 params 动态推进
  const items = db.prepare(`
    SELECT * FROM md_material ${where}
    ORDER BY id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}
  `).all(...params, size, offset) as Material[];

  const total = (db.prepare(`SELECT COUNT(*) c FROM md_material ${where}`).get(...params) as { c: number }).c;

  return { items, total, page, size };
}

/** 提交申请（A 档齐全 + 查重） */
export function submitMaterial(db: Db, id: number): Material {
  assertLegacyWritable(db, id, 'submit');
  const material = findMaterial(db, id);
  if (material.status !== 'draft') throw AppError.conflict('仅草稿态物料可提交');

  // 查重
  const dup = checkDuplicate(db, material.mat_type, material.mat_name, material.mat_spec, id);
  if (dup.result === 'block') {
    throw AppError.conflict('与已有物料重复（名称+规格完全相同），禁止提交。');
  }

  // 状态流转：draft → pending_code
  db.prepare('UPDATE md_material SET status = $1, updated_at = $2 WHERE id = $3').run('pending_code', now(), id);

  return findMaterial(db, id);
}

/** 编码反传（幂等键 = 物料 ID） */
export function receiveCode(db: Db, id: number, matCode: string): Material {
   
  return db.transaction(() => {
    // 回执/编码回填也是旧入口：新模型对象的 mat_code 永远不该被写
    assertLegacyWritable(db, id, 'receive-code');
    const material = findMaterial(db, id);

    // 幂等：如果已有正式编码且相同，直接返回（无论当前状态）
    if (material.mat_code === matCode) return material;

    if (material.status !== 'pending_code') throw AppError.conflict('仅 pending_code 状态可接收编码');

    // 校验编码格式
    if (!/^[1-9]\d{10}$/.test(matCode)) {
      throw AppError.badRequest(`编码格式错误：${matCode}，应为 1 位财务大类 + 10 位流水`);
    }

    const reserved = db.prepare(
      'SELECT id, line_id, material_id FROM md_req_code_receipt WHERE issued_code = $1',
    ).get(matCode) as { id: number; line_id: number; material_id: number | null } | undefined;
    const linkedLineId = material.req_line_id === null ? null : Number(material.req_line_id);
    if (reserved) {
      const mine = reserved.material_id !== null && Number(reserved.material_id) === id;
      const sameLineUnmaterialized = reserved.material_id === null && linkedLineId !== null
        && linkedLineId === Number(reserved.line_id);
      if (!mine && !sameLineUnmaterialized) {
        // 不点名占用方（可能无权查看），只说事实
        throw AppError.conflict('该编码已被其它单据预留，未改动任何数据');
      }
    }

    // 校验编码唯一性
    if (db.prepare('SELECT 1 FROM md_material WHERE mat_code = $1 AND id != $2').get(matCode, id)) {
      throw AppError.conflict(`编码 ${matCode} 已被占用`);
    }

    // 替换临时号为正式号，状态流转：pending_code → active
    const at = now();
    db.prepare('UPDATE md_material SET mat_code = $1, status = $2, erp_synced = 1, updated_at = $3 WHERE id = $4')
      .run(matCode, 'active', at, id);

    // 若这个号属于本明细的预留：补上落料指针（不新建物料、不改明细）
    if (reserved && reserved.material_id === null && linkedLineId !== null
      && linkedLineId === Number(reserved.line_id)) {
      db.prepare('UPDATE md_req_code_receipt SET material_id = $1, materialized_at = $2 WHERE id = $3')
        .run(id, at, reserved.id);
    }

    return findMaterial(db, id);
  }).immediate();
}

/** 发布（active 状态下，生成版本） */
export function publishMaterial(db: Db, id: number, operator: string): Material {
  // 三条硬约束（状态 / 正式编码 / 未发布过）全部写在 previewImpact 里，
  // 这里只做一次统一断言 —— 原先三条规则分散在两处，改一处忘一处就分叉了。
  assertLegacyWritable(db, id, 'publish');
  assertActionAllowed(db, id, 'publish');
  const material = findMaterial(db, id);

   
  const version = material.current_version ?? 'A010';
  const at = now();

  db.transaction(() => {
    // 创建版本记录
    db.prepare(`
      INSERT INTO md_material_version (mat_id, version, is_current, status, created_at)
      VALUES ($1, $2, 1, 'current', $3)
    `).run(id, version, at);

    // 更新物料当前版本
    db.prepare('UPDATE md_material SET current_version = $1, updated_at = $2 WHERE id = $3').run(version, at, id);
  })();

  // 发布状态同步：事务外、不 await —— 同步失败绝不影响发布结果（见 docs/API对接说明.md）
  const published = findMaterial(db, id);
  if (published.mat_code && !skipExternalSyncIfAnchored(db, 'material', published.id)) {
    void syncMaterialPublished(toSyncPayload(published));
  }
  return published;
}

/** 升版（强制版本切换单） */
export function reviseMaterial(db: Db, id: number, input: {
  reason: string;
  stock_qty: number;
  wip_qty: number;
  intransit_qty: number;
  disposition: string;
  operator: string;
}): Material {
  // 原先只判断"有没有版本号"，没判断状态 —— 已停用/已报废的物料照样能升版。
  // 现在与预览同源：只有已发号（active）的物料可升版。
  assertLegacyWritable(db, id, 'revise');
  assertActionAllowed(db, id, 'revise');
  const material = findMaterial(db, id);
  // assertActionAllowed 已保证 active + 有版本号；这里再取一次是为了让类型收窄，
  // 不是为了重复判断（真正的规则只有 previewImpact 一处）。
  const currentVersion = material.current_version;
  if (!currentVersion) throw AppError.conflict('该物料尚未发布，无法升版');

  // 计算新版本号
  const currentNum = Number(currentVersion.slice(1));
  const newVersion = `A${String(currentNum + 10).padStart(3, '0')}`;

  const at = now();

  db.transaction(() => {
    // 创建版本切换单（强制）
    const switchResult = db.prepare(`
      INSERT INTO md_version_switch (mat_id, from_ver, to_ver, switch_date, operator, reason, stock_qty, wip_qty, intransit_qty, disposition, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    `).run(id, currentVersion, newVersion, at, input.operator, input.reason, input.stock_qty, input.wip_qty, input.intransit_qty, input.disposition, at);

    // 旧版本标记为历史
    db.prepare('UPDATE md_material_version SET is_current = 0, status = $1 WHERE mat_id = $2 AND is_current = 1').run('history', id);

    // 创建新版本
    db.prepare(`
      INSERT INTO md_material_version (mat_id, version, is_current, switch_id, change_reason, status, created_at)
      VALUES ($1, $2, 1, $3, $4, 'current', $5)
    `).run(id, newVersion, switchResult.lastInsertRowid, input.reason, at);

    // 更新物料当前版本
    db.prepare('UPDATE md_material SET current_version = $1, updated_at = $2 WHERE id = $3').run(newVersion, at, id);
  })();

  // 升版同样属于"发布状态"：事务外、不 await
  const revised = findMaterial(db, id);
  if (revised.mat_code && !skipExternalSyncIfAnchored(db, 'material', revised.id)) {
    void syncMaterialPublished(toSyncPayload(revised));
  }
  return revised;
}

/** 停用 */
export function disableMaterial(db: Db, id: number): Material {
  assertLegacyWritable(db, id, 'disable');
  assertActionAllowed(db, id, 'disable');
  db.prepare('UPDATE md_material SET status = $1, updated_at = $2 WHERE id = $3').run('disabled', now(), id);
  return findMaterial(db, id);
}

/** 恢复使用：报废是终态，只有停用物料可以恢复。 */
export function enableMaterial(db: Db, id: number): Material {
  assertLegacyWritable(db, id, 'enable');
  const material = findMaterial(db, id);
  if (material.status !== 'disabled') throw AppError.conflict('仅停用物料可恢复使用');
  db.prepare('UPDATE md_material SET status = $1, updated_at = $2 WHERE id = $3').run('active', now(), id);
  return findMaterial(db, id);
}

/** 报废（终态不可逆） */
export function scrapMaterial(db: Db, id: number): Material {
  assertLegacyWritable(db, id, 'scrap');
  assertActionAllowed(db, id, 'scrap');
  db.prepare('UPDATE md_material SET status = $1, updated_at = $2 WHERE id = $3').run('scrapped', now(), id);
  return findMaterial(db, id);
}

 
export type ImpactBlock = { level: '拦截' | '提示'; text: string };
export type ImpactResult = {
  action: string;
  blocked: boolean;
  blocks: ImpactBlock[];
  references: Array<{ kind: string; label: string; qty: number }>;
  referenceCount: number;
};

 
export type MaterialVersionRow = {
  id: number;
  version: string;
  is_current: number;
  status: string;
  drawing_no: string | null;
  drawing_ver: string | null;
  change_reason: string | null;
  created_at: string;
  switch_info: {
    from_ver: string;
    to_ver: string;
    switch_date: string;
    operator: string;
    reason: string;
    stock_qty: number;
    wip_qty: number;
    intransit_qty: number;
    disposition: string;
  } | null;
};

export function listMaterialVersions(db: Db, id: number): MaterialVersionRow[] {
  findMaterial(db, id);   // 不存在则 404，避免返回空数组让人以为"这料没有版本"
  const rows = db.prepare(`
    SELECT v.id, v.version, v.is_current, v.status, v.drawing_no, v.drawing_ver,
           v.change_reason, v.created_at,
           s.from_ver, s.to_ver, s.switch_date, s.operator, s.reason AS switch_reason,
           s.stock_qty, s.wip_qty, s.intransit_qty, s.disposition
      FROM md_material_version v
      LEFT JOIN md_version_switch s ON s.id = v.switch_id
     WHERE v.mat_id = $1
     ORDER BY v.version DESC
  `).all(id) as Array<Record<string, any>>;

  return rows.map((row) => ({
    id: row.id,
    version: row.version,
    is_current: row.is_current,
    status: row.status,
    drawing_no: row.drawing_no ?? null,
    drawing_ver: row.drawing_ver ?? null,
    change_reason: row.change_reason ?? null,
    created_at: row.created_at,
    switch_info: row.from_ver
      ? {
          from_ver: row.from_ver,
          to_ver: row.to_ver,
          switch_date: row.switch_date,
          operator: row.operator,
          reason: row.switch_reason,
          stock_qty: row.stock_qty,
          wip_qty: row.wip_qty,
          intransit_qty: row.intransit_qty,
          disposition: row.disposition,
        }
      : null,
  }));
}

/** 预览与执行共用的动作集合。'obsolete' 是「停用或报废」的统称，保留向后兼容。 */
export type ImpactAction = 'publish' | 'revise' | 'disable' | 'scrap' | 'obsolete';
const IMPACT_ACTIONS: readonly string[] = ['publish', 'revise', 'disable', 'scrap', 'obsolete'];

/** 被哪些 BOM 引用：已发布的算硬拦截，草稿的只算提示。 */
type BomReference = {
  bom_no: string; version: string; status: string; qty: number;
  mat_code: string | null; mat_name: string;
};

function collectBomReferences(db: Db, id: number): BomReference[] {
  return db.prepare(`
    SELECT h.bom_no, h.version, h.status, l.qty, m.mat_code, m.mat_name
      FROM bom_line l
      JOIN bom_header h ON h.id = l.bom_id
      JOIN md_material m ON m.id = h.parent_mat_id
     WHERE l.child_mat_id = $1 AND h.deleted_at IS NULL
     ORDER BY CASE h.status WHEN 'released' THEN 0 ELSE 1 END, h.bom_no
  `).all(id) as BomReference[];
}

 
export function previewImpact(db: Db, id: number, action: string): ImpactResult {
  if (!IMPACT_ACTIONS.includes(action)) {
    throw AppError.badRequest('未知动作：仅支持 publish（发布）/ revise（升版）/ disable（停用）/ scrap（报废）/ obsolete（停用或报废）');
  }
  const material = findMaterial(db, id);
  const blocks: ImpactBlock[] = [];
  const status = material.status;

  const refs = collectBomReferences(db, id);
  const released = refs.filter((row) => row.status === 'released');
  const drafts = refs.filter((row) => row.status !== 'released');
  const references = refs.map((row) => ({
    kind: row.status === 'released' ? '已发布 BOM' : '草稿 BOM',
    label: `${row.mat_code ?? ''} ${row.mat_name} / ${row.bom_no} ${row.version}`.replace(/\s+/g, ' ').trim(),
    qty: row.qty,
  }));

  /** 引用检查：已发布＝硬拦截，草稿＝提示 */
  const checkReferences = (verb: string) => {
    if (released.length > 0) {
      blocks.push({ level: '拦截', text: `仍被 ${released.length} 处已发布 BOM 引用，${verb}会被拒绝。要先处理引用方。` });
    }
    if (drafts.length > 0) {
      blocks.push({ level: '提示', text: `还有 ${drafts.length} 处草稿 BOM 引用，${verb}后这些 BOM 将无法发布。` });
    }
  };

  if (action === 'disable') {
    if (status === 'scrapped') blocks.push({ level: '拦截', text: '该物料已报废，不能停用。' });
    else if (status === 'draft') blocks.push({ level: '拦截', text: '草稿物料不能停用。' });
    else if (status === 'pending_code') blocks.push({ level: '拦截', text: '尚未取得 ERP 编码的物料不能停用。' });
    else if (status === 'disabled') blocks.push({ level: '拦截', text: '该物料已是停用状态。' });
    checkReferences('停用');
  }

  if (action === 'scrap') {
    if (status === 'scrapped') blocks.push({ level: '拦截', text: '该物料已报废，终态不可逆。' });
    else if (status === 'draft') blocks.push({ level: '拦截', text: '草稿物料不能报废：尚未取得正式编码，直接废弃即可，不需要走报废。' });
     
    // （审计 material/6，reason「引用件报废应被拒」）。未拿到正式编码就没有正式身份，
    // 与草稿同理，直接废弃即可；一旦报废就是终态，不能靠"以为会被拒"兜底。
    else if (status === 'pending_code') blocks.push({ level: '拦截', text: '尚未取得 ERP 编码的物料不能报废：还没有正式身份，直接废弃即可，不需要走报废。' });
    checkReferences('报废');
  }

  if (action === 'obsolete') {
    if (status === 'scrapped') blocks.push({ level: '拦截', text: '该物料已报废，终态不可逆。' });
    else if (status === 'draft') blocks.push({ level: '拦截', text: '草稿物料不能停用或报废。' });
    // 与 scrap 同源：待发号既不能停用也不能报废（停用分支本来就拦 pending_code，这里补齐）。
    else if (status === 'pending_code') blocks.push({ level: '拦截', text: '尚未取得 ERP 编码的物料不能停用或报废。' });
    checkReferences('停用或报废');
  }

  if (action === 'publish') {
    if (status === 'draft') blocks.push({ level: '拦截', text: '草稿不能直接发布：请先提交申请，等 ERP 发号回传后再发布。' });
    else if (status === 'pending_code') blocks.push({ level: '拦截', text: '尚未取得 ERP 编码，不能发布。' });
    else if (status === 'disabled') blocks.push({ level: '拦截', text: '已停用的物料不能发布。' });
    else if (status === 'scrapped') blocks.push({ level: '拦截', text: '已报废的物料不能发布。' });

    if (!material.mat_code || isTempCode(material.mat_code)) {
      blocks.push({ level: '拦截', text: '临时号不可发布，需先获取正式编码。' });
    }
    if (material.current_version) {
      blocks.push({ level: '拦截', text: `该物料已发布过（当前版本 ${material.current_version}），要改版请走升版流程。` });
    }
    if (released.length > 0) {
      blocks.push({ level: '提示', text: `该物料已被 ${released.length} 处已发布 BOM 引用。` });
    }
  }

  if (action === 'revise') {
    if (status !== 'active') blocks.push({ level: '拦截', text: '只有已发号（active）状态的物料可以升版。' });
    if (released.length > 0) {
      blocks.push({ level: '提示', text: `${released.length} 处已发布 BOM 引用了当前版本，升版后需评估这些 BOM 是否跟版。` });
    }
  }

  return {
    action,
    blocked: blocks.some((block) => block.level === '拦截'),
    blocks,
    references,
    referenceCount: refs.length,
  };
}

/**
 * 执行侧统一断言：预览里任何一条「拦截」都直接变成 409。
 *
 * 这样「预览说不能做」与「执行会被拒」在结构上不可能分叉。
 * 之所以不用各函数自己写 if：P0 就是这么来的 —— 预览写了引用检查，执行没写。
 */
export function assertActionAllowed(db: Db, id: number, action: ImpactAction): void {
  const impact = previewImpact(db, id, action);
  const hard = impact.blocks.find((block) => block.level === '拦截');
  if (hard) throw AppError.conflict(hard.text);
}

/** 更新物料（仅草稿态可改） */
export function updateMaterial(
  db: Db,
  id: number,
  input: Partial<CreateMaterialInput>,
  options: { expectUpdatedAt?: string } = {},
): Material {
  assertLegacyWritable(db, id, 'update');
  const material = findMaterial(db, id);
  if (material.status !== 'draft') throw AppError.conflict('仅草稿态物料可修改');
  if (input.lc_stage !== undefined && !getDictItems(db, 'LC_STAGE').some(item => item.item_code === input.lc_stage)) {
    throw AppError.badRequest('生命周期阶段不在有效字典中');
  }

  // 乐观锁：调用方带上"我是基于哪一版改的"，与库里不一致就拒绝。
  // 没有这层，两个人在各自页面同时改同一物料，后保存的会静默覆盖前一个人 —— 而且没人知道。
  if (options.expectUpdatedAt && material.updated_at !== options.expectUpdatedAt) {
    // 乐观锁冲突必须带稳定机器码：前端据 code 打开对比面板，不按中文文案猜
    throw AppError.conflict(
      `该物料已被他人修改（你基于 ${options.expectUpdatedAt}，当前为 ${material.updated_at}），请刷新后重新编辑，避免覆盖同事的改动。`,
      undefined,
      CONFLICT_CODES.materialVersion,
    );
  }

  // 如果改了名称或规格，重新查重
  if (input.mat_name || input.mat_spec) {
    const dup = checkDuplicate(db, input.mat_type ?? material.mat_type, input.mat_name ?? material.mat_name, input.mat_spec ?? material.mat_spec, id);
    if (dup.result === 'block') {
      throw AppError.conflict('修改后的名称+规格与已有物料重复，禁止修改。');
    }
  }

  const fields: string[] = [];
  const values: any[] = [];
  const allowed = ['code_prefix', 'mat_name', 'mat_spec', 'mat_type', 'mat_group_id', 'sup_type', 'mat_prop', 'base_uom', 'ctrl_level', 'drawing_no', 'drawing_ver', 'brand', 'is_key_part', 'legacy_code', 'lc_stage', 'is_fixed_asset'];
   
  for (const key of allowed) {
    const raw = input[key as keyof CreateMaterialInput];
    if (raw !== undefined) {
      fields.push(`${key} = $${values.length + 1}`);
      values.push(typeof raw === 'boolean' ? (raw ? 1 : 0) : raw);
    }
  }
  if (!fields.length) return material;

  fields.push(`updated_at = $${values.length + 1}`);
  values.push(now());
  const idPlaceholder = `$${values.length + 1}`;
  values.push(id);
  // WHERE 里再比一次 updated_at：即使上面那步判断与实际写入之间挤进了别人的改动，这里也会写 0 行
  const versionGuard = options.expectUpdatedAt ? ` AND updated_at = $${values.length + 1}` : '';
  if (options.expectUpdatedAt) values.push(options.expectUpdatedAt);
  const result = db
    .prepare(`UPDATE md_material SET ${fields.join(', ')} WHERE id = ${idPlaceholder}${versionGuard}`)
    .run(...values);

  if (result.changes === 0) {
    throw AppError.conflict('保存失败：该物料在你编辑期间被他人改过，请刷新后重试。');
  }

  return findMaterial(db, id);
}
