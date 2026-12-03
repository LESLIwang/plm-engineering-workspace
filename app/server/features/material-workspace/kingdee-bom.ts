 
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import type { Db } from '../../core/database';
import { audit } from '../material-md/audit';
import { ERP_TEMPLATES, renderErpTemplate } from '../material-md/erp-template';
import {
  buildKingdeeCells,
  kingdeeFillInCheck,
  kingdeeSelfCheck,
  kingdeeUnit,
  resolveKingdeeUnit,
  KINGDEE_HIGH_RISK,
  KINGDEE_ORG,
  KINGDEE_SAMPLE_IMPACT,
  KINGDEE_UNMAPPED,
  type KingdeeCellValue,
  type KingdeeFillIn,
  type KingdeeIssue,
  type KingdeeSampleImpact,
} from '../../../shared/kingdee-bom';
import { buildErpList, type ErpListActor, type ErpListView } from './erp-list';

 
const HERE = path.dirname(fileURLToPath(import.meta.url));
const COLUMNS_FILE = path.resolve(HERE, '..', '..', 'resources', 'pdm_mftbom-236.columns.json');

 
const NUMERIC_LETTERS = ['BK', 'BM', 'GI', 'GJ', 'HQ'];

function loadColumnIndex(): Map<string, number> {
  const raw = JSON.parse(fs.readFileSync(COLUMNS_FILE, 'utf-8')) as {
    columns: Array<{ index: number; letter: string }>;
  };
  return new Map(raw.columns.map((c) => [c.letter, c.index]));
}

const COLUMN_INDEX = loadColumnIndex();
const NUMERIC_COLUMNS = new Set(NUMERIC_LETTERS.map((letter) => {
  const index = COLUMN_INDEX.get(letter);
  if (!index) throw new Error(`金蝶 BOM 列定义缺少 ${letter}`);
  return index;
}));

export type KingdeeBomView = {
  format: 'kingdee';
  template: {
    name: 'pdm_mftbom';
    version: '236';
    fieldCount: 236;
    headerRows: 4;
    firstDataRow: 5;
  };
  parent: {
    materialId: number;
    displayNo: string;
    erpCode: string | null;
    name: string;
    spec: string;
    revisionId: number;
    revisionLabel: string | null;
    maturity: string | null;
    unit: string;
  };
  lines: Array<{
    no: number;
    erpCode: string | null;
    name: string;
    spec: string;
    qty: number;
     
    unit: string;
     
    unitCode: string | null;
    unitName: string | null;
    unitIssue: string | null;
    positions: string;
  }>;
   
  offline: ErpListView['offline'];
   
  fillIns: KingdeeFillIn[];
   
  sampleImpact: KingdeeSampleImpact[];
   
  highRisk: KingdeeSampleImpact[];
   
  unmapped: ReadonlyArray<{ field: string; reason: string }>;
   
  blockers: KingdeeIssue[];
  notes: string[];
  generatedAt: string;
  operator: string;
};

