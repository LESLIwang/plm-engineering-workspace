import { AppError } from '../../core/errors';
import type { Db } from '../../core/database';
import { materialKeys } from '../material-identity/keys';
import { assertMaintainer, maintainerOf } from '../material-identity/maintainer';
import { versionLimitOf } from '../material-identity/version-limit';
import { contentRightsOf } from '../material-workspace/service';
import { materialDisplayNo } from '../material-workspace/material-display';
import { ensureRevisionChangeSchema, ensureRevisionDraftSchema } from './schema';

/** 来源：普通升版草稿（`source_revision_id` 非空）与首次发布草稿必须分流 */
export function isRevisionDraft(db: Db, revisionId: number): boolean {
  const row = db.prepare('SELECT source_revision_id FROM md_material_revision WHERE id = ?')
    .get(revisionId) as { source_revision_id: number | null } | undefined;
  return Boolean(row && row.source_revision_id !== null);
}

export type ReviseActor = { userId: number; username: string };

type MaterialRow = {
  id: number; plm_no: string; status: string; identity_model: string;
  financial_category: number; engineering_type_id: string; deleted_at: string | null;
};

type RevisionRow = {
  id: number; material_id: number; revision_seq: number; revision_label: string | null;
  status: string; maturity: string | null; engineering_type_id: string;
  category_node_id: number | null; category_path_text: string | null;
  spec: string; name_key: string; spec_key: string; unit: string; supply: string;
  financial_category: number; abc: string; price_text: string | null;
  drawing_no: string | null; drawing_ver: string | null; brand: string | null;
  legacy_code: string | null; remark: string | null; rule_version: string; rule_digest: string;
  source_revision_id: number | null; created_by: string; created_at: string; updated_at: string; lock_version: number;
};

function materialOf(db: Db, materialId: number): MaterialRow {
  const row = db.prepare(`
    SELECT id, plm_no, status, identity_model, financial_category, engineering_type_id, deleted_at
      FROM md_material WHERE id = ?
  `).get(materialId) as MaterialRow | undefined;
  if (!row || row.deleted_at !== null) throw AppError.notFound('物料不存在或已删除');
  if (row.identity_model !== 'stable_v1') {
    throw AppError.conflict('这是旧模型物料：升版请走旧台账的「升版」，新工作区不叠加旧流程');
  }
  return row;
}

function draftOf(db: Db, materialId: number): RevisionRow | undefined {
  return db.prepare(`
    SELECT * FROM md_material_revision WHERE material_id = ? AND status = 'draft' LIMIT 1
  `).get(materialId) as RevisionRow | undefined;
}

function latestPublishedOf(db: Db, materialId: number): RevisionRow | undefined {
   
  return db.prepare(`
    SELECT * FROM md_material_revision
     WHERE material_id = ? AND status = 'published'
     ORDER BY revision_seq DESC LIMIT 1
  `).get(materialId) as RevisionRow | undefined;
}

function revisionOf(db: Db, materialId: number, revisionId: number): RevisionRow {
  const row = db.prepare('SELECT * FROM md_material_revision WHERE id = ?').get(revisionId) as RevisionRow | undefined;
  if (!row || Number(row.material_id) !== materialId) throw AppError.notFound('版本不存在或不属于该物料');
  return row;
}

export type DraftRevisionView = {
  revisionId: number; revisionSeq: number; revisionLabel: null; status: 'draft';
  maturity: string | null; spec: string; name: string; unit: string;
  sourceRevisionId: number; lockVersion: number; updatedAt: string;
  areas: { rd: 0; purchase: 0 };
  areasCleared: ['rd', 'purchase'];
};

export type CreateDraftOutcome = {
  reused: boolean;
  materialId: number;
  plmNo: string;
   
  owner: string | null;
  /** 当前账号能否直接维护这份草稿（creator 才能保存；其他人需先交接） */
  canContinue: boolean;
  draft: DraftRevisionView;
  source: { revisionId: number; revisionSeq: number; revisionLabel: string | null } | null;
  bom: { total: number; changed: number; unavailable: number } | null;
  notes: string[];
};

