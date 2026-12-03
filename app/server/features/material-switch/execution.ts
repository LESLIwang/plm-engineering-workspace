import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { audit } from '../material-md/audit';
import { switchReadinessOf, type SwitchActor } from './service';
import { assertDrillEnvironment, drillErpReceipt, type DrillOutcome } from './erp-adapter';
import { pointerFactsOf, syncProductionPointer } from './pointer-consistency';
import { markChildTasksDone } from '../material-maturity/child-plan-actions';
import { assertErpSyncGateOpen } from './release-gate';

 

const OUTCOMES = ['success', 'failed', 'wrong_code', 'version_mismatch', 'missing'] as const;

type SwitchRow = {
  id: number; material_id: number; from_revision_id: number | null; to_revision_id: number;
  status: 'pending' | 'completed' | 'cancelled'; stock_state: string; stock_qty_text: string | null;
  disposition: string | null; created_by: string; created_at: string; completed_at: string | null;
};

type ReceiptRow = {
  id: number; switch_id: number; application_id: number; adapter: string; simulated: number;
  code: string | null; revision_label: string | null;
  outcome: string; message: string; receipt_json: string;
  requested_by: string; at: string;
};

export function bomImpactOf(db: Db, materialId: number, revisionId: number) {
  const children = db.prepare('SELECT COUNT(*) AS n FROM md_revision_bom_line WHERE parent_revision_id = ?')
    .get(revisionId) as { n: number };
  const parents = db.prepare(`
    SELECT DISTINCT p.id AS material_id, p.plm_no, p.mat_name,
           pr.id AS revision_id, pr.revision_label,
           EXISTS (SELECT 1 FROM md_erp_binding b
                    WHERE b.material_id = p.id AND b.purpose = 'production'
                      AND b.status = 'current' AND b.valid_to IS NULL) AS erp_executed
      FROM md_revision_bom_line l
      JOIN md_material_revision cr ON cr.id = l.child_revision_id
      JOIN md_material_revision pr ON pr.id = l.parent_revision_id
      JOIN md_material p ON p.id = pr.material_id
     WHERE cr.material_id = ?
  `).all(materialId) as Array<{ material_id: number; plm_no: string | null; mat_name: string; revision_id: number; revision_label: string | null; erp_executed: number }>;
  /** 旧 BOM 表若只按物料引用、没有具体版本：无法判断父版本与 ERP 执行状态 → 按“影响不确定”处理 */
  const legacy = db.prepare('SELECT COUNT(*) AS n FROM bom_line WHERE child_mat_id = ?').get(materialId) as { n: number };
  return {
    children: Number(children.n),
    parents: parents.map((row) => ({
      materialId: Number(row.material_id), plmNo: row.plm_no, name: row.mat_name,
      revisionId: Number(row.revision_id), revisionLabel: row.revision_label,
      erpExecuted: Number(row.erp_executed) === 1,
    })),
    legacyRefs: Number(legacy.n),
  };
}

export function switchImpactOf(db: Db, applicationId: number) {
  const view = switchReadinessOf(db, applicationId);
  const { materialId, toRevisionId } = {
    materialId: view.application.materialId,
    toRevisionId: view.application.toRevisionId,
  };
  const raw = bomImpactOf(db, materialId, toRevisionId);
  const uncertain = raw.legacyRefs > 0;
   
  const tasksRequired = 0;
  return {
    materialId,
    revisionId: toRevisionId,
    revisionLabel: view.application.toRevisionLabel,
    children: raw.children,
    parents: raw.parents,
    legacyRefs: raw.legacyRefs,
    tasksRequired,
    uncertain,
    note: uncertain
      ? '旧 BOM 表存在按物料引用的记录，无法确认父版本与 ERP 执行状态：影响不确定，保留人工核对'
      : raw.parents.length > 0
        ? `有 ${raw.parents.length} 个父项引用；换绑不改生产码，父 BOM 的 ERP 行内容不变，无需父 BOM 同步任务`
        : '没有子项、没有父项引用：不需要父 BOM 同步任务',
  };
}

