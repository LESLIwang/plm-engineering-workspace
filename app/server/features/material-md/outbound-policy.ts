import { AppError } from '../../core/errors';

 
export const OUTBOUND_ENV = 'PLM_OUTBOUND_ENABLED';

 
export const LEGACY_WORKBUDDY_ENV = 'WORKBUDDY_OUTBOX_ENABLED';

export type OutboundStatus = {
  enabled: boolean;
  /** 判定依据的可读说明，直接进日志/诊断接口 */
  reason: string;
};

export function outboundStatus(env: NodeJS.ProcessEnv = process.env): OutboundStatus {
  const raw = (env[OUTBOUND_ENV] ?? '').trim();
  if (raw.toLowerCase() !== 'true') {
    return {
      enabled: false,
      reason: raw
        ? `${OUTBOUND_ENV}=${raw}（只认严格 true，本值按关闭处理）`
        : `${OUTBOUND_ENV} 未设置（默认关闭）`,
    };
  }
  return { enabled: true, reason: `${OUTBOUND_ENV}=true` };
}

export function isOutboundEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return outboundStatus(env).enabled;
}

/** 禁用时给业务层的统一 skip 文案（出现在同步结果 detail 里，便于排查） */
export function outboundSkipDetail(env: NodeJS.ProcessEnv = process.env): string {
  return `外发已禁用：${outboundStatus(env).reason}`;
}

/** 禁用时拒绝取件接口。403 而非 404：这是策略关闭，不是资源不存在 */
export function denyOutbound(env: NodeJS.ProcessEnv = process.env): never {
  const status = outboundStatus(env);
  throw AppError.forbidden(
    `外发通道已关闭（${status.reason}）。要开放需由部署方显式设置 ${OUTBOUND_ENV}=true，`
      + '并按部署清单先停用外部直读取件程序；未经确认不要打开。',
  );
}
