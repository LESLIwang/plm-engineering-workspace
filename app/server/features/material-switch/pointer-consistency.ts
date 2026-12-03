import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { audit } from '../material-md/audit';
import { assertDrillEnvironment } from './erp-adapter';
import type { SwitchActor } from './service';

/**
 * 生产执行版指针一致性（step4/fix1）。
 *
 * 背景（T 的 O1）：切换完成时只把 `md_erp_binding` 的 production 当前绑定换到
 * 新版本，`md_material_pointer.current_production_revision_id` 仍停在旧版。
 * 指针是**投影**，绑定才是事实来源；两者不一致时按以下口径处理：
 *
 * - 事实唯一且可证（当前生产绑定唯一、版本属于本物料且已发布、最近一次办结
 *   换绑目标与绑定一致）→ 指针可修；
 * - 事实有歧义（0 条或多条当前绑定、版本不属于本物料、办结目标与绑定互相
 *   矛盾）→ 保留待核，不自动写；
 * - 修指针只写 `md_material_pointer`，不动绑定、成熟度、版本与申请。
 *
 * 修指针是**逐物料**动作且只在隔离演练环境开放：`PLM_TRIAL_MODE=1` 之外直接
 * 拒绝，避免对现场批量改数。
 */

export type PointerVerdict = 'consistent' | 'lagging' | 'missing_row' | 'ambiguous';

type BindingRow = {
  id: number;
  revision_id: number;
  erp_identity_id: number;
  erp_code: string;
  valid_from: string;
  status: string;
  revision_label: string | null;
  revision_status: string;
  maturity: string | null;
};

type PointerRow = {
  material_id: number;
  current_production_revision_id: number | null;
  updated_at: string;
};

type SwitchRow = {
  id: number; from_revision_id: number | null; to_revision_id: number;
  status: string; completed_at: string | null;
};

export type PointerFacts = {
  materialId: number;
  plmNo: string | null;
  name: string;
  pointer: {
    exists: boolean;
    currentProductionRevisionId: number | null;
    currentProductionRevisionLabel: string | null;
    updatedAt: string | null;
  };
  binding: {
    id: number; revisionId: number; revisionLabel: string | null;
    code: string; validFrom: string; revisionStatus: string; maturity: string | null;
  } | null;
  bindingCount: number;
  latestCompletedSwitch: {
    id: number; fromRevisionId: number | null; toRevisionId: number;
    toRevisionLabel: string | null; completedAt: string | null;
  } | null;
  expected: { revisionId: number; revisionLabel: string | null } | null;
  verdict: PointerVerdict;
  repairable: boolean;
  reasons: string[];
  detail: string;
};

function materialOf(db: Db, materialId: number) {
  return db.prepare('SELECT id, plm_no, mat_name FROM md_material WHERE id = ?')
    .get(materialId) as { id: number; plm_no: string | null; mat_name: string } | undefined;
}

function labelOf(db: Db, revisionId: number | null): string | null {
  if (!revisionId) return null;
  const row = db.prepare('SELECT revision_label FROM md_material_revision WHERE id = ?')
    .get(revisionId) as { revision_label: string | null } | undefined;
  return row?.revision_label ?? null;
}

/**
 * 指针行缺失时能补哪些列：只补**可证**的。
 * - 生产：唯一当前生产绑定（本次修正的前提）；
 * - 验证：唯一当前验证绑定（有唯一索引兜底）；
 * - 草稿：只有恰好一份草稿才写，0 份或多份都留空并给理由；
 * - 已发布：取序列号最大的已发布版本（发布只往后加号）。
 */