function switchRowOf(db: Db, applicationId: number, materialId: number, toRevisionId: number): SwitchRow | undefined {
  const byWorkflow = db.prepare(`
    SELECT * FROM md_production_switch WHERE workflow_instance_id = ? ORDER BY id DESC LIMIT 1
  `).get(`maturity:${applicationId}`) as SwitchRow | undefined;
  if (byWorkflow) return byWorkflow;
  return db.prepare(`
    SELECT * FROM md_production_switch
     WHERE material_id = ? AND to_revision_id = ? AND status = 'pending'
     ORDER BY id DESC LIMIT 1
  `).get(materialId, toRevisionId) as SwitchRow | undefined;
}

function receiptsOf(db: Db, switchId: number) {
  return db.prepare('SELECT * FROM md_switch_receipt WHERE switch_id = ? ORDER BY id').all(switchId) as ReceiptRow[];
}

function receiptView(row: ReceiptRow) {
  let erpDocNo: string | null = null;
  let effectiveAt: string | null = null;
  try {
    const parsed = JSON.parse(row.receipt_json) as { erpDocNo?: string | null; effectiveAt?: string | null };
    erpDocNo = parsed.erpDocNo ?? null;
    effectiveAt = parsed.effectiveAt ?? null;
  } catch {
    erpDocNo = null;
  }
  return {
    id: row.id, adapter: row.adapter, simulated: Number(row.simulated) === 1,
    erpDocNo, effectiveAt,
    code: row.code, revisionLabel: row.revision_label,
    outcome: row.outcome,
    outcomeLabel: row.outcome === 'success' ? '成功'
      : row.outcome === 'failed' ? 'ERP 失败'
        : row.outcome === 'wrong_code' ? '码不一致'
          : row.outcome === 'version_mismatch' ? '版本不一致' : '回执缺失',
    message: row.message,
    requestedBy: row.requested_by,
    at: row.at,
  };
}

export function switchExecutionView(db: Db, applicationId: number) {
  const readiness = switchReadinessOf(db, applicationId);
  const app = readiness.application;
  const bindingId = (app as unknown as { productionBindingId: number | null }).productionBindingId;
  const impact = switchImpactOf(db, applicationId);
  const row = switchRowOf(db, applicationId, app.materialId, app.toRevisionId);
  const receipts = row ? receiptsOf(db, row.id) : [];
  const reasons: string[] = [];
  if (app.status !== 'pending_erp') reasons.push(`申请当前状态是 ${app.status}，不在待办理`);
  if (!readiness.readiness.ready) reasons.push(...readiness.readiness.reasons);
  if (!bindingId) reasons.push('没有当前生产用途绑定，不能换绑');
  if (impact.uncertain) reasons.push(impact.note);
  else if (impact.tasksRequired > 0) reasons.push(impact.note);
  if (row?.status === 'pending' && receipts.some((receipt) => receipt.outcome !== 'success')) {
    // 有失败尝试不算阻断：允许重试，这里只保留历史
  }
  const canExecute = reasons.length === 0 && app.status === 'pending_erp' && readiness.readiness.ready;

  /**
   * 最近一次未通过的回执：失败后重开要能直接看到具体原因，
   * 不能只靠“回执记录”里翻历史（T 的 O2）。
   */
  const failedReceipts = receipts.filter((receipt) => receipt.outcome !== 'success');
  const lastFailure = failedReceipts.length
    ? (() => {
      const last = failedReceipts[failedReceipts.length - 1];
      const view = receiptView(last);
      return {
        receiptId: view.id,
        outcome: view.outcome,
        outcomeLabel: view.outcomeLabel,
        message: view.message,
        code: view.code,
        revisionLabel: view.revisionLabel,
        erpDocNo: view.erpDocNo,
        requestedBy: view.requestedBy,
        at: view.at,
        /** 失败之后是否已有成功回执：有则失败已恢复，不再提示重试 */
        superseded: receipts.some((receipt) => receipt.id > last.id && receipt.outcome === 'success'),
      };
    })()
    : null;

  return {
    application: {
      ...app,
      productionBindingId: bindingId,
    },
    readiness: readiness.readiness,
    latestCheck: readiness.latestCheck,
    erpCheck: readiness.erpCheck,
    impact,
    binding: (() => {
      // 办结后当前绑定已指向新版本；历史信息要按换绑记录回看，不能拿“当前”冒充“原来”
      const fromId = row?.from_revision_id ?? app.productionBindingRevision;
      const fromRow = fromId
        ? db.prepare('SELECT revision_label FROM md_material_revision WHERE id = ?').get(fromId) as { revision_label: string | null } | undefined
        : undefined;
      return {
        bindingId,
        code: app.productionCode,
        fromRevisionId: fromId,
        fromRevisionLabel: fromRow?.revision_label ?? app.productionBindingLabel,
        toRevisionId: row?.to_revision_id ?? app.toRevisionId,
        toRevisionLabel: app.toRevisionLabel,
      };
    })(),
    execution: row
      ? {
        switchId: row.id,
        status: row.status,
        createdAt: row.created_at,
        completedAt: row.completed_at,
        simulated: receipts.every((receipt) => Number(receipt.simulated) === 1),
        receipts: receipts.map(receiptView),
        lastFailure,
      }
      : { switchId: null, status: 'none' as const, createdAt: null, completedAt: null, simulated: true, receipts: [], lastFailure: null },
    /** 当前生产执行版指针事实：与绑定是否一致、能否按事实修正 */
    pointer: pointerFactsOf(db, app.materialId),
    canExecute,
    reasons,
     
    receiptSource: 'drill-erp（隔离演练，simulated=true）',
  };
}

