import { createHash } from 'node:crypto';
import type { ErpListView } from './erp-list';

 
export type ErpSnapshot = {
  parent: { materialId: number; revisionId: number; purpose: string; erpCode: string | null };
  decisions: Record<string, string>;
  rows: Array<{
    key: string; materialId: number; revisionId: number; erpCode: string | null;
    qty: number; unit: string; positions: string[]; sourceCount: number;
  }>;
  occurrences: Array<{
    key: string; materialId: number; revisionId: number;
    decision: string; erpCode: string | null; qty: number; historical: boolean;
  }>;
  history: Array<{
    revisionId: number; currentRevisionId: number | null;
    code: string | null; currentCode: string | null;
    sameCodeRebind: boolean; codeStillCurrent: boolean;
  }>;
};

export type ErpSnapshotDiff = {
  kind: 'row_added' | 'row_removed' | 'row_changed'
    | 'occurrence_added' | 'occurrence_removed' | 'occurrence_changed'
    | 'history_changed' | 'decision_changed' | 'parent_changed';
  key: string;
  before: unknown;
  after: unknown;
};

const MAX_DIFFS = 50;

function rowKey(row: ErpSnapshot['rows'][number]): string {
  return `${row.materialId}|${row.revisionId}|${row.erpCode ?? 'NOCODE'}|${row.unit}`;
}

export function snapshotOf(view: ErpListView): ErpSnapshot {
  const rows = view.rows.map((row) => ({
    key: rowKey({
      key: '', materialId: row.materialId, revisionId: row.revisionId, erpCode: row.erpCode,
      qty: row.qty, unit: row.unit, positions: row.positions, sourceCount: row.sources.length,
    }),
    materialId: row.materialId,
    revisionId: row.revisionId,
    erpCode: row.erpCode,
    qty: row.qty,
    unit: row.unit,
    positions: [...row.positions].sort(),
    sourceCount: row.sources.length,
  })).sort((a, b) => a.key.localeCompare(b.key));

  const occurrences = view.occurrences.map((occ) => ({
    key: occ.key,
    materialId: occ.materialId,
    revisionId: occ.revisionId,
    decision: occ.decision,
    erpCode: occ.erpCode,
    qty: occ.accumulatedQty,
    historical: occ.historical,
  })).sort((a, b) => a.key.localeCompare(b.key));

  const history = view.history.rows.map((item) => ({
    revisionId: item.revisionId,
    currentRevisionId: item.currentRevisionId,
    code: item.code,
    currentCode: item.currentCode,
    sameCodeRebind: item.sameCodeRebind,
    codeStillCurrent: item.codeStillCurrent,
  })).sort((a, b) => a.revisionId - b.revisionId);

  return {
    parent: {
      materialId: view.parent.materialId,
      revisionId: view.parent.revisionId,
      purpose: view.parent.purpose,
      erpCode: view.parent.erpCode,
    },
    decisions: Object.fromEntries(Object.entries(view.decisions).sort(([a], [b]) => a.localeCompare(b))),
    rows,
    occurrences,
    history,
  };
}

export function digestOf(snapshot: ErpSnapshot): string {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * 比对“保存时的快照”与“当前计算”。只输出可读差异，不输出底层 SQL。
 * 差异截断到 50 条，界面另显示总数（`total` 单独返回见 checkOf）。
 */
export function diffSnapshots(
  before: ErpSnapshot, after: ErpSnapshot,
): { diffs: ErpSnapshotDiff[]; total: number } {
  const diffs: ErpSnapshotDiff[] = [];

  if (!sameValue(before.parent, after.parent)) {
    diffs.push({ kind: 'parent_changed', key: 'parent', before: before.parent, after: after.parent });
  }

  const beforeDecisions = before.decisions;
  const afterDecisions = after.decisions;
  for (const key of new Set([...Object.keys(beforeDecisions), ...Object.keys(afterDecisions)])) {
    if ((beforeDecisions[key] ?? null) !== (afterDecisions[key] ?? null)) {
      diffs.push({
        kind: 'decision_changed', key,
        before: beforeDecisions[key] ?? null, after: afterDecisions[key] ?? null,
      });
    }
  }

  const beforeRows = new Map(before.rows.map((row) => [row.key, row]));
  const afterRows = new Map(after.rows.map((row) => [row.key, row]));
  for (const [key, row] of afterRows) {
    const old = beforeRows.get(key);
    if (!old) {
      diffs.push({ kind: 'row_added', key, before: null, after: row });
    } else if (!sameValue(old, row)) {
      // 同键但数量/位号/来源数变了（版本/码/单位在键里，不会走到这里）
      diffs.push({ kind: 'row_changed', key, before: old, after: row });
    }
  }
  for (const [key, row] of beforeRows) {
    if (!afterRows.has(key)) diffs.push({ kind: 'row_removed', key, before: row, after: null });
  }

  const beforeOcc = new Map(before.occurrences.map((occ) => [occ.key, occ]));
  const afterOcc = new Map(after.occurrences.map((occ) => [occ.key, occ]));
  for (const [key, occ] of afterOcc) {
    const old = beforeOcc.get(key);
    if (!old) {
      diffs.push({ kind: 'occurrence_added', key, before: null, after: occ });
    } else if (!sameValue(old, occ)) {
      diffs.push({ kind: 'occurrence_changed', key, before: old, after: occ });
    }
  }
  for (const [key, occ] of beforeOcc) {
    if (!afterOcc.has(key)) diffs.push({ kind: 'occurrence_removed', key, before: occ, after: null });
  }

  const beforeHist = new Map(before.history.map((item) => [item.revisionId, item]));
  const afterHist = new Map(after.history.map((item) => [item.revisionId, item]));
  for (const [revisionId, item] of afterHist) {
    const old = beforeHist.get(revisionId);
    if (!old) {
      diffs.push({ kind: 'history_changed', key: `history:${revisionId}`, before: null, after: item });
    } else if (!sameValue(old, item)) {
      diffs.push({ kind: 'history_changed', key: `history:${revisionId}`, before: old, after: item });
    }
  }
  for (const [revisionId, item] of beforeHist) {
    if (!afterHist.has(revisionId)) {
      diffs.push({ kind: 'history_changed', key: `history:${revisionId}`, before: item, after: null });
    }
  }

  return { diffs: diffs.slice(0, MAX_DIFFS), total: diffs.length };
}
