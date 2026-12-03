export type ReleaseLoadMode = 'initial' | 'refresh';

export type ReleaseLoadSnapshot<T> = {
  data: T | null;
  error: unknown | null;
  loading: boolean;
  refreshing: boolean;
};

export type ReleaseLoadStart<T> = {
  sequence: number;
  snapshot: ReleaseLoadSnapshot<T>;
};

/**
 * 发布待办的首屏读取与后台重读可能重叠。
 *
 * - 请求序号只负责接受“尚未被更新成功结果覆盖”的数据；
 * - loading/refreshing 按仍在途的请求数结束，不能由旧请求的 finally 独占；
 * - 新请求失败时不丢弃较早请求的成功结果；全部失败且无数据时才显示可重试错误。
 */
export class ReleaseLoadController<T> {
  private sequence = 0;
  private appliedSequence = 0;
  private latestFailureSequence = 0;
  private latestFailure: unknown | null = null;
  private data: T | null = null;
  private error: unknown | null = null;
  private pending = new Map<number, ReleaseLoadMode>();

  start(mode: ReleaseLoadMode): ReleaseLoadStart<T> {
    const sequence = ++this.sequence;
    this.pending.set(sequence, mode);
    this.syncStatus();
    return { sequence, snapshot: this.current() };
  }

  resolve(sequence: number, data: T): ReleaseLoadSnapshot<T> {
    if (sequence > this.appliedSequence) {
      this.appliedSequence = sequence;
      this.data = data;
    }
    this.syncStatus();
    return this.current();
  }

  reject(sequence: number, error: unknown): ReleaseLoadSnapshot<T> {
    if (sequence > this.latestFailureSequence) {
      this.latestFailureSequence = sequence;
      this.latestFailure = error;
    }
    this.syncStatus();
    return this.current();
  }

  finish(sequence: number): ReleaseLoadSnapshot<T> {
    this.pending.delete(sequence);
    this.syncStatus();
    return this.current();
  }

  current(): ReleaseLoadSnapshot<T> {
    return {
      data: this.data,
      error: this.error,
      loading: this.data === null && this.pending.size > 0,
      refreshing: [...this.pending.values()].includes('refresh'),
    };
  }

  private syncStatus(): void {
    if (this.data !== null) {
      this.error = null;
      return;
    }
    this.error = this.pending.size === 0 ? this.latestFailure : null;
  }
}
