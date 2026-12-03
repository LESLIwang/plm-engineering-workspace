/**
 * 分类来源适配器：把"技术分类末级 + 17 工程类型映射"变成 B1 可用的目录快照。
 *
 * 两条硬边界：
 *  1. **不猜映射**：不从节点名称、旧 13 类或 ERP 前缀推断 17 类型归属。
 *     没有明确配置的映射就报 `CLASSIFICATION_MAPPING_UNAVAILABLE`，不拿示例树冒充正式树。
 *  2. **不信任摘要**：快照 digest 由本层按实际节点内容重算；
 *     相同版本标签但目录内容变动（改名/移动/停用）必须换 digest。
 *
 * 两种模式：
 *  - `configured`：读取当前有效末级 + 运维显式配置的映射文件，再交给**独立批准核验**
 *    （`approval.ts`）。映射文件里的批准字段只是提交者声明，不能自己证明自己获批；
 *    生产默认没有批准记录 → 拒绝。HTTP 与待审批文件都不能注入/修改核验实现。
 *  - `fixture`：仅用于隔离测试/演示的示例树，恒 `approved=false`，
 *    页面必须标注"示例分类，尚未用于正式建料"。
 */
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Db } from '../../core/database';
import {
  MaterialClassifyConfigError,
  computeRulesDigest,
  loadCategorySnapshot,
  type CategorySnapshot,
  type LoadedRulePack,
} from '../../../shared/material-classify';
import { listCategoryTree, type CategoryNode as DbCategoryNode } from '../material-md/category';
import {
  noApprovalVerifier,
  type MappingApprovalBasis,
  type MappingApprovalVerifier,
} from './approval';

export type ClassificationMode = 'configured' | 'fixture';

export type ClassificationApproval = { by: string; at: string; source: string };

export type ClassificationLoadResult = {
  mode: ClassificationMode;
  snapshot: CategorySnapshot;
  approved: boolean;
  approval: ClassificationApproval | null;
  /** 面向申请人的说明，不含文件路径与内部节点名 */
  note: string | null;
};

export type ClassificationProvider = {
  mode: ClassificationMode;
  load(): ClassificationLoadResult;
};

export type ClassificationErrorCode =
  | 'MAPPING_NOT_CONFIGURED'
  | 'MAPPING_INVALID'
  | 'MAPPING_UNKNOWN_TYPE'
  | 'MAPPING_INVALID_NODE_ID'
  | 'MAPPING_DUPLICATE_NODE'
  | 'MAPPING_HAS_NO_VALID_NODES'
  | 'MAPPING_NOT_APPROVED'
  | 'FIXTURE_INVALID';

export class ClassificationError extends Error {
  readonly code: ClassificationErrorCode;

  constructor(code: ClassificationErrorCode, message: string) {
    super(message);
    this.name = 'ClassificationError';
    this.code = code;
  }
}

const MappingFileSchema = z.strictObject({
  /** 映射内容版本；同一版本但目录内容变化时，快照 digest 仍会变 */
  version: z.string().min(1),
  /** 以下三项是提交者声明，可选，不参与批准判断 */
  approvedBy: z.string().min(1).optional(),
  approvedAt: z.string().min(1).optional(),
  source: z.string().min(1).optional(),
  map: z.record(z.string().min(1), z.array(z.string().min(1)).min(1)),
});
export type MappingFile = z.infer<typeof MappingFileSchema>;

/** 共享快照校验失败时转成分类适配器错误，避免 HTTP 落到无定位的 500。 */
function loadSnapshotStrict(raw: unknown, code: 'FIXTURE_INVALID' | 'MAPPING_INVALID'): CategorySnapshot {
  try {
    return loadCategorySnapshot(raw);
  } catch (error) {
    if (error instanceof MaterialClassifyConfigError) {
      const detail = error.issues.map((issue) => `${issue.path} ${issue.message}`).join('；');
      throw new ClassificationError(code, `目录快照不合法：${detail}`);
    }
    throw error;
  }
}

/** 从根到当前节点的显示路径；不改变节点本身，只用于提示与快照。 */
function pathOf(node: DbCategoryNode, byId: Map<number, DbCategoryNode>): string {
  const names: string[] = [];
  const seen = new Set<number>();
  let current: DbCategoryNode | undefined = node;
  while (current) {
    if (seen.has(current.id)) break; // 旧数据若有环，截断而不是死循环
    seen.add(current.id);
    names.unshift(current.node_name);
    current = current.parent_id === null ? undefined : byId.get(current.parent_id);
  }
  return names.join(' / ');
}

export type ConfiguredProviderOptions = {
  db: Db;
  rulePack: LoadedRulePack;
  mappingPath: string;
  /**
   * 独立批准核验实现。**默认 `noApprovalVerifier`：没有批准记录即拒绝**。
   * 只能由服务端装配注入；HTTP 请求参数与映射文件都不能设置它。
   */
  approvalVerifier?: MappingApprovalVerifier;
};

/** 映射节点标识：只接受不带前导零的十进制正整数；`01`/`1.0` 不是别名。 */
const NODE_ID_PATTERN = /^[1-9]\d*$/;

