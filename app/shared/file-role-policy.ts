// New roles declare an audience in account management. The codes below only
// resolve existing installations and the built-in guest; account names are never consulted.
export type HomeAudience = 'staff' | 'restricted' | 'legacy';
const normalized = (code?: string | null) => (code ?? '').trim().toLowerCase();
const readOnlyRoles = new Set(['trial-viewer','viewer','read-only','readonly','guest','external','visitor']);
const legacyStaff = new Set(['trial-engineer','engineer','trial-npi','npi','trial-erp','erp','trial-admin','admin','trial-purchase','purchase','procurement','buyer','trial-sqe','sqe','supplier-quality','supplier_quality']);
export function isReadOnlyFileRole(code?: string | null, audience?: string | null) {
  return audience === 'restricted' || readOnlyRoles.has(normalized(code));
}
export function isResearchFileRole(code?: string | null) {
  return ['trial-engineer','engineer','trial-npi','npi'].includes(normalized(code));
}
export function isHomeUploadRole(code?: string | null, audience?: string | null) {
  return !isReadOnlyFileRole(code, audience) && (audience === 'staff' || legacyStaff.has(normalized(code)));
}
