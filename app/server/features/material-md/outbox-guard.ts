import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../../core/database';

 
export type QuarantineResult = {
  scanned: number;
  withheld: number;
  ids: string[];
  /** 保留原因计数，便于交接时说明"为什么被隔离" */
  reasons: Record<string, number>;
  /** 读不出 JSON 的文件名，不静默吞掉 */
  unreadable: string[];
};

type Identity = { codes: string[]; bomNos: string[]; parseable: boolean };

type Resolution = {
  codeToId: Map<string, number>;
  bomNoToId: Map<string, number>;
  /** bom_no → 父项 + 直接子件 */
  bomRelated: Map<string, number[]>;
};

function pendingDir(root: string): string {
  return path.join(root, 'pending');
}

function withheldDir(root: string): string {
  return path.join(root, 'withheld');
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function identityOf(content: unknown): Identity {
  if (typeof content !== 'string' || !content.trim()) return { codes: [], bomNos: [], parseable: false };
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(content) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { codes: [], bomNos: [], parseable: false };
    parsed = value as Record<string, unknown>;
  } catch {
    return { codes: [], bomNos: [], parseable: false };
  }

  const pick = (keys: string[]): string[] => {
    const out: string[] = [];
    for (const key of keys) {
      const value = parsed[key];
      if (typeof value === 'string' && value.trim()) out.push(value.trim());
    }
    return [...new Set(out)];
  };

  const codes = pick(['mat_code', 'parent_code', 'code']);
  const bomNos = pick(['bom_no', 'bomNo']);
  return { codes, bomNos, parseable: codes.length > 0 || bomNos.length > 0 };
}

function marks(count: number): string {
  return Array.from({ length: count }, () => '?').join(',');
}

function resolveIdentities(db: Db, codes: string[], bomNos: string[]): Resolution {
  const resolution: Resolution = { codeToId: new Map(), bomNoToId: new Map(), bomRelated: new Map() };

  if (codes.length) {
    const rows = db
      .prepare(`SELECT id, mat_code FROM md_material WHERE mat_code IN (${marks(codes.length)})`)
      .all(...codes) as Array<{ id: number; mat_code: string }>;
    for (const row of rows) resolution.codeToId.set(row.mat_code, Number(row.id));
  }

  if (bomNos.length) {
    const rows = db
      .prepare(`SELECT id, bom_no FROM bom_header WHERE bom_no IN (${marks(bomNos.length)})`)
      .all(...bomNos) as Array<{ id: number; bom_no: string }>;
    if (rows.length) {
      const ids = rows.map((row) => Number(row.id));
      const related = new Map<number, number[]>();
      const parents = db
        .prepare(`SELECT id, parent_mat_id FROM bom_header WHERE id IN (${marks(ids.length)})`)
        .all(...ids) as Array<{ id: number; parent_mat_id: number }>;
      for (const row of parents) related.set(Number(row.id), [Number(row.parent_mat_id)]);
      const children = db
        .prepare(`SELECT bom_id, child_mat_id FROM bom_line WHERE bom_id IN (${marks(ids.length)})`)
        .all(...ids) as Array<{ bom_id: number; child_mat_id: number }>;
      for (const row of children) {
        const list = related.get(Number(row.bom_id)) ?? [];
        list.push(Number(row.child_mat_id));
        related.set(Number(row.bom_id), list);
      }
      for (const row of rows) {
        const bomId = Number(row.id);
        resolution.bomNoToId.set(row.bom_no, bomId);
        resolution.bomRelated.set(row.bom_no, [...new Set(related.get(bomId) ?? [])]);
      }
    }
  }

  return resolution;
}

/** 这批对象里哪些带锚点（受管对象）。空数组直接返回空集，不拼非法 SQL */
function anchoredAmong(db: Db, type: 'material' | 'bom', ids: number[]): Set<number> {
  if (!ids.length) return new Set();
  const rows = db
    .prepare(
      `SELECT object_id AS id FROM ws_object_owner
        WHERE object_type = ? AND object_id IN (${marks(ids.length)})`,
    )
    .all(type, ...ids) as Array<{ id: number }>;
  return new Set(rows.map((row) => Number(row.id)));
}

function moveToWithheld(root: string, file: string): boolean {
  fs.mkdirSync(withheldDir(root), { recursive: true });
  try {
    fs.renameSync(file, path.join(withheldDir(root), path.basename(file)));
    return true;
  } catch {
    return false;
  }
}

