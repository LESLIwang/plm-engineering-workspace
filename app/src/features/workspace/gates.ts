import type { Clipboard } from './clipboard';
import type { WorkspaceScope } from './types';

 

export type Gate = { allowed: boolean; reason?: string };

export const ALLOWED: Gate = { allowed: true };

export function copyGate(input: { folderCount: number; refCount: number; hasUnreadableRef: boolean; hasInvisibleFolder: boolean }): Gate {
  if (!input.folderCount && !input.refCount) return { allowed: false, reason: '先选中要复制的目录或文件' };
  if (input.hasUnreadableRef || input.hasInvisibleFolder) return { allowed: false, reason: '没有读取所选目录或文件的权限，请刷新后重试' };
  return ALLOWED;
}

/** 剪切：文件要求当前目录可移除；目录要求非顶层且可改名/移动 */
export function cutGate(input: {
  folderCount: number;
  refCount: number;
  /** 当前打开的目录是否允许移除内容（folder.delete） */
  canRemoveHere: boolean;
  /** 选中的目录里是否有不能剪切的（系统目录 / 没有 folder.edit） */
  hasUnmovableFolder: boolean;
   
  unmovableReason?: string | null;
}): Gate {
  if (!input.folderCount && !input.refCount) return { allowed: false, reason: '先选中要剪切的目录或文件' };
  if (input.refCount > 0 && !input.canRemoveHere) return { allowed: false, reason: '没有从该目录移除内容的权限' };
  if (input.hasUnmovableFolder) {
    return {
      allowed: false,
      reason: input.unmovableReason ?? '选中的目录里有系统目录或没有移动权限的目录，不能剪切',
    };
  }
  return ALLOWED;
}

/**
 * 粘贴：一次批量端点。
 *
 * 跨区口径（与后端实际能力对齐，见 F1-FIX-HANDOFF 第三节）：
 * - **整目录**跨 Home↔资料库剪切 → 服务端 409（会改变归属），界面禁用并说明；
 * - **单条引用**跨区剪切 → 服务端允许（位置换目录，对象归属不变），界面不拦。
 * 之前一律禁是误限：把"整目录"的限制套到了单引用上。
 */
export function pasteGate(input: {
  clipboard: Clipboard | null;
  targetFolderId: number | null;
  targetCaps: readonly string[];
  scope: WorkspaceScope;
}): Gate {
  const clip = input.clipboard;
  if (!clip || !clip.items.length) return { allowed: false, reason: '剪贴板为空' };
  if (input.targetFolderId === null) return { allowed: false, reason: '请先选择一个具体目录作为粘贴目标' };
  if (!input.targetCaps.includes('folder.create')) return { allowed: false, reason: '没有在该目录新增内容的权限' };
  const hasFolder = clip.items.some((item) => item.kind === 'folder');
  if (clip.mode === 'cut' && hasFolder && clip.sourceScope !== input.scope) {
    return { allowed: false, reason: '整目录跨区剪切会改变归属，不支持；跨区请用复制，或只剪切文件' };
  }
  return ALLOWED;
}

/** 普通内容编辑：受状态白名单约束，只有 `content.edit` 才算 */
export function canEditContent(capabilities: readonly string[]): boolean {
  return capabilities.includes('content.edit');
}

/** 发布：草稿 + 生命周期权限 */
export function canPublish(status: string | null, capabilities: readonly string[]): boolean {
  return status === '草稿' && capabilities.includes('object.lifecycle');
}

/** 作废：已发布 + 生命周期权限（这正是之前被判成"没权限"的那条） */
export function canObsolete(status: string | null, capabilities: readonly string[]): boolean {
  return status === '已发布' && capabilities.includes('object.lifecycle');
}

/** 下载：能读即可 */
export function canDownload(capabilities: readonly string[]): boolean {
  return capabilities.includes('object.read');
}

/**
 * 已有普通文档追加下一版：只认来源位置能力，不读取目标目录的新增权。
 * 服务端会把该能力解析为“来源引用属于稳定管理位置 + 对象可读 + 内容可编辑
 * + 当前项目仍有效 + 生命周期允许”；目录新增权只继续约束新建同级内容。
 */
export function documentVersionGate(input: {
  capabilities: readonly string[];
  sourceFolderId: number | null;
}): Gate {
  if (input.sourceFolderId === null) return { allowed: false, reason: '来源位置未知，请刷新后重试' };
  if (!input.capabilities.includes('object.read')) return { allowed: false, reason: '没有读取该文件的权限' };
  if (!input.capabilities.includes('version.create')) {
    return { allowed: false, reason: '需要对该文件的有效内容编辑权；只能在来源文件所在位置追加版本' };
  }
  return ALLOWED;
}

 

