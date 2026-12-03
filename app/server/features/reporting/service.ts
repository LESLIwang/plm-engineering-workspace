import ExcelJS from 'exceljs';
import type { Db } from '../../core/database';
import { BomRepository } from '../bom/repository';

export class ReportingService {
  private boms: BomRepository;
  constructor(private db: Db) { this.boms = new BomRepository(db); }
  dashboard() {
    const count = (sql: string) => Number((this.db.prepare(sql).get() as any).count);
    const totalBoms = count('SELECT COUNT(*) AS count FROM bom_versions') + count('SELECT COUNT(*) AS count FROM bom_header');
    const releasedBoms = count("SELECT COUNT(*) AS count FROM bom_versions WHERE status='已发布'") + count("SELECT COUNT(*) AS count FROM bom_header WHERE status='released'");
    const totalReleases = count('SELECT COUNT(*) AS count FROM releases');
    const confirmed = count("SELECT COUNT(*) AS count FROM releases WHERE status='已确认'");
    const metrics = {
      materials: count('SELECT COUNT(*) AS count FROM materials') + count('SELECT COUNT(*) AS count FROM md_material WHERE deleted_at IS NULL'), releasedBoms,
      pendingSwitches: count("SELECT COUNT(*) AS count FROM switches WHERE status IN ('待审批','已通过','已执行')"),
      pendingReleases: count("SELECT COUNT(*) AS count FROM releases WHERE status IN ('待发放','待确认','已超期')"),
      openEcns: count("SELECT COUNT(*) AS count FROM ecns WHERE status IN ('草稿','审批中','已生效')"),
      openDeviations: count("SELECT COUNT(*) AS count FROM deviations WHERE status IN ('已登记','试产中')"),
    };
    const urgentItems = [
      ...(this.db.prepare("SELECT id,switchNo,status FROM switches WHERE status IN ('待审批','已通过','已执行') ORDER BY id DESC LIMIT 5").all() as any[]).map((row) => ({ id: `switch-${row.id}`, type: '料号切换', title: row.switchNo, detail: `当前状态：${row.status}`, severity: '高', link: '/switches' })),
      ...(this.db.prepare("SELECT id,releaseNo,status FROM releases WHERE status IN ('待发放','待确认','已超期') ORDER BY id DESC LIMIT 5").all() as any[]).map((row) => ({ id: `release-${row.id}`, type: '受控发放', title: row.releaseNo, detail: `当前状态：${row.status}`, severity: row.status === '已超期' ? '高' : '中', link: '/releases' })),
    ];
    const weekly = (this.db.prepare(`SELECT substr(createdAt,1,7) AS label,COUNT(*) AS value FROM bom_versions GROUP BY substr(createdAt,1,7) ORDER BY label DESC LIMIT 6`).all() as any[])
      .reverse().map((row) => ({ ...row, total: totalBoms }));
    return { metrics, recentBoms: this.boms.list().slice(0, 6), urgentItems, weekly,
      controlRate: [{ label: '清单发布受控率', value: totalBoms ? Math.round(releasedBoms / totalBoms * 100) : 0 },
        { label: '发放确认闭环率', value: totalReleases ? Math.round(confirmed / totalReleases * 100) : 0 }] };
  }
  fridayChecks() {
    const checks = [
      { id: 'switch-close', title: '本周切换执行与双人核对', detail: '待审批、待执行或已执行未关闭的切换', count: this.count("SELECT COUNT(*) AS count FROM switches WHERE status IN ('待审批','已通过','已执行')"), link: '/switches' },
      { id: 'material-draft', title: '物料草稿待提交', detail: '当前台账尚未提交的新物料', count: this.count("SELECT COUNT(*) AS count FROM md_material WHERE status='draft' AND deleted_at IS NULL"), link: '/ledger' },
      { id: 'consumption', title: '03 消耗尽跟踪', detail: '消耗尽策略切换仍需核对 03 库存是否归零', count: this.count("SELECT COUNT(*) AS count FROM switches WHERE disposalStrategy='消耗尽切换' AND consumptionTracked = 1 AND status IN ('已执行','已关闭')"), link: '/switches' },
      { id: 'release-confirm', title: '发放接收确认', detail: '待确认或已超期发放单', count: this.count("SELECT COUNT(*) AS count FROM releases WHERE status IN ('待确认','已超期')"), link: '/releases' },
      { id: 'deviation-disposition', title: '试产偏离处置', detail: '未处置或已到期的临时偏离', count: this.count("SELECT COUNT(*) AS count FROM deviations WHERE disposition IS NULL OR (disposition='继续临时' AND expiryDate::date < current_date)"), link: '/deviations' },
      { id: 'ecn-close', title: '变更关闭核对', detail: '已生效但未关闭的 ECN', count: this.count("SELECT COUNT(*) AS count FROM ecns WHERE status='已生效'"), link: '/ecns' },
      { id: 'bom-review', title: '清单评审停留', detail: '评审中超过 14 天的清单', count: this.count("SELECT COUNT(*) AS count FROM bom_versions WHERE status='评审中' AND updatedAt < now() - interval '14 days'"), link: '/bom-versions' },
    ];
    return checks.map((check) => ({ ...check, status: check.count === 0 ? '通过' : '待处理' }));
  }
  async backup() {
    const workbook = new ExcelJS.Workbook(); workbook.creator = '个人 PLM 工作台';
    const guide = workbook.addWorksheet('导出说明');
    guide.addRow(['用途', '业务数据核对与离线查阅；不是可直接恢复的数据库备份。']);
    guide.addRow(['范围', '包含当前MD主数据/BOM及历史业务表；不导出账号密码、会话、附件文件正文。']);
    guide.addRow(['完整恢复', '请在「数据与备份」创建含数据库与uploads的全量备份，并使用restore工具。']);
    guide.columns = [{ width: 20 }, { width: 110 }];
    const tables: [string,string][] = [['products','产品与批次'],['trial_batches','试产批次'],
      ['material_categories','物料分类'],['number_sequences','编码号段'],['materials','物料主档'],
      ['material_revisions','物料版本'],['material_audit','物料留痕'],['maturity_records','成熟度变更'],
      ['erp_sync_queue','ERP 待同步'],
      ['bom_versions','清单版本'],['bom_lines','清单工作行'],['snapshots','发布快照'],['snapshot_lines','发布快照行'],['switches','切换事件'],
      ['releases','受控发放'],['ecns','变更单'],['deviations','试产偏离'],['document_folders','资料库目录'],['documents','受控文件'],
      ['md_dict','MD字典'],['md_dict_item','MD字典项'],['md_category_node','MD分类'],
      ['md_material','MD物料台账'],['md_material_version','MD物料版本'],['md_version_switch','MD版本切换'],
      ['md_material_req','MD申请单'],['md_material_req_line','MD申请明细'],['md_material_change','MD变更单'],
      ['md_audit_log','MD审计'],['md_code_segment','MD编码段'],['md_code_retired','MD停用编码'],
      ['md_dup_check_log','MD查重记录'],['md_code_issue_log','MD发号记录'],
      ['bom_header','MD-BOM头'],['bom_line','MD-BOM行'],['bom_substitute','MD-BOM替代'],
      ['bom_change','MD-BOM变更'],['bom_release_log','MD-BOM发布快照'],['bom_package_link','MD包装关联'],
      ['material_bom_lines','历史物料BOM行']];
    tables.forEach(([table, name]) => {
      const rows = this.db.prepare(`SELECT * FROM ${table}`).all() as Record<string,unknown>[];
      const columns = rows.length ? Object.keys(rows[0]) : ['无数据'];
      const sheet = workbook.addWorksheet(name);
      sheet.columns = columns.map((key) => ({ header: key, key, width: Math.min(36, Math.max(12, key.length + 4)) }));
      rows.forEach((row) => sheet.addRow(Object.fromEntries(Object.entries(row).map(([key,value]) => [key, typeof value === 'string' && value.startsWith('[') ? value : value ?? null]))));
      sheet.getRow(1).font = { bold: true }; sheet.views = [{ state: 'frozen', ySplit: 1 }];
    });
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }
  private count(sql: string) { return Number((this.db.prepare(sql).get() as any).count); }
}
