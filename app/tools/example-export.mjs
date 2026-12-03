import ExcelJS from 'exceljs';
import fs from 'node:fs';
import path from 'node:path';
const output=path.resolve(process.argv[2]||'community-handoff.xlsx');
if(fs.existsSync(output)) throw new Error('文件已存在，请提供新文件名');
const book=new ExcelJS.Workbook();
const sheets=[
  ['物料', ['PLM永久号','名称','规格','版本','成熟度','单位','ERP用途码'], ['DEMO-001','示例支座','演示规格','A010','T1','pcs','']],
  ['组织', ['PLM永久号','组织编码','供应属性','ERP用途码'], ['DEMO-001','DEMO-ORG','自制','']],
  ['工程BOM',['父件','父版本','子件','子版本','数量','单位'],['DEMO-ASM','A010','DEMO-001','A010',2,'pcs']]
];
for(const [name,headers,row] of sheets){
  const sheet=book.addWorksheet(name);sheet.addRow(headers);sheet.addRow(row);
  sheet.getRow(1).font={bold:true};sheet.columns.forEach(col=>col.width=20);
}
await book.xlsx.writeFile(output);
console.log('已生成通用交接样表（模拟数据，仅供核对，不是 ERP 原厂导入模板）');
