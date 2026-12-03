/** Keep deep links and programmatic navigation in the same tab model. */

/**
 * 路径 → 页签标题（**唯一口径**）。
 *
 * 导航、深链落地、刷新后恢复的页签都从这里取标题：改一次，三处一致。
 * 旧标题（「物料库（新）」「历史物料库」「物料台账」）不再出现。
 */
const PAGE_TITLES: Record<string, string> = {
  '/dashboard': '总览（暂存）',
  '/material-v2': '物料库',
  '/materials': '物料库',
  '/ledger': '物料库',
  '/friday': '周五核对（暂存）',
  '/boms': '清单版本（旧·暂存）',
  '/switches': '切换执行（暂存）',
  '/releases': '受控发放（暂存）',
  '/ecns': '变更单（暂存）',
  '/deviations': '试产偏离（暂存）',
  '/products': '产品与批次（暂存）',
  '/accounts': '账号管理',
  '/categories': '分类与编码规则',
  '/data': '数据与备份',
  '/material-create-preview': '建料预览（测试）',
  '/release-center': '流程中心',
  '/erp-batch': 'ERP 组批',
};

/** 页签身份用的规范路由（FIX3）。
 *
 * 旧地址 `/materials`、`/ledger` 与 `/material-v2` 是**同一个业务页**：
 * 它们必须复用同一个页签，而不是每打开一次就多一个同名「物料库」。
 * 规范化只影响页签 id，实际渲染仍按原 route 走（带旧编号的说明页要显示说明）。
 */
const TAB_ALIASES: Record<string, string> = {
  '/materials': '/material-v2',
  '/ledger': '/material-v2',
};

export function canonicalRoute(route: string): string {
  const [path, ...rest] = route.split('?');
  const query = rest.length ? `?${rest.join('?')}` : '';
  const target = TAB_ALIASES[path];
  return target ? `${target}${query}` : route;
}

/** 物料文件夹允许业务入口给页签一个可辨识的标题；地址仍以 material id 为页签身份。 */
function explicitMaterialTitle(route: string): string | null {
  const path = route.split('?')[0];
  if (!path.startsWith('/material/')) return null;
  const title = new URLSearchParams(route.split('?')[1] ?? '').get('tabTitle')?.trim();
  return title ? title.slice(0, 48) : null;
}

/** 页签标题；不属于"普通页面"的路径返回 null（由调用方保留原标题，例如 Home/资料库） */
export function titleForPath(route: string): string | null {
  const path = route.split('?')[0];
  if (path.startsWith('/material/')) return explicitMaterialTitle(route) ?? '物料文件夹';
  return PAGE_TITLES[path] ?? null;
}

export function tabForRoute(route: string) {
  const path = route.split('?')[0];
  // 物料文件夹带身份（/material/:id）：每个物料一个页签，标题固定
  if (path.startsWith('/material/')) {
    return { kind: 'page' as const, title: explicitMaterialTitle(route) ?? '物料文件夹', route, closable: true };
  }
  const known = {
    '/home': ['home', 'Home', false], '/documents': ['library', '资料库', true],
    '/object': ['object', '历史料号对象', true],
    '/search': ['search', '搜索结果', true], '/reqs': ['reqs', '物料发布申请（旧表·暂存）', true],
    '/workspace-settings': ['workspace-settings', '工作区设置', true], '/data-center': ['data-center', '数据中心', true],
  } as const;
  const match = known[path as keyof typeof known];
  if (match) return { kind: match[0], title: match[1], closable: match[2], route };
  const title = PAGE_TITLES[path];
  return { kind: 'page' as const, title: title ?? '总览', route: title ? route : '/dashboard', closable: true };
}
