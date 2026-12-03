 

export type AclObjectType = 'document' | 'material' | 'bom';

export const OBJECT_SCOPE_PERMISSIONS: Readonly<Record<AclObjectType, readonly string[]>> = {
  document: ['object.read', 'content.edit'],
  material: ['object.read', 'content.edit', 'object.lifecycle'],
  bom: ['object.read', 'content.edit', 'object.lifecycle'],
};

/** 单次对象授权允许提交的权限码上限（用于请求体长度校验，不表达"必须给满"） */
export const OBJECT_SCOPE_MAX = Math.max(
  ...Object.values(OBJECT_SCOPE_PERMISSIONS).map((list) => list.length),
);

export function objectScopePermissions(type: AclObjectType): readonly string[] {
  return OBJECT_SCOPE_PERMISSIONS[type];
}

export function isObjectScopePermission(type: AclObjectType, code: string): boolean {
  return OBJECT_SCOPE_PERMISSIONS[type].includes(code);
}

/** 本次提交里**超出该对象类型作用域**的权限码（保序、去重） */
export function outOfScopePermissions(type: AclObjectType, codes: readonly string[]): string[] {
  const allowed = new Set(OBJECT_SCOPE_PERMISSIONS[type]);
  return [...new Set(codes.filter((code) => !allowed.has(code)))];
}

const TYPE_LABEL: Record<AclObjectType, string> = {
  document: '文档',
  material: '物料',
  bom: 'BOM',
};

/** 给人看的说明：`物料对象只能授 读取对象、编辑对象内容、执行生命周期操作` */
export function describeObjectScope(type: AclObjectType): string {
  return `${TYPE_LABEL[type]}对象只能授 ${OBJECT_SCOPE_PERMISSIONS[type].join('、')}`;
}
