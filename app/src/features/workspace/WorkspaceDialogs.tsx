import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { FileUp, Info, UploadCloud } from 'lucide-react';
import { formatBytes } from '../../api';
import { Button, Field, Input, Modal, Select } from '../../components/ui';
import type { BatchResult, RefRemovalPreview } from './api';
import type { BatchRejectionNotice } from './batch-rejection';
import type { ClipboardItem } from './clipboard';

/**
 * 工作区写操作的全部对话框。
 *
 * 统一遵守三条：
 * - **失败不关窗**：把服务端文案原样显示在窗内，用户改输入即可重试；
 * - **不乐观改数**：窗内不预测结果，等接口返回后由页面刷新；
 * - **说明边界**：删除只说"移除这个位置"，目录删除不写"递归"。
 */

const DOCUMENT_TYPES = ['图纸', '规格书', '工艺文件', '评审记录', '其他'] as const;

/** 仅作输入建议；服务端仍按“同编号＋版本唯一”做最终判定。 */
export function suggestNextVersion(current: string): string {
  const value = current.trim();
  // 普通文档按 V1 → V2 → V3 递增。旧实现的通用“数字 + 10”会把 V2 建议成
   
  const documentRevision = /^([Vv])(\d+)$/.exec(value);
  if (documentRevision) {
    const numeric = documentRevision[2];
    const next = (BigInt(numeric) + 1n).toString().padStart(numeric.length, '0');
    return `${documentRevision[1]}${next}`;
  }
  const revision = /^([A-Za-z]*)(\d+)$/.exec(value);
  if (revision) {
    const numeric = revision[2];
    const next = (BigInt(numeric) + 10n).toString().padStart(numeric.length, '0');
    return `${revision[1]}${next}`;
  }
  const semantic = /^([Vv]?)(\d+)\.(\d+)$/.exec(value);
  if (semantic) return `${semantic[1]}${semantic[2]}.${Number(semantic[3]) + 1}`;
  return value ? `${value}-NEXT` : '';
}

export function NewFolderDialog({ open, parentName, pending, error, onClose, onSubmit, restoreFocus }: {
  open: boolean;
  parentName: string;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (name: string) => void;
  restoreFocus?: HTMLElement | null | (() => HTMLElement | null);
}) {
  const [name, setName] = useState('');
  const [touched, setTouched] = useState(false);
  useEffect(() => { if (open) { setName(''); setTouched(false); } }, [open]);
  const invalid = touched && !name.trim();

  return <Modal
    open={open}
    onClose={onClose}
    restoreFocus={restoreFocus}
    title="新建目录"
    description={`建在「${parentName}」下。同一目录下不能重名；名称里不能带斜杠。`}
    footer={<>
      <Button variant="secondary" onClick={onClose}>取消</Button>
      <Button loading={pending} onClick={() => { setTouched(true); if (name.trim()) onSubmit(name.trim()); }}>建立目录</Button>
    </>}
  >
    <form className="form-grid" onSubmit={(event: FormEvent) => { event.preventDefault(); setTouched(true); if (name.trim()) onSubmit(name.trim()); }}>
      <div className="span-2">
        <Field label="目录名称" required error={invalid ? '请输入目录名称' : undefined}>
          <Input value={name} autoFocus onChange={(event) => setName(event.target.value)} placeholder="例如：2026 样机图纸" />
        </Field>
      </div>
      {error && <div className="span-2 notice danger"><Info size={14} /><span>{error}</span></div>}
    </form>
  </Modal>;
}

export function RenameDialog({ open, currentName, pending, error, onClose, onSubmit }: {
  open: boolean;
  currentName: string;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (name: string) => void;
}) {
  const [name, setName] = useState(currentName);
  useEffect(() => { if (open) setName(currentName); }, [open, currentName]);
  return <Modal
    open={open}
    onClose={onClose}
    title="重命名目录"
    description="只改目录名称，不改变里面的文件、版本或权限。"
    footer={<>
      <Button variant="secondary" onClick={onClose}>取消</Button>
      <Button loading={pending} disabled={!name.trim()} onClick={() => onSubmit(name.trim())}>保存名称</Button>
    </>}
  >
    <Field label="目录名称" required>
      <Input value={name} autoFocus onChange={(event) => setName(event.target.value)} />
    </Field>
    {error && <div className="notice danger" style={{ marginTop: 12 }}><Info size={14} /><span>{error}</span></div>}
  </Modal>;
}

