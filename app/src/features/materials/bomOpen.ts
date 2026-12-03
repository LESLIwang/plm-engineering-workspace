 
export type BomOpenPlan =
  | { kind: 'editor'; bomId: number }
  | { kind: 'create' };

export function planBomOpen(existing: Array<{ id: number }> | null | undefined): BomOpenPlan {
  const list = existing ?? [];
  // 列表已按 id 倒序：取最新的那一份
  return list.length > 0 ? { kind: 'editor', bomId: list[0].id } : { kind: 'create' };
}