function normalizeNodeId(raw: string): string {
  if (!NODE_ID_PATTERN.test(raw)) {
    throw new ClassificationError(
      'MAPPING_INVALID_NODE_ID',
      `分类映射的节点标识必须是不带前导零的十进制正整数：${raw}`,
    );
  }
  return raw;
}

 
export function createConfiguredProvider(options: ConfiguredProviderOptions): ClassificationProvider {
  return {
    mode: 'configured',
    load(): ClassificationLoadResult {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(options.mappingPath, 'utf8')) as unknown;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          throw new ClassificationError(
            'MAPPING_NOT_CONFIGURED',
            '当前没有获批准的工程类型→技术分类映射；预览暂不可用。正式分类映射需业务确认后再配置。',
          );
        }
        throw new ClassificationError('MAPPING_INVALID', '分类映射文件无法读取或不是有效 JSON');
      }

      const parsed = MappingFileSchema.safeParse(raw);
      if (!parsed.success) {
        throw new ClassificationError('MAPPING_INVALID', '分类映射结构不合法（缺少版本/映射表）');
      }
      const mapping = parsed.data;

      const knownTypes = new Set(options.rulePack.engineeringTypes.map((type) => type.id));
      for (const typeId of Object.keys(mapping.map)) {
        if (!knownTypes.has(typeId)) {
          throw new ClassificationError('MAPPING_UNKNOWN_TYPE', `分类映射引用了规则包中不存在的工程类型：${typeId}`);
        }
      }

      const nodes = listCategoryTree(options.db);
      const byId = new Map(nodes.map((node) => [Number(node.id), node]));
      const seenNodeIds = new Set<string>();
      const mapped: CategorySnapshot['nodes'] = [];
      let dropped = 0;

      for (const [typeId, nodeIds] of Object.entries(mapping.map)) {
        for (const rawNodeId of nodeIds) {
          const nodeId = normalizeNodeId(rawNodeId);
          if (seenNodeIds.has(nodeId)) {
            throw new ClassificationError(
              'MAPPING_DUPLICATE_NODE',
              `分类映射重复引用同一节点（${nodeId}）；一个末级只能归属一个工程类型`,
            );
          }
          seenNodeIds.add(nodeId);

          const id = Number(nodeId);
          const node = byId.get(id);
          // 已停用/已删除/非末级/占位「待分类」都不得偷偷放行
          if (!node || node.selectable !== true) {
            dropped += 1;
            continue;
          }
          mapped.push({
            nodeId: String(node.id),
            path: pathOf(node, byId),
            leaf: true,
            engineeringTypeIds: [typeId],
          });
        }
      }

      if (mapped.length === 0) {
        throw new ClassificationError(
          'MAPPING_HAS_NO_VALID_NODES',
          '分类映射没有指向任何有效末级（可能已停用、非末级或为占位节点）',
        );
      }

      mapped.sort((a, b) => a.nodeId.localeCompare(b.nodeId, 'en'));
      // 共用最终校验：重复 nodeId、结构不合法都在这里被拒（fixture 同一入口）
      const snapshot = loadSnapshotStrict({
        snapshotId: 'md_category_node',
        version: mapping.version,
        // 摘要覆盖"实际候选内容"：同版本标签下目录改名/移动/停用都会变
        digest: computeRulesDigest({ kind: 'configured', mappingVersion: mapping.version, nodes: mapped }),
        nodes: mapped,
        note: dropped > 0 ? `已忽略 ${dropped} 个不可用映射节点` : undefined,
      }, 'MAPPING_INVALID');

      /* 批准依据 = 映射内容 + 实际节点快照 + 规则版本。
       * 映射文件自己的 approvedBy/approvedAt/source 不参与判断：
       * 它们只是提交者声明，不能自己证明自己获批。 */
      const basis: MappingApprovalBasis = {
        mappingVersion: mapping.version,
        mappingDigest: computeRulesDigest({ version: mapping.version, map: mapping.map }),
        snapshotDigest: snapshot.digest,
        rulesetId: options.rulePack.rulesetId,
        rulesetVersion: options.rulePack.version,
        rulesetDigest: options.rulePack.digest,
      };
      const approval = (options.approvalVerifier ?? noApprovalVerifier).verify(basis);
      if (!approval) {
        throw new ClassificationError(
          'MAPPING_NOT_APPROVED',
          '当前分类映射没有独立的批准记录（或记录与内容/目录/规则版本不符）；预览暂不可用。',
        );
      }

      return {
        mode: 'configured',
        snapshot,
        approved: true,
        approval: { by: approval.approvedBy, at: approval.approvedAt, source: approval.source },
        note: dropped > 0
          ? `已批准分类映射；另有 ${dropped} 个映射节点当前不可用，未纳入候选`
          : '已批准分类映射',
      };
    },
  };
}

export type FixtureProviderOptions = {
  /** 示例树文件；默认 shared/material-classify/fixtures/categories.sample.json */
  fixturePath: string;
};

/**
 * 示例适配器：只用于隔离测试/演示。
 *
 * 三重限制：
 *  - 恒 `approved=false`，页面固定显示"示例分类"；
 *  - 只能由服务端启动配置显式选择，HTTP 请求不能切换；
 *  - `canSubmit` 仍恒 false，示例分类不能变成正式建料依据。
 */
export function createFixtureProvider(options: FixtureProviderOptions): ClassificationProvider {
  return {
    mode: 'fixture',
    load(): ClassificationLoadResult {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(options.fixturePath, 'utf8')) as unknown;
      } catch {
        throw new ClassificationError('FIXTURE_INVALID', '示例分类夹具无法读取');
      }
      const snapshot = loadSnapshotStrict(raw, 'FIXTURE_INVALID');
      // 夹具文件里的 digest 是占位值，不能沿用；按内容重算，避免"假摘要"被当成事实
      const digest = computeRulesDigest({
        kind: 'fixture',
        snapshotId: snapshot.snapshotId,
        version: snapshot.version,
        nodes: snapshot.nodes,
      });
      return {
        mode: 'fixture',
        snapshot: { ...snapshot, digest },
        approved: false,
        approval: null,
        note: '示例分类，尚未用于正式建料',
      };
    },
  };
}