export function DocumentMetadataDialog({ open, document, pending, error, onClose, onSubmit }: {
  open: boolean;
  document: { name: string; documentType: string; documentNo: string; version: string; status: string; metadataRevision: number; classifyLegacy?: boolean } | null;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (value: { name: string; documentType: string; originalClass?: string }) => void;
}) {
  const [originalClass, setOriginalClass] = useState('');
  const [name, setName] = useState('');
  const [documentType, setDocumentType] = useState<string>('图纸');
  useEffect(() => {
    if (!open || !document) return;
    setName(document.name);
    setDocumentType(document.documentType);
    setOriginalClass('');
  }, [open, document?.documentNo, document?.version]);

  return <Modal
    open={open}
    onClose={onClose}
    title="编辑文件属性"
    description="维护显示名和文件类型。历史文件的资料用途可由获授权的研发工程师或 NPI 认定。"
    footer={<>
      <Button variant="secondary" onClick={onClose}>取消</Button>
      <Button loading={pending} disabled={!name.trim()} onClick={() => onSubmit({ name: name.trim(), documentType, originalClass:originalClass || undefined })}>保存属性</Button>
    </>}
  >
    <div className="form-grid">
      <div className="span-2"><Field label="显示名" required>
        <Input value={name} autoFocus onChange={(event) => setName(event.target.value)} />
      </Field></div>
      <Field label="文件类型" required>
        <Select value={documentType} onChange={(event) => setDocumentType(event.target.value)}>
          {DOCUMENT_TYPES.map((type) => <option key={type}>{type}</option>)}
        </Select>
      </Field>
      {document?.classifyLegacy && <Field label="认定历史资料用途">
        <Select value={originalClass} onChange={event=>setOriginalClass(event.target.value)}>
          <option value="">待确认（保持原件受限）</option><option value="rd">研发资料</option><option value="ordinary">普通文件</option>
        </Select>
      </Field>}
      <Field label="属性修订" hint="并发保存时据此拒绝旧页面覆盖新值">
        <div className="readonly-value" aria-readonly="true">{document?.metadataRevision ?? '—'}</div>
      </Field>
      <Field label="文档编号"><div className="readonly-value" aria-readonly="true">{document?.documentNo ?? '—'}</div></Field>
      <Field label="版本 / 状态"><div className="readonly-value" aria-readonly="true">{document?.version ?? '—'} · {document?.status ?? '—'}</div></Field>
    </div>
    {error && <div className="notice danger" style={{ marginTop: 12 }}><Info size={14} /><span>{error}</span></div>}
  </Modal>;
}

export type UploadItemInput = {
  /** 稳定键：文件名+字节数+最后修改时间，重试只针对失败项 */
  key: string;
  file: File;
  name: string;
  documentType: string;
  originalClass: string;
  version: string;
  documentNo: string;
};

export type UploadItemResult = { key: string; name: string; ok: boolean; error?: string };