function pointerSeed(db: Db, materialId: number, productionRevisionId: number) {
  const drafts = db.prepare(
    "SELECT id FROM md_material_revision WHERE material_id = ? AND status = 'draft' ORDER BY revision_seq DESC",
  ).all(materialId) as Array<{ id: number }>;
  const published = db.prepare(
    "SELECT id FROM md_material_revision WHERE material_id = ? AND status = 'published' ORDER BY revision_seq DESC LIMIT 1",
  ).get(materialId) as { id: number } | undefined;
  const validation = db.prepare(`
    SELECT revision_id FROM md_erp_binding
     WHERE material_id = ? AND purpose = 'validation' AND status = 'current' AND valid_to IS NULL
  `).get(materialId) as { revision_id: number } | undefined;
  const notes: string[] = [];
  if (drafts.length === 1) notes.push(`草稿指针取唯一草稿 #${drafts[0].id}`);
  else if (drafts.length === 0) notes.push('无草稿，草稿指针留空');
  else notes.push(`有 ${drafts.length} 份草稿，草稿指针留空待人工确认`);
  notes.push(published ? `已发布指针取序列号最大的 #${published.id}` : '无已发布版本，已发布指针留空');
  notes.push(validation ? `验证指针取唯一当前验证绑定 #${validation.revision_id}` : '无当前验证绑定，验证指针留空');
  return {
    draftRevisionId: drafts.length === 1 ? Number(drafts[0].id) : null,
    publishedRevisionId: published ? Number(published.id) : null,
    validationRevisionId: validation ? Number(validation.revision_id) : null,
    productionRevisionId,
    notes,
  };
}

function currentProductionBindings(db: Db, materialId: number): BindingRow[] {
  return db.prepare(`
    SELECT b.id, b.revision_id, b.erp_identity_id, i.erp_code, b.valid_from, b.status,
           r.revision_label, r.status AS revision_status, r.maturity
      FROM md_erp_binding b
      JOIN md_erp_identity i ON i.id = b.erp_identity_id
      JOIN md_material_revision r ON r.id = b.revision_id
     WHERE b.material_id = ? AND b.purpose = 'production'
       AND b.status = 'current' AND b.valid_to IS NULL
     ORDER BY b.id
  `).all(materialId) as BindingRow[];
}

