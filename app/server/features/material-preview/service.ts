/**
 * 物料建料预览的应用服务（只读编排）。
 *
 * 顺序固定，不能省略：
 *   开关 → 规则包 → 受控分类快照 → 客户端所见版本 → B1 解析 → 只读查重 → 目录权限 → 输入摘要
 *
 * 三条边界：
 *  - 不写业务表、不占号、不发号、不发布、不连 ERP；预览不是创建获准。
 *  - 规则与候选目录由服务端读取；请求里带 `rulePack`/`categoryCandidates`/`actor` 一律拒绝。
 *  - 每次请求重新检查权限与分类内容；不缓存跨用户授权结果。
 */
import { AppError } from '../../core/errors';
import type { Db } from '../../core/database';
import {
  ABC_TRACEABILITY_MEANING,
  MODULE_VERSION,
  computeRulesDigest,
  parseAmountText,
  resolveMaterialInput,
  type LoadedRulePack,
  type ResolveInput,
  type ResolveOutput,
} from '../../../shared/material-classify';
import { UOM_CODES, UOM_OPTIONS, resolveUomInput } from '../../../shared/uom';
import { assertManagedCreateAllowed, resolveManagedFolder } from '../ownership/managed-folder';
import {
  ClassificationError,
  type ClassificationLoadResult,
  type ClassificationProvider,
} from './classification';
import {
  PREVIEW_CONTRACT_VERSION,
  PreviewRequestSchema,
  type PreviewContext,
  type PreviewOptionsResponse,
  type PreviewPermissions,
  type PreviewRequest,
  type PreviewResponse,
} from './contract';
import { scanExactDuplicates } from './duplicate';

export type PreviewSubject = { userId: number; canCreate: boolean };

export type MaterialPreviewServiceDeps = {
  db: Db;
  rulePack: LoadedRulePack;
  classification: ClassificationProvider;
  enabled: boolean;
};

/** 409 单独携带当前上下文，便于前端提示"刷新核对"而不是静默按新版本显示。 */
export class PreviewContextChangedError extends Error {
  readonly code = 'PREVIEW_CONTEXT_CHANGED';
  readonly context: PreviewContext;

  constructor(context: PreviewContext) {
    super('规则或分类版本已变化，请刷新后重新核对');
    this.name = 'PreviewContextChangedError';
    this.context = context;
  }
}

function classificationHttpError(error: ClassificationError): AppError {
  const code = error.code === 'MAPPING_DUPLICATE_NODE' || error.code === 'MAPPING_HAS_NO_VALID_NODES'
    ? 'CLASSIFICATION_SNAPSHOT_INVALID'
    : 'CLASSIFICATION_MAPPING_UNAVAILABLE';
  return new AppError(503, '预览暂不可用', error.message, undefined, code);
}

function contextOf(rulePack: LoadedRulePack, loaded: ClassificationLoadResult): PreviewContext {
  return {
    ruleset: {
      id: rulePack.rulesetId,
      version: rulePack.version,
      digest: rulePack.digest,
      moduleVersion: MODULE_VERSION,
      contractVersion: rulePack.contractVersion,
    },
    classification: {
      mode: loaded.mode,
      approved: loaded.approved,
      approval: loaded.approval,
      snapshot: {
        id: loaded.snapshot.snapshotId,
        version: loaded.snapshot.version,
        digest: loaded.snapshot.digest,
      },
      note: loaded.note,
    },
  };
}

function assertExpectedContext(request: PreviewRequest, current: PreviewContext): void {
  const expected = request.expectedContext;
  if (!expected) return;
  const mismatch =
    expected.rulesetVersion !== current.ruleset.version
    || expected.rulesetDigest !== current.ruleset.digest
    || expected.categorySnapshotVersion !== current.classification.snapshot.version
    || expected.categorySnapshotDigest !== current.classification.snapshot.digest;
  if (mismatch) throw new PreviewContextChangedError(current);
}