export function UploadDialog({ open, folderName, isHomeRoot, ownerName, pending, error, results, onClose, onSubmit, versionOf }: {
  open: boolean;
  folderName: string;
  isHomeRoot: boolean;
  /** 当前登录者的显示名（无显示名回退账号名）：只读展示，不可填写或修改 */
  ownerName: string;
  pending: boolean;
  error: string | null;
  /** 逐文件结果：一项失败不影响其它项，也不能被"全部成功"掩盖 */
  results: UploadItemResult[] | null;
  onClose: () => void;
  onSubmit: (items: UploadItemInput[]) => void;
  versionOf?: { name: string; documentType: string; documentNo: string; version: string };
}) {
  const empty = versionOf
    ? { originalClass: '', documentType: versionOf.documentType, version: suggestNextVersion(versionOf.version), documentNo: versionOf.documentNo }
    : { originalClass: '', documentType: '图纸', version: 'V1.0', documentNo: '' };
  const [form, setForm] = useState(empty);
  const [picked, setPicked] = useState<Array<{ key: string; file: File; name: string }>>([]);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) { setForm(empty); setPicked([]); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, versionOf?.documentNo, versionOf?.version, versionOf?.documentType]);

  const pendingKeys = new Set((results ?? []).filter((item) => item.ok).map((item) => item.key));
  const failed = (results ?? []).filter((item) => !item.ok);
  const editable = picked.filter((item) => !pendingKeys.has(item.key));
  const blocked = (!versionOf && !form.originalClass) || editable.length === 0 || editable.some((item) => !item.name.trim()) || !form.version.trim();

  function addFiles(list: FileList | null) {
    if (!list || list.length === 0) return;
    // 默认名称沿用每个文件自己的原名；不在这里统一改名
    const next = Array.from(list).map((file) => ({
      key: `${file.name}:${file.size}:${file.lastModified}`, file, name: file.name,
    }));
    setPicked((current) => {
      const seen = new Set(current.map((item) => item.key));
      const merged = [...current, ...next.filter((item) => !seen.has(item.key))];
      return versionOf ? merged.slice(-1) : merged;
    });
    if (inputRef.current) inputRef.current.value = '';
  }

  function submit() {
    if (blocked) return;
    onSubmit(editable.map((item) => ({
      key: item.key, file: item.file, name: item.name.trim(),
      originalClass: form.originalClass, documentType: form.documentType, version: form.version.trim(), documentNo: form.documentNo.trim(),
    })));
  }

  return <Modal
    open={open}
    onClose={onClose}
    title={versionOf ? '上传下一版本' : '上传文件'}
    description={versionOf
      ? `为「${versionOf.documentNo} · ${versionOf.name}」新增一个版本。新文件登记为草稿，旧版本与原有位置引用保持不动。`
      : isHomeRoot
        ? '上传到你的个人空间；没有选择具体目录时会落到默认收件目录。可一次选择多个文件。'
        : `上传到「${folderName}」。同一编号与版本的组合不能重复；可一次选择多个文件。`}
    footer={<>
      <Button variant="secondary" onClick={onClose}>关闭</Button>
      {failed.length > 0 && <Button variant="secondary" disabled={pending} onClick={() => {
        const retry = editable.filter((item) => failed.some((entry) => entry.key === item.key));
        if (retry.length) onSubmit(retry.map((item) => ({
          key: item.key, file: item.file, name: item.name.trim(),
          originalClass: form.originalClass, documentType: form.documentType, version: form.version.trim(), documentNo: form.documentNo.trim(),
        })));
      }}>重试失败的 {failed.length} 个</Button>}
      <Button loading={pending} disabled={blocked} onClick={submit}>{versionOf ? '确认上传下一版' : `上传并登记（${editable.length}）`}</Button>
    </>}
  >
    <div className="file-drop">
      <UploadCloud size={22} />
      <strong>{picked.length ? `已选择 ${picked.length} 个文件` : versionOf ? '选择下一版本文件（仅一个）' : '选择要归档的文件（可多选）'}</strong>
      <span>{picked.length ? '文件显示名可修改，登记后仍可继续维护' : versionOf ? '旧版本文件不覆盖；上传确认后才写库与附件' : '文件数量不设额外限制，单个大小上限由本地服务配置'}</span>
      <input ref={inputRef} type="file" multiple={!versionOf} onChange={(event) => addFiles(event.target.files)} />
    </div>

    {picked.length > 0 && <div className="upload-list">
      {picked.map((item) => {
        const result = (results ?? []).find((entry) => entry.key === item.key);
        return <div key={item.key} className={`upload-row ${result && !result.ok ? 'upload-row--failed' : ''}`}>
          <div className="upload-row-main">
            <Input value={item.name} aria-label={`文件名 ${item.name}`} disabled={Boolean(result?.ok) || pending}
              onChange={(event) => setPicked((current) => current.map((entry) => entry.key === item.key ? { ...entry, name: event.target.value } : entry))} />
            <span className="upload-row-meta">{item.file.name} · {formatBytes(item.file.size)}</span>
          </div>
          <div className="upload-row-state">
            {result ? (result.ok
              ? <span className="badge badge-green">已上传</span>
              : <span className="field-error">{result.error ?? '上传失败'}</span>)
              : <span className="muted">{pending ? '上传中…' : '待上传'}</span>}
          </div>
          {!result?.ok && !pending && <button type="button" className="link-button" onClick={() => setPicked((current) => current.filter((entry) => entry.key !== item.key))}>移除</button>}
        </div>;
      })}
    </div>}

    <div className="form-grid" style={{ marginTop: 16 }}>
      {!versionOf && <Field label="资料用途" required>
        <Select value={form.originalClass} onChange={event => setForm({...form, originalClass:event.target.value})}>
          <option value="">请选择资料用途</option><option value="ordinary">普通文件</option><option value="rd">研发资料（仅工程师、NPI 可下载原件）</option>
        </Select>
      </Field>}
      <Field label="文件类型" required>
        <Select value={form.documentType} onChange={(event) => setForm({ ...form, documentType: event.target.value })}>
          {DOCUMENT_TYPES.map((type) => <option key={type}>{type}</option>)}
        </Select>
      </Field>
      <Field label="版本号" required error={!form.version.trim() ? '请输入版本号' : undefined}>
        <Input value={form.version} onChange={(event) => setForm({ ...form, version: event.target.value })} />
      </Field>
      <Field label="负责人" hint="由登录账号自动确定，不可修改；只表示归档责任人，不改变访问权限">
        <div className="readonly-value" aria-readonly="true" data-testid="upload-owner">负责人：{ownerName}（本人）</div>
      </Field>
      <Field label="文档编号" hint="留空由系统按序列发号（多文件共用一个编号前缀）">
        <Input value={form.documentNo} readOnly={Boolean(versionOf)}
          onChange={(event) => setForm({ ...form, documentNo: event.target.value })} placeholder="DOC-0001" />
      </Field>
    </div>
    <div className="notice" style={{ marginTop: 12 }}><FileUp size={14} /><span>{versionOf
      ? '版本、文件摘要与来源位置会写入历史；编号与负责人由原文件和当前登录账号确定。'
      : '上传后文件均为草稿状态；一项失败不会影响其它文件，重试只针对失败项。'}</span></div>
    {error && <div className="notice danger" style={{ marginTop: 10 }}><Info size={14} /><span>{error}</span></div>}
  </Modal>;
}

