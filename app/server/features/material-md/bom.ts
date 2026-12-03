import type { Db } from '../../core/database';
import { AppError, CONFLICT_CODES } from '../../core/errors';
import { now } from '../../core/http';
import { isTempCode } from '../../core/code-engine';
import { findMaterial } from './service';
import { skipExternalSyncIfAnchored, syncBomPublished, toBomSyncPayload } from './sync';

 

export type BomHeader = {
  id: number;
  bom_no: string;
  parent_mat_id: number;
  bom_type: string;
  version: string;
  lc_stage: string;
  base_qty: number;
  base_uom: string;
  status: string;
  source_bom_id: number | null;
  effective_from: string | null;
  effective_to: string | null;
  project_no: string | null;
  erp_synced: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

export type BomLine = {
  id: number;
  bom_id: number;
  seq: number;
  level_path: string;
  child_mat_id: number;
  qty: number;
  qty_uom: string;
  loss_rate: number;
  item_type: string;
  subs_group: string | null;
  subs_priority: number | null;
  position_no: string | null;
  /** 发布快照（发布时写入，草稿为 null）：子件当时的版本 */
  child_version: string | null;
  /** 发布快照：子件当时的名称 */
  child_name: string | null;
  /** 发布快照：子件当时的规格 */
  child_spec: string | null;
   
  pinned_version: string | null;
  remark: string | null;
  // ↓ 以下为联表带出的子件实时信息，不是 bom_line 的列（列表展示用，不参与写入）
  /** 子件料号 */
  mat_code?: string | null;
  /** 子件名称 */
  mat_name?: string | null;
  /** 子件规格 */
  mat_spec?: string | null;
  /** 子件当前版本 */
  current_version?: string | null;
  /** 此行读取时对应的 BOM 结构版本戳，编辑与删除时原样带回。 */
  bom_updated_at?: string;
};

/**
 * BOM 类型 → 编号后缀。
 *
 * EBOM 不加后缀，是为了不动既有编号（历史 BOM 都是 `BOM-料号-版本`）。
 * 其余类型必须带后缀，否则同一父项、同一版本的 EBOM 与 MBOM 会生成同一个
 * `bom_no`，而 `bom_header.bom_no` 上有 UNIQUE 约束 —— 转 MBOM 时会直接报
 * 数据库唯一约束错误，且错误信息对用户毫无意义。
 */
const BOM_TYPE_SUFFIX: Record<string, string> = {
  EBOM: '',
  MBOM: '-MBOM',
  PACKAGE: '-PKG',
};

/**
 * 生成 BOM 编号：`BOM-{父项料号}-{版本}` + 类型后缀。
 *
 * 编号里带类型段是硬要求：EBOM→MBOM 转换、BOM 变更单升版都走这里，
 * 保证「同父项 + 同版本 + 同类型」才有唯一编号，不同类型可共存。
 */
export function generateBomNo(db: Db, parentMatId: number, version: string, bomType = 'EBOM'): string {
  const parent = findMaterial(db, parentMatId);
  const suffix = BOM_TYPE_SUFFIX[bomType] ?? `-${bomType}`;
  return `BOM-${parent.mat_code}-${version}${suffix}`;
}

/**
 * 编号占用检查：把数据库的 UNIQUE 报错翻译成人话。
 * 不拦的话，用户看到的是 `SQLITE_CONSTRAINT_UNIQUE`，没人知道该怎么办。
 */
export function assertBomNoAvailable(db: Db, bomNo: string, bomType: string, version: string): void {
  const exists = db.prepare('SELECT id, status FROM bom_header WHERE bom_no = $1').get(bomNo) as
    | { id: number; status: string }
    | undefined;
  if (!exists) return;
  throw AppError.conflict(
    `该父项已有 ${bomType} 版本 ${version}（编号 ${bomNo}，状态 ${exists.status}），不能重复创建。`
    + '要改结构请在原 BOM 上走变更单升版；要保留并行方案请换一个版本号。',
  );
}

/** 创建 BOM 主档 */
export function createBom(db: Db, input: {
  parent_mat_id: number;
  bom_type?: string;
  version?: string;
  lc_stage?: string;
  base_qty?: number;
  base_uom?: string;
  source_bom_id?: number;
  project_no?: string;
  created_by?: string;
}): BomHeader {
  const parent = findMaterial(db, input.parent_mat_id);
  if (!parent.mat_code || isTempCode(parent.mat_code)) {
    throw AppError.conflict('父项必须为正式编码（不可为 TMP-）');
  }

  const version = input.version ?? 'A010';
  const bomType = input.bom_type ?? 'EBOM';
  const bomNo = generateBomNo(db, input.parent_mat_id, version, bomType);
  assertBomNoAvailable(db, bomNo, bomType, version);
  const at = now();

  const result = db.prepare(`
    INSERT INTO bom_header (
      bom_no, parent_mat_id, bom_type, version, lc_stage, base_qty, base_uom,
      status, source_bom_id, project_no, created_by, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft', $8, $9, $10, $11, $12)
  `).run(
    bomNo,
    input.parent_mat_id,
    bomType,
    version,
    input.lc_stage ?? '研发',
    input.base_qty ?? 1,
    input.base_uom ?? parent.base_uom,
    input.source_bom_id ?? null,
    input.project_no ?? null,
    input.created_by ?? null,
    at, at,
  );

  return findBom(db, Number(result.lastInsertRowid));
}

/** 查询 BOM */
/** 查某物料名下的全部 BOM（界面"打开该物料的 BOM"要靠它，而不是凭 id 猜） */
export function listBomsByParent(db: Db, parentMatId: number): BomHeader[] {
  return db.prepare(
    'SELECT * FROM bom_header WHERE parent_mat_id = $1 AND deleted_at IS NULL ORDER BY id DESC',
  ).all(parentMatId) as BomHeader[];
}

export function findBom(db: Db, id: number): BomHeader {
  const bom = db.prepare('SELECT * FROM bom_header WHERE id = $1 AND deleted_at IS NULL').get(id) as BomHeader | undefined;
  if (!bom) throw AppError.notFound('BOM 不存在');
  return bom;
}

/**
 * 结构变更后刷新 BOM 头的版本戳。
 * 不刷的话，`updated_at` 永远停在创建时间，界面拿它做乐观锁就永远不冲突 —— 等于没有保护。
 */
export function touchBom(db: Db, bomId: number): void {
  const previous = findBom(db, bomId).updated_at;
  const at = new Date(Math.max(Date.now(), (Date.parse(previous) || 0) + 1)).toISOString();
  db.prepare('UPDATE bom_header SET updated_at = $1 WHERE id = $2').run(at, bomId);
}

function assertBomVersion(bom: BomHeader, expected?: string): void {
  if (expected !== undefined && (typeof expected !== 'string' || !expected)) throw AppError.badRequest('BOM 版本戳格式错误');
  if (expected !== undefined && bom.updated_at !== expected) {
    // 稳定机器码：BomEditor 只认 code，不把其他业务 409（状态非法等）误判成版本冲突
    throw AppError.conflict('BOM 在你编辑期间已被修改，请核对最新内容后重试；本次输入未保存。', undefined, CONFLICT_CODES.bomVersion);
  }
}

/** 按料号找物料：界面上「输入料号直接加进 BOM」走这条 */
export function findMaterialByCode(db: Db, code: string) {
  const trimmed = String(code ?? '').trim();
  if (!trimmed) throw AppError.badRequest('料号不能为空');
  const row = db.prepare('SELECT id FROM md_material WHERE mat_code = $1').get(trimmed) as { id: number } | undefined;
  if (!row) throw AppError.notFound(`料号「${trimmed}」不存在，请核对后重试`);
  return findMaterial(db, row.id);
}

/** 添加 BOM 行（同层重复自动合并） */
export function addBomLine(db: Db, bomId: number, input: {
  /** 二选一：给 id 或给料号。料号写法是给"手上有清单、直接敲料号"的场景用的 */
  child_mat_id?: number;
  mat_code?: string;
  qty: number;
  qty_uom?: string;
  loss_rate?: number;
  item_type?: string;
  subs_group?: string;
  subs_priority?: number;
  position_no?: string;
  remark?: string;
  parent_level_path?: string;
}): BomLine {
  const bom = findBom(db, bomId);
  if (bom.status !== 'draft') throw AppError.conflict('已发布 BOM 不可直接编辑');

  const child = input.mat_code
    ? findMaterialByCode(db, input.mat_code)
    : findMaterial(db, Number(input.child_mat_id));

  // 同层重复判断 → seq 取号 → 插入，必须是一个原子动作。
  // 拆开写的话，两个人同时加行会算出同一个 seq，level_path 撞在一起，
  // 后面按 level_path 还原树形结构就会串行错乱。
  // 当前单进程 + 同步驱动下不会真交错，但一旦改成多进程或异步驱动就会暴露，
  // 而且"读-改-写"写法本身就是错的，不该靠运行时特性兜着。
  return db.transaction(() => {
    // 同层重复检查：同一父节点下同一子件
    // parent_level_path 为空 = 顶层行；非空 = 该父节点下的直接子行
    const parentPath = input.parent_level_path ?? '';
    const siblings = db.prepare(`
      SELECT * FROM bom_line WHERE bom_id = $1 AND child_mat_id = $2
    `).all(bomId, child.id) as BomLine[];

    const existing = siblings.find((line) => {
      const parts = line.level_path.split('.');
      if (parentPath === '') {
        // 顶层行：level_path 不含 '.'
        return parts.length === 1;
      }
      // 该父节点下的直接子行：level_path = parentPath + '.' + seq
      return parts.length === parentPath.split('.').length + 1 && line.level_path.startsWith(parentPath + '.');
    });

    if (existing) {
      // 原子自增：写 `qty = qty + ?`，而不是"读出来加完再写回绝对值"。
      // 后者在两个人同时加同一子件时会丢掉一次累加（写回的值都是基于旧基数算的）。
      db.prepare('UPDATE bom_line SET qty = qty + $1 WHERE id = $2').run(input.qty, existing.id);
      touchBom(db, bomId);
      return db.prepare('SELECT * FROM bom_line WHERE id = $1').get(existing.id) as BomLine;
    }

    // 计算 seq 和 level_path
    const maxSeq = (db.prepare('SELECT MAX(seq) c FROM bom_line WHERE bom_id = $1').get(bomId) as { c: number }).c ?? 0;
    const seq = maxSeq + 1;
    const level_path = parentPath ? `${parentPath}.${seq}` : String(seq);

    const result = db.prepare(`
      INSERT INTO bom_line (
        bom_id, seq, level_path, child_mat_id, qty, qty_uom, loss_rate,
        item_type, subs_group, subs_priority, position_no, remark
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
    `).run(
      bomId, seq, level_path, child.id, input.qty,
      input.qty_uom ?? child.base_uom,
      input.loss_rate ?? 0,
      input.item_type ?? 'normal',
      input.subs_group ?? null,
      input.subs_priority ?? null,
      input.position_no ?? null,
      input.remark ?? null,
    );

    touchBom(db, bomId);
    return db.prepare('SELECT * FROM bom_line WHERE id = $1').get(Number(result.lastInsertRowid)) as BomLine;
  })();
}

/** 查询 BOM 行（联表带出子件料号/名称/规格/当前版本，界面直接展示，不用再逐行查） */
export function listBomLines(db: Db, bomId: number): BomLine[] {
  return db.prepare(`
    SELECT l.*, m.mat_code, m.mat_name, m.mat_spec, m.current_version, h.updated_at AS bom_updated_at
    FROM bom_line l
    JOIN bom_header h ON h.id = l.bom_id
    LEFT JOIN md_material m ON m.id = l.child_mat_id
    WHERE l.bom_id = $1
    ORDER BY l.level_path
  `).all(bomId) as BomLine[];
}

/** 查询单行（同上，带子件信息） */
export function findBomLine(db: Db, bomId: number, lineId: number): BomLine {
  const line = db.prepare(`
    SELECT l.*, m.mat_code, m.mat_name, m.mat_spec, m.current_version, h.updated_at AS bom_updated_at
    FROM bom_line l
    JOIN bom_header h ON h.id = l.bom_id
    LEFT JOIN md_material m ON m.id = l.child_mat_id
    WHERE l.bom_id = $1 AND l.id = $2
  `).get(bomId, lineId) as BomLine | undefined;
  if (!line) throw AppError.notFound('BOM 行不存在');
  return line;
}

/**
 * 修改一行（数量 / 损耗率 / 位号 / 备注 / 单位 / 指定版本）。
 *
 * 只允许草稿改：已发布的 BOM 是不可变的历史，改它等于改写归档记录。
 * 允许改的字段是白名单，子件本体不允许在这里换 —— 换料要先删再加，
 * 这样"删了什么、加了什么"在操作记录里是两件事，不会被一次编辑悄悄掩盖。
 */
export function updateBomLine(db: Db, bomId: number, lineId: number, input: {
  qty?: number;
  loss_rate?: number;
  position_no?: string | null;
  remark?: string | null;
  qty_uom?: string;
  pinned_version?: string | null;
  expected_updated_at?: string;
}): BomLine {
  return db.transaction(() => {
  const bom = findBom(db, bomId);
  if (bom.status !== 'draft') throw AppError.conflict('已发布 BOM 不可编辑，如需变更请走 BOM 变更单');
  assertBomVersion(bom, input.expected_updated_at);

  const line = findBomLine(db, bomId, lineId);

  if (input.qty !== undefined && !(Number(input.qty) > 0)) {
    throw AppError.badRequest('数量必须大于 0');
  }
  if (input.loss_rate !== undefined && !(Number(input.loss_rate) >= 0)) {
    throw AppError.badRequest('损耗率不能为负数');
  }

   
   
  // 版本号看着对、生产依据却是错的。在补出版本内容快照之前，只允许"指定为当前版本"，
  // 其余一律拒绝：宁可这个功能暂时不可用，也不能让它导出错数据。
  if (input.pinned_version !== undefined && input.pinned_version !== null) {
    const child = findMaterial(db, line.child_mat_id);
    const current = child.current_version ?? '';
    if (input.pinned_version !== current) {
      throw AppError.badRequest(
        `暂不支持指定历史版本：系统尚未保存各版本的名称与规格，`
        + `指定「${input.pinned_version}」会导出「${input.pinned_version} 的版本号 + 当前版本的规格」这种错配数据。`
        + `当前可指定的版本只有「${current || '（未发布）'}」。`,
      );
    }
  }

  const fields: string[] = [];
  const values: unknown[] = [];
  const allowed: Array<keyof typeof input> = ['qty', 'loss_rate', 'position_no', 'remark', 'qty_uom', 'pinned_version'];
  for (const key of allowed) {
    if (input[key] !== undefined) {
      fields.push(`${key} = $${values.length + 1}`);
      values.push(input[key]);
    }
  }
  if (!fields.length) return findBomLine(db, bomId, lineId);

  values.push(lineId);
  db.prepare(`UPDATE bom_line SET ${fields.join(', ')} WHERE id = $${values.length}`).run(...values);
  touchBom(db, bomId);
  return findBomLine(db, bomId, lineId);
  })();
}

/**
 * 删除一行及其下属所有层级。
 *
 * 物化路径的好处就在这里：删一颗子件，它下面的整棵子树得一起走，
 * 否则会留下 level_path 指向已删除父节点的孤儿行，展开时凭空多出一层。
 * 返回被删行数，便于界面提示"同时删除了 N 个下级"。
 */
export function deleteBomLine(db: Db, bomId: number, lineId: number, expectedUpdatedAt?: string): { deleted: number } {
  return db.transaction(() => {
  const bom = findBom(db, bomId);
  if (bom.status !== 'draft') throw AppError.conflict('已发布 BOM 不可编辑，如需变更请走 BOM 变更单');
  assertBomVersion(bom, expectedUpdatedAt);

  const line = findBomLine(db, bomId, lineId);

    const descendants = db.prepare(`
      SELECT id FROM bom_line WHERE bom_id = $1 AND (id = $2 OR level_path LIKE $3)
    `).all(bomId, lineId, `${line.level_path}.%`) as Array<{ id: number }>;
    const ids = descendants.map((row) => row.id);
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(', ');
    db.prepare(`DELETE FROM bom_line WHERE id IN (${placeholders})`).run(...ids);
    touchBom(db, bomId);
    return { deleted: ids.length };
  })();
}

/** 六项必检 */
export function validateBom(db: Db, bomId: number): { passed: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const lines = listBomLines(db, bomId);

  // 行号用「在列表里的位置」，不是数据库主键。
   
  // 提示却说「行 8」——因为 id 是全局自增。用户按提示找行会找不到，反而以为系统错了。
  let rowNo = 0;

  for (const line of lines) {
    rowNo += 1;
    const child = findMaterial(db, line.child_mat_id);

    // 1. 子件全部已发号
    if (!child.mat_code || isTempCode(child.mat_code)) {
      errors.push(`第 ${rowNo} 行：子件「${child.mat_name}」为临时号或未发号`);
    }

    // 2. 子件可用
    if (child.status === 'disabled' || child.status === 'scrapped') {
      errors.push(`第 ${rowNo} 行：子件「${child.mat_name}」已停用或报废`);
    }

    // 3. 用量合法
    if (line.qty <= 0) {
      errors.push(`第 ${rowNo} 行：用量 ${line.qty} 不合法`);
    }

    // 4. 单位一致
    if (line.qty_uom !== child.base_uom) {
      errors.push(`第 ${rowNo} 行：单位 ${line.qty_uom} 与子件基本单位 ${child.base_uom} 不一致`);
    }
  }

  // 5. 无循环引用
  const cycle = detectCycle(db, bomId);
  if (cycle) {
    errors.push(`循环引用：${cycle}`);
  }

  // 6. 无重复子件（同层）
  // 已在 addBomLine 时自动合并，此处只警告
  const duplicates = findDuplicates(lines);
  for (const dup of duplicates) {
    warnings.push(`同层重复子件：${dup}（已自动合并）`);
  }

  return { passed: errors.length === 0, errors, warnings };
}

 
function detectCycle(db: Db, bomId: number): string | null {
  const ids = findCycleIds(db, bomId);
  if (!ids) return null;

  const codeOf = db.prepare('SELECT mat_code, mat_name FROM md_material WHERE id = $1');
  const label = (id: number) => {
    const row = codeOf.get(id) as { mat_code: string | null; mat_name: string } | undefined;
    if (!row) return `物料#${id}`;
    return `${row.mat_code ?? '（未发号）'} ${row.mat_name}`;
  };
  return ids.map(label).join(' → ');
}

/**
 * 环路涉及的物料 id（从本 BOM 父项出发能绕回自身的路径）。
 * 校验/发布的错误信息会把这些物料的名称写出去，所以调用方要按这批 id 判权限。
 */
export function bomCycleMaterialIds(db: Db, bomId: number): number[] {
  return findCycleIds(db, bomId) ?? [];
}

/** 在"父物料 → 子物料"图上找一条回到起点的环；返回路径上的 id，找不到返回 null */
function findCycleIds(db: Db, bomId: number): number[] | null {
  const bom = findBom(db, bomId);

  const edges = new Map<number, number[]>();
  const headers = db.prepare(
    'SELECT id, parent_mat_id FROM bom_header WHERE deleted_at IS NULL',
  ).all() as Array<{ id: number; parent_mat_id: number }>;
  const childStmt = db.prepare('SELECT child_mat_id FROM bom_line WHERE bom_id = $1');
  for (const header of headers) {
    const children = childStmt.all(header.id) as Array<{ child_mat_id: number }>;
    const list = edges.get(header.parent_mat_id) ?? [];
    for (const child of children) list.push(child.child_mat_id);
    edges.set(header.parent_mat_id, list);
  }

  const startMat = bom.parent_mat_id;
  const path: number[] = [];
  const onPath = new Set<number>();
  // 用对象包一层：TS 不会跟踪闭包内对 let 变量的赋值，直接写 `let cycle` 会被窄化成 never
  const found: { cycle: number[] | null } = { cycle: null };

  const walk = (node: number) => {
    if (found.cycle) return;
    path.push(node);
    onPath.add(node);
    for (const child of edges.get(node) ?? []) {
      if (found.cycle) break;
      if (child === startMat) {
        found.cycle = [...path, startMat];
        break;
      }
      // 撞上路径里的别的节点，说明这一支已经有环，但那不归本 BOM 管，跳过即可
      if (onPath.has(child)) continue;
      walk(child);
    }
    path.pop();
    onPath.delete(node);
  };
  walk(startMat);

  return found.cycle ?? null;
}

/** 查找同层重复子件（用于警告） */
function findDuplicates(lines: BomLine[]): string[] {
  const seen = new Map<string, number>();
  const duplicates: string[] = [];
  for (const line of lines) {
    const key = `${line.level_path}|${line.child_mat_id}`;
    if (seen.has(key)) {
      duplicates.push(key);
    } else {
      seen.set(key, line.id);
    }
  }
  return duplicates;
}

/** 发布 BOM */
export function publishBom(db: Db, bomId: number, operator: string): BomHeader {
  const validation = validateBom(db, bomId);
  if (!validation.passed) {
    throw AppError.conflict(`发布校验失败：${validation.errors.join('；')}`);
  }

  const bom = findBom(db, bomId);
  if (bom.status !== 'draft') throw AppError.conflict('仅 draft 状态可发布');

  const at = now();

  db.transaction(() => {
    // 先抢状态，再写快照。
    // `WHERE status='draft'` 把"检查状态"和"改状态"合成一个原子动作：
    // 两个人同时点发布，只有一个能改到这一行，另一个 changes=0 → 409。
    // 如果像原来那样先 findBom 判 draft、最后才无条件 UPDATE，两人都会通过检查，
    // 结果是发出两份发布日志、两份快照，而"发布"这种动作必须只有一次。
    const guard = db.prepare(
      "UPDATE bom_header SET status = 'released', updated_at = $1 WHERE id = $2 AND status = 'draft'",
    ).run(at, bomId);
    if (guard.changes === 0) {
      throw AppError.conflict('该 BOM 已不是草稿状态（可能已被他人发布），请刷新后重试');
    }

    // 固化子件快照：发布那一刻的名称/规格/版本写进行里。
    // 之后子件再升版，重新导出这份旧 BOM 仍然输出当时的样子 —— 否则历史会被今天的改动改写。
    const freeze = db.prepare('UPDATE bom_line SET child_version = $1, child_name = $2, child_spec = $3 WHERE id = $4');
    for (const line of listBomLines(db, bomId)) {
      const child = findMaterial(db, line.child_mat_id);
      // 与 updateBomLine 同一道闸：库里若已存了指向历史版本的 pinned_version（旧数据或绕过接口写入），
       
      if (line.pinned_version && line.pinned_version !== (child.current_version ?? '')) {
        throw AppError.conflict(
          `BOM 行「${child.mat_code ?? child.id} ${child.mat_name}」指定了历史版本 ${line.pinned_version}，`
          + `但系统未保存该版本的名称与规格，无法保证发布快照内容正确，已阻止发布。`
          + `请把该行改回当前版本（${child.current_version ?? '未发布'}）后再发布。`,
        );
      }
      // 有人指定过版本就用指定的，否则跟子件当前版本走。
       
      freeze.run(
        line.pinned_version ?? child.current_version ?? null,
        child.mat_name,
        child.mat_spec,
        line.id,
      );
    }

    // 生成发布快照（冻结之后再读，保证快照里的行与快照列一致）
    const lines = listBomLines(db, bomId);
    const snapshot = JSON.stringify({ bom, lines });

    // 记录发布日志
    db.prepare(`
      INSERT INTO bom_release_log (bom_id, version, snapshot, operator, created_at)
      VALUES ($1, $2, $3, $4, $5)
    `).run(bomId, bom.version, snapshot, operator, at);
  })();

   
  // 只推已发布状态，fire-and-forget，同步失败不影响 BOM 发布本身
  const released = findBom(db, bomId);
  const lines = listBomLines(db, bomId);
  const parent = findMaterial(db, released.parent_mat_id);
  if (!skipExternalSyncIfAnchored(db, 'bom', bomId)) {
    void syncBomPublished(toBomSyncPayload({ ...released, parent_code: parent.mat_code }, lines.length));
  }

  return released;
}
