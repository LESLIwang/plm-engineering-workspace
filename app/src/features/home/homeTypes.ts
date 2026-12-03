import type { ControlledDocument } from '../../../shared/types';

 

/** 虚拟根目录的展示 id；数据库中不存在这一行 */
export const HOME_ROOT_ID = 0;
export const HOME_ROOT_NAME = '文件资料';

export type LibraryFolder = {
  id: number;
  parentId: number | null;
  name: string;
  createdAt?: string;
  /** 直属文档数；由服务端提供时优先使用，缺省则由文档列表统计 */
  directDocumentCount?: number;
};

export type HomeFolderNode = {
  /** 虚拟根为 HOME_ROOT_ID */
  id: number;
  parentId: number | null;
  name: string;
  /** 展示层级；根为 0 */
  depth: number;
  children: HomeFolderNode[];
  directDocumentCount: number;
  /** 含所有子目录的累计文档数 */
  totalDocumentCount: number;
  isRoot: boolean;
};

export type HomeDocument = ControlledDocument & { folderId?: number | null };

export type HomeSortKey = 'name' | 'documentNo' | 'type' | 'createdAt';
export type HomeSortDirection = 'asc' | 'desc';
export type HomeSort = { key: HomeSortKey; direction: HomeSortDirection };

export type HomeDocumentFilter = {
  /** 当前目录；null 表示 Home 根 */
  folderId: number | null;
  /** 搜索关键字；非空时检索全部资料，不再限制在当前目录 */
  query: string;
  documentType?: '' | ControlledDocument['documentType'];
  status?: '' | ControlledDocument['status'];
};

export type HomeFolderCrumb = { id: number | null; name: string };

export type HomeTreeDiagnosticCode = 'duplicate-id' | 'missing-parent' | 'cycle';

export type HomeTreeDiagnostic = {
  code: HomeTreeDiagnosticCode;
  message: string;
  folderIds: number[];
};

export type HomeFolderTree = {
  root: HomeFolderNode;
  index: Map<number, HomeFolderNode>;
  diagnostics: HomeTreeDiagnostic[];
   
  total: number;
};

export type FlatFolderRow = { node: HomeFolderNode; depth: number };
