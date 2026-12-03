import type { Request } from 'express';

/**
 * 操作人解析。
 * 登录体系就绪前，先支持请求头 x-actor 显式指定；未指定时记为「系统」，
 * 避免审计留痕出现空白。接入会话后由 req.user 提供，无需改动调用方。
 */
export function actorOf(req: Request): string {
  const user = (req as any).user as { displayName?: string; username?: string } | undefined;
  if (user?.displayName) return user.displayName;
  if (user?.username) return user.username;
  const header = req.header('x-actor');
  const value = header ? header.trim() : '';
  return value || '系统';
}

/** 归属校验用的身份信息；未登录（内部调用）时返回 undefined，此时跳过归属检查 */
export function actorRefOf(req: Request): { id: number; isAdmin: boolean } | undefined {
  const user = (req as any).user as { id?: number; isAdmin?: boolean } | undefined;
  if (!user?.id) return undefined;
  return { id: user.id, isAdmin: Boolean(user.isAdmin) };
}
