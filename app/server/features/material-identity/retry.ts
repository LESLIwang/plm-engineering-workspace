/**
 * SQLite 写锁的有限重试。
 *
 * 为什么需要：这个内核要能被两个独立连接/进程同时调用（B3B 验收要求）。
 * `BEGIN IMMEDIATE` 抢不到写锁时 better-sqlite3 抛 SQLITE_BUSY；
 * 直接把它当"查重冲突"或 500 都是错的——前者会把可重试错误伪装成业务结论，
 * 后者让并发窗口变成随机失败。
 *
 * 规则：
 *  - 只对**确认是写锁/快照冲突**的错误重试（复用 core/errors 的 isDatabaseBusy）；
 *  - 有限次数 + 指数退避 + 抖动（避免两个 worker 同步重试再次撞车）；
 *  - 次数用尽抛 `MI_BUSY_RETRY_EXHAUSTED`，明确"可重试"，不假装业务失败。
 */
import { isDatabaseBusy } from '../../core/errors';
import { miError } from './errors';

export type BusyRetryOptions = {
  attempts?: number;
  baseDelayMs?: number;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function withBusyRetry<T>(fn: () => T, options: BusyRetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? 6;
  const base = options.baseDelayMs ?? 15;
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      if (!isDatabaseBusy(error)) throw error;
      lastError = error;
      if (attempt === attempts - 1) break;
      const delay = base * 2 ** attempt + Math.floor(Math.random() * base);
      await sleep(delay);
    }
  }

  throw miError(
    'MI_BUSY_RETRY_EXHAUSTED',
    `数据库写锁重试 ${attempts} 次仍失败；这是可重试错误，不是查重或业务冲突`,
    [{ field: 'sqlite', message: String((lastError as Error)?.message ?? lastError).slice(0, 200) }],
  );
}
