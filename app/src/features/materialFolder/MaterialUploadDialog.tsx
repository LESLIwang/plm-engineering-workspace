import { useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Info, Trash2 } from 'lucide-react';
import { Button, Field, Input, Modal } from '../../components/ui';
import { formatBytes } from '../../api';
import { FileName } from '../../components/FileName';
import type { MaterialFolderTarget } from './MaterialInlineTree';

export type MaterialUploadItem = { key: string; file: File; name: string };
export type MaterialUploadResult = { key: string; name: string; ok: boolean; error?: string };

 
export default function MaterialUploadDialog({ open, target, ownerName, pending, error, results, onClose, onSubmit }: {
  open: boolean;
  target: MaterialFolderTarget | null;
  ownerName: string;
  pending: boolean;
  error: string | null;
  results: MaterialUploadResult[] | null;
  onClose: () => void;
  onSubmit: (items: MaterialUploadItem[]) => void;
}) {
  const [picked, setPicked] = useState<MaterialUploadItem[]>([]);
  const [touched, setTouched] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  /** 同一次确认的同步双击锁：父级 pending 状态还没渲染时，第二次 click 也不得再提交 */
  const submitLock = useRef(false);

  useEffect(() => { if (open) { setPicked([]); setTouched(false); submitLock.current = false; } }, [open]);
  useEffect(() => { if (!pending) submitLock.current = false; }, [pending, results]);

  const done = useMemo(() => new Set((results ?? []).filter((r) => r.ok).map((r) => r.key)), [results]);
  const editable = picked.filter((item) => !done.has(item.key));
  const path = target ? [target.materialLabel, target.revisionLabel, ...target.pathNames].filter(Boolean).join(' / ') : '—';
  const nameError = (item: MaterialUploadItem) => {
    const value = item.name.trim();
    if (!value) return '显示名不能为空';
    if (value.length > 200) return '显示名不能超过 200 字';
    if (picked.some((other) => other.key !== item.key && other.name.trim() === value)) return '与本批另一个文件重名';
    return undefined;
  };
  const invalid = touched && editable.some((item) => nameError(item));

  function addFiles(files: FileList | null) {
    if (!files?.length) return;
    const added = Array.from(files).map((file, index) => ({
      key: `${file.name}|${file.size}|${file.lastModified}|${picked.length + index}`,
      file,
      name: file.name,
    }));
    setPicked((current) => [...current, ...added]);
    if (inputRef.current) inputRef.current.value = '';
  }

  return <Modal
    open={open}
    closeOnMask={false}
    onClose={onClose}
    title="上传到物料资料区"
    description="确认目标与文件名后再上传；取消不会写入任何内容。"
    footer={<>
      <Button variant="secondary" onClick={onClose}>取消</Button>
      <Button
        loading={pending}
        disabled={editable.length === 0}
        onClick={() => {
          if (submitLock.current) return;
          submitLock.current = true;
          setTouched(true);
          if (editable.some((item) => nameError(item))) { submitLock.current = false; return; }
          onSubmit(editable.map((item) => ({ ...item, name: item.name.trim() })));
        }}
      >确认上传（{editable.length}）</Button>
    </>}
  >
    <div className="form-grid">
      <div className="span-2">
        <strong>{picked.length ? `已选择 ${picked.length} 个文件` : '选择要上传的文件（可多选）'}</strong>
        <div style={{ marginTop: 8 }}>
          <Button size="sm" variant="secondary" onClick={() => inputRef.current?.click()}>选择文件</Button>
          <input ref={inputRef} type="file" multiple hidden data-testid="material-upload-input" onChange={(event) => addFiles(event.target.files)} />
        </div>
        <p className="admin-note">目标：<span className="mono" data-testid="material-upload-target">{path}</span> · 负责人：{ownerName}（自动带出）· 限额：递归合计 ≤ 30 个，单文件 ≤ 300MB</p>
      </div>

      {picked.length > 0 && <div className="span-2">
        <table className="wb-home-table">
          <thead><tr><th>原始文件名</th><th>显示名（可改）</th><th>大小</th><th>结果</th><th /></tr></thead>
          <tbody>
            {picked.map((item) => {
              const result = results?.find((row) => row.key === item.key);
              const message = nameError(item);
              return <tr key={item.key}>
                <td><span className="wb-engineering-name"><FileText size={13} /><FileName name={item.file.name} /></span></td>
                <td>
                  <Input
                    value={item.name}
                    disabled={Boolean(result?.ok)}
                    onChange={(event) => setPicked((current) => current.map((row) => row.key === item.key ? { ...row, name: event.target.value } : row))}
                    aria-label={`${item.file.name} 的显示名`}
                  />
                  {touched && message && <span className="field-error">{message}</span>}
                </td>
                <td className="muted nowrap">{formatBytes(item.file.size)}</td>
                <td>{result
                  ? result.ok ? <span className="badge badge-green">已上传</span> : <span className="field-error">{result.error ?? '上传失败'}</span>
                  : <span className="muted">{pending ? '上传中…' : '待上传'}</span>}</td>
                <td>{!result?.ok && <button type="button" className="link-button" disabled={pending} onClick={() => setPicked((current) => current.filter((row) => row.key !== item.key))}><Trash2 size={12} />移除</button>}</td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>}

      {error && <div className="span-2 notice danger"><Info size={14} /><span>{error}</span></div>}
      {invalid && <div className="span-2 field-error">有文件名需要修正后才能上传</div>}
    </div>
  </Modal>;
}
