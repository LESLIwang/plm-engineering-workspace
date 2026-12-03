/**
 * 工作区（Home / 公共资料库）前端类型。
 *
 * 命名与后端 `/api/ws/*` 契约一一对应，不做二次改名——省得排查问题时
 * 在"界面字段 → 接口字段"之间来回翻译。
 *
 * 三个身份必须分开，混用就会出权限或显示错：
 * - `folder_id`：目录身份；
 * - `ref_id`：**位置**身份（同一份文件放在两个目录里，就有两个 ref_id）；
 * - `object_id` + `object_type`：**对象**身份（同一个文件在所有位置共用）。
 */

export type WorkspaceScope = 'home' | 'library';

export type ObjectType = 'document' | 'material' | 'bom';

export const OBJECT_TYPE_LABELS: Record<ObjectType, string> = {
  document: '文档',
  material: '物料',
  bom: '清单',
};

/**
 * 能力码 → 人话。
 *
 * 只用于**显示**：真正的判定永远在服务端。界面上不出现 ACL、权限码原样这类术语，
 * 普通业务用户看的是"能不能做这件事"。
 */
export const CAPABILITY_LABELS: Record<string, string> = {
  'folder.view': '可查看',
  'folder.create': '可新增',
  'folder.edit': '可改名 / 移动',
  'folder.delete': '可删除 / 移除',
  'folder.grant': '可分配权限',
  'object.read': '可读取',
  'content.edit': '可编辑内容',
  'version.create': '可上传下一版',
  // 发布 / 作废：只看有没有编辑权，不看文件当前状态（已发布也能被作废）
  'object.lifecycle': '可发布 / 作废',
};

 
export type FolderNode = {
  folder_id: number;
  name: string;
  scope: string;
  display_parent_id: number | null;
  has_children: boolean;
  capabilities: string[];
  /** 有效归属项目（服务端派生）；Home 与未绑定目录为 null */
  project_id: number | null;
  /** 系统目录稳定标识（仅本人）：Home 根 / 新建物料收件目录；其它为 null（老响应可缺省） */
  system_key?: 'home_root' | 'home_inbox' | null;
};

export type FolderPage = {
  scope: WorkspaceScope;
  parent_id: number | null;
  items: FolderNode[];
  total: number;
  offset: number;
  limit: number;
  acl_version: number;
};

/**
 *
 * 只在该引用**已通过可读判定**后返回，不构成额外权限。
 */
export type MaterialMeta = {
  /** 当前版本 id：右栏「打开物料文件夹」按它定向打开，不靠页面再猜一次 */
  revision_id?: number | null;
  /** 当前版本号；草稿没有正式 A 号时为 null */
  version: string | null;
  /** draft / frozen / published / abandoned，界面按中文标注 */
  status: string;
  maturity: string | null;
};

/** 文档的展示元数据；清单暂不提供，列表按缺省渲染 */
export type DocumentMeta = {
  version: string;
  can_download_original?: boolean;
  original_class?: string;
  document_type?: string;
  file_name: string;
  file_size: number;
  mime_type: string;
  owner: string;
  created_at: string;
  family_id?: number;
  revision_no?: number;
  metadata_revision?: number;
};

export type RefItem = {
  ref_id: number;
  object_type: ObjectType;
  object_id: number;
  name: string;
  code: string | null;
  status: string | null;
  capabilities: string[];
  /** 仅物料：stable_v1 = 新模型对象（Home 里点开走新详情，不进旧状态机） */
  identity?: 'stable_v1' | 'legacy';
  meta?: DocumentMeta;
   
  material?: MaterialMeta;
   
  navigation_only?: true;
  navigation?: {
    kind: 'current-draft';
    material_id: number;
    revision_id: number;
    revision_label: string | null;
    home_folder_id: number;
    why: 'maintainer-home-ref';
    read_scope: 'draft-structure';
  };
};

export type RefPage = {
  folder_id: number;
  object_type: ObjectType | null;
  items: RefItem[];
  total: number;
  offset: number;
  limit: number;
  acl_version: number;
};

 
export type Selection =
  | { kind: 'root' }
  | { kind: 'folder'; folderId: number }
  | { kind: 'ref'; refId: number; objectType: ObjectType; objectId: number };

export const ROOT_SELECTION: Selection = { kind: 'root' };

/** 目录树（懒加载）索引：根列表 + 已加载的子目录页 + 全部已加载节点 */
export type TreeIndex = {
  roots: FolderNode[];
  rootsTotal: number;
  children: Record<number, FolderNode[]>;
  childTotals: Record<number, number>;
  nodes: Record<number, FolderNode>;
};

export type TreeRow = {
  /** 虚拟根为 null */
  folderId: number | null;
  name: string;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  /** 子目录是否已请求过（懒加载时区分"没有子目录"与"还没加载"） */
  loaded: boolean;
  capabilities: string[];
};

export const SCOPE_TEXT: Record<WorkspaceScope, { title: string; rootLabel: string; description: string }> = {
  home: {
    title: 'Home',
    rootLabel: '我的空间',
    description: '只有你本人能看到这里的目录与文件；别的账号（含管理员）不会出现在这里。',
  },
  library: {
    title: '公共资料库',
    rootLabel: '公共资料库',
    description: '按项目组织的公共资料。能看到的范围由项目归属与授权决定，不是"所有人全开"。',
  },
};
