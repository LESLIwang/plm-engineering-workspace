 

export type MappingApprovalBasis = {
  /** 映射文件的内容版本 */
  mappingVersion: string;
  /** 映射内容（version + map）的规范摘要 */
  mappingDigest: string;
  /** 实际有效节点快照的摘要（目录改名/移动/停用都会变） */
  snapshotDigest: string;
  rulesetId: string;
  rulesetVersion: string;
  rulesetDigest: string;
};

export type MappingApprovalRecord = MappingApprovalBasis & {
  approvalId: string;
  approvedBy: string;
  approvedAt: string;
  source: string;
  /** ISO 时间；null/缺省表示不设到期。过期即不匹配 */
  validUntil: string | null;
};

export type MappingApprovalVerifier = {
  verify(basis: MappingApprovalBasis): MappingApprovalRecord | null;
};

/** 默认装配：没有批准记录，任何映射都不可用。 */
export const noApprovalVerifier: MappingApprovalVerifier = {
  verify: () => null,
};

/** 两个依据是否完全一致（用于核验实现与测试，不做模糊匹配）。 */
export function sameApprovalBasis(a: MappingApprovalBasis, b: MappingApprovalBasis): boolean {
  return a.mappingVersion === b.mappingVersion
    && a.mappingDigest === b.mappingDigest
    && a.snapshotDigest === b.snapshotDigest
    && a.rulesetId === b.rulesetId
    && a.rulesetVersion === b.rulesetVersion
    && a.rulesetDigest === b.rulesetDigest;
}

/** 记录是否仍在有效期内；日期不可解析按过期处理，不放宽。 */
export function isApprovalRecordFresh(record: MappingApprovalRecord, nowIso: string): boolean {
  if (record.validUntil === null) return true;
  const expiry = Date.parse(record.validUntil);
  const now = Date.parse(nowIso);
  if (Number.isNaN(expiry) || Number.isNaN(now)) return false;
  return expiry > now;
}