/** 同名冲突：让用户显式改名后重提；不自动加序号、不覆盖 */
export function NameConflictDialog({ open, folders, pending, error, onClose, onSubmit }: {
  open: boolean;
  folders: Array<{ folderId: number; name: string }>;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (nameMap: Record<string, string>) => void;
}) {
  const [names, setNames] = useState<Record<string, string>>({});
  const [edited, setEdited] = useState(false);
  useEffect(() => {
    if (!open) return;
    setNames(Object.fromEntries(folders.map((folder) => [String(folder.folderId), folder.name])));
    setEdited(false);
  }, [open, folders]);

  const duplicated = useMemo(() => {
    const values = Object.values(names).map((value) => value.trim().toLowerCase()).filter(Boolean);
    return new Set(values).size !== values.length;
  }, [names]);

  return <Modal
    open={open}
    onClose={onClose}
    title="目标目录下已有同名目录"
    description="不会自动覆盖或合并。请给要粘贴的目录起一个新名字，再提交一次。"
    footer={<>
      <Button variant="secondary" onClick={onClose}>取消</Button>
      <Button
        loading={pending}
        disabled={duplicated || Object.values(names).some((value) => !value.trim())}
        onClick={() => onSubmit(Object.fromEntries(Object.entries(names).map(([key, value]) => [key, value.trim()])))}
      >改名并粘贴</Button>
    </>}
  >
    <div className="form-grid">
      {folders.map((folder) => <div className="span-2" key={folder.folderId}>
        <Field label={`原名称：${folder.name}`} required>
          <Input
            value={names[String(folder.folderId)] ?? ''}
            onChange={(event) => {
              setEdited(true);
              setNames({ ...names, [String(folder.folderId)]: event.target.value });
            }}
          />
        </Field>
      </div>)}
    </div>
    {duplicated && <div className="notice warning" style={{ marginTop: 12 }}><Info size={14} /><span>新名称彼此重复，请改成不同的名字。</span></div>}
    {/* 用户一改名字，上一次的冲突提示就不再成立，不能一直挂在那里 */}
    {error && !edited && <div className="notice danger" style={{ marginTop: 10 }}><Info size={14} /><span>{error}</span></div>}
  </Modal>;
}

const STATUS_TEXT: Record<string, string> = {
  created: '新增副本',
  moved: '移动到目标',
  skipped_duplicate: '目标已有同一对象，跳过（源保留）',
  deduped: '随父目录/重复项一同处理',
};