function assemble(db: Db, actor: ErpListActor, materialId: number, revisionId: number) {
   
  const base = buildErpList(db, actor, materialId, revisionId, {});
   
  const parentUnit = String((db.prepare('SELECT unit FROM md_material_revision WHERE id = ?')
    .get(revisionId) as { unit?: string } | undefined)?.unit ?? '');
  const parentResolved = resolveKingdeeUnit(parentUnit);
  const parentPair = 'code' in parentResolved ? parentResolved : { code: '', name: '' };
  const input = {
    orgCode: KINGDEE_ORG.code,
    orgName: KINGDEE_ORG.name,
    parentCode: base.parent.erpCode,
    parentName: base.parent.erpName || base.parent.name,
    parentSpec: base.parent.spec,
    unitCode: parentPair.code,
    unitName: parentPair.name,
    parentUnitRaw: parentUnit,
    lines: base.rows.map((row) => ({
      erpCode: row.erpCode,
      erpName: row.erpName,
      name: row.name,
      spec: row.spec,
      qty: row.qty,
      unit: row.unit,
    })),
  };

  const blockers = kingdeeSelfCheck(input);
  for (const blocker of base.blockers) {
    blockers.push({
      column: 'EE', key: 'entrymaterial.number', label: '子项编码.编码',
      message: `${blocker.code}：${blocker.message}`,
    });
  }

  const notes: string[] = [];
  if (base.offline) {
    notes.push(`历史父版本同码换绑：本文件仅供线下替换 ${base.offline.parentRevisionLabel ?? ''}，禁止推送、排队、同步到 ERP。`);
  }
  notes.push('内码列（A/BN/EC/ED）全部留空，表示新增；如需更新既有 BOM，须先按导入模板导出该 BOM 再修改。');
  notes.push('位号、PLM 永久号、成熟度不在金蝶模板字段内，只保留在 PLM 与 BOM 层级表。');
  notes.push('父项 BI/BJ 取父修订单位；子项 GG/GH 逐行取该 BOM 行单位（pcs 个/tao 套/zu 组/m 米/kg 千克/l 升/sqm 平方米）。无映射的行按行阻断，绝不继承父项或改成 set。');
  notes.push(`BOM编码、BOM用途、生效时间、失效时间四项留空：PLM 无依据，不照抄原厂样例值（尤其不默认 2024-01-01）。导入前由物料管理员补齐 ${kingdeeFillInCheck().length} 项。`);
  notes.push('BOM编码能否留空由金蝶自动发号未经实测；若金蝶不接受留空，须先按金蝶规则填好编码再导入。');

  const view: KingdeeBomView = {
    format: 'kingdee',
    template: { name: 'pdm_mftbom', version: '236', fieldCount: 236, headerRows: 4, firstDataRow: 5 },
    parent: {
      materialId: base.parent.materialId,
      displayNo: base.parent.displayNo,
      erpCode: base.parent.erpCode,
      name: base.parent.name,
      spec: base.parent.spec,
      revisionId: base.parent.revisionId,
      revisionLabel: base.parent.revisionLabel,
      maturity: base.parent.maturity,
      unit: parentUnit,
    },
    lines: base.rows.map((row) => {
      const resolved = resolveKingdeeUnit(row.unit);
      return {
        no: row.no, erpCode: row.erpCode, name: row.name, spec: row.spec,
        qty: row.qty, unit: row.unit,
        unitCode: 'code' in resolved ? resolved.code : null,
        unitName: 'code' in resolved ? resolved.name : null,
        unitIssue: 'error' in resolved ? resolved.error : null,
        positions: row.positionText,
      };
    }),
    offline: base.offline,
    fillIns: kingdeeFillInCheck(),
    sampleImpact: KINGDEE_SAMPLE_IMPACT,
    highRisk: KINGDEE_HIGH_RISK,
    unmapped: KINGDEE_UNMAPPED,
    blockers,
    notes,
    generatedAt: new Date().toISOString(),
    operator: actor.username,
  };
  return { view, input, base };
}

 
export function previewKingdeeBom(
  db: Db, actor: ErpListActor, materialId: number, revisionId: number,
): KingdeeBomView {
  return assemble(db, actor, materialId, revisionId).view;
}

export type KingdeeExportResult = {
  buffer: Buffer;
  fileName: string;
  view: KingdeeBomView;
  exportId: number;
  fileSha256: string;
  rowCount: number;
};

 
function toNumberedRows(cellsRows: Array<Record<string, KingdeeCellValue>>): Array<Record<number, string>> {
  return cellsRows.map((cells) => {
    const row: Record<number, string> = {};
    for (const [letter, value] of Object.entries(cells)) {
      const index = COLUMN_INDEX.get(letter);
      if (!index) continue;
      if (value.number !== undefined) {
        row[index] = String(value.number);
      } else if (value.text !== undefined && value.text !== '') {
        row[index] = value.text;
      }
    }
    return row;
  });
}