function appendEvidence(root: string, lines: string[]): void {
  if (!lines.length) return;
  try {
    fs.mkdirSync(withheldDir(root), { recursive: true });
    fs.appendFileSync(path.join(withheldDir(root), 'withheld.log'), `${lines.join('\n')}\n`, 'utf8');
  } catch {
    // 记录失败不改变隔离结果本身
  }
}

/**
 * 扫描 pending 队列，把"受保护"与"身份不可确定"的条目移出 pending。
 * 幂等：可反复调用；没有 pending 目录时直接返回。
 */
export function quarantineProtectedOutbox(db: Db, root: string): QuarantineResult {
  const result: QuarantineResult = { scanned: 0, withheld: 0, ids: [], reasons: {}, unreadable: [] };

  let names: string[] = [];
  try {
    names = fs.readdirSync(pendingDir(root)).filter((name) => name.endsWith('.json'));
  } catch {
    return result;
  }

  const entries: Array<{ file: string; id: string; title: string; identity: Identity }> = [];
  for (const name of names) {
    const file = path.join(pendingDir(root), name);
    result.scanned += 1;
    const item = readJson(file);
    if (!item || typeof item.id !== 'string') {
      result.unreadable.push(name);
      continue;
    }
    entries.push({
      file,
      id: item.id,
      title: typeof item.title === 'string' ? item.title : '',
      identity: identityOf(item.content),
    });
  }
  if (!entries.length) return result;

  const allCodes = [...new Set(entries.flatMap((entry) => entry.identity.codes))];
  const allBomNos = [...new Set(entries.flatMap((entry) => entry.identity.bomNos))];
  const resolution = resolveIdentities(db, allCodes, allBomNos);

  const materialIds = new Set<number>(resolution.codeToId.values());
  for (const related of resolution.bomRelated.values()) for (const id of related) materialIds.add(id);
  const anchoredMaterials = anchoredAmong(db, 'material', [...materialIds]);
  const anchoredBoms = anchoredAmong(db, 'bom', [...resolution.bomNoToId.values()]);

  const evidence: string[] = [];
  const stamp = () => new Date().toISOString();
  const withhold = (entry: { file: string; id: string; title: string }, reason: string, note: string) => {
    if (!moveToWithheld(root, entry.file)) {
      result.unreadable.push(path.basename(entry.file));
      return;
    }
    result.withheld += 1;
    result.ids.push(entry.id);
    result.reasons[reason] = (result.reasons[reason] ?? 0) + 1;
    evidence.push(`${stamp()}\t${entry.id}\t${entry.title}\t${note}`);
  };

  for (const entry of entries) {
    const { codes, bomNos, parseable } = entry.identity;

    if (!parseable) {
      withhold(entry, 'identity_unknown', '身份不可确定：正文无可解析标识符');
      continue;
    }

    const resolvedCodes = codes.filter((code) => resolution.codeToId.has(code));
    const resolvedBoms = bomNos.filter((no) => resolution.bomNoToId.has(no));
    if (!resolvedCodes.length && !resolvedBoms.length) {
      withhold(entry, 'identity_unresolved', '身份不可确定：标识符在库中一条也对不上');
      continue;
    }

    const anchoredMaterial = resolvedCodes.some((code) => anchoredMaterials.has(resolution.codeToId.get(code) as number));
    const anchoredBom = resolvedBoms.some((no) => anchoredBoms.has(resolution.bomNoToId.get(no) as number));
    const anchoredRelated = resolvedBoms.some((no) =>
      (resolution.bomRelated.get(no) ?? []).some((id) => anchoredMaterials.has(id)),
    );

    if (anchoredBom) {
      withhold(entry, 'bom', '带锚点对象（BOM 自身），已移出 pending');
      continue;
    }
    if (anchoredRelated) {
      withhold(entry, 'bom_related_material', '带锚点对象（BOM 的父项或直接子件），已移出 pending');
      continue;
    }
    if (anchoredMaterial) {
      withhold(entry, 'material', '带锚点对象（物料），已移出 pending');
    }
  }

  appendEvidence(root, evidence);
  return result;
}

 
export const quarantineAnchoredOutbox = quarantineProtectedOutbox;