/** 粘贴回执：只报"这次操作做了什么"，不当成当前目录内容清单 */
export function PasteReceiptDialog({ open, result, names = {}, onClose }: {
  open: boolean;
  result: BatchResult | null;
  /** 剪贴板里的对象名（folder:<id> / ref:<id> → 名称），把"位置 #12"换成用户认得出的名字 */
  names?: Record<string, string>;
  onClose: () => void;
}) {
  if (!result) return null;
  const rows = result.items;
  const moved = Number(result.moved_folders) + Number(result.moved_refs);
  const created = Number(result.created_folders) + Number(result.created_refs);
  const skipped = rows.filter((row) => row.status === 'skipped_duplicate').length;
  const deduped = rows.filter((row) => row.status === 'deduped').length;
  const known = new Set(['created', 'moved', 'skipped_duplicate', 'deduped']);
  const failed = rows.filter((row) => !known.has(row.status)).length;
  const label = (row: BatchResult['items'][number]) => names[row.kind === 'folder' ? `folder:${row.source_id}` : `ref:${row.source_id}`]
    ?? (row.kind === 'folder' ? `目录 #${row.source_id}` : `位置 #${row.source_id}`);
  const title = result.replayed ? '这次粘贴此前已完成'
    : moved > 0 ? '粘贴完成：已移动'
      : created > 0 ? '粘贴完成：已新增副本'
        : '粘贴未移动任何项';
  return <Modal
    open={open}
    onClose={onClose}
    title={title}
    description="下面是这一次操作的记录。列表已按最新权限重新读取，实际内容以列表为准。"
    footer={<Button onClick={onClose}>知道了</Button>}
  >
    <div className="import-summary">
      {moved > 0 && <span className="ok">移动 <b>{moved}</b></span>}
      {created > 0 && <span className="ok">新增 <b>{created}</b></span>}
      {skipped > 0 && <span>目标已有同一对象、跳过 <b>{skipped}</b></span>}
      {deduped > 0 && <span>随父目录/重复项合并 <b>{deduped}</b></span>}
      {failed > 0 && <span className="danger">失败 <b>{failed}</b></span>}
    </div>
    {moved === 0 && created === 0 && !result.replayed && <div className="notice warning" style={{ marginTop: 10 }}>
      <Info size={14} />
      <span>{skipped > 0
        ? '这次没有发生移动：目标目录里已经有同一对象，按规则保留源位置。要换位置请选另一个目录。'
        : '这次没有发生移动：没有可移动的项，源保持不变。'}</span>
    </div>}
    {result.replayed && <div className="notice" style={{ marginTop: 10 }}><Info size={14} /><span>这是同一次操作的重复回执，没有产生新的写入。</span></div>}
    <div className="table-scroll" style={{ marginTop: 12, maxHeight: 320, overflow: 'auto' }}>
      <table className="data-table compact">
        <thead><tr><th>对象</th><th>结果</th></tr></thead>
        <tbody>
          {rows.map((row, index) => <tr key={`${row.kind}-${row.source_id}-${index}`}>
            <td>{label(row)}</td>
            <td>{STATUS_TEXT[row.status] ?? row.status}{row.reason ? <span className="cell-sub">{row.reason}</span> : null}</td>
          </tr>)}
        </tbody>
      </table>
    </div>
  </Modal>;
}

/**
 * 整批被拒说明只复述操作者当时可见的选择，不补一行“受限对象”或任何数量。
 */
