import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpDown, Download, FolderPlus, MoveRight, Trash2, Upload, X } from 'lucide-react';
import type { ControlledDocument } from '../../../shared/types';
import { Badge, Button, SearchInput, Select } from '../../components/ui';
import { WorkspaceState } from '../../components/workspaces';
import { formatBytes, formatDate } from '../../api';
import { FolderTree } from './FolderTree';
import {
  buildFolderTree,
  defaultExpandedFolderIds,
  documentFolderPath,
  filterHomeDocuments,
  getFolderBreadcrumb,
  getFolderPath,
  sortHomeDocuments,
} from './homeUtils';
import { type HomeDocument, type HomeFolderNode, type HomeSort, type LibraryFolder } from './homeTypes';
import '../../workspaces.css';

 
export type HomeExplorerProps = {
  folders: LibraryFolder[];
  documents: HomeDocument[];
  /** 当前目录；null 表示资料库根 */
  selectedFolderId: number | null;
  onSelectFolder: (id: number | null) => void;
  expandedFolderIds?: ReadonlySet<number>;
  onToggleFolder?: (id: number) => void;
  query: string;
  onQueryChange: (value: string) => void;
  sort: HomeSort;
  onSortChange: (sort: HomeSort) => void;
  documentType?: '' | ControlledDocument['documentType'];
  onDocumentTypeChange?: (value: '' | ControlledDocument['documentType']) => void;
  status?: '' | ControlledDocument['status'];
  onStatusChange?: (value: '' | ControlledDocument['status']) => void;
  selectedDocumentId?: number | null;
  onSelectDocument?: (document: HomeDocument | null) => void;
  onUpload?: () => void;
  onCreateFolder?: (parentId: number | null) => void;
  onRenameFolder?: (node: HomeFolderNode) => void;
  onDeleteFolder?: (node: HomeFolderNode) => void;
  onDownloadDocument?: (document: HomeDocument) => void;
  onMoveDocument?: (document: HomeDocument) => void;
  onPublishDocument?: (document: HomeDocument) => void;
  onObsoleteDocument?: (document: HomeDocument) => void;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  pendingDocumentId?: number | null;
  pendingFolderId?: number | null;
  /** 是否展示右侧文档详情，默认展示 */
  showDetail?: boolean;
  onCloseDetail?: () => void;
  className?: string;
};

const DOCUMENT_TYPES: ControlledDocument['documentType'][] = ['图纸', '规格书', '工艺文件', '评审记录', '其他'];
const DOCUMENT_STATUSES: ControlledDocument['status'][] = ['草稿', '已发布', '已作废'];
const SORT_LABELS: Record<HomeSort['key'], string> = { name: '名称', documentNo: '编号', type: '类型', createdAt: '日期' };

