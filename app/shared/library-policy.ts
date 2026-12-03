// Restricted roles work from Home and the material library. Role codes survive account renames.
export function limitedWorkspaceRole(roleCode?: string | null): boolean {
  return ['trial-purchase','purchase','buyer','procurement','trial-sqe','sqe','supplier-quality','supplier_quality']
    .includes((roleCode ?? '').trim().toLowerCase());
}

export function mayOpenWorkspaceRoute(roleCode: string | undefined, route: string): boolean {
  const path = route.split('?')[0];
  return !limitedWorkspaceRole(roleCode) || ['/home','/material-v2','/materials','/ledger','/material'].includes(path)
    || /^\/material\/\d+$/.test(path);
}