export function BatchRejectionDialog({ open, notice, onClose, restoreFocus }: {
  open: boolean;
  notice: BatchRejectionNotice | null;
  onClose: () => void;
  restoreFocus?: HTMLElement | null | (() => HTMLElement | null);
}) {
  if (!notice) return null;
  return <Modal
    open={open}
    onClose={onClose}
    restoreFocus={restoreFocus}
    title={notice.title}
    description={notice.outcome}
    footer={<Button onClick={onClose}>知道了</Button>}
  >
    <div className="notice danger"><Info size={14} /><span>{notice.reason}</span></div>
    <div style={{ marginTop: 12 }}>
      <div className="muted">本次选择</div>
      <div className="import-summary" style={{ marginTop: 6 }}>
        {notice.selectedNames.map((name, index) => <span key={`${name}-${index}`}>{name}</span>)}
      </div>
    </div>
    <div className="notice warning" style={{ marginTop: 12 }}><Info size={14} /><span>{notice.suggestion}</span></div>
  </Modal>;
}


 
export function RemoveRefDialog({ open, preview, loading, pending, error, onClose, onConfirm }: {
  open: boolean;
  preview: RefRemovalPreview | null;
  loading: boolean;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (confirm?: 'recycle' | 'keep-file') => void;
}) {
   
  const isDocument = preview?.policy === 'document-body';
  const isLast = Boolean(preview?.is_last) && isDocument;
  const blocked = (preview?.blockers.length ?? 0) > 0;
  const needsBodyPermission = isLast && preview?.body !== null;
  const noPermission = needsBodyPermission && preview?.body !== null && !preview.body.allowed;
  const retained = preview?.body?.retained_reasons ?? [];
  const canConfirm = Boolean(preview) && !blocked && !noPermission;
  const confirmMode: 'recycle' | 'keep-file' | undefined = !isLast
    ? undefined
    : (retained.length > 0 ? 'keep-file' : 'recycle');
  const confirmText = !isLast
    ? '移除位置'
    : retained.length > 0 ? '移除引用（保留文件）' : '移除并回收文件';

  return <Modal
    open={open}
    onClose={onClose}
    portal
    title={isLast ? '移除最后一份引用' : '移除位置'}
    description={!isDocument && preview
      ? '只移除当前位置；物料对象与其资料不受影响（物料生命周期不在这个动作里）。'
      : isLast
        ? '这是该对象在 PLM 里的最后一个位置：移除后，其它目录也不再有它。'
        : '只移除这个位置；文件本体、其它目录的引用、授权都不动。'}
    footer={<>
      <Button size="sm" variant="secondary" onClick={onClose}>取消</Button>
      {canConfirm && <Button size="sm" variant={isLast ? 'danger' : 'secondary'} loading={pending} onClick={() => onConfirm(confirmMode)}>
        {confirmText}
      </Button>}
    </>}
  >
    {loading && <p className="muted">正在核对全 PLM 的引用…</p>}
    {error !== null && <div className="notice warning"><Info size={14} /><span>{error}</span></div>}
    {preview && <div className="remove-ref">
      <dl className="wb-detail-list">
        <dt>对象</dt><dd>{preview.object_name}</dd>
        {preview.file && <><dt>文件</dt><dd>{preview.file.name} · {formatBytes(preview.file.bytes)}</dd></>}
        <dt>全 PLM 位置</dt><dd>{preview.total_refs} 处（含你看不到的目录）</dd>
        <dt>移除后</dt><dd>{!isDocument
          ? (preview.other_refs > 0 ? `仍有 ${preview.other_refs} 处引用；物料本身保留` : '这是最后一个位置；物料与资料仍保留')
          : preview.other_refs > 0
          ? `仍有 ${preview.other_refs} 处引用，文件保留`
          : noPermission
            ? '没有任何位置；你没有本体删除权，本次不能执行'
            : retained.length > 0
              ? '没有任何位置；服务器文件按规则保留'
              : '没有任何位置，文件本体会被回收'}</dd>
      </dl>

      {blocked && <div className="notice warning" style={{ marginTop: 10 }}>
        <Info size={14} /><span>{preview.blockers.join('；')}</span>
      </div>}

      {noPermission && <div className="notice warning" style={{ marginTop: 10 }}>
        <Info size={14} />
        <span>你没有「删除文档」（document.delete）权限：最后一份引用不能由你移除。请让具备该权限的账号处理，或保留该位置。</span>
      </div>}

      {isLast && retained.length > 0 && <div className="notice warning" style={{ marginTop: 10 }}>
        <Info size={14} />
        <span>本次只移除引用与文档记录，<b>服务器文件保留</b>：{retained.join('；')}。</span>
      </div>}

      {isLast && !blocked && !noPermission && retained.length === 0 && <div className="notice warning" style={{ marginTop: 10 }}>
        <Info size={14} />
        <span>确认后会移除该引用与文档记录，并尝试回收服务器上的文件本体。回收结果可查（失败可重试）；<b>默认取消不会动任何东西</b>。</span>
      </div>}
    </div>}
  </Modal>;
}
