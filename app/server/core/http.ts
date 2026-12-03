import type { RequestHandler } from 'express';
import { AppError } from './errors';

export const asyncHandler = (handler: RequestHandler): RequestHandler => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

export function idParam(value: string | string[]): number {
  if (typeof value !== 'string') throw AppError.badRequest('路径 ID 必须为正整数');
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw AppError.badRequest('路径 ID 必须为正整数');
  return id;
}

export const today = () => new Date().toISOString().slice(0, 10);
export const now = () => new Date().toISOString();
