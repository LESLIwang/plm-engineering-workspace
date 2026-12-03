import { type FormEvent, useEffect, useRef, useState } from 'react';
import { FileUp, FolderPlus, UploadCloud } from 'lucide-react';
import type { ControlledDocument, LibraryFolder, Material, MaterialOption } from '../../shared/types';
import { api, download, formatBytes } from '../api';
import { useApi } from '../hooks';
import { Button, ConfirmDialog, Field, Input, Modal, PageHeader, Select } from '../components/ui';
import { useAction } from './common';
import { HomeExplorer } from './home/HomeExplorer';
import { isSameOrDescendant } from './home/homeUtils';
import type { HomeFolderNode, HomeSort } from './home/homeTypes';

const initial = { documentNo: '', name: '', documentType: '图纸' as ControlledDocument['documentType'], version: 'V1.0', materialId: '', status: '草稿' as ControlledDocument['status'], owner: '' };

export default function DocumentsPage({ route = '/documents', scope = 'library' }: { route?: string; scope?: 'home' | 'library' }) {
  const scopeQuery = scope === 'home' ? '?scope=home' : '';
  const documents = useApi<ControlledDocument[]>(`/documents${scopeQuery}`);
  const folders = useApi<LibraryFolder[]>(`/document-folders${scopeQuery}`);
  const materials = useApi<MaterialOption[]>('/materials/options');
  const [selectedFolderId, setSelectedFolderId] = useState<number | null>(null);
  const [selectedDocumentId, setSelectedDocumentId] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [type, setType] = useState<'' | ControlledDocument['documentType']>('');
  const [status, setStatus] = useState<'' | ControlledDocument['status']>('');
  const [sort, setSort] = useState<HomeSort>({ key: 'name', direction: 'asc' });
  const [uploadOpen, setUploadOpen] = useState(false);
  const [form, setForm] = useState(initial);
  const [file, setFile] = useState<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [folderEditing, setFolderEditing] = useState<HomeFolderNode | 'new' | null>(null);
  const [folderForm, setFolderForm] = useState({ name: '', parentId: '' });
  const [deleteFolder, setDeleteFolder] = useState<HomeFolderNode | null>(null);
  const [movingDocument, setMovingDocument] = useState<ControlledDocument | null>(null);
  const [moveFolderId, setMoveFolderId] = useState('');
  const [voidRow, setVoidRow] = useState<ControlledDocument | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { pending, run } = useAction();
  const requestedDocumentId = Number(new URLSearchParams(route.split('?')[1]).get('document'));

  useEffect(() => {
    if (!requestedDocumentId || !documents.data) return;
    const document = documents.data.find(item => item.id === requestedDocumentId);
    if (document) { setSelectedDocumentId(document.id); setSelectedFolderId(document.folderId ?? null); }
  }, [requestedDocumentId, documents.data]);

  async function refresh() { await Promise.all([documents.reload(), folders.reload()]); }
  function openFolderDialog(node: HomeFolderNode | 'new', parentId: number | null = null) {
    setErrors({}); setFolderEditing(node);
    setFolderForm(node === 'new' ? { name: '', parentId: parentId === null ? '' : String(parentId) } : { name: node.name, parentId: node.parentId === null ? '' : String(node.parentId) });
  }
  async function saveFolder(event: FormEvent) {
    event.preventDefault();
    if (!folderForm.name.trim()) { setErrors({ folderName: '请输入文件夹名称' }); return; }
    const payload = { scope, name: folderForm.name.trim(), parentId: folderForm.parentId ? Number(folderForm.parentId) : null };
    const ok = await run(() => folderEditing === 'new' ? api.post('/document-folders', payload) : api.patch(`/document-folders/${(folderEditing as HomeFolderNode).id}`, payload), folderEditing === 'new' ? '文件夹已创建' : '文件夹已更新', refresh);
    if (ok) setFolderEditing(null);
  }
  async function upload(event: FormEvent) {
    event.preventDefault(); const next: Record<string, string> = {};
    if (!form.name.trim()) next.name = '请输入文件名称';
    if (!form.version.trim()) next.version = '请输入版本号';
    if (!form.owner.trim()) next.owner = '请输入负责人';
    if (!file) next.file = '请选择要上传的文件';
    setErrors(next); if (Object.keys(next).length || !file) return;
    const body = new FormData();
    Object.entries(form).forEach(([key, value]) => body.append(key, value));
    if (selectedFolderId !== null) body.append('folderId', String(selectedFolderId));
    body.append('file', file);
    body.append('scope', scope);
    const ok = await run(() => api.upload<ControlledDocument>('/documents', body), '文件已上传到当前文件夹', refresh);
    if (ok) { setUploadOpen(false); setForm(initial); setFile(null); }
  }

  return <>
    <PageHeader eyebrow={scope === 'home' ? '个人工作区' : '公用资料库'} title={scope === 'home' ? 'Home' : '资料库'} description={scope === 'home' ? '你自己的桌面：只有你本人能看到和编辑这里的目录与文件。' : '公用盘：所有账号都能查看和编辑，按产品线组织目录。'} actions={<><Button variant="secondary" onClick={() => openFolderDialog('new', selectedFolderId)}><FolderPlus size={15} />新建文件夹</Button><Button onClick={() => { setErrors({}); setUploadOpen(true); }}><FileUp size={16} />上传到当前文件夹</Button></>} />
    <HomeExplorer
      folders={folders.data ?? []} documents={documents.data ?? []}
      selectedFolderId={selectedFolderId} onSelectFolder={id => { setSelectedFolderId(id); setSelectedDocumentId(null); }}
      query={query} onQueryChange={setQuery} sort={sort} onSortChange={setSort}
      documentType={type} onDocumentTypeChange={setType} status={status} onStatusChange={setStatus}
      selectedDocumentId={selectedDocumentId} onSelectDocument={document => setSelectedDocumentId(document?.id ?? null)}
      onUpload={() => { setErrors({}); setUploadOpen(true); }} onCreateFolder={parentId => openFolderDialog('new', parentId)}
      onRenameFolder={node => openFolderDialog(node)} onDeleteFolder={setDeleteFolder}
      onDownloadDocument={document => void run(() => download(`/documents/${document.id}/download`, document.fileName), '文件已下载')}
      onMoveDocument={document => { setMovingDocument(document); setMoveFolderId(document.folderId ? String(document.folderId) : ''); }}
      onPublishDocument={document => void run(() => api.post(`/documents/${document.id}/transition`, { action: 'publish' }), '文档版本已发布', refresh)}
      onObsoleteDocument={setVoidRow} loading={documents.loading || folders.loading} error={documents.error?.message || folders.error?.message || null}
      onRetry={() => void refresh()} pendingDocumentId={pending ? selectedDocumentId : null} pendingFolderId={pending ? selectedFolderId : null}
      onCloseDetail={() => setSelectedDocumentId(null)}
    />

    <Modal open={uploadOpen} onClose={() => setUploadOpen(false)} title="上传受控文件" description="上传到当前目录；同编号可登记多个版本，但编号与版本的组合必须唯一。" footer={<><Button variant="secondary" onClick={() => setUploadOpen(false)}>取消</Button><Button loading={pending} onClick={() => document.getElementById('document-submit')?.click()}><FileUp size={15} />上传并登记</Button></>}><form className="form-grid" onSubmit={upload}>
      <div className="span-2"><div className="file-drop"><UploadCloud size={24} /><strong>{file ? file.name : '选择要归档的文件实体'}</strong><span>{file ? `${formatBytes(file.size)} · ${file.type || '未知类型'}` : '单个文件上传，大小限制由本地服务配置'}</span><input ref={fileInput} type="file" onChange={event => setFile(event.target.files?.[0] ?? null)} />{errors.file && <span className="field-error">{errors.file}</span>}</div></div>
      <Field label="文档编号" hint="留空由系统自动发号"><Input value={form.documentNo} onChange={event => setForm({ ...form, documentNo: event.target.value })} placeholder="DOC-0001" /></Field>
      <Field label="文件名称" required error={errors.name}><Input value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} /></Field>
      <Field label="文件类型" required><Select value={form.documentType} onChange={event => setForm({ ...form, documentType: event.target.value as ControlledDocument['documentType'] })}>{['图纸', '规格书', '工艺文件', '评审记录', '其他'].map(item => <option key={item}>{item}</option>)}</Select></Field>
      <Field label="版本号" required error={errors.version}><Input value={form.version} onChange={event => setForm({ ...form, version: event.target.value })} /></Field>
      <Field label="关联功能物料"><Select value={form.materialId} onChange={event => setForm({ ...form, materialId: event.target.value })}><option value="">不关联</option>{materials.data?.map(item => <option key={item.id} value={item.id}>{item.materialNo} · {item.name}</option>)}</Select></Field>
      <Field label="负责人" required error={errors.owner}><Input value={form.owner} onChange={event => setForm({ ...form, owner: event.target.value })} /></Field>
      <Field label="版本状态" required><Select value={form.status} onChange={event => setForm({ ...form, status: event.target.value as ControlledDocument['status'] })}><option>草稿</option><option>已发布</option></Select></Field><button id="document-submit" type="submit" hidden />
    </form></Modal>

    <Modal open={folderEditing !== null} onClose={() => setFolderEditing(null)} title={folderEditing === 'new' ? '新建文件夹' : '重命名或移动文件夹'} description="同级名称不可重复；移动到自身或后代目录会被服务端拒绝。" footer={<><Button variant="secondary" onClick={() => setFolderEditing(null)}>取消</Button><Button loading={pending} onClick={() => document.getElementById('folder-submit')?.click()}>保存文件夹</Button></>}><form className="form-grid" onSubmit={saveFolder}>
      <Field label="文件夹名称" required error={errors.folderName}><Input value={folderForm.name} onChange={event => setFolderForm({ ...folderForm, name: event.target.value })} /></Field>
      <Field label="父目录"><Select value={folderForm.parentId} onChange={event => setFolderForm({ ...folderForm, parentId: event.target.value })}><option value="">文件资料（根目录）</option>{(folders.data ?? []).map(folder => <option key={folder.id} value={folder.id} disabled={folderEditing !== 'new' && folderEditing !== null && isSameOrDescendant(folders.data ?? [], folderEditing.id, folder.id)}>{folder.name}</option>)}</Select></Field>
      <button id="folder-submit" type="submit" hidden />
    </form></Modal>

    <Modal open={movingDocument !== null} onClose={() => setMovingDocument(null)} title="移动文件" description={`只改变 ${movingDocument?.name ?? ''} 的归档目录，不改变版本、状态或文件内容。`} footer={<><Button variant="secondary" onClick={() => setMovingDocument(null)}>取消</Button><Button loading={pending} onClick={() => { if (!movingDocument) return; void run(() => api.patch(`/documents/${movingDocument.id}/location`, { folderId: moveFolderId ? Number(moveFolderId) : null }), '文件已移动', refresh).then(ok => { if (ok) setMovingDocument(null); }); }}>确认移动</Button></>}>
      <Field label="目标文件夹"><Select value={moveFolderId} onChange={event => setMoveFolderId(event.target.value)}><option value="">文件资料（根目录）</option>{folders.data?.map(folder => <option key={folder.id} value={folder.id}>{folder.name}</option>)}</Select></Field>
    </Modal>
    <ConfirmDialog open={deleteFolder !== null} onClose={() => setDeleteFolder(null)} title="删除空文件夹" description={`确认删除 ${deleteFolder?.name ?? ''}？只有没有子目录且没有文件的空目录才能删除。`} confirmText="删除文件夹" danger loading={pending} onConfirm={() => { if (!deleteFolder) return; void run(() => api.delete(`/document-folders/${deleteFolder.id}`), '空文件夹已删除', refresh).then(ok => { if (ok) { if (selectedFolderId === deleteFolder.id) setSelectedFolderId(deleteFolder.parentId); setDeleteFolder(null); } }); }} />
    <ConfirmDialog open={voidRow !== null} onClose={() => setVoidRow(null)} title="作废文档版本" description={`确认作废 ${voidRow?.documentNo ?? ''} ${voidRow?.version ?? ''}？文件与历史记录仍会保留。`} confirmText="确认作废" danger loading={pending} onConfirm={() => { if (!voidRow) return; void run(() => api.post(`/documents/${voidRow.id}/transition`, { action: 'obsolete' }), '文档版本已作废', refresh).then(ok => { if (ok) setVoidRow(null); }); }} />
  </>;
}
