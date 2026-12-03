import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/** 口令散列：scrypt + 随机盐，格式 `scrypt$salt$hash`，不存明文 */
export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  return `scrypt$${salt}$${scryptSync(password, salt, 64).toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, salt, hash] = String(stored ?? '').split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const candidate = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

/** 口令强度：至少 8 位，且不能是纯数字或纯字母 */
export function checkPasswordStrength(password: string): string | null {
  if (!password || password.length < 8) return '密码至少 8 位';
  if (password.length > 72) return '密码不超过 72 位';
  if (!/[a-zA-Z]/.test(password) || !/\d/.test(password)) return '密码需同时包含字母和数字';
  return null;
}
