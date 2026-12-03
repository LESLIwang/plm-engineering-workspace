 
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

export type OutboxKind = 'material' | 'bom' | 'workflow';

export type OutboxItem = {
  /** 稳定幂等键：`{kind}-{sha1(title)前12位}` */
  id: string;
  kind: OutboxKind;
  /** 归档时的文档标题，也是幂等键来源 */
  title: string;
  /** 归档正文（结构化 JSON，供机器回读与二次加工） */
  content: string;
  /** 人可读正文（Markdown），资料库存档直接用它，避免执行方每次再生成一遍（省 token） */
  markdown?: string;
  tags: string[];
  createdAt: string;
  /** 最近一次覆盖写入时间 */
  updatedAt: string;
};

export type OutboxStats = { pending: number; archived: number; root: string };

 
const HISTORY_KEEP = 3;
const HISTORY_MIN_GAP_MS = 60 * 60 * 1000;

/** 历史副本目录：archive/history，独立子目录以免污染"已归档数量"统计 */
function historyDir(root: string): string {
  return path.join(archiveDir(root), 'history');
}

/** Windows 文件名不能带冒号，把 ISO 时间戳压成安全形式 */
function safeStamp(iso: string): string {
  return iso.replace(/[:.]/g, '-');
}

/**
 * 归档被新版本顶掉之前，先把旧版另存为历史副本。
 * 节流与保留数都在这里，调用方只管调用。
 */
function preserveHistory(root: string, item: OutboxItem): void {
  const dir = historyDir(root);
  ensureDir(dir);
  const prefix = `${item.id}@`;
  const list = () => fs.readdirSync(dir).filter((name) => name.startsWith(prefix)).sort();

  const existing = list();
  if (existing.length > 0) {
    // 从文件内容里取 updatedAt，而不是从文件名反解：
    // 文件名做过 Windows 安全化（冒号换成连字符），反解会把日期本身也改坏。
    const lastItem = readItem(path.join(dir, existing[existing.length - 1]));
    if (lastItem) {
      const gap = new Date(item.updatedAt).getTime() - new Date(lastItem.updatedAt).getTime();
      if (Number.isFinite(gap) && gap < HISTORY_MIN_GAP_MS) return;
    }
  }

  fs.writeFileSync(
    path.join(dir, `${item.id}@${safeStamp(item.updatedAt)}.json`),
    JSON.stringify(item, null, 2),
    'utf8',
  );

  const all = list();
  for (const name of all.slice(0, Math.max(0, all.length - HISTORY_KEEP))) {
    fs.rmSync(path.join(dir, name), { force: true });
  }
}

/** 列出某个队列 id 的历史副本（从新到旧），回滚时按它取 */
export function listOutboxHistory(root: string, id: string): OutboxItem[] {
  const dir = historyDir(root);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.startsWith(`${id}@`));
  } catch {
    return [];
  }
  return names
    .sort()
    .reverse()
    .map((name) => readItem(path.join(dir, name)))
    .filter((item): item is OutboxItem => item !== null);
}

const KIND_LABEL: Record<string, string> = {
  material: '物料',
  bom: 'BOM',
  workflow: '流程',
};

export function isOutboxKind(value: unknown): value is OutboxKind {
  return value === 'material' || value === 'bom' || value === 'workflow';
}

/** 默认队列目录：环境变量优先，其次工程目录下 data/sync-outbox */
export function defaultOutboxRoot(): string {
  const fromEnv = (process.env.WORKBUDDY_OUTBOX_DIR ?? '').trim();
  if (fromEnv) return fromEnv;
  // 测试进程绝不能落到工程目录的 data/sync-outbox —— 否则跑一次测试就往生产队列里塞几条脏数据。
  // node:test 起子进程时会带 NODE_TEST_CONTEXT，每个测试文件一个进程，天然隔离。
  if (process.env.NODE_TEST_CONTEXT) {
    return path.join(os.tmpdir(), `plm-outbox-test-${process.pid}`);
  }
  return path.join(process.cwd(), 'data', 'sync-outbox');
}

/** 标题 → 稳定 id；同一标题永远得到同一个 id，天然幂等 */
export function outboxId(kind: OutboxKind, title: string): string {
  const digest = createHash('sha1').update(`${kind}::${title}`).digest('hex').slice(0, 12);
  return `${kind}-${digest}`;
}

function pendingDir(root: string): string {
  return path.join(root, 'pending');
}