const executeInput = z.object({
  requestKey: z.string().trim().min(8).max(80),
  expectedBindingId: z.number().int().positive(),
  expectedFromRevisionId: z.number().int().positive(),
  expectedToRevisionId: z.number().int().positive(),
  drillScenario: z.enum(OUTCOMES).optional(),
}).strict();

function stockFields(check: ReturnType<typeof switchReadinessOf>['latestCheck']) {
  const stock = check?.items.find((item) => item.category === 'stock');
  const production = check?.items.find((item) => item.category === 'production');
  const purchase = check?.items.find((item) => item.category === 'purchase');
  const outsourcing = check?.items.find((item) => item.category === 'outsourcing');
  const stockState = !stock ? 'unknown' : stock.state === 'zero' ? 'reported' : stock.state === 'known' ? 'reported' : 'unknown';
  const qty = !stock ? null : stock.state === 'zero' ? '0' : stock.state === 'known' ? stock.qtyText : null;
  const disposition = check
    ? JSON.stringify({
      checkId: check.id,
      items: check.items.map((item) => ({
        category: item.category, state: item.state, qty: item.qtyText, unit: item.unit,
        action: item.latestDisposition?.action ?? null,
        responsible: item.latestDisposition?.responsible ?? null,
      })),
    })
    : null;
  return {
    stockState, qty,
    wip: production?.state === 'known' ? production.qtyText : null,
    intransit: purchase?.state === 'known' || outsourcing?.state === 'known'
      ? [purchase?.qtyText, outsourcing?.qtyText].filter(Boolean).join(' / ') || null
      : null,
    evidence: check ? `check#${check.id}；范围 ${check.scopeText}；业务时点 ${check.asOf}；依据 ${check.basis}` : null,
    disposition,
  };
}

function ensurePendingSwitch(db: Db, actor: SwitchActor, applicationId: number, app: ReturnType<typeof switchReadinessOf>['application'], check: ReturnType<typeof switchReadinessOf>['latestCheck']): SwitchRow {
  const existing = switchRowOf(db, applicationId, app.materialId, app.toRevisionId);
  if (existing) {
    if (existing.status !== 'pending') throw AppError.conflict(`该申请已有 ${existing.status} 的换绑记录，不能重复办理`);
    return existing;
  }
  const fields = stockFields(check);
  const at = now();
  const info = db.prepare(`
    INSERT INTO md_production_switch
      (material_id, from_revision_id, to_revision_id, status, stock_state, stock_qty_text,
       wip_qty_text, intransit_qty_text, stock_evidence, disposition, workflow_instance_id,
       created_by, created_at, completed_at)
    VALUES (?,?,?, 'pending', ?,?,?,?,?,?,?,?,?, NULL)
  `).run(
    app.materialId, app.productionBindingRevision, app.toRevisionId,
    fields.stockState, fields.qty, fields.wip, fields.intransit,
    fields.evidence, fields.disposition, `maturity:${applicationId}`,
    actor.username, at,
  );
  audit(db, {
    entity_type: 'md_production_switch', entity_id: Number(info.lastInsertRowid), action: 'create',
    before_value: { status: null }, after_value: { status: 'pending', toRevisionId: app.toRevisionId, stockState: fields.stockState },
    operator: actor.username, entry_point: 'switch-execute', reason: '换绑前证据齐备，登记待执行',
  });
  return db.prepare('SELECT * FROM md_production_switch WHERE id = ?').get(Number(info.lastInsertRowid)) as SwitchRow;
}

