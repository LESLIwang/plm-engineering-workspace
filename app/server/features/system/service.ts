import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../../core/config';
import type { Db } from '../../core/database';
import { visibleDocumentCount, visibleFolderCount } from '../workspace/visibility';
import { SCHEMA_VERSION } from '../../core/database';
import { createFullBackup, listBackups, listFullBackups } from '../../core/backup';

/**
 * 系统自检：把"数据到底存在哪、有没有真的写进去"摊开给用户看。
 * 起因是出现过"导入看着成功、实际没落库"的情况，光靠界面提示分不清。
 */
export class SystemService {
  constructor(private db: Db, private config: AppConfig) {}

  dataInfo(viewerId: number) {
    const documentCount = visibleDocumentCount(this.db, viewerId);
    const folderCount = visibleFolderCount(this.db, viewerId);
    const counts = (table: string) => {
      try {
        return (this.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as any).c as number;
      } catch {
        return -1; // 表不存在
      }
    };
    const fileSize = (file: string) => {
      try {
        return fs.statSync(file).size;
      } catch {
        return 0;
      }
    };

    const backups = listBackups(this.config.backupDir);
    const fullBackups = listFullBackups(this.config.backupDir, false);
    const schema = (() => {
      try {
        return this.db.prepare("SELECT value, updatedAt FROM schema_meta WHERE key='schema.version'").get() as any;
      } catch {
        return null;
      }
    })();

    return {
      dataDir: this.config.dataDir,
      databasePath: this.config.databasePath,
      databaseBytes: fileSize(this.config.databasePath),
      walBytes: fileSize(`${this.config.databasePath}-wal`),
      uploadDir: this.config.uploadDir,
      backupDir: this.config.backupDir,
      backupCount: backups.length,
      backups: backups.slice(0, 10).map((item) => ({ name: item.name, bytes: item.bytes, at: item.at })),
      lastBackupAt: backups[0]?.at ?? null,
      fullBackupCount: fullBackups.length,
      fullBackups: fullBackups.slice(0, 10),
      lastFullBackupAt: fullBackups[0]?.at ?? null,
      schemaVersion: SCHEMA_VERSION,
      schemaUpdatedAt: schema?.updatedAt ?? null,
      counts: {
        materials: counts('materials') + counts('md_material'),
        revisions: counts('material_revisions') + counts('md_material_version'),
        products: counts('products'),
        bomVersions: counts('bom_versions') + counts('bom_header'),
         
        // 规模过大时返回 null + *_unavailable=true，不用全量数或 0 冒充。
        documents: documentCount.value,
        documentsUnavailable: documentCount.unavailable,
        documentFolders: folderCount.value,
        documentFoldersUnavailable: folderCount.unavailable,
        users: counts('users'),
        audit: counts('material_audit') + counts('md_audit_log'),
      },
      // 号段前进值：能直接反映"到底发过几个号"，是判断导入是否真落库的硬指标
      sequences: (() => {
        try {
          return this.db.prepare(`SELECT c.name, c.prefix, s.nextValue FROM number_sequences s
            JOIN material_categories c ON c.id=s.categoryId ORDER BY s.nextValue DESC`).all();
        } catch {
          return [];
        }
      })(),
    };
  }

  /** 手动全量备份：数据库与附件成对保存，才是可完整恢复的包。 */
  backupNow() {
    const dir = path.dirname(this.config.databasePath);
    if (!fs.existsSync(dir)) throw new Error('数据目录不存在');
    const result = createFullBackup(this.db, this.config.backupDir, this.config.uploadDir, '界面手动全量备份');
    if (!result) return { ok: false, message: '全量备份未生成，请查看服务日志；原有备份未改动' };
    return { ok: true, message: `全量备份已完成（数据库 + ${result.uploadFiles} 个附件）：${result.dir}`, backup: result };
  }

   
  checkFullBackup(name: string) {
    const checkedAt = new Date().toISOString();
    const target = String(name ?? '').trim();
    if (!target) return { ok: false, checkedAt, message: '缺少备份名称' };
    const valid = listFullBackups(this.config.backupDir, true);
    const hit = valid.find((item) => item.name === target);
    if (!hit) {
      return {
        ok: false, checkedAt,
        message: '未找到可完整恢复的备份：可能不是完整包、清单缺失，或数据库/附件的字节数或 SHA-256 与清单不一致',
      };
    }
    return {
      ok: true, checkedAt, name: hit.name, at: hit.at, bytes: hit.bytes,
      message: `核验通过：数据库与附件清单逐文件一致（${hit.name}）`,
    };
  }
}
