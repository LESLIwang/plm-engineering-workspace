/**
 * 工作区"新建物料 / 添加已有物料"两个按钮的可用性与原因（纯函数，便于单测）。
 *
 * 两者**要求不同**：
 * - 新建物料：目录 create + read + content.edit，且账号要有全局 `material.create`
 *   （没有 content.edit 就编辑不了自己刚建的草稿，所以不允许建）；
 * - 添加已有引用：只要目录 create + read——它不产生新对象，也不需要编辑内容。
 *
 * 首页/未绑定目录不建料：这类"为什么点不了"必须在按钮上直接说清，而不是点了才报错。
 */
export type MaterialEntryInput = {
  scope: 'home' | 'library';
  folderId: number | null;
  projectId: number | null;
  capabilities: string[];
  canCreateMaterial: boolean;
};

export type MaterialEntryState = { canCreate: boolean; canAddRef: boolean; reason: string };

export function materialEntryReason(input: MaterialEntryInput): MaterialEntryState {
  if (input.scope === 'home') {
    return { canCreate: false, canAddRef: false, reason: 'Home 个人空间不建料：请进入项目绑定的资料库目录' };
  }
  if (input.folderId === null) {
    return { canCreate: false, canAddRef: false, reason: '请先选择一个具体目录' };
  }
  if (input.projectId === null) {
    return { canCreate: false, canAddRef: false, reason: '该目录未绑定项目，无法确定物料归属' };
  }

  const missingBase: string[] = [];
  if (!input.capabilities.includes('folder.create')) missingBase.push('新增内容');
  if (!input.capabilities.includes('object.read')) missingBase.push('读取对象');
  if (missingBase.length) {
    return { canCreate: false, canAddRef: false, reason: `该目录缺少权限：${missingBase.join('、')}` };
  }

  if (!input.canCreateMaterial) {
    return { canCreate: false, canAddRef: true, reason: '没有建料权限（material.create）；添加已有物料不受影响' };
  }
  if (!input.capabilities.includes('content.edit')) {
    return { canCreate: false, canAddRef: true, reason: '该目录缺少「编辑对象内容」权限：建了草稿也改不了' };
  }
  return { canCreate: true, canAddRef: true, reason: '' };
}