export function executeSwitch(db: Db, actor: SwitchActor, applicationId: number, raw: unknown) {
  assertDrillEnvironment();
  const parsed = executeInput.safeParse(raw ?? {});
  if (!parsed.success) {
    throw AppError.badRequest('换绑参数不完整', parsed.error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })));
  }
  const input = parsed.data;

  const existingReceipt = db.prepare('SELECT * FROM md_switch_receipt WHERE request_key = ?').get(input.requestKey) as ReceiptRow | undefined;
  if (existingReceipt) {
    if (existingReceipt.application_id !== applicationId) {
      throw AppError.conflict('该请求键已被另一张申请使用；请重新打开弹窗再提交');
    }
    return { already: true, completed: false, detail: switchExecutionView(db, applicationId), receipt: receiptView(existingReceipt) };
  }

  const view = switchExecutionView(db, applicationId);
  const app = view.application;
  const currentBindingId = view.binding.bindingId;

  if (app.status === 'completed') {
    return { already: true, completed: true, detail: view, receipt: null };
  }
  if (app.status !== 'pending_erp') {
    throw AppError.conflict(
      `申请当前状态是 ${app.status}，尚未进入物料管理员办理；SQE 确认前不得建码、回码或换绑`,
      [{ field: 'status', message: 'pending_sqe/returned 状态只允许 SQE 决策或 NPI 处理后重提' }],
    );
  }
   
  assertErpSyncGateOpen(db, Number(app.materialId), 'switch');
  if (!view.canExecute) {
    throw AppError.conflict('当前还不满足换绑条件', view.reasons.map((reason, index) => ({ field: `reason:${index}`, message: reason })));
  }
  if (Number(input.expectedBindingId) !== Number(currentBindingId)
    || Number(input.expectedFromRevisionId) !== Number(app.productionBindingRevision)
    || Number(input.expectedToRevisionId) !== Number(app.toRevisionId)) {
    throw AppError.conflict('页面已过期：当前绑定或目标版本与提交时不一致，请刷新后重试', [
      { field: 'binding', message: `页面 ${input.expectedBindingId}/${input.expectedFromRevisionId}→${input.expectedToRevisionId}，当前 ${currentBindingId}/${app.productionBindingRevision}→${app.toRevisionId}` },
    ]);
  }
  if (!app.productionCode) throw AppError.conflict('没有生产用途码，不能换绑');

  const receipt = drillErpReceipt({
    materialPlmNo: app.plmNo,
    code: app.productionCode,
    fromRevisionLabel: app.productionBindingLabel,
    toRevisionLabel: app.toRevisionLabel ?? `#${app.toRevisionId}`,
    toRevisionId: app.toRevisionId,
  }, (input.drillScenario ?? 'success') as DrillOutcome);

  const at = now();
  const persistReceipt = (switchId: number): number => {
    const info = db.prepare(`
      INSERT INTO md_switch_receipt
        (switch_id, application_id, request_key, adapter, simulated, code, revision_label,
         outcome, message, receipt_json, requested_by, requested_by_id, at)
      VALUES (?,?,?,?,1,?,?,?,?,?,?,?,?)
    `).run(
      switchId, applicationId, input.requestKey, receipt.adapter, receipt.code, receipt.revisionLabel,
      receipt.outcome, receipt.message, JSON.stringify(receipt), actor.username, actor.userId, at,
    );
    audit(db, {
      entity_type: 'md_switch_receipt', entity_id: Number(info.lastInsertRowid), action: 'receive',
      before_value: null,
      after_value: { outcome: receipt.outcome, code: receipt.code, revisionLabel: receipt.revisionLabel, simulated: true },
      operator: actor.username, entry_point: 'switch-execute', reason: receipt.message,
    });
    return Number(info.lastInsertRowid);
  };

  const targetLabel = app.toRevisionLabel ?? `#${app.toRevisionId}`;
  if (receipt.outcome !== 'success' || receipt.code !== app.productionCode || receipt.revisionLabel !== targetLabel) {
    /**
     * 未通过的回执：**先落一条尝试记录**再报错（进度保留可重试）。
     * 这类失败完全在事务之外，绑定、成熟度、指针、申请都不会被碰到。
     */
    const failedRow = ensurePendingSwitch(db, actor, applicationId, app, view.latestCheck);
    persistReceipt(failedRow.id);
    if (receipt.outcome !== 'success') {
      throw AppError.conflict(`换绑未完成：${receipt.message}`, [
        { field: 'erpReceipt', message: `${receipt.adapter}（演练）：${receipt.outcome}` },
        { field: 'retry', message: '进度已保存，修正后可重试；未改绑定、未改成熟度、未同步指针' },
      ]);
    }
    throw AppError.conflict('换绑未完成：ERP 回执与生产码或目标版本不一致', [
      { field: 'erpReceipt', message: `回执 ${receipt.code}/${receipt.revisionLabel}，应为 ${app.productionCode}/${app.toRevisionLabel}` },
    ]);
  }

   
  const oldRevision = app.productionBindingRevision
    ? db.prepare('SELECT maturity FROM md_material_revision WHERE id = ?')
      .get(app.productionBindingRevision) as { maturity: string | null } | undefined
    : undefined;
  const oldMaturity = oldRevision?.maturity ?? null;

  let switchId = 0;
  let receiptId = 0;
  try {
    db.transaction(() => {
      /**
       * 成功回执与全部写入放在**同一个事务**：任何一步失败（含故障注入）
       * 都不会留下“回执成功但没办结”或“指针半截”的中间态。
       */
      const row = ensurePendingSwitch(db, actor, applicationId, app, view.latestCheck);
      switchId = row.id;
      receiptId = persistReceipt(row.id);

      const binding = db.prepare(`
        SELECT id, revision_id FROM md_erp_binding
         WHERE id = ? AND status = 'current' AND valid_to IS NULL
      `).get(Number(input.expectedBindingId)) as { id: number; revision_id: number } | undefined;
      if (!binding || Number(binding.revision_id) !== Number(app.productionBindingRevision)) {
        throw new Error('RETRY_STALE_BINDING');
      }
      const closed = db.prepare(`
        UPDATE md_maturity_application SET status = 'completed', updated_at = ?
         WHERE id = ? AND status = 'pending_erp'
      `).run(at, applicationId);
      if (Number(closed.changes) !== 1) throw new Error('RETRY_STALE_APPLICATION');

      db.prepare(`UPDATE md_erp_binding SET status = 'history', valid_to = ?
          WHERE id = ? AND status = 'current' AND valid_to IS NULL`).run(at, Number(input.expectedBindingId));
      db.prepare(`
        INSERT INTO md_erp_binding
          (erp_identity_id, material_id, revision_id, purpose, valid_from, valid_to, status, evidence_ref, created_by, created_at)
        VALUES (?,?,?, 'production', ?, NULL, 'current', ?, ?, ?)
      `).run(
        Number((db.prepare('SELECT erp_identity_id FROM md_erp_binding WHERE id = ?').get(Number(input.expectedBindingId)) as { erp_identity_id: number }).erp_identity_id),
        app.materialId, app.toRevisionId, at, `switch:${switchId}/receipt:${receiptId}`, actor.username, at,
      );
      db.prepare(`
        UPDATE md_material_revision SET maturity = 'T2', updated_at = ?
         WHERE id = ? AND maturity = 'T1'
      `).run(at, app.toRevisionId);
      /**
       * 版本历史标识：旧版本本身不改成熟度、不改内容，只在绑定上转 history
       * 并写 valid_to；这里补一条审计，明确“哪一版从当前转历史”。
       */
      if (app.productionBindingRevision) {
        audit(db, {
          entity_type: 'md_material_revision', entity_id: Number(app.productionBindingRevision), action: 'history',
          before_value: { productionRole: 'current', maturity: oldMaturity },
          after_value: { productionRole: 'history', maturity: oldMaturity, validTo: at, replacedBy: app.toRevisionId },
          operator: actor.username, entry_point: 'switch-execute',
          reason: `生产执行版由 ${app.productionBindingLabel ?? `#${app.productionBindingRevision}`} 转为历史，成熟度保留`,
        });
      }
      /**
       * 当前生产执行版指针：与绑定在同一事务内同步。
       * 指针是投影，绑定是事实；先换绑再同步，任何一步失败都整体回滚，指针不留半截。
       */
      const pointerSync = syncProductionPointer(db, app.materialId, app.toRevisionId, at);
      db.prepare(`
        UPDATE md_production_switch SET status = 'completed', completed_at = ? WHERE id = ?
      `).run(at, switchId);
      audit(db, {
        entity_type: 'md_material_pointer', entity_id: app.materialId, action: pointerSync === 'unchanged' ? 'sync-noop' : 'sync',
        before_value: { currentProductionRevisionId: app.productionBindingRevision },
        after_value: { currentProductionRevisionId: app.toRevisionId, mode: pointerSync },
        operator: actor.username, entry_point: 'switch-execute',
        reason: '换绑完成，当前生产执行版指针同步到目标版本',
      });
      audit(db, {
        entity_type: 'md_production_switch', entity_id: switchId, action: 'complete',
        before_value: { status: 'pending' }, after_value: { status: 'completed', toRevisionId: app.toRevisionId, code: app.productionCode, receiptId },
        operator: actor.username, entry_point: 'switch-execute', reason: 'ERP 演练回执匹配，完成换绑',
      });
      audit(db, {
        entity_type: 'md_erp_binding', entity_id: Number(input.expectedBindingId), action: 'switch',
        before_value: { revisionId: app.productionBindingRevision, status: 'current' },
        after_value: { revisionId: app.toRevisionId, status: 'current', code: app.productionCode },
        operator: actor.username, entry_point: 'switch-execute', reason: `换绑 ${app.productionBindingLabel ?? ''} → ${app.toRevisionLabel ?? ''}`,
      });
      audit(db, {
        entity_type: 'md_material_revision', entity_id: app.toRevisionId, action: 'maturity',
        before_value: { maturity: 'T1' }, after_value: { maturity: 'T2' },
        operator: actor.username, entry_point: 'switch-execute', reason: '试产版本切换完成，目标版本生效 T2',
      });
      audit(db, {
        entity_type: 'md_maturity_application', entity_id: applicationId, action: 'complete',
        before_value: { status: 'pending_erp' }, after_value: { status: 'completed', switchId },
        operator: actor.username, entry_point: 'switch-execute', reason: '试产申请办结',
      });
      // 整机计划里的子件若走的是“已有正式码接管”，换绑成功即该项完成
      markChildTasksDone(db, applicationId, at);
    }).immediate();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('RETRY_STALE')) {
      throw AppError.conflict('页面已过期：绑定或申请刚被其他窗口处理，请刷新后重试', [
        { field: 'stale', message: '本次未写绑定、未改成熟度、未办结申请' },
      ]);
    }
    throw error;
  }

  return {
    already: false,
    completed: true,
    detail: switchExecutionView(db, applicationId),
    receipt: receiptView(db.prepare('SELECT * FROM md_switch_receipt WHERE id = ?').get(receiptId) as ReceiptRow),
  };
}

