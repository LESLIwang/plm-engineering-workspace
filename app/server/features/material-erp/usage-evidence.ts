import type { Db } from '../../core/database';
import type { CodeUsageKey } from '../material-md/erp-class-guard';

 

export type UsageEvidenceSource = 'batch-snapshot' | 'release-snapshot' | 'publish-fact' | 'none';

export type UsageEvidence = {
  usage: CodeUsageKey | null;
  maturity: 'T1' | 'T2' | 'T3' | null;
  source: UsageEvidenceSource;
  /** 给人看的一句来源说明，直接进阻断文案 */
  detail: string;
};

const USAGE_TEXT: Record<CodeUsageKey, string> = {
  verify: '验证码（3 前缀）', production: '生产码（1 前缀）',
  trial: '试制码', formal: '正式码', single: '单码',
};

function normalizeUsage(raw: string | null | undefined): CodeUsageKey | null {
  const text = String(raw ?? '').trim();
  return text === 'verify' || text === 'production' || text === 'trial' || text === 'formal' || text === 'single'
    ? text : null;
}

function normalizeMaturity(raw: string | null | undefined): 'T1' | 'T2' | 'T3' | null {
  const text = String(raw ?? '').trim().toUpperCase();
  return text === 'T1' || text === 'T2' || text === 'T3' ? text : null;
}

export const NO_EVIDENCE: UsageEvidence = {
  usage: null, maturity: null, source: 'none',
  detail: '没有可证明的用途：批次快照未记录、送审快照无成熟度、也没有发布事实',
};

/** 按 ①批次快照 ②送审冻结 ③发布事实 的顺序取证；都不成立就返回 none */
export function usageEvidenceOf(db: Db, input: {
  releaseItemId: number;
  revisionId: number;
  /** 组批时冻结的用途（BatchRowSnapshot.codeUsage） */
  snapshotUsage?: string | null;
}): UsageEvidence {
  const frozen = normalizeUsage(input.snapshotUsage);
  if (frozen) {
    return {
      usage: frozen, maturity: null, source: 'batch-snapshot',
      detail: `组批时冻结的用途：${USAGE_TEXT[frozen]}`,
    };
  }

  const item = db.prepare('SELECT snapshot_json FROM md_release_request_item WHERE id = ?')
    .get(input.releaseItemId) as { snapshot_json: string } | undefined;
  if (item) {
    try {
      const parsed = JSON.parse(String(item.snapshot_json)) as { base?: { maturity?: string | null } };
      const maturity = normalizeMaturity(parsed?.base?.maturity);
      if (maturity) {
        return {
          usage: null, maturity, source: 'release-snapshot',
          detail: `送审冻结时的成熟度：${maturity}`,
        };
      }
    } catch {
      // 快照坏了就当没有证据，不猜
    }
  }

  const fact = db.prepare(`
    SELECT code_usage, maturity FROM md_release_publish
     WHERE revision_id = ? ORDER BY id DESC LIMIT 1
  `).get(input.revisionId) as { code_usage: string | null; maturity: string | null } | undefined;
  if (fact) {
    const usage = normalizeUsage(fact.code_usage);
    const maturity = normalizeMaturity(fact.maturity);
    if (usage || maturity) {
      return {
        usage, maturity, source: 'publish-fact',
        detail: `发布事实记录：${usage ? USAGE_TEXT[usage] : '用途空'}${maturity ? `、成熟度 ${maturity}` : ''}`,
      };
    }
  }

  return NO_EVIDENCE;
}

 
export type FixPath = { kind: 'reimport' | 'manual'; text: string };

/**
 * 「用途待核」专用的纠正说明。
 *
 * 这一种**不能**用 `fixPathOf`：那说的是"编码对不对"，而这里连"该发哪个前缀"都还没定，
 * 让人"把正确编码重新导入"等于让他猜——先补当时的成熟度/用途，才有可能谈编码。
 */
export const UNDETERMINED_FIX: FixPath = {
  kind: 'manual',
  text: '用途待核：先补这一版当时的成熟度（送审记录/发布事实），或转人工确认用途后再回填、建料',
};

export function fixPathOf(erpCode: string | null | undefined): FixPath {
  const code = String(erpCode ?? '').trim();
  if (!code) {
    return {
      kind: 'reimport',
      text: '这一行还没有编码：把正确编码填回原表重新导入即可（重复导入幂等，不会重复建号）',
    };
  }
  return {
    kind: 'manual',
    text: `这一行已回填 ${code}：回填只写空行，再导入不会改号，条目也不能重复领取——`
      + '产品内没有改号入口，需在 ERP 作废该号并走例外换号/运维处理，转人工',
  };
}
