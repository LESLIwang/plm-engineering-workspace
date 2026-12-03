import type { Db } from '../../core/database';
import { exportReqToErpData } from './erp-export';
import { exportReqOrgData } from './erp-org-export';
import type { Subject } from '../workspace/material-visibility';
import { ERP_TEMPLATES, renderErpTemplate } from './erp-template';

 

export const BASE_COLUMNS = 50;
export const ORG_COLUMNS = 23;

 
export async function exportReqToExcel(db: Db, reqId: number): Promise<Buffer> {
  const data = exportReqToErpData(db, reqId);
  const { buffer } = await renderErpTemplate(
    ERP_TEMPLATES.base,
    data.map((row) => row.cells),
    BASE_COLUMNS,
  );
  return buffer;
}

 
export async function exportReqOrgExcel(db: Db, reqId: number, subject?: Subject): Promise<Buffer> {
  const rows = exportReqOrgData(db, reqId, subject);
  const { buffer } = await renderErpTemplate(
    ERP_TEMPLATES.org,
    rows.map((row) => row.cells),
    ORG_COLUMNS,
  );
  return buffer;
}
