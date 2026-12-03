import { AppError } from '../../core/errors';
import { isUomCode, resolveUomInput, uomOptionsText } from '../../../shared/uom';

 
export function resolveNewUom(raw: string, label = '基本单位'): string {
  const result = resolveUomInput(raw);
  if (!result.ok) {
    throw AppError.badRequest(`${label}：${result.reason}`);
  }
  return result.code;
}

 
export function resolveUomOnUpdate(raw: string, current: string): string | undefined {
  if (raw === current) return undefined;
  return resolveNewUom(raw);
}

export { isUomCode, uomOptionsText };