export function pointerFactsOf(db: Db, materialId: number): PointerFacts {
  const material = materialOf(db, materialId);
  if (!material) throw AppError.notFound('物料不存在');

  const bindings = currentProductionBindings(db, materialId);
  const pointer = db.prepare('SELECT * FROM md_material_pointer WHERE material_id = ?')
    .get(materialId) as PointerRow | undefined;
  const latestSwitch = db.prepare(`
    SELECT id, from_revision_id, to_revision_id, status, completed_at
      FROM md_production_switch
     WHERE material_id = ? AND status = 'completed'
     ORDER BY id DESC LIMIT 1
  `).get(materialId) as SwitchRow | undefined;

  const reasons: string[] = [];
  let verdict: PointerVerdict = 'consistent';

  const pointerRevisionId = pointer?.current_production_revision_id ?? null;
  const binding = bindings.length === 1 ? bindings[0] : null;

  if (bindings.length !== 1) {
    verdict = 'ambiguous';
    reasons.push(bindings.length === 0
      ? '没有唯一的当前生产用途绑定（0 条），无法判定当前生产执行版'
      : `当前生产用途绑定有 ${bindings.length} 条，事实不唯一`);
  } else if (!binding) {
    verdict = 'ambiguous';
    reasons.push('当前生产用途绑定读取异常');
  } else {
    if (binding.revision_status !== 'published') {
      verdict = 'ambiguous';
      reasons.push(`当前生产绑定指向的 ${binding.revision_label ?? `#${binding.revision_id}`} 不是已发布版本（状态 ${binding.revision_status}）`);
    }
    if (!pointerRevisionId) {
      // 指针值为空：按“缺行”同样处理，但先看是否真的没有行
    } else if (binding && !db.prepare('SELECT 1 FROM md_material_revision WHERE id = ? AND material_id = ?')
      .get(pointerRevisionId, materialId)) {
      verdict = 'ambiguous';
      reasons.push(`指针指向的版本 #${pointerRevisionId} 不属于本物料，数据可能被外部改过`);
    }
    if (latestSwitch && Number(latestSwitch.to_revision_id) !== Number(binding.revision_id)) {
      verdict = 'ambiguous';
      reasons.push(`最近一次办结换绑目标是 ${labelOf(db, latestSwitch.to_revision_id) ?? `#${latestSwitch.to_revision_id}`}，`
        + `与当前生产绑定 ${binding.revision_label ?? `#${binding.revision_id}`} 不一致，无法判定哪一个是真实当前版`);
    }
  }

  if (verdict !== 'ambiguous' && binding) {
    if (!pointer) verdict = 'missing_row';
    else if (Number(pointerRevisionId) !== Number(binding.revision_id)) verdict = 'lagging';
    else verdict = 'consistent';
  }

  const repairable = verdict === 'lagging' || verdict === 'missing_row';
  const expected = binding ? { revisionId: binding.revision_id, revisionLabel: binding.revision_label } : null;

  const detail = verdict === 'consistent'
    ? `指针与当前生产绑定一致：${expected?.revisionLabel ?? '—'}`
    : verdict === 'lagging'
      ? `指针${pointerRevisionId ? `停在 ${labelOf(db, pointerRevisionId) ?? `#${pointerRevisionId}`}` : '为空（从未同步）'}，`
        + `实际生产绑定已是 ${expected?.revisionLabel ?? '—'}：可按绑定事实修正指针`
      : verdict === 'missing_row'
        ? `没有指针行；按唯一生产绑定 ${expected?.revisionLabel ?? '—'} 补一行`
        : `事实有歧义，保留待核：${reasons.join('；')}`;

  return {
    materialId,
    plmNo: material.plm_no,
    name: material.mat_name,
    pointer: {
      exists: Boolean(pointer),
      currentProductionRevisionId: pointerRevisionId,
      currentProductionRevisionLabel: labelOf(db, pointerRevisionId),
      updatedAt: pointer?.updated_at ?? null,
    },
    binding: binding
      ? {
        id: binding.id, revisionId: binding.revision_id, revisionLabel: binding.revision_label,
        code: binding.erp_code, validFrom: binding.valid_from,
        revisionStatus: binding.revision_status, maturity: binding.maturity,
      }
      : null,
    bindingCount: bindings.length,
    latestCompletedSwitch: latestSwitch
      ? {
        id: latestSwitch.id, fromRevisionId: latestSwitch.from_revision_id,
        toRevisionId: latestSwitch.to_revision_id,
        toRevisionLabel: labelOf(db, latestSwitch.to_revision_id),
        completedAt: latestSwitch.completed_at,
      }
      : null,
    expected,
    verdict,
    repairable,
    reasons,
    detail,
  };
}

/** 只读扫描：逐物料给出判定，默认只返回非一致项。 */
export function pointerScan(db: Db, options: { materialId?: number | null; limit?: number } = {}) {
  const limit = Math.min(Math.max(Number(options.limit ?? 200), 1), 500);
  if (options.materialId) {
    const facts = pointerFactsOf(db, Number(options.materialId));
    return { checked: 1, items: facts.verdict === 'consistent' ? [] : [facts], summary: { [facts.verdict]: 1 } };
  }
  const ids = db.prepare(`
    SELECT material_id FROM (
      SELECT material_id FROM md_production_switch WHERE status = 'completed'
      UNION
      SELECT material_id FROM md_erp_binding WHERE purpose = 'production'
      UNION
      SELECT material_id FROM md_material_pointer WHERE current_production_revision_id IS NOT NULL
    ) ORDER BY material_id LIMIT ?
  `).all(limit) as Array<{ material_id: number }>;

  const items = ids.map((row) => pointerFactsOf(db, Number(row.material_id)));
  const summary: Record<string, number> = {};
  for (const item of items) summary[item.verdict] = (summary[item.verdict] ?? 0) + 1;
  return {
    checked: items.length,
    items: items.filter((item) => item.verdict !== 'consistent'),
    summary,
  };
}

const repairInput = z.object({
  expectedBindingId: z.number().int().positive(),
  expectedRevisionId: z.number().int().positive(),
}).strict();

/**
 * 逐物料修正指针（只在隔离演练环境开放）。
 * 只写 `md_material_pointer.current_production_revision_id / updated_at`，
 * 不动绑定、版本、成熟度、申请与换绑记录。
 */
export function repairProductionPointer(db: Db, actor: SwitchActor, materialId: number, raw: unknown) {
  assertDrillEnvironment();
  const parsed = repairInput.safeParse(raw ?? {});
  if (!parsed.success) {
    throw AppError.badRequest('修指针参数不完整', parsed.error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })));
  }
  const input = parsed.data;

  const before = pointerFactsOf(db, materialId);
  if (before.verdict === 'consistent') {
    return { already: true, detail: before, repaired: false };
  }
  if (!before.repairable || !before.binding || !before.expected) {
    throw AppError.conflict('指针不能自动修正：事实有歧义，保留待核', before.reasons.map((reason, index) => ({
      field: `reason:${index}`, message: reason,
    })));
  }
  if (Number(input.expectedBindingId) !== Number(before.binding.id)
    || Number(input.expectedRevisionId) !== Number(before.expected.revisionId)) {
    throw AppError.conflict('页面已过期：当前生产绑定与提交时不一致，请刷新后重试');
  }

  const at = now();
  let seed: ReturnType<typeof pointerSeed> | null = null;
  try {
    db.transaction(() => {
      // 事务内重新取事实：防止两次点击/两个窗口用旧判定各写一次
      const fresh = pointerFactsOf(db, materialId);
      if (fresh.verdict === 'consistent') return;
      if (!fresh.repairable || !fresh.binding || !fresh.expected) throw new Error('RETRY_AMBIGUOUS');
      if (Number(fresh.binding.id) !== Number(input.expectedBindingId)
        || Number(fresh.expected.revisionId) !== Number(input.expectedRevisionId)) {
        throw new Error('RETRY_STALE_BINDING');
      }
      if (fresh.pointer.exists) {
        const updated = db.prepare(`
          UPDATE md_material_pointer
             SET current_production_revision_id = ?, updated_at = ?
           WHERE material_id = ? AND current_production_revision_id IS ?
        `).run(fresh.expected.revisionId, at, materialId, fresh.pointer.currentProductionRevisionId);
        if (Number(updated.changes) !== 1) throw new Error('RETRY_STALE_POINTER');
      } else {
        seed = insertPointerRow(db, materialId, fresh.expected.revisionId, at);
      }
      audit(db, {
        entity_type: 'md_material_pointer', entity_id: materialId, action: 'repair',
        before_value: {
          exists: fresh.pointer.exists,
          currentProductionRevisionId: fresh.pointer.currentProductionRevisionId,
          updatedAt: fresh.pointer.updatedAt,
        },
        after_value: {
          exists: true,
          currentProductionRevisionId: fresh.expected.revisionId,
          revisionLabel: fresh.expected.revisionLabel,
          basis: `binding:${fresh.binding.id}`,
          verdict: fresh.verdict,
          seed: seed ? { draft: seed.draftRevisionId, published: seed.publishedRevisionId, validation: seed.validationRevisionId, notes: seed.notes } : null,
        },
        operator: actor.username, entry_point: 'pointer-consistency',
        reason: `按唯一生产绑定修正指针（${fresh.verdict === 'missing_row' ? '补行' : '滞后修正'}）`,
      });
    }).immediate();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('RETRY_AMBIGUOUS')) {
      throw AppError.conflict('指针不能自动修正：事务内复核发现事实有歧义，已放弃写入');
    }
    if (message.includes('RETRY_STALE')) {
      throw AppError.conflict('页面已过期：指针或绑定刚被其他窗口改过，请刷新后重试');
    }
    throw error;
  }

  return {
    already: false,
    repaired: true,
    seed,
    detail: pointerFactsOf(db, materialId),
  };
}