export function HomeExplorer({
  folders, documents, selectedFolderId, onSelectFolder,
  expandedFolderIds, onToggleFolder,
  query, onQueryChange, sort, onSortChange,
  documentType = '', onDocumentTypeChange, status = '', onStatusChange,
  selectedDocumentId = null, onSelectDocument,
  onUpload, onCreateFolder, onRenameFolder, onDeleteFolder,
  onDownloadDocument, onMoveDocument, onPublishDocument, onObsoleteDocument,
  loading = false, error = null, onRetry,
  pendingDocumentId = null, pendingFolderId = null,
  showDetail = true, onCloseDetail, className = '',
}: HomeExplorerProps) {
  const tree = useMemo(() => buildFolderTree(folders, documents), [folders, documents]);
  const controlled = expandedFolderIds !== undefined;
  const [internalExpanded, setInternalExpanded] = useState<Set<number>>(new Set());
  const initialized = useRef(false);

  useEffect(() => {
    if (initialized.current || tree.total === 0) return;
    initialized.current = true;
    if (!controlled) setInternalExpanded(defaultExpandedFolderIds(tree));
  }, [tree, controlled]);

  const expanded = controlled ? expandedFolderIds : internalExpanded;
  const crumbs = getFolderBreadcrumb(folders, selectedFolderId);
  const currentFolderName = crumbs[crumbs.length - 1]?.name ?? '文件资料';
  const searchActive = query.trim().length > 0;
  const visibleDocuments = useMemo(
    () => sortHomeDocuments(filterHomeDocuments(documents, { folderId: selectedFolderId, query, documentType, status }), sort),
    [documents, selectedFolderId, query, documentType, status, sort],
  );
  const selectedCandidate = showDetail ? documents.find(document => document.id === selectedDocumentId) ?? null : null;
  // 当前列表已不包含该文档时（例如搜索收窄了结果），不保留过期的详情上下文
  const selectedDocument = selectedCandidate && visibleDocuments.some(document => document.id === selectedCandidate.id)
    ? selectedCandidate
    : null;

  function toggleFolder(id: number) {
    if (controlled) { onToggleFolder?.(id); return; }
    setInternalExpanded(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
    onToggleFolder?.(id);
  }

  function changeSort(key: HomeSort['key']) {
    onSortChange({ key, direction: sort.key === key && sort.direction === 'asc' ? 'desc' : 'asc' });
  }

  return <div className={`wb-home ${selectedDocument ? '' : 'wb-home-no-detail'} ${className}`}>
    <aside className="wb-home-tree" aria-label="资料库目录">
      <div className="wb-pane-head">
        <h2>资料库目录</h2>
        {onCreateFolder && <Button size="sm" variant="ghost" onClick={() => onCreateFolder(selectedFolderId)}><FolderPlus size={13} />新建</Button>}
      </div>
      <FolderTree
        tree={tree}
        selectedId={selectedFolderId}
        expandedIds={expanded}
        onSelect={onSelectFolder}
        onToggle={toggleFolder}
        onCreate={onCreateFolder}
        onRename={onRenameFolder}
        onDelete={onDeleteFolder}
        pendingId={pendingFolderId}
      />
    </aside>

    <section className="wb-home-main">
      <nav className="wb-home-crumbs" aria-label="当前位置">
        {crumbs.map((crumb, index) => <span key={`${crumb.id ?? 'root'}-${index}`}>
          {index > 0 && <span aria-hidden> / </span>}
          <button
            type="button"
            aria-current={index === crumbs.length - 1 ? 'page' : undefined}
            onClick={() => onSelectFolder(crumb.id)}
          >{crumb.name}</button>
        </span>)}
        {searchActive && <span className="wb-home-count">· 正在检索全部资料</span>}
      </nav>

      <div className="wb-home-toolbar">
        <SearchInput value={query} onChange={onQueryChange} placeholder="搜索名称、文档编号、功能物料或文件名" />
        {onDocumentTypeChange && <Select className="filter-select" value={documentType} onChange={event => onDocumentTypeChange(event.target.value as '' | ControlledDocument['documentType'])} aria-label="文档类型">
          <option value="">全部类型</option>
          {DOCUMENT_TYPES.map(type => <option key={type} value={type}>{type}</option>)}
        </Select>}
        {onStatusChange && <Select className="filter-select" value={status} onChange={event => onStatusChange(event.target.value as '' | ControlledDocument['status'])} aria-label="文档状态">
          <option value="">全部状态</option>
          {DOCUMENT_STATUSES.map(item => <option key={item} value={item}>{item}</option>)}
        </Select>}
        <Select className="filter-select" value={sort.key} onChange={event => onSortChange({ key: event.target.value as HomeSort['key'], direction: sort.direction })} aria-label="排序字段">
          {(Object.keys(SORT_LABELS) as HomeSort['key'][]).map(key => <option key={key} value={key}>按{SORT_LABELS[key]}排序</option>)}
        </Select>
        <div className="toolbar-spacer" style={{ flex: 1 }} />
        <span className="wb-home-count">{searchActive ? `全库 ${visibleDocuments.length} 个文件` : `${currentFolderName} · ${visibleDocuments.length} 个文件`}</span>
        {onUpload && <Button size="sm" onClick={onUpload}><Upload size={14} />上传到当前文件夹</Button>}
      </div>

      {error
        ? <WorkspaceState kind="error" title="资料库读取失败" description={error} onRetry={onRetry} />
        : loading
          ? <WorkspaceState kind="loading" title="正在读取资料库" />
          : visibleDocuments.length === 0
            ? <WorkspaceState
              kind="empty"
              title={searchActive ? '没有匹配的资料' : '这个文件夹还没有文件'}
              description={searchActive
                ? '搜索会覆盖全部资料；可以换一个关键字，或清空搜索回到当前目录。'
                : '可以直接上传文件到当前文件夹，也可以先建立子目录再分类。'}
              action={onUpload ? <Button size="sm" variant="secondary" onClick={onUpload}><Upload size={13} />上传文件</Button> : undefined}
            />
            : <div className="wb-home-table-wrap">
              <table className="wb-home-table">
                <thead><tr>
                  <th><button type="button" onClick={() => changeSort('name')}>名称<ArrowUpDown size={11} /></button></th>
                  <th><button type="button" onClick={() => changeSort('documentNo')}>编号 / 版本<ArrowUpDown size={11} /></button></th>
                  <th><button type="button" onClick={() => changeSort('type')}>类型<ArrowUpDown size={11} /></button></th>
                  <th>关联物料</th>
                  <th>大小</th>
                  <th><button type="button" onClick={() => changeSort('createdAt')}>负责人 / 日期<ArrowUpDown size={11} /></button></th>
                  <th>状态</th>
                  {searchActive && <th>所在目录</th>}
                  <th className="text-right">操作</th>
                </tr></thead>
                <tbody>{visibleDocuments.map(document => {
                  const pending = pendingDocumentId === document.id;
                  return <tr
                    key={document.id}
                    className="wb-home-doc"
                    aria-selected={document.id === selectedDocumentId}
                    onClick={() => onSelectDocument?.(document)}
                  >
                    <td>
                      <div className="wb-home-file">
                        <strong title={document.name}>{document.name}</strong>
                        <span title={document.fileName}>{document.fileName}</span>
                      </div>
                    </td>
                    <td className="mono">{document.documentNo}<span className="cell-sub">{document.version}</span></td>
                    <td>{document.documentType}</td>
                    <td>{document.fmNo || '—'}</td>
                    <td className="nowrap">{formatBytes(document.fileSize)}</td>
                    <td>{document.owner}<span className="cell-sub">{formatDate(document.createdAt)}</span></td>
                    <td><Badge>{document.status}</Badge></td>
                    {searchActive && <td className="muted">{documentFolderPath(folders, document)}</td>}
                    <td>
                      <div className="wb-home-row-actions" onClick={event => event.stopPropagation()}>
                        {onDownloadDocument && <Button size="sm" variant="ghost" disabled={pending} aria-label={`下载 ${document.name}`} onClick={() => onDownloadDocument(document)}><Download size={13} /></Button>}
                        {onMoveDocument && <Button size="sm" variant="ghost" disabled={pending} aria-label={`移动 ${document.name}`} onClick={() => onMoveDocument(document)}><MoveRight size={13} /></Button>}
                        {onPublishDocument && document.status === '草稿' && <Button size="sm" variant="ghost" disabled={pending} onClick={() => onPublishDocument(document)}>发布</Button>}
                        {onObsoleteDocument && document.status === '已发布' && <Button size="sm" variant="ghost" disabled={pending} onClick={() => onObsoleteDocument(document)}>作废</Button>}
                      </div>
                    </td>
                  </tr>;
                })}</tbody>
              </table>
            </div>}
    </section>

    {selectedDocument && <aside className="wb-home-detail" aria-label="文档详情">
      <div className="wb-pane-head">
        <h2>文档详情</h2>
        {onCloseDetail && <button type="button" className="wb-inspector-close" onClick={onCloseDetail} aria-label="关闭文档详情"><X size={13} />关闭</button>}
      </div>
      <div className="wb-home-detail-body">
        <div className="wb-inspector-title">{selectedDocument.name}</div>
        <div className="wb-inspector-subtitle">{selectedDocument.fileName}</div>
        <div className="wb-inspector-badges">
          <Badge>{selectedDocument.status}</Badge>
          <Badge tone="gray">{selectedDocument.documentType}</Badge>
          <Badge tone="gray">{selectedDocument.version}</Badge>
        </div>
        <dl className="wb-detail-list">
          <dt>文档编号</dt><dd className="mono">{selectedDocument.documentNo}</dd>
          <dt>关联物料</dt><dd>{selectedDocument.fmNo || '未关联'}</dd>
          <dt>文件大小</dt><dd>{formatBytes(selectedDocument.fileSize)}</dd>
          <dt>负责人</dt><dd>{selectedDocument.owner}</dd>
          <dt>创建时间</dt><dd>{formatDate(selectedDocument.createdAt)}</dd>
          <dt>所在目录</dt><dd>{getFolderPath(folders, selectedDocument.folderId ?? null)}</dd>
        </dl>
        <div className="wb-inspector-actions">
          {onDownloadDocument && <Button size="sm" variant="secondary" disabled={pendingDocumentId === selectedDocument.id} onClick={() => onDownloadDocument(selectedDocument)}><Download size={13} />下载</Button>}
          {onMoveDocument && <Button size="sm" variant="secondary" disabled={pendingDocumentId === selectedDocument.id} onClick={() => onMoveDocument(selectedDocument)}><MoveRight size={13} />移动</Button>}
          {onPublishDocument && selectedDocument.status === '草稿' && <Button size="sm" disabled={pendingDocumentId === selectedDocument.id} onClick={() => onPublishDocument(selectedDocument)}>发布</Button>}
          {onObsoleteDocument && selectedDocument.status === '已发布' && <Button size="sm" variant="secondary" disabled={pendingDocumentId === selectedDocument.id} onClick={() => onObsoleteDocument(selectedDocument)}><Trash2 size={13} />作废</Button>}
        </div>
        <p className="wb-compare-limits" style={{ marginTop: 14 }}>
          目录只影响归档位置。移动不会改变文档版本、发布状态、关联物料和文件内容。
        </p>
      </div>
    </aside>}
  </div>;
}
