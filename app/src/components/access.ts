/**
 * 页面级访问口径（补修1）。
 *
 *
 * 藏菜单不算权限：菜单、页签恢复、直达地址三处必须同一判据，所以把集合放在这里，
 * `App.tsx`（页面拦截）与 `Layout.tsx`（登录后清理页签）都引它，避免各写一份。
 *
 * 服务端另有动作级权限（account.manage / system.backup / erp.view 等），
 * 这里只管"这个页面能不能给非管理员看"。
 */
const ADMIN_ONLY_PATHS: ReadonlySet<string> = new Set([
  // 系统设置
  '/download-audit', '/accounts', '/categories', '/data', '/workspace-settings', '/data-center', '/material-create-preview',
  // 暂存区（旧工作页）
  '/dashboard', '/friday', '/products', '/ecns', '/reqs', '/boms', '/switches', '/releases', '/deviations',
]);

export function isAdminOnlyPath(route: string): boolean {
  return ADMIN_ONLY_PATHS.has(route.split('?')[0] ?? route);
}

/** 暂存区里的页面（旧工作页）：标题统一带「（暂存）」后缀，恢复旧页签时不至于当成日常入口 */
export const ATTIC_PATHS: ReadonlySet<string> = new Set([
  '/dashboard', '/friday', '/products', '/ecns', '/reqs', '/boms', '/switches', '/releases', '/deviations',
]);