function archiveDir(root: string): string {
  return path.join(root, 'archive');
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function fileOf(dir: string, id: string): string {
  return path.join(dir, `${id}.json`);
}

function readItem(file: string): OutboxItem | null {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw) as OutboxItem;
    if (!parsed || typeof parsed.id !== 'string' || typeof parsed.title !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function listDir(dir: string): OutboxItem[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const items: OutboxItem[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const item = readItem(path.join(dir, name));
    if (item) items.push(item);
  }
  return items;
}

/**
 * 写入（或覆盖）一条待归档记录。
 * 同一个 id 若已归档过，本次会从 archive 挪回 pending —— 因为内容又变了，需要重新归档。
 */
export function writeOutbox(
  root: string,
  input: { kind: OutboxKind; title: string; content: string; markdown?: string; tags?: string[]; now?: Date },
): OutboxItem {
  const kind = input.kind;
  const title = input.title;
  if (!title) throw new Error('出站记录缺少标题');
  const id = outboxId(kind, title);
  const now = input.now ?? new Date();
  const iso = now.toISOString();

  ensureDir(pendingDir(root));
  ensureDir(archiveDir(root));

  const pendingFile = fileOf(pendingDir(root), id);
  const archivedFile = fileOf(archiveDir(root), id);
  const previous = readItem(pendingFile) ?? readItem(archivedFile);

  const item: OutboxItem = {
    id,
    kind,
    title,
    content: input.content,
    markdown: input.markdown ?? previous?.markdown,
    tags: input.tags ?? [KIND_LABEL[kind] ?? kind, '已发布'],
    createdAt: previous?.createdAt ?? iso,
    updatedAt: iso,
  };

  // 先写 pending 再处理 archive：写盘失败时不会凭空丢一条待归档记录
  fs.writeFileSync(pendingFile, JSON.stringify(item, null, 2), 'utf8');
  if (fs.existsSync(archivedFile)) {
    // 新版要顶掉旧归档时，先把旧版另存为历史副本，否则回滚时无版可回
    const previousArchived = readItem(archivedFile);
    if (previousArchived) preserveHistory(root, previousArchived);
    fs.rmSync(archivedFile, { force: true });
  }

  return item;
}

/** 读出全部待归档记录，按写入时间升序（早的在前，智能体按序处理） */
export function listOutbox(root: string, limit?: number): OutboxItem[] {
  const items = listDir(pendingDir(root)).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  if (limit != null && limit > 0) return items.slice(0, limit);
  return items;
}

 
export function ackOutbox(
  root: string,
  id: string,
  expectUpdatedAt?: string,
): 'acked' | 'stale' | 'missing' {
  const pendingFile = fileOf(pendingDir(root), id);
  const item = fs.existsSync(pendingFile) ? readItem(pendingFile) : null;

  if (item) {
     
    if (expectUpdatedAt && item.updatedAt !== expectUpdatedAt) return 'stale';
    return moveToArchive(pendingFile, fileOf(archiveDir(root), id), item);
  }

  // pending 里没有 —— 可能已被别的执行方归档，也可能压根没这条
  const archivedFile = fileOf(archiveDir(root), id);
  const archived = fs.existsSync(archivedFile) ? readItem(archivedFile) : null;
  if (!archived) return 'missing';

   
  if (expectUpdatedAt && archived.updatedAt === expectUpdatedAt) return 'acked';
   
  if (expectUpdatedAt && archived.updatedAt > expectUpdatedAt) return 'stale';
  // 没带版本戳就无从核对，只能如实说"队列里已经没有这条了"
  return 'missing';
}

function moveToArchive(pendingFile: string, target: string, item: OutboxItem): 'acked' {
  ensureDir(path.dirname(target));
  try {
    fs.renameSync(pendingFile, target);
    return 'acked';
  } catch {
    // 跨盘/占用等场景退化为复制后删除
    fs.writeFileSync(target, JSON.stringify(item, null, 2), 'utf8');
    fs.rmSync(pendingFile, { force: true });
    return 'acked';
  }
}

export function outboxStats(root: string): OutboxStats {
  return {
    pending: listDir(pendingDir(root)).length,
    archived: listDir(archiveDir(root)).length,
    root,
  };
}

export type AckOutcome = {
  /** 真正归档成功的 id */
  acked: string[];
  /** 归档期间又有新版写入，回执作废，仍留在 pending */
  stale: string[];
  /** pending 里已经找不到（可能已被其他执行方归档） */
  missing: string[];
};

/**
 * 批量归档。每项建议带 `updated_at`（取自 fetch 时的返回），用于拒绝过期回执。
 * 不带 updated_at 的项会被归档，但失去这层保护 —— 只用于兼容旧脚本，不建议。
 */
export function ackMany(
  root: string,
  items: Array<{ id: string; updated_at?: string }>,
): AckOutcome {
  const outcome: AckOutcome = { acked: [], stale: [], missing: [] };
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || !item.id) continue;
    const result = ackOutbox(root, item.id, item.updated_at);
    outcome[result === 'acked' ? 'acked' : result].push(item.id);
  }
  return outcome;
}
