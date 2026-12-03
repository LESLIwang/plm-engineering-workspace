export const MATERIAL_TABLE_COLUMN_COUNT = 6;
export const MATERIAL_TABLE_DEFAULT_WIDTHS = [330, 240, 76, 110, 230, 150] as const;
export const MATERIAL_TABLE_MIN_WIDTHS = [220, 140, 64, 88, 120, 132] as const;
export const MATERIAL_TABLE_MAX_WIDTH = 1600;
export const MATERIAL_TABLE_STORAGE_PREFIX = 'plm.materialLibraryV2.columnWidths.v1';

export type MaterialColumnResize = {
  index: number;
  startX: number;
  startWidths: number[];
  pointerId: number;
};

type StorageLike = Pick<Storage, 'getItem'>;

function normalizedWidths(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length !== MATERIAL_TABLE_COLUMN_COUNT) return null;
  const parsed = value.map(Number);
  if (parsed.some((width) => !Number.isFinite(width) || width <= 0)) return null;
  return parsed.map((width, index) => Math.min(
    MATERIAL_TABLE_MAX_WIDTH,
    Math.max(MATERIAL_TABLE_MIN_WIDTHS[index], Math.round(width)),
  ));
}

export function readMaterialColumnWidths(
  storageKey: string,
  storage: StorageLike | null = typeof window === 'undefined' ? null : window.localStorage,
): number[] {
  try {
    return normalizedWidths(JSON.parse(storage?.getItem(storageKey) ?? 'null'))
      ?? [...MATERIAL_TABLE_DEFAULT_WIDTHS];
  } catch {
    return [...MATERIAL_TABLE_DEFAULT_WIDTHS];
  }
}

export function materialColumnStorageKey(userId: number | null | undefined, dataScope: string | null | undefined): string {
  const account = userId === null || userId === undefined ? 'anon' : String(userId);
  const scope = dataScope?.trim() || 'unknown';
  return `${MATERIAL_TABLE_STORAGE_PREFIX}:${account}:${encodeURIComponent(scope)}`;
}

/** 调整某一列自己的右边界；其他列宽保持不变，表格总宽随该列变化。 */
export function resizeMaterialColumn(widths: number[], index: number, delta: number): number[] | null {
  if (index < 0 || index >= MATERIAL_TABLE_COLUMN_COUNT) return null;
  const current = normalizedWidths(widths);
  if (!current || !Number.isFinite(delta)) return null;
  const next = [...current];
  next[index] = Math.min(
    MATERIAL_TABLE_MAX_WIDTH,
    Math.max(MATERIAL_TABLE_MIN_WIDTHS[index], Math.round(next[index] + delta)),
  );
  return next;
}

export function materialColumnTableWidth(widths: number[]): number {
  return normalizedWidths(widths)?.reduce((sum, width) => sum + width, 0)
    ?? MATERIAL_TABLE_DEFAULT_WIDTHS.reduce((sum, width) => sum + width, 0);
}
