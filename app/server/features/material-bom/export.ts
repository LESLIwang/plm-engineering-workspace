import ExcelJS from 'exceljs';
import { createHash } from 'node:crypto';
import type { Db } from '../../core/database';

/**
 * 物料级「发布包」导出。
 *
 * 与旧产品级导出（BOM-产品号-版本-R日期.xlsx，带 packageNo 受控编号）的区别：
 * 1. 导出的对象是**物料的一个已发布版本**，不是产品清单版本；
 * 2. 不生成新的受控编号体系 —— 文件名只用「料号-版本-日期」，另给一段内容校验码。
 *    料号规则定稿前，任何含料号的编号格式都可能返工，因此不在这里固定。
 * 3. 分类、级别、供应属性等列一律从库里现有的分类字典与物料主档读取，
 *    不硬编码分类名或前缀，分类规则调整后这份导出会自动跟着变。
 *
 * 只在版本已发布（有版本号且状态为冻结）时可用：编辑态导出的东西没有受控意义。
 */

type Row = Record<string, any>;

/** 分类与供应属性的取值来自数据库，这里只做空值兜底，不做枚举约束 */
const DASH = '—';

function indentLevel(level: number) {
  const depth = Math.max(1, Number(level) || 1);
  // 全角空格做缩进，Excel 里比半角更容易看出层级
  return `${'　'.repeat(depth - 1)}${depth}`;
}

 
function checksumOf(lines: Row[]) {
  const normalized = [...lines]
    .sort((a, b) => Number(a.id) - Number(b.id))
    .map((line) => [
      line.id, line.parentId ?? '', line.childMaterialId, line.childRevisionId, line.level,
      line.reference ?? '', line.qty, line.unit, line.lossRate, line.domain ?? '',
      line.drawingNo ?? '', line.substituteGroup ?? '', line.specialFlag ? 1 : 0, line.remark ?? '',
    ].join('\u0001'));
  return createHash('sha256').update(normalized.join('\n')).digest('hex');
}

function styleSheet(sheet: ExcelJS.Worksheet) {
  const header = sheet.getRow(1);
  header.font = { bold: true };
  header.alignment = { vertical: 'middle' };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.columnCount } };
}

/**
 * 生成发布包工作簿。
 * @param db 数据库连接
 * @param revision 版本行（含 materialNo / materialName / spec / maturity / releasedAt 等）
 * @param lines 该版本的结构行（MaterialBomRepository.lines 的返回）
 */
