import type { Db } from '../../core/database';

/**
 * 物理文件的依赖：共用同一存储键的当前记录，以及**历史提交快照**。
 *
 * 为什么单独一个模块：文档回收（workspace）与版本资料删除（material-workspace）
 * 是两个相邻入口，必须用同一条判据，否则会出现"这边说能删、那边还在引用"。
 *
 * 历史判据不依赖"当前还有没有版本资料行"——退回补件、替换或删除当前资料之后，
 * 快照仍然需要那份内容。因此：
 * 1. 新快照记录 `storedName`（服务端字段，不回传界面），按存储键精确匹配；
 * 2. 旧快照没有该字段时，退回按 `id` 匹配**当前**共用该键的行（能证明多少算多少）。
 */
export type FileDependency = {
  /** 当前仍共用这个存储键的版本资料行数 */
  shared: number;
  /** 历史提交快照里引用这份内容的提交次数 */
  submissions: number;
};

export function fileDependency(db: Db, storedName: string): FileDependency {
  const key = String(storedName ?? '');
  if (!key) return { shared: 0, submissions: 0 };

  const sharedRow = db
    .prepare('SELECT COUNT(*) AS c FROM md_revision_area_file WHERE stored_name = $1')
    .get(key) as { c: number } | undefined;
  const shared = Number(sharedRow?.c ?? 0);

  let submissions = 0;
  try {
    // 新快照：按存储键精确匹配（存储名是 UUID+扩展名，不含 LIKE 通配符）
    const byKey = db
      .prepare('SELECT COUNT(*) AS c FROM md_release_submission WHERE snapshot_json LIKE $1')
      .get(`%"storedName":"${key}"%`) as { c: number } | undefined;
    submissions += Number(byKey?.c ?? 0);

    // 旧快照：没有 storedName 字段，只能按"当前共用该键的行 id"匹配
    if (shared > 0) {
      const rows = db
        .prepare('SELECT id FROM md_revision_area_file WHERE stored_name = $1')
        .all(key) as Array<{ id: number }>;
      for (const row of rows) {
        const hit = db
          .prepare(`SELECT COUNT(*) AS c FROM md_release_submission WHERE snapshot_json LIKE '%"id":' || $1 || ',%'`)
          .get(String(row.id)) as { c: number } | undefined;
        submissions += Number(hit?.c ?? 0);
      }
    }
  } catch {
    // 还没装发布表的库（或只装工作区的测试库）：没有提交快照可依赖
    submissions = 0;
  }

  return { shared, submissions };
}