export async function exportKingdeeBom(
  db: Db, actor: ErpListActor, materialId: number, revisionId: number,
  storage: { dir: string; buildVersion: string },
): Promise<KingdeeExportResult> {
  const { view, input, base } = assemble(db, actor, materialId, revisionId);
  if (view.blockers.length > 0) {
    return { buffer: Buffer.alloc(0), fileName: '', view, exportId: 0, fileSha256: '', rowCount: 0 };
  }

  const cellsRows = buildKingdeeCells(input);
  const rendered = await renderErpTemplate(
    ERP_TEMPLATES.bom, toNumberedRows(cellsRows), 236, { numericColumns: NUMERIC_COLUMNS },
  );

  const buffer = rendered.buffer;
  const fileSha256 = createHash('sha256').update(buffer).digest('hex');
  const stamp = new Date().toISOString().slice(0, 10);
  const label = view.parent.revisionLabel ?? `#${view.parent.revisionId}`;
  const suffix = view.offline ? '-线下替换' : '';
  const pending = view.fillIns.length;
  const fileName = `金蝶BOM引入-pdm_mftbom-${view.parent.displayNo}-${label}-${stamp}${suffix}`
    + (pending > 0 ? `-待补${pending}项` : '') + '.xlsx';

  fs.mkdirSync(storage.dir, { recursive: true });
  const storedName = `${randomUUID()}.xlsx`;
  const fullPath = path.join(storage.dir, storedName);
  fs.writeFileSync(fullPath, buffer);

  const checksum = createHash('sha256').update(JSON.stringify({
    format: 'kingdee', template: 'pdm_mftbom-236',
    parent: view.parent,
    lines: view.lines.map((l) => ({ code: l.erpCode, qty: l.qty, unit: l.unit })),
  })).digest('hex');
  const exportedAt = new Date().toISOString();

  let exportId = 0;
  try {
    exportId = Number(db.prepare(`
      INSERT INTO md_erp_list_export
        (plan_id, material_id, revision_id, purpose, decisions_json, history_reasons_json,
         checksum, snapshot_digest, plan_digest, file_name, stored_name, row_count, file_size, file_sha256,
         template, build_version, operator, exported_at, status, note)
      VALUES (NULL, ?, ?, ?, '{}', '{}', ?, ?, NULL, ?, ?, ?, ?, ?, 'pdm_mftbom-236', ?, ?, ?, 'active', ?)
    `).run(
      materialId, revisionId, base.parent.purpose,
      checksum, checksum, fileName, storedName, cellsRows.length, buffer.length, fileSha256,
      storage.buildVersion, actor.username, exportedAt,
      view.offline ? 'offline-only：历史父版本同码换绑，禁止推送' : null,
    ).lastInsertRowid);
  } catch (error) {
    try { fs.rmSync(fullPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }

  audit(db, {
    entity_type: 'md_material_revision', entity_id: revisionId, action: 'bom_kingdee_export',
    before_value: null,
    after_value: {
      exportId, template: 'pdm_mftbom-236',
      parentMaterialId: materialId, parentErpCode: view.parent.erpCode,
      parentRevisionLabel: view.parent.revisionLabel,
      parentMaturity: view.parent.maturity,
      rows: cellsRows.length,
      offline: Boolean(view.offline),
      fillIns: view.fillIns.map((g) => g.column),
      highRisk: view.highRisk.map((g) => g.column),
    },
    operator: actor.username, entry_point: 'material-folder:bom-kingdee',
    reason: view.offline
      ? '金蝶 BOM 模板导出（历史父版本同码换绑，仅线下替换）'
      : '金蝶 BOM 模板导出（pdm_mftbom 236 字段）',
  });

  return { buffer, fileName, view, exportId, fileSha256, rowCount: cellsRows.length };
}
