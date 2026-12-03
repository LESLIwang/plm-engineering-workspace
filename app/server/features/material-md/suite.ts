import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { findMaterial } from './service';
import { findBom, listBomLines, type BomLine } from './bom';

 

export type SuiteItem = {
  mat_id: number;
  mat_code: string;
  mat_name: string;
  mat_spec: string;
  qty: number;
  unit: string;
  /** 是否库存件（产品组件/配件/包材） */
  is_stock_item: boolean;
  /** 库存数量（预留，ERP 侧数据） */
  stock_qty?: number;
  /** 是否齐套 */
  sufficient?: boolean;
};

/**
 * 展开套件 BOM：只展开到库存件（产品组件 + 配件 + 包材）。
 * 不向下展开产品组件的内部结构。
 */
export function expandSuite(db: Db, bomId: number): SuiteItem[] {
  const bom = findBom(db, bomId);
  const lines = listBomLines(db, bomId);

  const items: SuiteItem[] = [];

  for (const line of lines) {
    const child = findMaterial(db, line.child_mat_id);

    // 只展开到库存件：产品组件（ASSEMBLY）、配件（STANDARD/MACHINED 等）、包材（PACKING）
    const isStockItem = ['ASSEMBLY', 'STANDARD', 'MACHINED', 'CUSTOM', 'PACKING', 'ELECTRONIC', 'HARNESS', 'CONSUMABLE'].includes(child.mat_type);

    items.push({
      mat_id: child.id,
      mat_code: child.mat_code ?? '',
      mat_name: child.mat_name,
      mat_spec: child.mat_spec,
      qty: line.qty,
      unit: line.qty_uom,
      is_stock_item: isStockItem,
      // 库存数量与齐套检查由 ERP 侧提供，此处只标记是否库存件
    });

    // 不向下展开产品组件的内部结构（套件只展开到库存件）
  }

  return items;
}

/** 齐套检查：检查套件 BOM 中的库存件是否足够 */
export function checkSuiteSufficiency(db: Db, bomId: number, stockData?: Record<number, number>): { sufficient: boolean; items: SuiteItem[] } {
  const items = expandSuite(db, bomId);

  // 如果提供了库存数据，检查齐套
  if (stockData) {
    for (const item of items) {
      const stock = stockData[item.mat_id] ?? 0;
      item.stock_qty = stock;
      item.sufficient = stock >= item.qty;
    }
  }

  const sufficient = items.every((item) => item.sufficient !== false);

  return { sufficient, items };
}
