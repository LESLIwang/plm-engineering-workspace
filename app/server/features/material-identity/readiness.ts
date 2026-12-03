/**
 * 新模型写入的**三道门槛**（B3C2-C）。
 *
 * 打开 `MATERIAL_WRITE=on` 只是"允许请求进来"，不等于可以建料。建料前必须同时满足：
 *
 *  1. **schema 就绪**：v17 安装标记存在、`md_material.identity_model` 与
 *     `md_material_revision` 都在。半装库（有列没标记 / 有标记没表）一律拒绝。
 *  2. **分类批准依据**：调用方必须显式提供一份**已批准**的规则包 + 分类快照
 *     （`approved=true`）。生产没有批准记录 → 拒绝；**不会 fallback 到 fixture**。
 *  3. **历史占用准备**：`md_migration_meta.legacy_occupancy_backfill='done'`。
 *     旧料还没回填占用时开新写入，新对象会看不到旧料，查重等于开天窗。
 *
 * 返回结构化检查表，接口把它原样带给运维：拒绝时能看出差哪一项。
 *
 * **读就绪是另一件事**（B3C2-FIX1）：读接口只要求 schema 就绪，
 * 不因分类未批准或历史回填未完成而禁止读取已有对象——见 `checkMaterialReadReadiness`。
 */
import type { SqlDatabase } from '../../core/db/sqlite';
import type { CategorySnapshot, LoadedRulePack } from '../../../shared/material-classify';

export const LEGACY_PREP_MARKER = 'legacy_occupancy_backfill';
const SCHEMA_MARKER = 'material_identity_schema';

export type MaterialWriteClassification = {
  rulePack: LoadedRulePack;
  categorySnapshot: CategorySnapshot;
  /** 必须显式为 true；fixture 的 approved 恒为 false，因此不会被打通 */
  approved: boolean;
  /** 来源说明，写进健康检查与审计（例如 `fixture:test-only`、`approved-mapping:v3`） */
  source: string;
};

export type ReadinessCheck = { name: string; ok: boolean; detail: string };
export type MaterialWriteReadiness = {
  ready: boolean;
  checks: ReadinessCheck[];
  classification?: MaterialWriteClassification;
};

function readMarker(db: SqlDatabase, key: string): string | null {
  const hasTable = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'md_migration_meta'",
  ).get() as { name: string } | undefined;
  if (!hasTable) return null;
  const row = db.prepare('SELECT meta_value FROM md_migration_meta WHERE meta_key = $1')
    .get(key) as { meta_value: string } | undefined;
  return row?.meta_value ?? null;
}

/**
 * schema 单项检查：**读写共用同一份判据**。
 *
 * 判据是"结构是否具备"，不是"能不能写"：安装标记 + `identity_model` 列 +
 * 版本表 + 号池表。半装库（有列没标记 / 有标记没表）一律判未就绪，不猜着继续。
 */
export function checkSchema(db: SqlDatabase): ReadinessCheck {
  const marker = readMarker(db, SCHEMA_MARKER);
  const columns = db.prepare('PRAGMA table_info(md_material)').all() as Array<{ name: string }>;
  const hasIdentityColumn = columns.some((column) => column.name === 'identity_model');
  const hasRevisionTable = Boolean(db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'md_material_revision'",
  ).get());
  const hasReservationTable = Boolean(db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'md_plm_code_reservation'",
  ).get());
  const schemaOk = marker === '17' && hasIdentityColumn && hasRevisionTable && hasReservationTable;
  return {
    name: 'schema',
    ok: schemaOk,
    detail: schemaOk
      ? 'v17 安装标记与关键表/列齐全'
      : `未就绪：标记=${marker ?? '(none)'}、identity_model=${hasIdentityColumn}、`
        + `md_material_revision=${hasRevisionTable}、md_plm_code_reservation=${hasReservationTable}`,
  };
}

export type MaterialReadReadiness = {
  ready: boolean;
  checks: ReadinessCheck[];
};

/**
 * **读就绪**（B3C2-FIX1）：只看 schema，不看分类批准与历史回填。
 *
 * 为什么必须与写就绪拆开：
 *  - 分类未批准 / 历史占用未回填，挡住的是"新对象怎么建、查重准不准"；
 *    已经存在且调用方有权的对象，读它不需要这两项；
 *  - 反过来，schema 未就绪时读接口的 SQL 会引用不存在的列 → 500。这是环境问题，
 *    应给出明确的 503 与检查表，而不是把 SQL 错误抛给用户。
 *
 * 本函数**只读**：不建表、不写标记、不自动安装（安装必须显式调用 `installMaterialIdentitySchema`）。
 */
export function checkMaterialReadReadiness(db: SqlDatabase): MaterialReadReadiness {
  const schema = checkSchema(db);
  return { ready: schema.ok, checks: [schema] };
}

export function checkMaterialWriteReadiness(
  db: SqlDatabase,
  classification: MaterialWriteClassification | undefined,
): MaterialWriteReadiness {
  const checks: ReadinessCheck[] = [];
  checks.push(checkSchema(db));

  // 2) 分类批准
  const approved = Boolean(classification && classification.approved === true);
  const digest = classification?.categorySnapshot?.digest ?? '';
  const classificationOk = approved && digest.length > 0;
  checks.push({
    name: 'classification',
    ok: classificationOk,
    detail: classificationOk
      ? `已批准来源：${classification!.source}（快照 ${digest.slice(0, 19)}…）`
      : classification
        ? `分类来源未批准（approved=${classification.approved}，来源=${classification.source}）`
        : '未提供已批准的分类来源（生产配置需显式装配批准记录；不允许 fallback 到 fixture）',
  });

  // 3) 历史占用准备
  const legacyPrep = readMarker(db, LEGACY_PREP_MARKER);
  const legacyOk = legacyPrep === 'done';
  checks.push({
    name: 'legacyOccupancy',
    ok: legacyOk,
    detail: legacyOk
      ? '历史名称/规格占用已回填'
      : `未标记完成（${LEGACY_PREP_MARKER}=${legacyPrep ?? '(none)'}）：旧料不参与查重，开新写入会漏判重复`,
  });

  return {
    ready: checks.every((check) => check.ok),
    checks,
    classification: classificationOk ? classification : undefined,
  };
}