export function switchExecutionQueue(db: Db) {
  /**
   * 待办 + 最近办结：办结后仍能从岗位页回看结果（只读），
   * 但 `canExecute` 必为 false，不会二次换绑。
   */
  const rows = db.prepare(`
    SELECT a.id, a.status AS app_status
      FROM md_maturity_application a
     WHERE (a.status = 'pending_erp' AND a.production_code IS NOT NULL)
        OR EXISTS (SELECT 1 FROM md_production_switch s
                    WHERE s.workflow_instance_id = 'maturity:' || a.id AND s.status = 'completed')
     ORDER BY CASE a.status WHEN 'pending_erp' THEN 0 ELSE 1 END, a.id DESC
     LIMIT 50
  `).all() as Array<{ id: number; app_status: string }>;
  return {
    items: rows.map((row) => {
      const view = switchExecutionView(db, Number(row.id));
      return {
        applicationId: Number(row.id),
        requestNo: view.application.requestNo,
        materialId: view.application.materialId,
        plmNo: view.application.plmNo,
        name: view.application.name,
        productionCode: view.binding.code,
        fromRevisionLabel: view.binding.fromRevisionLabel,
        toRevisionLabel: view.binding.toRevisionLabel,
        readinessReady: view.readiness.ready,
        executionStatus: view.execution.status,
        canExecute: view.canExecute,
        reasons: view.reasons,
        impact: view.impact,
      };
    }),
  };
}
