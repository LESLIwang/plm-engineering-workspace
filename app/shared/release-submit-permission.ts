/** Only submitting one's draft. Publishing ERP results, approving, or creating revisions use their own rights. */
export const submitDraftPermission = 'material.release.request';

export function canRequestMaterialRelease(actor: { isAdmin?: boolean | number; permissions: readonly string[] } | null | undefined) {
  return Boolean(actor && (actor.isAdmin || actor.permissions.includes(submitDraftPermission) || actor.permissions.includes('material.publish')));
}

/** 新增岗位只取得本人正式修订的起草权。旧的升版、切换单继续使用各自原有授权。 */
export const ownRevisionPermission = 'material.revision.draft';
export const assignedReviewPermission = 'material.release.review';
type RoleActions = { isAdmin?: boolean | number; permissions: readonly string[] } | null | undefined;

export function canDraftOwnRevision(actor: RoleActions) {
  return Boolean(actor && (actor.isAdmin || actor.permissions.includes(ownRevisionPermission)
    || actor.permissions.includes('material.revise') || actor.permissions.includes('material.publish')));
}

export function canReviewAssignedRelease(actor: RoleActions) {
  return Boolean(actor && (actor.isAdmin || actor.permissions.includes(assignedReviewPermission)
    || actor.permissions.includes('material.approve')));
}