/**
 * 切换事务内调用：把当前生产执行版指针同步到目标版本。
 * - 指针行存在：只改 production 一列与 updated_at；
 * - 指针行缺失：补一行（其余指针列留空，不臆造）；
 * - 值已一致：不写，避免无意义地刷 updated_at。
 */
export function syncProductionPointer(db: Db, materialId: number, revisionId: number, at: string): 'updated' | 'inserted' | 'unchanged' {
  const row = db.prepare('SELECT current_production_revision_id FROM md_material_pointer WHERE material_id = ?')
    .get(materialId) as { current_production_revision_id: number | null } | undefined;
  if (!row) {
    insertPointerRow(db, materialId, revisionId, at);
    return 'inserted';
  }
  if (Number(row.current_production_revision_id) === Number(revisionId)) return 'unchanged';
  db.prepare(`
    UPDATE md_material_pointer SET current_production_revision_id = ?, updated_at = ? WHERE material_id = ?
  `).run(revisionId, at, materialId);
  return 'updated';
}

/** 缺失行补行：可证的列一并补上，其余留空，理由随修复结果返回。 */
export function insertPointerRow(db: Db, materialId: number, productionRevisionId: number, at: string) {
  const seed = pointerSeed(db, materialId, productionRevisionId);
  db.prepare(`
    INSERT INTO md_material_pointer
      (material_id, current_draft_revision_id, current_published_revision_id,
       current_validation_revision_id, current_production_revision_id, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    materialId, seed.draftRevisionId, seed.publishedRevisionId,
    seed.validationRevisionId, seed.productionRevisionId, at,
  );
  return seed;
}
