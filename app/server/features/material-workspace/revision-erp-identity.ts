import { createHash } from 'node:crypto';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import {
  isTSystemCategory, usageLabel, usageOfMaturity, type ErpUsage,
} from '../../../shared/erp-code-rule';

export type ErpBindingPurpose = 'validation' | 'production' | 'legacy';

export type RevisionErpBinding = {
  identityId: number;
  bindingId: number;
  code: string;
  purpose: ErpBindingPurpose;
  purposeLabel: string;
  usage: ErpUsage | null;
  usageLabel: string;
  source: string;
  identityStatus: string;
  bindingStatus: string;
  effective: boolean;
  validFrom: string;
  validTo: string | null;
};

export type RevisionErpIdentityView = {
  materialId: number;
  revisionId: number;
  /** 与版本身份、有效绑定及身份状态共同派生的稳定变更标记。 */
  changeToken: string;
  revisionLabel: string | null;
  status: string;
  maturity: string | null;
  financialCategory: number;
  expectedPurpose: 'validation' | 'production';
  expectedUsage: ErpUsage;
  expectedUsageLabel: string;
  state: 'bound' | 'legacy' | 'unbound' | 'identity_inactive' | 'purpose_mismatch';
  primary: RevisionErpBinding | null;
  currentMappings: RevisionErpBinding[];
  historyMappings: RevisionErpBinding[];
  note: string;
};

type RevisionRow = {
  id: number;
  material_id: number;
  revision_label: string | null;
  status: string;
  maturity: string | null;
  financial_category: number;
  updated_at: string;
};

type BindingRow = {
  binding_id: number;
  identity_id: number;
  revision_id: number;
  purpose: ErpBindingPurpose;
  valid_from: string;
  valid_to: string | null;
  binding_status: string;
  code_usage: string | null;
  erp_code: string;
  identity_status: string;
  source: string;
  identity_updated_at: string;
};

type RevisionIdentitySnapshot = {
  revision: RevisionRow;
  rows: BindingRow[];
};

const PURPOSE_LABEL: Record<ErpBindingPurpose, string> = {
  validation: '验证/试制用途',
  production: '生产/正式用途',
  legacy: '存量身份',
};

function expectedOf(category: number, maturity: string | null): {
  purpose: 'validation' | 'production';
  usage: ErpUsage;
} {
  if (!isTSystemCategory(category)) return { purpose: 'production', usage: 'single' };
  const usage = usageOfMaturity(category, maturity);
  return {
    usage,
    purpose: usage === 'verify' || usage === 'trial' ? 'validation' : 'production',
  };
}

function loadSnapshot(db: Db, materialId: number, revisionId: number): RevisionIdentitySnapshot {
  const revision = db.prepare(`
    SELECT id, material_id, revision_label, status, maturity, financial_category, updated_at
      FROM md_material_revision
     WHERE id = ? AND material_id = ?
  `).get(revisionId, materialId) as RevisionRow | undefined;
  if (!revision) throw AppError.notFound('版本不存在或不属于该物料');

  const rows = db.prepare(`
    SELECT b.id AS binding_id, b.erp_identity_id AS identity_id, b.revision_id,
           b.purpose, b.valid_from, b.valid_to, b.status AS binding_status,
           i.erp_code, i.status AS identity_status, i.source, i.code_usage,
           i.updated_at AS identity_updated_at
      FROM md_erp_binding b
      JOIN md_erp_identity i ON i.id = b.erp_identity_id
     WHERE b.material_id = ? AND b.revision_id = ?
     ORDER BY CASE
                WHEN b.status = 'current' AND b.valid_to IS NULL THEN 0
                ELSE 1
              END,
              b.id DESC
  `).all(materialId, revisionId) as BindingRow[];

  return { revision, rows };
}

/**
 * 只哈希身份判定所需的行。轮询端只返回这枚标记，不返回名称、映射和说明；
 * 初始读取返回的同一 token 可让客户端区分“没有变化”和“需要重读”。
 */
