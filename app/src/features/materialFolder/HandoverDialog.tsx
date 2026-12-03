import { useEffect, useRef, useState } from 'react';
import { Button, Modal } from '../../components/ui';
import { clearDraft, draftKey, readDraft, writeDraft } from '../../components/formDraft';
import { classifyError } from '../workspace/errors';
import { materialFolderApi } from './api';

type Props = {
  materialId: number; number: string; username: string;
  onClose: () => void; onTransferred: (message: string) => void;
};
type Selection = { to: string; reason: string };
type Options = Awaited<ReturnType<typeof materialFolderApi.handoverRecipients>>;

export default function HandoverDialog({materialId, number, username, onClose, onTransferred}: Props) {
  const key = draftKey('material-maintainer', username, materialId);
  const [form, setForm] = useState<Selection>(() => readDraft<Selection>(key) ?? {to: '', reason: ''});
  const [options, setOptions] = useState<Options | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  useEffect(() => {
    let alive = true;
    materialFolderApi.handoverRecipients(materialId).then(result => {
      if (alive) setOptions(result);
    }).catch(e => { if (alive) setError(classifyError(e).detail || '读取接收人失败'); });
    return () => { alive = false; };
  }, [materialId, attempt]);
  function update(next: Selection) {
    setForm(next); writeDraft(key, next); setError('');
  }
  const recipient = options?.recipients.find(row => row.username === form.to);
  async function confirm() {
    if (!options || !recipient || form.reason.trim().length < 2 || submitting.current) return;
    submitting.current = true; setSaving(true); setError('');
    try {
      const result = await materialFolderApi.handover(materialId, recipient.username, form.reason.trim(), options.maintainer);
      clearDraft(key);
      onTransferred(result.already ? `当前维护人已是 ${result.to}` : `维护权已由 ${result.from} 移交给 ${result.to}。接收人可在 Home 的新建物料目录打开该物料。`);
    } catch (e) {
      setError(classifyError(e).detail || '移交失败，请重试');
      submitting.current = false; setSaving(false);
    }
  }
  return <Modal open portal closeOnMask={false} title="移交维护权" description={number}
    onClose={() => { if (!submitting.current) onClose(); }}
    footer={<>
      <Button variant="secondary" disabled={saving} onClick={() => { clearDraft(key); onClose(); }}>取消</Button>
      <Button disabled={!recipient || form.reason.trim().length < 2 || saving} onClick={() => void confirm()}>
        {saving ? '正在移交…' : '确认移交'}
      </Button>
    </>}>
    <p>当前维护人　<strong>{options?.maintainer ?? '读取中…'}</strong></p>
    <label className="field">接收人
      <select className="input select" disabled={!options || saving} value={recipient?.username ?? ''}
        onChange={event => update({...form, to: event.target.value})}>
        <option value="">{options?.recipients.length === 0 ? '没有具备接收资格的其他账号' : '请选择接收人'}</option>
        {options?.recipients.map(row => <option key={row.username} value={row.username}>{row.displayName}（{row.username}）</option>)}
      </select>
    </label>
    <label className="field">移交原因
      <textarea className="input" rows={3} disabled={saving} placeholder="请填写至少两个字" value={form.reason}
        onChange={event => update({...form, reason: event.target.value})}/>
    </label>
    <p>确认后，由接收人维护此物料。原版本和创建人保持不变。</p>
    {error && <div role="alert">{error} {!options && <Button variant="secondary" onClick={() => {setError(''); setAttempt(n => n+1);}}>重新读取</Button>}</div>}
  </Modal>;
}