/**
 * 物料动作的判定输入。三个来源缺一不可：
 *
 * 1. **对象能力**（`object.read` / `content.edit` / `object.lifecycle`）——来自目录或对象授权，
 *    决定"这个人对这个对象能不能改内容 / 能不能推进生命周期"；
 * 2. **全局动作权限**（`material.edit` / `material.create` / `erp.confirm` / `material.publish`）——
 *    来自角色，服务端每条路由都会再判一次，界面不判就会出现"点了才知道没权限"；
 * 3. **业务状态**——草稿才能改、待发号才能回填、已发号才能发布。
 *
 * 三者是与关系。少了对象能力会越权（别人目录里的料也能改），
 * 少了全局权限会白点（服务端 403），少了状态会看到不合时宜的按钮。
 */
export type MaterialActionInput = {
  status: string | null;
  capabilities: readonly string[];
  /** 全局权限：这一项由调用方用 `useCan()` 判，闸门不自己读权限表 */
  globalAllowed: boolean;
};

const MATERIAL_ACTION_TEXT = {
  read: '没有读取该物料的权限',
  editCap: '对这个对象没有「修改内容」权限（需要在目录或对象上授予）',
  lifecycleCap: '对这个对象没有「生命周期」权限（提交/回填/发布都需要它）',
  editGlobal: '账号没有「编辑物料」全局权限（material.edit）',
  submitGlobal: '账号没有「新建/提交物料」全局权限（material.create）',
  confirmGlobal: '账号没有「ERP 编码确认」全局权限（erp.confirm）',
  publishGlobal: '账号没有「发布物料」全局权限（material.publish）',
} as const;

function baseGate(input: MaterialActionInput, global: { allowed: boolean; reason: string }, capability: 'content.edit' | 'object.lifecycle'): Gate {
  if (!input.capabilities.includes('object.read')) return { allowed: false, reason: MATERIAL_ACTION_TEXT.read };
  if (!input.capabilities.includes(capability)) {
    return { allowed: false, reason: capability === 'content.edit' ? MATERIAL_ACTION_TEXT.editCap : MATERIAL_ACTION_TEXT.lifecycleCap };
  }
  if (!global.allowed) return { allowed: false, reason: global.reason };
  return ALLOWED;
}

/** 草稿编辑：可读 + content.edit + material.edit + 状态草稿 */
export function materialEditGate(input: MaterialActionInput): Gate {
  if (input.status !== 'draft') {
    return { allowed: false, reason: input.status ? '只有草稿态物料可以编辑' : '状态未知，无法编辑' };
  }
  return baseGate(input, { allowed: input.globalAllowed, reason: MATERIAL_ACTION_TEXT.editGlobal }, 'content.edit');
}

/**
 * 提交（草稿 → 待发号）：可读 + object.lifecycle + material.create + 草稿
 *
 * 提交的是**单个物料**，只把状态推到 `pending_code` 等 ERP 发号；
 * 它不会创建申请单、也不会导出基础表。双表流程走申请单页，那是另一条路。
 */
export function materialSubmitGate(input: MaterialActionInput): Gate {
  if (input.status !== 'draft') {
    return { allowed: false, reason: input.status === 'pending_code' ? '已经提交过，正在等 ERP 发号' : '只有草稿态物料可以提交' };
  }
  return baseGate(input, { allowed: input.globalAllowed, reason: MATERIAL_ACTION_TEXT.submitGlobal }, 'object.lifecycle');
}

/** 回填 ERP 编码：可读 + object.lifecycle + erp.confirm + 待发号 */
export function materialReceiveCodeGate(input: MaterialActionInput): Gate {
  if (input.status !== 'pending_code') {
    return { allowed: false, reason: input.status === 'draft' ? '先提交，进入「待发号」后才能回填编码' : '只有待发号状态可以回填编码' };
  }
  return baseGate(input, { allowed: input.globalAllowed, reason: MATERIAL_ACTION_TEXT.confirmGlobal }, 'object.lifecycle');
}

/** 发布：可读 + object.lifecycle + material.publish + 已发号且未发布过 */
export function materialPublishGate(input: MaterialActionInput & { currentVersion: string | null }): Gate {
  if (input.status !== 'active') {
    return { allowed: false, reason: input.status === 'pending_code' ? '还没回填 ERP 编码，不能发布' : '只有已发号状态可以发布' };
  }
  if (input.currentVersion) return { allowed: false, reason: `已发布（版本 ${input.currentVersion}），编辑入口已关闭` };
  return baseGate(input, { allowed: input.globalAllowed, reason: MATERIAL_ACTION_TEXT.publishGlobal }, 'object.lifecycle');
}