/** 单位归一口径与 B1 一致：合法编码/别名 → 编码；其它保留原文用于区分输入。 */
function canonicalUnit(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const text = String(raw);
  const resolved = resolveUomInput(text);
  if (resolved.ok && typeof resolved.code === 'string' && UOM_CODES.includes(resolved.code)) {
    return resolved.code;
  }
  return text.trim();
}

/** 可选字段的安全读取：非字符串按 null 处理，交给 B1 的 schema 去拒绝。 */
function digestText(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null;
}

/**
 * 申请输入的规范业务表示。
 *
 * 口径：
 *  - 名称/规格/可选字段只去首尾空白；
 *  - 单位别名归一为编码（`件` 与 `pcs` 同摘要）；无法归一时保留去首尾后的原文；
 *  - 价格按金额文法规格化（`¥1,200` 与 `1200` 同摘要）；非法价格保留原文并标记；
 *  - 含五可选字段、人工 ABC 意图、改选类别、有效目录上下文；
 *  - **不含**请求号、时间戳、规则/分类摘要（它们单独回显）。
 */
export function computeInputDigest(payload: unknown, managedFolderId: number | null): string {
  const parsed = resolveInputForDigest(payload);
  if (!parsed) {
    return computeRulesDigest({ contractVersion: PREVIEW_CONTRACT_VERSION, invalidPayload: payload });
  }
  const input = parsed;
  const price = parseAmountText(input.priceText);
  const optional = (input.optional && typeof input.optional === 'object') ? input.optional : null;
  return computeRulesDigest({
    contractVersion: PREVIEW_CONTRACT_VERSION,
    name: input.name.trim(),
    spec: input.spec.trim(),
    engineeringTypeId: input.engineeringTypeId,
    categoryNodeId: input.categoryNodeId ?? null,
    unit: canonicalUnit(input.unit),
    supply: input.supply ?? null,
    financialCategoryOverride: input.financialCategoryOverride ?? null,
    manualAbc: input.manualAbc ?? null,
    abcClassId: input.abcClassId ?? null,
    price: price.ok ? price.text : { invalid: String(input.priceText ?? '').trim() },
    optional: {
      drawingNo: digestText(optional?.drawingNo),
      drawingVersion: digestText(optional?.drawingVersion),
      brand: digestText(optional?.brand),
      legacyCode: digestText(optional?.legacyCode),
      remark: digestText(optional?.remark),
    },
    managedFolderId,
  });
}

function resolveInputForDigest(payload: unknown): ResolveInput | null {
  // 这里只做"能否按业务字段读取"的判断；真正的拒绝由 B1 的 strict schema 统一给出
  try {
    const candidate = payload as ResolveInput;
    if (!candidate || typeof candidate !== 'object') return null;
    if (typeof candidate.name !== 'string' || typeof candidate.spec !== 'string') return null;
    if (typeof candidate.engineeringTypeId !== 'string') return null;
    return candidate;
  } catch {
    return null;
  }
}

function checkFolder(db: Db, userId: number, folderId: number | null): PreviewPermissions['folder'] {
  if (folderId === null) return { status: 'not_evaluated', reason: null };
  try {
    resolveManagedFolder(db, userId, folderId);
    assertManagedCreateAllowed(db, userId, folderId, 'material');
    return { status: 'allowed', reason: null };
  } catch (error) {
    if (error instanceof AppError) {
      // 目录名不在这里回显：拒绝原因只说明"不存在/无权/未绑定/缺能力"
      return { status: 'denied', reason: error.detail };
    }
    throw error;
  }
}

export type MaterialPreviewService = {
  options(subject: PreviewSubject): PreviewOptionsResponse;
  preview(rawRequest: unknown, subject: PreviewSubject): PreviewResponse;
};

