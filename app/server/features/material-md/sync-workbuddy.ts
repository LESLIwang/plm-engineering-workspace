 
import { formatBeijingTime } from '../../core/time';
import type { SyncPayload, SyncResult } from './sync';
import { isOutboxKind, writeOutbox, type OutboxKind } from './outbox';
import { isOutboundEnabled, outboundSkipDetail } from './outbound-policy';

export type WorkbuddyConfig = {
  /** 出站队列根目录（其下有 pending/ 与 archive/） */
  root: string;
};

export type WorkbuddyDeps = {
  log?: (line: string) => void;
};

/** 待归档的资料库文档；title 是幂等键 */
export type WorkbuddyDocument = {
  title: string;
  content: string;
  /** 人可读正文（Markdown），资料库存档直接用它 */
  markdown?: string;
  /** 归档类型：material / bom / workflow（决定目录内分类与标签） */
  type?: string;
  tags?: string[];
  /** 历史字段，出站队列模式下不再使用，保留以兼容调用方 */
  filterTag?: string;
};

export type WorkbuddySync = {
  syncMaterial(payload: SyncPayload): Promise<SyncResult>;
  /** 通用文档写入：任意标题 + 正文 + 类型 + 标签 */
  upsertDocument(document: WorkbuddyDocument): Promise<SyncResult>;
};

const noop = () => {};

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** 文档标题即幂等键 */
export function documentTitle(matCode: string): string {
  return `物料-${matCode}`;
}

/** 文档正文：完整物料数据（JSON 字符串） */
export function documentContent(payload: SyncPayload): string {
  return JSON.stringify(payload);
}

/* ────────────────── 人可读正文（Markdown）──────────────────
 * 服务端渲染好，归档执行方（智能体）直接上传即可，不必每次让模型重写一遍。
 * 一为稳定：格式不会因为模型不同而漂移；二为省钱：省掉每次归档的生成 token。
 */

function cell(value: unknown): string {
  if (value == null || value === '') return '—';
  return String(value).replace(/\|/g, '\\|');
}

/** ISO 时间 → `YYYY-MM-DD HH:mm`（本地时区）；解析不了就原样返回 */
function formatTime(value: unknown): string {
  // 统一走北京时间口径，避免服务器在 UTC 时区时文档里少 8 小时
  return formatBeijingTime(value, '—');
}

function table(rows: Array<[string, unknown]>): string {
  return [
    '| 项目 | 内容 |',
    '| --- | --- |',
    ...rows.map(([label, value]) => `| ${label} | ${cell(value)} |`),
  ].join('\n');
}

const FOOTER = '> 本文件由 PLM 发布流程自动生成，只记录已定稿的发布状态；草稿与中间态不入档。';

export function renderMaterialMarkdown(payload: SyncPayload): string {
  return [
    `# 物料 ${payload.mat_code} · ${payload.mat_name || '未命名'}`,
    '',
    table([
      ['物料编码', payload.mat_code],
      ['物料名称', payload.mat_name],
      ['规格型号', payload.mat_spec],
      ['物料类型', payload.mat_type],
      ['管控等级', payload.ctrl_level],
      ['生命周期阶段', payload.lc_stage],
      ['当前版本', payload.current_version],
      ['发布时间', formatTime(payload.updated_at)],
    ]),
    '',
    FOOTER,
  ].join('\n');
}

export function renderBomMarkdown(payload: {
  bom_no: string;
  parent_code: string;
  bom_type: string;
  version: string;
  lc_stage: string;
  status: string;
  line_count: number | null;
  updated_at: string;
}): string {
  return [
    `# BOM ${payload.bom_no}`,
    '',
    table([
      ['BOM 编号', payload.bom_no],
      ['父项物料', payload.parent_code],
      ['BOM 类型', payload.bom_type],
      ['版本', payload.version],
      ['生命周期阶段', payload.lc_stage],
      ['状态', payload.status],
      ['行数', payload.line_count],
      ['发布时间', formatTime(payload.updated_at)],
    ]),
    '',
    FOOTER,
  ].join('\n');
}

export function renderWorkflowMarkdown(payload: {
  entity: string;
  entity_no: string;
  node: string;
  status: string;
  operator: string;
  updated_at: string;
}): string {
  return [
    `# 流程节点 · ${payload.entity_no}`,
    '',
    table([
      ['业务类型', payload.entity],
      ['业务单号', payload.entity_no],
      ['流程节点', payload.node],
      ['节点后状态', payload.status],
      ['处理人', payload.operator],
      ['发生时间', formatTime(payload.updated_at)],
    ]),
    '',
    FOOTER,
  ].join('\n');
}

export function createWorkbuddySync(config: WorkbuddyConfig, deps: WorkbuddyDeps = {}): WorkbuddySync {
  async function upsertDocument(document: WorkbuddyDocument): Promise<SyncResult> {
    const log = deps.log ?? noop;
    const title = document?.title ?? '';
    const type = document?.type ?? 'material';
    const kind: OutboxKind = isOutboxKind(type) ? type : 'material';
    const content = document?.content ?? '';
    try {
      if (!title) {
        return { ok: false, action: 'skip', detail: '缺少标题，无法作为幂等键' };
      }
       
      // 上游 `runChannels` 已经拦过一次，这里是第二道：任何绕过编排层直接调用
       
      if (!isOutboundEnabled()) {
        log(`[同步] ${outboundSkipDetail()}，不入队 title=${title}`);
        return { ok: false, action: 'skip', detail: outboundSkipDetail() };
      }
      const item = writeOutbox(config.root, {
        kind,
        title,
        content,
        markdown: document?.markdown,
        tags: document?.tags ?? ['物料', '已发布'],
      });
      log(`[同步] WorkBuddy 已入队 title=${title} id=${item.id}（等待智能体归档到资料库）`);
      return { ok: true, action: 'queued', detail: `id=${item.id}` };
    } catch (error) {
      const detail = errorMessage(error);
      log(`[同步] WorkBuddy 入队失败 title=${title || '?'}：${detail}`);
      return { ok: false, action: 'failed', detail };
    }
  }

  return {
    async syncMaterial(payload: SyncPayload): Promise<SyncResult> {
      if (!payload || !payload.mat_code) {
        return { ok: false, action: 'skip', detail: '缺少 mat_code，无法生成文档标题' };
      }
      return upsertDocument({
        title: documentTitle(payload.mat_code),
        content: documentContent(payload),
        markdown: renderMaterialMarkdown(payload),
        type: 'material',
        tags: ['物料', '已发布'],
      });
    },
    upsertDocument,
  };
}
