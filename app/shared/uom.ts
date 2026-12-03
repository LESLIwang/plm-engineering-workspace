 

export type UomOption = { code: string; name: string };

 
export const UOM_OPTIONS: readonly UomOption[] = [
  { code: 'pcs', name: '个' },
  { code: 'tao', name: '套' },
  { code: 'zu', name: '组' },
  { code: 'm', name: '米' },
  { code: 'kg', name: '千克' },
  { code: 'l', name: '升' },
  { code: 'sqm', name: '平方米' },
];

 
export const UOM_CODES: readonly string[] = UOM_OPTIONS.map((item) => item.code);

 
export function uomName(code: string | null | undefined): string | null {
  if (!code) return null;
  const hit = UOM_OPTIONS.find((item) => item.code === code);
  return hit ? hit.name : null;
}

 
export function isUomCode(code: string | null | undefined): boolean {
  return uomName(code) !== null;
}

 
const RETIRED_UOM_LABELS: Readonly<Record<string, string>> = {
  m2: '平方米',
  '㎡': '平方米',
  'm²': '平方米',
};

 
export function uomLegacyName(code: string | null | undefined): string | null {
  if (!code) return null;
  return RETIRED_UOM_LABELS[code] ?? null;
}

 
export function uomLabel(code: string | null | undefined): string {
  if (!code) return '—';
  return uomName(code) ?? uomLegacyName(code) ?? code;
}

 
export function uomOptionLabel(option: UomOption): string {
  return `${option.name}（${option.code}）`;
}

 
export const UOM_ALIASES: Readonly<Record<string, string>> = {
   
  个: 'pcs',
  套: 'tao',
  组: 'zu',
  米: 'm',
  千克: 'kg',
  升: 'l',
  平方米: 'sqm',
   
  件: 'pcs',
  只: 'pcs',
  台: 'pcs',
  张: 'pcs',
  片: 'pcs',
  根: 'pcs',
  块: 'pcs',
  条: 'pcs',
   
  副: 'tao',
  对: 'tao',
   
  批: 'zu',
  箱: 'zu',
   
  l: 'l',
   
   
  m2: 'sqm',
  'm²': 'sqm',
  '㎡': 'sqm',
  平方: 'sqm',
};

export type UomResolution =
  | { ok: true; code: string; via: 'code' | 'alias' }
  | { ok: false; reason: string };

 
export function resolveUomInput(raw: string | null | undefined): UomResolution {
  const text = (raw ?? '').trim();
  if (!text) return { ok: false, reason: '基本单位不能为空' };

  if (UOM_CODES.includes(text)) return { ok: true, code: text, via: 'code' };

   
  const lower = text.toLowerCase();
  if (UOM_CODES.includes(lower)) return { ok: true, code: lower, via: 'code' };

  const alias = UOM_ALIASES[text] ?? UOM_ALIASES[lower];
  if (alias) return { ok: true, code: alias, via: 'alias' };

  return {
    ok: false,
    reason:
      `「${text}」不在新填单位的 7 项之内。可选：` +
      UOM_OPTIONS.map((item) => `${item.name}（${item.code}）`).join('、'),
  };
}

 
export function uomOptionsText(): string {
  return UOM_OPTIONS.map((item) => `${item.name}（${item.code}）`).join('、');
}