function draftView(row: RevisionRow, sourceRevisionId: number | null): DraftRevisionView {
  return {
    revisionId: Number(row.id),
    revisionSeq: Number(row.revision_seq),
    revisionLabel: null,
    status: 'draft',
    maturity: row.maturity === null ? null : String(row.maturity),
    spec: String(row.spec),
    name: String(row.name_key),
    unit: String(row.unit),
    sourceRevisionId: sourceRevisionId === null ? Number(row.source_revision_id ?? row.id) : Number(sourceRevisionId),
    lockVersion: Number(row.lock_version),
    updatedAt: String(row.updated_at ?? ''),
    areas: { rd: 0, purchase: 0 },
    areasCleared: ['rd', 'purchase'],
  };
}

 
export function createRevisionDraft(db: Db, actor: ReviseActor, materialId: number): CreateDraftOutcome {
  ensureRevisionDraftSchema(db);
  ensureRevisionChangeSchema(db);
  const material = materialOf(db, materialId);
   
  assertMaintainer(db, actor, materialId);
   
  const limit = versionLimitOf(db, materialId);

  const frozenRow = db.prepare("SELECT id, revision_seq FROM md_material_revision WHERE material_id = ? AND status = 'frozen' LIMIT 1")
    .get(materialId) as { id: number; revision_seq: number } | undefined;
  if (frozenRow) {
    throw AppError.conflict(
      `该物料有在审冻结版本（#${frozenRow.revision_seq}）：先由审批退回或办结，再起草新版本；在审期间不新建第二份草稿`,
    );
  }

  const existing = draftOf(db, materialId);
  if (existing) {
    const owner = maintainerOf(db, materialId);
    const isOwner = owner === actor.username;
    const notes = isOwner
      ? ['该物料已有一份草稿：直接打开它继续维护；同一颗料同时只允许一份草稿']
      : [`该物料已有 ${String(existing.created_by)} 的草稿：同一颗料只允许一份；移交需由有交接权的人办理并留痕`];
    if (limit.reached) notes.push(limit.message ?? '该物料已达版本上限 A990');
    return {
      reused: true, materialId, plmNo: material.plm_no,
      owner,
      canContinue: isOwner,
      draft: draftView(existing, null),
      source: null,
      bom: null,
      notes,
    };
  }

  if (limit.reached) {
    throw AppError.conflict(limit.message ?? '该物料已达版本上限 A990：不能继续升版');
  }

  const source = latestPublishedOf(db, materialId);
  if (!source) {
    throw AppError.conflict('这颗物料还没有已发布版本：升版只能从已发布版起草（首次发布请走发布流程）');
  }

  const outcome = db.transaction((): CreateDraftOutcome => {
    // 事务内二次检查：并发两个请求只有一个能建
    const again = draftOf(db, materialId);
    if (again) {
      const owner = maintainerOf(db, materialId);
      const isOwner = owner === actor.username;
      return {
        reused: true, materialId, plmNo: material.plm_no,
        owner, canContinue: isOwner,
        draft: draftView(again, null), source: null, bom: null,
        notes: [isOwner
          ? '并发请求里另一份草稿已建立：返回同一份草稿，不新建第二份'
          : '并发请求里另一份草稿已建立：它是别人的草稿，需先交接才能接续'],
      };
    }

    const at = new Date().toISOString();
    const seqRow = db.prepare('SELECT COALESCE(MAX(revision_seq), 0) AS m FROM md_material_revision WHERE material_id = ?')
      .get(materialId) as { m: number };
    const nextSeq = Number(seqRow.m) + 1;
    const maturity = 'T1';

    const inserted = db.prepare(`
      INSERT INTO md_material_revision (
        material_id, revision_seq, revision_label, status, maturity,
        engineering_type_id, category_node_id, category_path_text,
        spec, name_key, spec_key, unit, supply, financial_category, abc, price_text,
        drawing_no, drawing_ver, brand, legacy_code, remark,
        rule_version, rule_digest, content_digest, frozen_digest, source_revision_id,
        created_by, created_at, updated_at
      ) VALUES (
        ?, ?, NULL, 'draft', ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, NULL, NULL, ?,
        ?, ?, ?
      )
    `).run(
      materialId, nextSeq, maturity,
      source.engineering_type_id, source.category_node_id, source.category_path_text,
      source.spec, source.name_key, source.spec_key, source.unit, source.supply,
      source.financial_category, source.abc, source.price_text,
      source.drawing_no, source.drawing_ver, source.brand, source.legacy_code, source.remark,
      source.rule_version, source.rule_digest, Number(source.id),
      actor.username, at, at,
    );
    const revisionId = Number(inserted.lastInsertRowid);

    // BOM 带入：子件默认取最新已发布版；差异逐行留痕（不改源版本）
    const sourceLines = db.prepare(`
      SELECT b.id, b.position, b.qty, b.unit, b.child_revision_id,
             cr.material_id AS child_material_id
        FROM md_revision_bom_line b
        JOIN md_material_revision cr ON cr.id = b.child_revision_id
       WHERE b.parent_revision_id = ?
       ORDER BY b.position, b.id
    `).all(Number(source.id)) as Array<{
      id: number; position: string | null; qty: number; unit: string;
      child_revision_id: number; child_material_id: number;
    }>;

    const insertLine = db.prepare(`
      INSERT INTO md_revision_bom_line (parent_revision_id, child_revision_id, position, qty, unit, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertDecision = db.prepare(`
      INSERT INTO md_revision_bom_decision (
        revision_id, bom_line_id, child_material_id, pinned_revision_id, candidate_revision_id,
        chosen_revision_id, decision, reason, decided_by, decided_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let changed = 0;
    let unavailable = 0;
    for (const line of sourceLines) {
      const candidate = db.prepare(`
        SELECT id, revision_seq FROM md_material_revision
         WHERE material_id = ? AND status = 'published'
         ORDER BY revision_seq DESC LIMIT 1
      `).get(Number(line.child_material_id)) as { id: number; revision_seq: number } | undefined;
      const child = db.prepare('SELECT status FROM md_material WHERE id = ?')
        .get(Number(line.child_material_id)) as { status: string } | undefined;
      const pinned = Number(line.child_revision_id);
       
      const defaultBlockedReason = !candidate
        ? '子件没有已发布版本'
        : child && ['disabled', 'scrapped'].includes(String(child.status))
          ? `子件整颗已${child.status === 'disabled' ? '停用' : '报废'}`
          : null;
      const chosen = candidate && !defaultBlockedReason ? Number(candidate.id) : pinned;
      const lineId = Number(insertLine.run(revisionId, chosen, line.position, Number(line.qty), line.unit, at).lastInsertRowid);
      if (defaultBlockedReason) {
        unavailable += 1;
        insertDecision.run(
          revisionId, lineId, Number(line.child_material_id), pinned, candidate ? Number(candidate.id) : null, pinned,
          'unavailable',
          `${defaultBlockedReason}：默认候选不可用，按原版本暂存；请在提交前选择可用历史版或换料`,
          actor.username, at, at,
        );
        continue;
      }
      if (Number(candidate!.id) !== pinned) {
        changed += 1;
        insertDecision.run(
          revisionId, lineId, Number(line.child_material_id), pinned, Number(candidate!.id), Number(candidate!.id),
          'use-latest', null, actor.username, at, at,
        );
      }
    }

    // 指针：只把"当前草稿"指向新版本；**当前有效版不动**
    const pointer = db.prepare('UPDATE md_material_pointer SET current_draft_revision_id = ?, updated_at = ? WHERE material_id = ?')
      .run(revisionId, at, materialId);
    if (Number(pointer.changes) === 0) {
      db.prepare('INSERT INTO md_material_pointer (material_id, current_draft_revision_id, updated_at) VALUES (?, ?, ?)')
        .run(materialId, revisionId, at);
    }

    const draftRow = db.prepare('SELECT * FROM md_material_revision WHERE id = ?').get(revisionId) as RevisionRow;
    return {
      reused: false, materialId, plmNo: material.plm_no,
      owner: actor.username, canContinue: true,
      draft: draftView(draftRow, Number(source.id)),
      source: {
        revisionId: Number(source.id), revisionSeq: Number(source.revision_seq),
        revisionLabel: source.revision_label,
      },
      bom: { total: sourceLines.length, changed, unavailable },
      notes: [
        '草稿从最新已发布版起草：保留永久 PLM 号，没有正式 A 号',
        '研发资料与采购资料从空开始：旧版仍只读可查，新草稿需重新上传',
        '当前有效版与 ERP 绑定均未切换',
      ],
    };
  })();

  return outcome;
}

const EDITABLE_FIELDS = ['spec', 'supply', 'abc', 'priceText', 'drawingNo', 'drawingVer', 'brand', 'legacyCode', 'remark'] as const;
type EditableField = typeof EDITABLE_FIELDS[number];
const FIELD_TO_COLUMN: Record<EditableField, string> = {
  spec: 'spec', supply: 'supply', abc: 'abc', priceText: 'price_text', drawingNo: 'drawing_no', drawingVer: 'drawing_ver',
  brand: 'brand', legacyCode: 'legacy_code', remark: 'remark',
};
 
const ERP_IMPACT_FIELDS = new Set<EditableField>(['spec', 'supply', 'drawingNo', 'drawingVer', 'brand', 'legacyCode']);
const SUPPLY_VALUES = ['外购', '自制', '委外', '自制+委外'];
const LOCKED_FIELDS: Array<{ key: string; label: string }> = [
  { key: 'name', label: '名称' },
  { key: 'unit', label: '单位' },
  { key: 'engineeringTypeId', label: '工程类型' },
  { key: 'financialCategory', label: '财务类别' },
];

export type UpdateDraftInput = Partial<Record<EditableField, string | null>> & {
  name?: unknown; unit?: unknown; engineeringTypeId?: unknown; financialCategory?: unknown;
  expectedRevision?: number;
};

export type FieldChange = { field: string; oldValue: string | null; newValue: string | null; erpImpact: boolean };

export type UpdateDraftOutcome = {
  revisionId: number; spec: string; specKey: string; lockVersion: number; updatedAt: string;
  changes: FieldChange[];
  locked: Array<{ field: string; label: string; note: string }>;
};

 
function assertSpecAvailable(db: Db, materialId: number, nameKey: string, specKey: string, revisionId: number, at: string): void {
  const conflict = db.prepare(`
    SELECT id, material_id, state FROM md_material_occupancy
     WHERE name_key = ? AND spec_key = ? AND state IN ('active','legacy_conflict')
     ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END
     LIMIT 1
  `).get(nameKey, specKey) as { id: number; material_id: number; state: string } | undefined;
  if (conflict?.state === 'legacy_conflict') {
    throw AppError.conflict('该名称+规格存在历史冲突记录，未人工处理前不能占用', [
      { field: 'spec', message: 'legacy_conflict' },
    ]);
  }
  if (conflict?.state === 'active' && Number(conflict.material_id) !== materialId) {
    throw AppError.conflict(`规格「${specKey}」与另一颗物料的名称+规格重复：请换一个规格，或先核对是否本应升同一颗料`, [
      { field: 'spec', message: '名称+规格已被其他 PLM 编号占用' },
    ]);
  }
  // 旧主档兜底（与新建同一判据）：迁移回填占用之前，旧料可能还没有占用行
  const legacy = db.prepare(`
    SELECT id FROM md_material
     WHERE deleted_at IS NULL AND mat_name = ? AND mat_spec = ? AND id <> ?
     LIMIT 1
  `).get(nameKey, specKey, materialId) as { id: number } | undefined;
  if (legacy) {
    throw AppError.conflict(`规格「${specKey}」与已有物料重复（名称+规格完全相同）`, [
      { field: 'spec', message: 'md_material 中存在同名同规格的其他物料' },
    ]);
  }
  if (conflict?.state === 'active') {
    db.prepare('UPDATE md_material_occupancy SET last_revision_id = ? WHERE id = ?').run(revisionId, Number(conflict.id));
    return;
  }
  db.prepare(`
    INSERT INTO md_material_occupancy
      (material_id, name_key, spec_key, state, source, first_revision_id, last_revision_id, created_at)
    VALUES (?, ?, ?, 'active', 'revision', ?, ?, ?)
  `).run(materialId, nameKey, specKey, revisionId, revisionId, at);
}

/**
 * 保存草稿基础信息。
 *
 * fix1 起供应能力/ABC 也可改（"可变字段"），但按合法组合校验并逐字段留旧值/新值：
 * 规格与供应能力会改变 ERP 输出，后段据此分流（仅内部变化 NPI 办结；ERP 字段变化转物料管理员核既有码）。
 * 名称/单位/工程类型/财务类别仍锁定（改名视为另一颗料；换单位另建料）。
 */
export function updateDraftRevision(
  db: Db, actor: ReviseActor, materialId: number, revisionId: number, input: UpdateDraftInput,
): UpdateDraftOutcome {
  ensureRevisionDraftSchema(db);
  ensureRevisionChangeSchema(db);
  materialOf(db, materialId);
  assertMaintainer(db, actor, materialId);
  const revision = revisionOf(db, materialId, revisionId);
  if (revision.status !== 'draft') {
    throw AppError.conflict(`版本状态是 ${revision.status}：已冻结/已发布内容不可直接修改，要改请另起一份草稿`);
  }
  const maintainer = maintainerOf(db, materialId);
  if (maintainer !== actor.username) {
    throw AppError.forbidden(`当前维护人是 ${maintainer}：只有维护人可以保存；移交需由有交接权的人办理`);
  }

  const lockedNow: Array<{ key: string; label: string; same: boolean }> = [
    { key: 'name', label: '名称', same: input.name === undefined || String(input.name) === String(revision.name_key) },
    { key: 'unit', label: '单位', same: input.unit === undefined || String(input.unit) === String(revision.unit) },
    { key: 'engineeringTypeId', label: '工程类型', same: input.engineeringTypeId === undefined || String(input.engineeringTypeId) === String(revision.engineering_type_id) },
    { key: 'financialCategory', label: '财务类别', same: input.financialCategory === undefined || Number(input.financialCategory) === Number(revision.financial_category) },
  ];
  for (const locked of lockedNow) {
    if (!locked.same) {
      throw AppError.badRequest(`${locked.label}已锁定，不能在草稿里修改`, [
        { field: locked.key, message: `${locked.label}首次发布后不可更改` },
      ]);
    }
  }
  const unknown = Object.keys(input).filter((key) => key !== 'expectedRevision'
    && !EDITABLE_FIELDS.includes(key as EditableField) && !LOCKED_FIELDS.some((item) => item.key === key));
  if (unknown.length > 0) {
    throw AppError.badRequest(`这些字段不在本段可改范围：${unknown.join('、')}`, unknown.map((key) => ({ field: key, message: '不可改' })));
  }

  if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== Number(revision.lock_version)) {
    throw AppError.conflict('版本已被修改，请重新读取后再保存', [
      { field: 'expectedRevision', message: `期望 ${input.expectedRevision}，实际 ${revision.lock_version}` },
    ]);
  }

  const specInput = input.spec === undefined ? revision.spec : String(input.spec ?? '');
  const keys = materialKeys(revision.name_key, specInput);
  const supplyInput = input.supply === undefined ? revision.supply : String(input.supply ?? '').trim();
  if (!SUPPLY_VALUES.includes(supplyInput)) {
    throw AppError.badRequest(`供应属性只能是 ${SUPPLY_VALUES.join(' / ')}`, [{ field: 'supply', message: '不是合法组合' }]);
  }
  const abcInput = input.abc === undefined ? revision.abc : String(input.abc ?? '').trim().toUpperCase();
  if (!['A', 'B', 'C'].includes(abcInput)) {
    throw AppError.badRequest('ABC 标识只能是 A / B / C', [{ field: 'abc', message: '不是合法值' }]);
  }

  const at = new Date().toISOString();
  const changes: FieldChange[] = [];
  const assignments: string[] = ['lock_version = lock_version + 1', 'updated_at = ?'];
  const params: unknown[] = [at];

  const specChanged = keys.specKey !== revision.spec_key;
  if (specChanged) {
    assignments.push('spec = ?', 'spec_key = ?');
    params.push(keys.specKey, keys.specKey);
    changes.push({ field: 'spec', oldValue: revision.spec, newValue: keys.specKey, erpImpact: true });
  }
  for (const field of EDITABLE_FIELDS) {
    if (field === 'spec') continue;
    if (input[field] === undefined) continue;
    const raw = input[field];
    const next = field === 'abc' ? abcInput : field === 'supply' ? supplyInput : (raw === null ? null : String(raw));
    const previous = field === 'abc' ? revision.abc : field === 'supply' ? revision.supply
      : (revision as unknown as Record<string, unknown>)[FIELD_TO_COLUMN[field] === 'price_text' ? 'price_text' : FIELD_TO_COLUMN[field]];
    const before = previous === undefined || previous === null ? null : String(previous);
    if (before === (next === null ? null : String(next))) continue;
    assignments.push(`${FIELD_TO_COLUMN[field]} = ?`);
    params.push(next);
    changes.push({ field, oldValue: before, newValue: next === null ? null : String(next), erpImpact: ERP_IMPACT_FIELDS.has(field) });
  }

  if (changes.length === 0) {
    const row = db.prepare('SELECT spec, spec_key, lock_version, updated_at FROM md_material_revision WHERE id = ?')
      .get(revisionId) as { spec: string; spec_key: string; lock_version: number; updated_at: string };
    return {
      revisionId, spec: String(row.spec), specKey: String(row.spec_key),
      lockVersion: Number(row.lock_version), updatedAt: String(row.updated_at), changes: [],
      locked: lockedNotes(),
    };
  }

  params.push(revisionId);
  try {
    db.transaction(() => {
      // 先改版本，再占规格：占用守卫要求"该名称+规格存在活版本引用"
      db.prepare(`UPDATE md_material_revision SET ${assignments.join(', ')} WHERE id = ?`).run(...params);
      if (specChanged) assertSpecAvailable(db, materialId, revision.name_key, keys.specKey, revisionId, at);
      const insert = db.prepare(`
        INSERT INTO md_revision_field_change (revision_id, field, old_value, new_value, erp_impact, changed_by, changed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const change of changes) {
        insert.run(revisionId, change.field, change.oldValue, change.newValue, change.erpImpact ? 1 : 0, actor.username, at);
      }
    })();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed/i.test(message)) {
      throw AppError.conflict(`规格「${keys.specKey}」刚被另一颗物料占用：请换一个规格后重试`, [
        { field: 'spec', message: '并发占用冲突' },
      ]);
    }
    throw error;
  }

  const updated = db.prepare('SELECT spec, spec_key, lock_version, updated_at FROM md_material_revision WHERE id = ?')
    .get(revisionId) as { spec: string; spec_key: string; lock_version: number; updated_at: string };
  return {
    revisionId, spec: String(updated.spec), specKey: String(updated.spec_key),
    lockVersion: Number(updated.lock_version), updatedAt: String(updated.updated_at),
    changes, locked: lockedNotes(),
  };
}

function lockedNotes(): Array<{ field: string; label: string; note: string }> {
  return [
    { field: 'name', label: '名称', note: '改名视为另一颗物料：不通过升版修改' },
    { field: 'unit', label: '单位', note: '基本单位首次发布后不更换：需要换单位请另建料' },
    { field: 'engineeringTypeId', label: '工程类型', note: '技术分类/身份字段首次发布后锁定' },
    { field: 'financialCategory', label: '财务类别', note: '财务大类首次发布后锁定' },
  ];
}

/** 草稿字段差异（后段 ERP 分流依据） */
export function fieldChangesOf(db: Db, actor: ReviseActor, materialId: number, revisionId: number): {
  revisionId: number;
  /** true = 没有该物料的内容授权：不返回任何变更/交接明细（与 children 同一口径） */
  restricted: boolean;
  blockedReason: string | null;
  changes: Array<{ field: string; oldValue: string | null; newValue: string | null; erpImpact: boolean; changedBy: string; changedAt: string }>;
  handovers: Array<{ from: string; to: string; reason: string; createdAt: string }>;
} {
  ensureRevisionChangeSchema(db);
  const revision = revisionOf(db, materialId, revisionId);
   
  const rights = contentRightsOf(db, actor, materialId, revision);
  if (!rights.hasGrant) {
    return {
      revisionId, restricted: true,
      blockedReason: rights.reason ?? '没有该物料的内容授权，暂不展示字段差异与交接记录',
      changes: [], handovers: [],
    };
  }
  const changes = db.prepare(`
    SELECT field, old_value, new_value, erp_impact, changed_by, changed_at
      FROM md_revision_field_change WHERE revision_id = ? ORDER BY id
  `).all(revisionId) as Array<Record<string, unknown>>;
  const handovers = db.prepare(`
    SELECT from_user, to_user, reason, created_at FROM md_revision_handover WHERE revision_id = ? ORDER BY id
  `).all(revisionId) as Array<Record<string, unknown>>;
  return {
    revisionId, restricted: false, blockedReason: null,
    changes: changes.map((row) => ({
      field: String(row.field), oldValue: row.old_value === null ? null : String(row.old_value),
      newValue: row.new_value === null ? null : String(row.new_value),
      erpImpact: Number(row.erp_impact) === 1, changedBy: String(row.changed_by), changedAt: String(row.changed_at),
    })),
    handovers: handovers.map((row) => ({
      from: String(row.from_user), to: String(row.to_user), reason: String(row.reason), createdAt: String(row.created_at),
    })),
  };
}

export type BomCarryRow = {
  lineId: number; position: string | null; qty: number; unit: string;
  childMaterialId: number;
  /** 永久号原值；旧料为 null。界面显示请用 childDisplayNo */
  childPlmNo: string | null;
  /** 展示用物料号（稳定身份=永久号；旧料=有效旧号；无号=未发号） */
  childDisplayNo: string;
  childName: string;
  chosen: { revisionId: number; label: string | null; status: string; spec: string };
  pinned: { revisionId: number; label: string | null; status: string; spec: string } | null;
  candidate: { revisionId: number; label: string | null; status: string; spec: string } | null;
  hasDifference: boolean;
  usingHistory: boolean;
  decision: 'use-latest' | 'keep-history' | 'unavailable' | null;
  reason: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
   
  childStatus: string;
   
  defaultBlockedReason: string | null;
  /** 可选的历史已发布版（按序号倒序）；整颗停用/报废时全部不可选 */
  choices: Array<{ revisionId: number; label: string | null; spec: string; status: string; usable: boolean }>;
};

export type BomCarryView = {
  revisionId: number;
  available: boolean;
  /** true = 没有该物料的内容授权：不返回任何子件行（与 children 同一口径） */
  restricted: boolean;
  blockedReason: string | null;
  rows: BomCarryRow[];
  summary: { total: number; diff: number; keptHistory: number; unavailable: number };
  note: string;
};

/**
 * 读新草稿的 BOM 带入结果与子件版本差异。
 *
 * 与 `listBom` 的区别：这个是**升版专用视图**，同时给出「源版本钉住的版本」与
 * 「带入时该子件的最新已发布版」，以及工程师做过的选择；旧版本没有决策行时按无差异显示。
 *
 * O1：本接口返回子件的 PLM 号/名称/规格，属于受限明细，必须复用 `contentRightsOf`
 * 的对象/目录授权（与 `children` 一致）。无授权时连行数都不返回，避免借差异视图旁路。
 */
export function bomCarryOf(db: Db, actor: ReviseActor, materialId: number, revisionId: number): BomCarryView {
  ensureRevisionDraftSchema(db);
  const revision = revisionOf(db, materialId, revisionId);
  const rights = contentRightsOf(db, actor, materialId, revision);
  if (!rights.hasGrant) {
    return {
      revisionId, available: false, restricted: true,
      blockedReason: rights.reason ?? '没有该物料的内容授权，暂不展示 BOM 与子件差异',
      rows: [], summary: { total: 0, diff: 0, keptHistory: 0, unavailable: 0 },
      note: '没有该物料的内容授权：BOM 与子件版本差异不展示',
    };
  }
  const rows = db.prepare(`
    SELECT b.id AS line_id, b.position, b.qty, b.unit, b.child_revision_id AS chosen_id,
           cr.material_id AS child_material_id, cm.plm_no AS child_plm_no,
           cm.mat_code AS child_mat_code, cm.identity_model AS child_identity_model,
           cr.name_key AS child_name,
           cr.revision_label AS chosen_label, cr.status AS chosen_status, cr.spec AS chosen_spec,
           cstat.status AS child_status,
           d.pinned_revision_id, d.candidate_revision_id, d.decision, d.reason, d.decided_by, d.decided_at,
           pr.revision_label AS pinned_label, pr.status AS pinned_status, pr.spec AS pinned_spec,
           ar.revision_label AS candidate_label, ar.status AS candidate_status, ar.spec AS candidate_spec
      FROM md_revision_bom_line b
      JOIN md_material_revision cr ON cr.id = b.child_revision_id
      JOIN md_material cm ON cm.id = cr.material_id
      LEFT JOIN md_revision_bom_decision d ON d.revision_id = b.parent_revision_id AND d.bom_line_id = b.id
      LEFT JOIN md_material_revision pr ON pr.id = d.pinned_revision_id
      LEFT JOIN md_material_revision ar ON ar.id = d.candidate_revision_id
      LEFT JOIN md_material cstat ON cstat.id = cm.id
     WHERE b.parent_revision_id = ?
     ORDER BY b.position, b.id
  `).all(revisionId) as Array<Record<string, unknown>>;

  const mapped: BomCarryRow[] = rows.map((row) => {
    const chosen = {
      revisionId: Number(row.chosen_id), label: row.chosen_label === null ? null : String(row.chosen_label),
      status: String(row.chosen_status), spec: String(row.chosen_spec),
    };
    const pinned = row.pinned_revision_id === null || row.pinned_revision_id === undefined ? null : {
      revisionId: Number(row.pinned_revision_id), label: row.pinned_label === null ? null : String(row.pinned_label),
      status: String(row.pinned_status), spec: String(row.pinned_spec),
    };
    const candidate = row.candidate_revision_id === null || row.candidate_revision_id === undefined ? null : {
      revisionId: Number(row.candidate_revision_id), label: row.candidate_label === null ? null : String(row.candidate_label),
      status: String(row.candidate_status), spec: String(row.candidate_spec),
    };
    const decision = row.decision === null || row.decision === undefined ? null : String(row.decision) as BomCarryRow['decision'];
    const childStatus = String(row.child_status ?? 'published');
    const choices = (db.prepare(`
      SELECT id, revision_label, spec, status, revision_seq FROM md_material_revision
       WHERE material_id = ? AND status = 'published' ORDER BY revision_seq DESC
    `).all(Number(row.child_material_id)) as Array<{ id: number; revision_label: string | null; spec: string; status: string; revision_seq: number }>)
      .map((item) => ({ revisionId: Number(item.id), label: item.revision_label, spec: String(item.spec), status: String(item.status), usable: !['disabled', 'scrapped'].includes(childStatus) }));
    const defaultBlockedReason = !candidate
      ? '子件没有已发布版本'
      : ['disabled', 'scrapped'].includes(childStatus)
        ? `子件整颗已${childStatus === 'disabled' ? '停用' : '报废'}`
        : null;
    return {
      lineId: Number(row.line_id),
      position: row.position === null ? null : String(row.position),
      qty: Number(row.qty), unit: String(row.unit),
      childMaterialId: Number(row.child_material_id),
      childPlmNo: row.child_plm_no === null ? null : String(row.child_plm_no),
      childDisplayNo: materialDisplayNo({
        identityModel: String(row.child_identity_model ?? ''),
        plmNo: row.child_plm_no === null ? null : String(row.child_plm_no),
        matCode: row.child_mat_code === null ? null : String(row.child_mat_code),
      }),
      childName: String(row.child_name),
      chosen, pinned, candidate,
      hasDifference: Boolean(pinned && candidate && pinned.revisionId !== candidate.revisionId),
      usingHistory: Boolean(pinned && chosen.revisionId === pinned.revisionId && candidate && candidate.revisionId !== pinned.revisionId),
      decision, reason: row.reason === null ? null : String(row.reason),
      decidedBy: row.decided_by === null ? null : String(row.decided_by),
      decidedAt: row.decided_at === null ? null : String(row.decided_at),
      childStatus, defaultBlockedReason, choices,
    };
  });
  const diff = mapped.filter((row) => row.hasDifference).length;
  return {
    revisionId,
    available: mapped.length > 0,
    restricted: false,
    blockedReason: null,
    rows: mapped,
    summary: {
      total: mapped.length,
      diff,
      keptHistory: mapped.filter((row) => row.usingHistory).length,
      unavailable: mapped.filter((row) => row.decision === 'unavailable').length,
    },
    note: mapped.length === 0
      ? '源版本没有 BOM：本段不能拿"无 BOM"当作带入通过（样例不足）'
      : diff === 0
        ? '所有子件的最新已发布版与源版本一致：没有需要确认的版本替换'
        : `有 ${diff} 行子件在源版本之后发布过新版本：默认跟随最新，可逐行核对后保留历史版`,
  };
}

export type DecideBomInput = {
  lineId: number;
  decision: 'use-latest' | 'keep-history';
  /** 保留历史时可指定具体已发布版；不填就用源版本钉住的那一版 */
  revisionId?: number | null;
  reason?: string | null;
};

/** 逐行确认 BOM 子件版本：默认最新已发布；保留历史版必须写原因 */
export function decideBomLine(
  db: Db, actor: ReviseActor, materialId: number, revisionId: number, input: DecideBomInput,
): BomCarryRow {
  ensureRevisionDraftSchema(db);
  revisionOf(db, materialId, revisionId);
  const revision = db.prepare('SELECT status, created_by FROM md_material_revision WHERE id = ?')
    .get(revisionId) as { status: string; created_by: string };
  if (revision.status !== 'draft') throw AppError.conflict('只有草稿里的 BOM 可以做版本确认');
  if (maintainerOf(db, materialId) !== actor.username) throw AppError.forbidden('只有当前维护人可以确认 BOM 子件版本');

  const line = db.prepare('SELECT id, child_revision_id FROM md_revision_bom_line WHERE id = ? AND parent_revision_id = ?')
    .get(input.lineId, revisionId) as { id: number; child_revision_id: number } | undefined;
  if (!line) throw AppError.notFound('这一行不属于该草稿版本');
  const decision = db.prepare('SELECT * FROM md_revision_bom_decision WHERE revision_id = ? AND bom_line_id = ?')
    .get(revisionId, input.lineId) as {
      id: number; pinned_revision_id: number; candidate_revision_id: number | null; decision: string;
    } | undefined;
  if (!decision) throw AppError.conflict('这一行没有版本差异：源版本与子件最新已发布版一致，无需确认');
  if (!decision.candidate_revision_id) {
    throw AppError.conflict('这一行的子件没有已发布版本：先处理子件发布，再确认版本');
  }

  const at = new Date().toISOString();
  const childMaterialId = Number((db.prepare('SELECT child_material_id FROM md_revision_bom_decision WHERE id = ?')
    .get(Number(decision.id)) as { child_material_id: number }).child_material_id);
  const child = db.prepare('SELECT status, plm_no, mat_code, identity_model FROM md_material WHERE id = ?')
    .get(childMaterialId) as {
      status: string; plm_no: string | null; mat_code: string | null; identity_model: string;
    } | undefined;
  if (!child) throw AppError.conflict('子件物料不存在：请换料');
  if (['disabled', 'scrapped'].includes(String(child.status))) {
    const childDisplayNo = materialDisplayNo({
      identityModel: child.identity_model,
      plmNo: child.plm_no,
      matCode: child.mat_code,
    });
    throw AppError.conflict(`子件 ${childDisplayNo} 整颗已${child.status === 'disabled' ? '停用' : '报废'}：任何版本都不可用，请换料`);
  }

  const target = input.decision === 'keep-history'
    ? Number(input.revisionId ?? decision.pinned_revision_id)
    : Number(decision.candidate_revision_id);
  const targetRev = db.prepare('SELECT id, status, material_id, revision_label FROM md_material_revision WHERE id = ?')
    .get(target) as { id: number; status: string; material_id: number; revision_label: string | null } | undefined;
  if (!targetRev || Number(targetRev.material_id) !== childMaterialId || targetRev.status !== 'published') {
    throw AppError.badRequest('只能选择该子件已发布的版本', [{ field: 'revisionId', message: '不是该子件的已发布版' }]);
  }
  const usingHistory = target !== Number(decision.candidate_revision_id);
  if (usingHistory) {
    const reason = String(input.reason ?? '').trim();
    if (reason.length < 2) throw AppError.badRequest('保留历史版必须填写使用原因（至少 2 个字）', [{ field: 'reason', message: '原因不能为空' }]);
  }
  db.transaction(() => {
    db.prepare('UPDATE md_revision_bom_line SET child_revision_id = ? WHERE id = ?').run(target, input.lineId);
    db.prepare(`UPDATE md_revision_bom_decision
        SET chosen_revision_id = ?, decision = ?, reason = ?, decided_by = ?, decided_at = ?
      WHERE id = ?`).run(
      target, usingHistory ? 'keep-history' : 'use-latest', usingHistory ? String(input.reason ?? '').trim() : null,
      actor.username, at, Number(decision.id),
    );
  })();
  return bomCarryOf(db, actor, materialId, revisionId).rows.find((row) => row.lineId === input.lineId)!;
}