export async function buildMaterialPackage(db: Db, revision: Row, lines: Row[]) {
  const material = db.prepare(`
    SELECT m.id, m.materialNo, m.name, m.level, m.supplyType, m.unit, m.unitPrice, m.lifecycle,
           c.name AS categoryName, c.code AS categoryCode
    FROM materials m LEFT JOIN material_categories c ON c.id = m.categoryId
    WHERE m.id = $1
  `).get(revision.materialId) as Row | undefined;
  if (!material) throw new Error('物料不存在，无法导出发布包');

  // 子件的分类/级别/供应属性一次查全，避免逐行查询
  const childIds = [...new Set(lines.map((line) => Number(line.childMaterialId)))];
  const childMap = new Map<number, Row>();
  if (childIds.length) {
    const rows = db.prepare(`
      SELECT m.id, m.materialNo, m.name, m.level, m.supplyType, m.unit, m.unitPrice, m.lifecycle,
             c.name AS categoryName, c.code AS categoryCode
      FROM materials m LEFT JOIN material_categories c ON c.id = m.categoryId
      WHERE m.id IN (${childIds.map((_, index) => '$' + (index + 1)).join(',')})
    `).all(...childIds) as Row[];
    for (const row of rows) childMap.set(Number(row.id), row);
  }

  const exportedAt = new Date().toLocaleString('zh-CN', { hour12: false });
  const checksum = checksumOf(lines);
  const maxLevel = lines.reduce((max, line) => Math.max(max, Number(line.level) || 1), 1);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = '个人 PLM 工作台';
  workbook.created = new Date();

  // ── 表一：发布信息 ─────────────────────────────────────────────
  const meta = workbook.addWorksheet('发布信息');
  meta.columns = [{ header: '项目', key: 'key', width: 22 }, { header: '内容', key: 'value', width: 62 }];
  const versionLabel = `${revision.materialNo ?? DASH}/${revision.revisionNo}`;
  meta.addRows([
    { key: '料号', value: revision.materialNo ?? DASH },
    { key: '物料名称', value: revision.materialName ?? material.name },
    { key: '版本', value: revision.revisionNo },
    { key: '成熟度', value: revision.maturity ?? DASH },
    { key: '版本状态', value: revision.status },
    { key: '物料分类', value: material.categoryName ?? DASH },
    { key: '物料级别', value: material.level ?? DASH },
    { key: '供应属性', value: material.supplyType ?? DASH },
    { key: '计量单位', value: material.unit ?? DASH },
    { key: '版本规格', value: revision.spec || DASH },
    { key: '发布人', value: revision.releasedBy ?? DASH },
    { key: '发布日', value: revision.releasedAt ?? DASH },
    { key: '结构行数', value: lines.length },
    { key: '最大层级', value: maxLevel },
    { key: '导出时间', value: exportedAt },
    { key: '内容校验码', value: checksum },
    { key: '说明', value: '本文件按发布版本的当前结构导出。校验码用于外部核对两份文件的结构是否一致；'
      + '它只覆盖结构行，不覆盖物料主档字段。正式受控发放仍以发放记录为准。' },
  ]);
  meta.getColumn(1).font = { bold: true };

  // ── 表二：物料清单（结构树） ────────────────────────────────────
  const list = workbook.addWorksheet('物料清单');
  list.columns = [
    { header: '序号', key: 'index', width: 7 },
    { header: '层级', key: 'levelText', width: 8 },
    { header: '料号', key: 'materialNo', width: 14 },
    { header: '物料名称', key: 'name', width: 28 },
    { header: '版本', key: 'revisionNo', width: 10 },
    { header: '成熟度', key: 'maturity', width: 9 },
    { header: '规格', key: 'spec', width: 30 },
    { header: '数量', key: 'qty', width: 9 },
    { header: '单位', key: 'unit', width: 8 },
    { header: '损耗率(%)', key: 'lossRate', width: 11 },
    { header: '位号', key: 'reference', width: 18 },
    { header: '专业域', key: 'domain', width: 10 },
    { header: '图纸号', key: 'drawingNo', width: 18 },
    { header: '替代组', key: 'substituteGroup', width: 12 },
    { header: '专用件', key: 'specialFlag', width: 9 },
    { header: '上级位号', key: 'parentReference', width: 14 },
    { header: '备注', key: 'remark', width: 26 },
  ];
  const lineNoById = new Map<number, Row>();
  for (const line of lines) lineNoById.set(Number(line.id), line);
  list.addRows(lines.map((line, index) => {
    const parent = line.parentId ? lineNoById.get(Number(line.parentId)) : undefined;
    return {
      index: index + 1,
      levelText: indentLevel(line.level),
      materialNo: line.materialNo ?? DASH,
      name: line.childName,
      revisionNo: line.childRevisionNo ?? '未发布',
      maturity: line.childMaturity ?? DASH,
      spec: line.childSpec || DASH,
      qty: line.qty,
      unit: line.unit,
      lossRate: line.lossRate,
      reference: line.reference || DASH,
      domain: line.domain ?? DASH,
      drawingNo: line.drawingNo || DASH,
      substituteGroup: line.substituteGroup || DASH,
      specialFlag: line.specialFlag ? '是' : '',
      parentReference: parent ? (parent.reference || DASH) : DASH,
      remark: line.remark || '',
    };
  }));
  styleSheet(list);

  // ── 表三：物料信息单 ───────────────────────────────────────────
  // 结构里出现过的每个物料各一行；同一物料被多行引用时合并为一行并统计行数
  const info = workbook.addWorksheet('物料信息单');
  info.columns = [
    { header: '料号', key: 'materialNo', width: 14 },
    { header: '物料名称', key: 'name', width: 28 },
    { header: '分类', key: 'categoryName', width: 18 },
    { header: '级别', key: 'level', width: 8 },
    { header: '供应属性', key: 'supplyType', width: 12 },
    { header: '单位', key: 'unit', width: 8 },
    { header: '参考单价(元)', key: 'unitPrice', width: 13 },
    { header: '本次使用版本', key: 'revisionNo', width: 14 },
    { header: '成熟度', key: 'maturity', width: 9 },
    { header: '生命周期', key: 'lifecycle', width: 10 },
    { header: '在结构中行数', key: 'occurrences', width: 13 },
    { header: '角色', key: 'role', width: 10 },
  ];
  const infoRows: Row[] = [{
    materialNo: revision.materialNo ?? DASH,
    name: revision.materialName ?? material.name,
    categoryName: material.categoryName ?? DASH,
    level: material.level ?? DASH,
    supplyType: material.supplyType ?? DASH,
    unit: material.unit ?? DASH,
    unitPrice: material.unitPrice ?? '',
    revisionNo: revision.revisionNo,
    maturity: revision.maturity ?? DASH,
    lifecycle: material.lifecycle,
    occurrences: lines.length,
    role: '父件（本版本）',
  }];
  const counted = new Map<string, { row: Row; count: number }>();
  for (const line of lines) {
    const key = `${line.childMaterialId}#${line.childRevisionId}`;
    const existing = counted.get(key);
    if (existing) { existing.count += 1; continue; }
    const child = childMap.get(Number(line.childMaterialId));
    counted.set(key, {
      count: 1,
      row: {
        materialNo: line.materialNo ?? DASH,
        name: line.childName,
        categoryName: child?.categoryName ?? DASH,
        level: child?.level ?? DASH,
        supplyType: child?.supplyType ?? DASH,
        unit: line.unit,
        unitPrice: child?.unitPrice ?? '',
        revisionNo: line.childRevisionNo ?? '未发布',
        maturity: line.childMaturity ?? DASH,
        lifecycle: child?.lifecycle ?? DASH,
        occurrences: 0,
        role: '子件',
      },
    });
  }
  for (const { row, count } of counted.values()) infoRows.push({ ...row, occurrences: count });
  info.addRows(infoRows);
  styleSheet(info);

  const datePart = String(revision.releasedAt ?? '').slice(0, 10).replaceAll('-', '') || '未发布日';
  return {
    buffer: Buffer.from(await workbook.xlsx.writeBuffer()),
    fileName: `${revision.materialNo ?? `MAT-${revision.materialId}`}-${revision.revisionNo}-${datePart}.xlsx`,
    checksum,
    versionLabel,
  };
}