function changeTokenOf(snapshot: RevisionIdentitySnapshot): string {
  const { revision, rows } = snapshot;
  return createHash('sha256').update(JSON.stringify({
    revision: [
      revision.id,
      revision.material_id,
      revision.revision_label,
      revision.status,
      revision.maturity,
      revision.financial_category,
      revision.updated_at,
    ],
    bindings: rows.map((row) => [
      row.binding_id,
      row.identity_id,
      row.revision_id,
      row.purpose,
      row.valid_from,
      row.valid_to,
      row.binding_status,
      row.erp_code,
      row.identity_status,
      row.source,
      row.code_usage,
      row.identity_updated_at,
    ]),
  })).digest('hex');
}

/** 当前版本 ERP 身份的轻量变更标记；调用方仍需先完成对象读权限判定。 */
export function readRevisionErpIdentityChange(
  db: Db, materialId: number, revisionId: number,
): { token: string } {
  return { token: changeTokenOf(loadSnapshot(db, materialId, revisionId)) };
}

 
export function readRevisionErpIdentity(
  db: Db, materialId: number, revisionId: number,
): RevisionErpIdentityView {
  const snapshot = loadSnapshot(db, materialId, revisionId);
  const { revision, rows } = snapshot;

  const expected = expectedOf(Number(revision.financial_category), revision.maturity);

  const mappings = rows.map((row): RevisionErpBinding => {
    const purpose = row.purpose;
    const usage: ErpUsage | null = purpose === 'legacy'
      ? null
      : purpose === expected.purpose
        ? expected.usage
        : isTSystemCategory(revision.financial_category)
          ? usageOfMaturity(revision.financial_category, purpose === 'validation' ? 'T1' : 'T2')
          : 'single';
    return {
      identityId: Number(row.identity_id),
      bindingId: Number(row.binding_id),
      code: String(row.erp_code),
      purpose,
      purposeLabel: PURPOSE_LABEL[purpose],
      usage,
      usageLabel: usage ? usageLabel(usage) : '存量身份',
      source: String(row.source),
      identityStatus: String(row.identity_status),
      bindingStatus: String(row.binding_status),
      effective: row.binding_status === 'current'
        && row.valid_to === null
        && row.identity_status === 'active',
      validFrom: String(row.valid_from),
      validTo: row.valid_to === null ? null : String(row.valid_to),
    };
  });

  const currentMappings = mappings.filter((item) =>
    item.bindingStatus === 'current' && item.validTo === null);
  const historyMappings = mappings.filter((item) =>
    !(item.bindingStatus === 'current' && item.validTo === null));

  const expectedCurrent = currentMappings.find((item) => item.purpose === expected.purpose);
  const legacyCurrent = currentMappings.find((item) => item.purpose === 'legacy');
  const selected = expectedCurrent ?? legacyCurrent ?? null;

  let state: RevisionErpIdentityView['state'] = 'unbound';
  let primary: RevisionErpBinding | null = null;
  let note = '该版本没有当前有效的 ERP 绑定。若需发号，请按既有发布/成熟度流程办理。';

  if (selected) {
    if (selected.identityStatus !== 'active') {
      state = 'identity_inactive';
      note = `该版本有 ${selected.code} 绑定，但 ERP 身份状态为 ${selected.identityStatus}，不作为当前有效码。`;
    } else if (selected.source === 'legacy' || selected.purpose === 'legacy') {
      state = 'legacy';
      primary = selected;
      note = `${selected.code} 是已核准的存量身份；仅表示编码归属，不据此推定新的生产或验证用途。`;
    } else {
      state = 'bound';
      primary = selected;
      note = `按该版本成熟度显示${usageLabel(expected.usage)}；PLM 永久号与 ERP 码分别保留。`;
    }
  } else if (currentMappings.length > 0) {
    state = 'purpose_mismatch';
    note = `该版本当前只绑定了其他用途（${currentMappings.map((item) => item.purposeLabel).join('、')}），不把该码当成本版本主码。`;
  } else if (historyMappings.length > 0) {
    note = '该版本只有历史绑定；历史码可在明细中追溯，但不是当前有效码。';
  }

  return {
    materialId,
    revisionId,
    changeToken: changeTokenOf(snapshot),
    revisionLabel: revision.revision_label,
    status: revision.status,
    maturity: revision.maturity,
    financialCategory: Number(revision.financial_category),
    expectedPurpose: expected.purpose,
    expectedUsage: expected.usage,
    expectedUsageLabel: usageLabel(expected.usage),
    state,
    primary,
    currentMappings,
    historyMappings,
    note,
  };
}

