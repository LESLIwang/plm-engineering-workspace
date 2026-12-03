import { isTempCode } from '../../core/code-engine';

 
export const NO_MATERIAL_NO = '未发号';

export type MaterialNoSource = {
  identityModel?: string | null;
  plmNo?: string | null;
  matCode?: string | null;
};

function usableNo(value: string | null | undefined): string | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (isTempCode(text)) return null;
  return text;
}

export function materialDisplayNo(source: MaterialNoSource): string {
  const stable = String(source.identityModel ?? '') === 'stable_v1';
  if (stable) return usableNo(source.plmNo) ?? NO_MATERIAL_NO;
  return usableNo(source.plmNo) ?? usableNo(source.matCode) ?? NO_MATERIAL_NO;
}

/** 是否为“未发号”展示值（给需要区分“有无号”的文案用，不参与权限/规则判定） */
export function isNoMaterialNo(value: string | null | undefined): boolean {
  return String(value ?? '').trim() === NO_MATERIAL_NO;
}