export function createMaterialPreviewService(deps: MaterialPreviewServiceDeps): MaterialPreviewService {
  function requireEnabled(): void {
    if (!deps.enabled) {
      throw new AppError(
        404,
        '预览功能未启用',
        '该预览接口默认关闭；服务端启用后才能使用。页面隐藏不等于关闭，这里由服务端统一判定。',
        undefined,
        'FEATURE_DISABLED',
      );
    }
  }

  function requireCreate(subject: PreviewSubject): void {
    if (!subject.canCreate) {
      throw AppError.forbidden('该操作需要权限：material.create');
    }
  }

  function loadClassification(): ClassificationLoadResult {
    try {
      return deps.classification.load();
    } catch (error) {
      if (error instanceof ClassificationError) throw classificationHttpError(error);
      throw error;
    }
  }

  return {
    options(subject: PreviewSubject): PreviewOptionsResponse {
      requireEnabled();
      requireCreate(subject);
      const loaded = loadClassification();
      const pack = deps.rulePack;
      const context = contextOf(pack, loaded);
      const byCategory: PreviewOptionsResponse['supplyRules']['byCategory'] = {};
      for (const [category, rule] of Object.entries(pack.supplyRules.byCategory)) {
        byCategory[category] = { allowed: rule.allowed, convert: rule.convert ?? {} };
      }
      return {
        contractVersion: PREVIEW_CONTRACT_VERSION,
        previewOnly: true,
        canSubmit: false,
        engineeringTypes: pack.engineeringTypes.map((type) => ({
          id: type.id,
          code: type.code,
          digits: type.digits,
          name: type.name,
          defaultFinancialCategory: type.defaultCategory,
          allowedFinancialCategories: type.allowedCategories,
          maturityInitial: pack.categoryPolicy.maturityInitialByCategory[String(type.defaultCategory)] ?? null,
        })),
        units: UOM_OPTIONS.map((unit) => ({ code: unit.code, name: unit.name })),
        supplyOptions: pack.supplyRules.defaultAllowed,
        supplyRules: { defaultAllowed: pack.supplyRules.defaultAllowed, byCategory },
        abcOptions: (['A', 'B', 'C'] as const).map((value) => ({
          value,
          meaning: ABC_TRACEABILITY_MEANING[value],
        })),
        abcPolicy: {
          defaultByFinancialCategory: { ...pack.abcRules.defaultByCategory },
          defaultOtherwise: pack.abcRules.defaultOtherwise,
          priceReviewThreshold: pack.abcRules.priceThreshold,
          priceReviewMode: 'recommend_review',
        },
        categoryCandidates: loaded.snapshot.nodes.map((node) => ({
          nodeId: node.nodeId,
          path: node.path,
          engineeringTypeIds: node.engineeringTypeIds,
        })),
        context,
      };
    },

    preview(rawRequest: unknown, subject: PreviewSubject): PreviewResponse {
      requireEnabled();
      requireCreate(subject);

      const requestParsed = PreviewRequestSchema.safeParse(rawRequest);
      if (!requestParsed.success) {
        throw new AppError(
          400,
          '预览请求不合法',
          '请求包络不符合 material-preview/1.0；不接受客户端自报的规则、候选、身份或权限',
          requestParsed.error.issues.map((issue) => ({
            field: issue.path.map(String).join('.') || 'body',
            message: issue.message,
          })),
          'PREVIEW_REQUEST_INVALID',
        );
      }
      const request = requestParsed.data;

      const loaded = loadClassification();
      const context = contextOf(deps.rulePack, loaded);
      assertExpectedContext(request, context);

      const managedFolderId = request.managedFolderId ?? null;
      const resolved: ResolveOutput = resolveMaterialInput(request.payload, {
        rulePack: deps.rulePack,
        categorySnapshot: loaded.snapshot,
      });

      const input = request.payload as ResolveInput;
      const duplicate = scanExactDuplicates(
        deps.db,
        { userId: subject.userId },
        typeof input?.name === 'string' ? input.name : '',
        typeof input?.spec === 'string' ? input.spec : '',
      );

      const permissions: PreviewPermissions = {
        canCreate: true,
        canSubmit: false,
        folder: checkFolder(deps.db, subject.userId, managedFolderId),
      };

      return {
        contractVersion: PREVIEW_CONTRACT_VERSION,
        previewOnly: true,
        canSubmit: false,
        resolved,
        context,
        duplicate,
        permissions,
        inputDigest: computeInputDigest(request.payload, managedFolderId),
      };
    },
  };
}
