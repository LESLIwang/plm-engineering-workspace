export const DRAWER_MIN_WIDTH = 360;
export const DRAWER_DEFAULT_RATIO = 0.58;
export const DRAWER_HALF_RATIO = 0.5;
export const DRAWER_MAX_RATIO = 0.96;
/** 左侧工作区超过该比例时，右侧抽屉已无有效阅读宽度，结束拖动后收起。 */
export const DRAWER_COLLAPSE_LEFT_RATIO = 0.82;

function safeViewportWidth(viewportWidth: number) {
  return Math.max(320, viewportWidth);
}

export function clampDrawerWidth(value: number, viewportWidth: number): number {
  const viewport = safeViewportWidth(viewportWidth);
  return Math.round(Math.max(DRAWER_MIN_WIDTH, Math.min(viewport * DRAWER_MAX_RATIO, value)));
}

export function defaultDrawerWidth(viewportWidth: number): number {
  const viewport = safeViewportWidth(viewportWidth);
  return Math.round(Math.min(
    viewport * DRAWER_MAX_RATIO,
    Math.max(DRAWER_MIN_WIDTH, viewport * DRAWER_DEFAULT_RATIO),
  ));
}

export function drawerWidthFromPointer(clientX: number, viewportWidth: number): number {
  return clampDrawerWidth(safeViewportWidth(viewportWidth) - clientX, viewportWidth);
}

export function drawerCollapsesAtPointer(clientX: number, viewportWidth: number): boolean {
  return clientX / safeViewportWidth(viewportWidth) > DRAWER_COLLAPSE_LEFT_RATIO;
}

export function halfSplitDrawerWidth(viewportWidth: number): number {
  return clampDrawerWidth(safeViewportWidth(viewportWidth) * DRAWER_HALF_RATIO, viewportWidth);
}
