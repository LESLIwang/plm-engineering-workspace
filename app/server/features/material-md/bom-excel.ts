import ExcelJS from 'exceljs';
import type { Db } from '../../core/database';
import { findBom, listBomLines, type BomLine } from './bom';
import { findMaterial } from './service';

 

/** 列号转 Excel 列名 */
function colLetter(n: number): string {
  let s = '';
  let num = n;
  while (num > 0) {
    const r = (num - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    num = Math.floor((num - 1) / 26);
  }
  return s;
}

/**
 * 导出 BOM 为带组合层级的 Excel。
 *
 * @param db 数据库连接
 * @param bomId BOM ID
 * @returns Excel 文件 Buffer
 */
export async function exportBomToExcel(db: Db, bomId: number): Promise<Buffer> {
  const bom = findBom(db, bomId);
  const lines = listBomLines(db, bomId);
  const parent = findMaterial(db, bom.parent_mat_id);

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('BOM');

  // 表头
  // 「子件版本」是发布快照的一部分：BOM 发布后子件再升版，这里仍显示当时用的版本，
  // 不让今天的改动改写历史记录。
  const headers = ['层级', '料号', '名称', '规格', '子件版本', '数量', '单位', '损耗率', '位号', '备注'];
  sheet.addRow(headers);

  // 按 level_path 排序，构建树形结构
  const tree = buildTree(lines);

  // 递归写入行，带组合层级
  let currentRow = 2;
  const writeNode = (nodes: BomLine[], depth: number) => {
    for (const node of nodes) {
      const child = findMaterial(db, node.child_mat_id);
      const indent = '  '.repeat(depth);
      sheet.addRow([
        `${indent}${depth + 1}`,
        child.mat_code ?? '',
        // null 也是发布时的事实（当时未发布），不能被后来的实时值补写。
        bom.status === 'draft' ? child.mat_name : node.child_name ?? '',
        bom.status === 'draft' ? child.mat_spec : node.child_spec ?? '',
        bom.status === 'draft' ? node.pinned_version ?? child.current_version ?? '' : node.child_version ?? '',
        node.qty,
        node.qty_uom,
        node.loss_rate,
        node.position_no ?? '',
        node.remark ?? '',
      ]);

      // 设置组合层级（Excel Group）
      if (depth > 0) {
        sheet.getRow(currentRow).outlineLevel = depth;
      }

      currentRow += 1;

      // 递归子节点
      const children = getChildren(lines, node.level_path);
      if (children.length) {
        writeNode(children, depth + 1);
      }
    }
  };

  writeNode(tree, 0);

  // 设置列宽
  sheet.getColumn(1).width = 10;
  sheet.getColumn(2).width = 18;
  sheet.getColumn(3).width = 25;
  sheet.getColumn(4).width = 30;
  sheet.getColumn(5).width = 10;
  sheet.getColumn(6).width = 10;
  sheet.getColumn(7).width = 10;
  sheet.getColumn(8).width = 15;
  sheet.getColumn(9).width = 20;

  // 冻结首行
  sheet.views = [{ state: 'frozen', ySplit: 1 }];

  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** 构建树形结构：返回根节点列表 */
function buildTree(lines: BomLine[]): BomLine[] {
  const roots: BomLine[] = [];
  const pathSet = new Set(lines.map((l) => l.level_path));

  for (const line of lines) {
    const parts = line.level_path.split('.');
    if (parts.length === 1 || !pathSet.has(parts.slice(0, -1).join('.'))) {
      roots.push(line);
    }
  }

  return roots.sort((a, b) => a.level_path.localeCompare(b.level_path, undefined, { numeric: true }));
}

/** 获取指定 level_path 的子节点 */
function getChildren(lines: BomLine[], parentPath: string): BomLine[] {
  return lines.filter((line) => {
    if (!line.level_path.startsWith(parentPath + '.')) return false;
    const rest = line.level_path.slice(parentPath.length + 1);
    return !rest.includes('.');
  }).sort((a, b) => a.level_path.localeCompare(b.level_path, undefined, { numeric: true }));
}
