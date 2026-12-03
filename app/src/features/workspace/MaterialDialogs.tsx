import { useEffect, useMemo, useRef, useState } from 'react';
import { useApi, useDebouncedValue } from '../../hooks';
import { Badge, Button, Field, Input, Modal, useToast } from '../../components/ui';
import {
  MaterialFormFields,
  emptyMaterialForm,
  pickCategoryOptions,
  type CategoryOption,
  type MaterialFormValues,
} from '../materials/MaterialFormFields';
import { newRequestId } from './clipboard';
import { workspaceApi } from './api';
import { clearDraft, draftKey, readDraft, writeDraft } from '../../components/formDraft';
import { useUomLabel } from '../material/dicts';
import { buildMaterialCorePayload } from '../materials/payload';
import { validateMaterialForm } from '../materials/form';

 
export function CreateMaterialDialog({
  open,
  folderId,
  folderName,
  onClose,
  onCreated,
}: {
  open: boolean;
  folderId: number | null;
  folderName: string;
  onClose: () => void;
  onCreated: (result: { materialId: number; refId: number; materialName: string }) => void;
}) {
  const { toast } = useToast();
  const categories = useApi<CategoryOption[]>(open ? '/md/categories/tree' : null);

  const [form, setForm] = useState<MaterialFormValues>(emptyMaterialForm);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [restoredDraft, setRestoredDraft] = useState(false);
  const ticket = useRef<{ key: string; id: string } | null>(null);
  const draftStorageKey = draftKey('plm.draft.materialCreate.v1', folderId);

  // 每次打开先读本目录未提交草稿；没有草稿才回到空表单，避免把上一个目录的输入带进来
  useEffect(() => {
    if (!open) return;
    const saved = readDraft<Partial<MaterialFormValues>>(draftStorageKey);
    setForm(saved ? { ...emptyMaterialForm, ...saved } : emptyMaterialForm);
    setRestoredDraft(Boolean(saved));
    setErrors({});
    setFailure(null);
    ticket.current = null;
  }, [open, draftStorageKey]);

  // 输入即存本机草稿；保存成功或明确“取消”才清
  useEffect(() => {
    if (!open) return;
    writeDraft(draftStorageKey, form);
  }, [open, draftStorageKey, form]);

  const categoryOptions = useMemo(() => pickCategoryOptions(categories.data ?? []), [categories.data]);

  function validate(): boolean {
    // 必填规则只有一份（materials/form.ts）：台账、工作区建料、工作区编辑共用
    const next = validateMaterialForm(form);
    setErrors(next);
    return Object.keys(next).length === 0;
  }

  async function submit() {
    if (folderId === null || pending) return;   // 提交中防双击
    if (!validate()) return;

    const key = JSON.stringify(form);
    if (!ticket.current || ticket.current.key !== key) ticket.current = { key, id: newRequestId() };

    setPending(true);
    setFailure(null);
    try {
      // 与台账共用同一份载荷转换。上一版这里是手抄的一份，**漏了 is_fixed_asset**——
      // 用户在弹窗里选了「是」，请求里却没有这个字段，服务端按缺省落 0：
      // 界面显示"是"、库里是"否"，而且没有任何报错。这类"抄一份"的重复必须靠共用函数消灭。
      const created = await workspaceApi.createMaterialInFolder({
        folderId,
        requestId: ticket.current.id,
        ...buildMaterialCorePayload(form),
        // 目录建料不留"未确认"：新对象必须当场给明确值（表单默认否，等于用户看过）
        is_fixed_asset: form.is_fixed_asset === '1' ? 1 : 0,
      });
      ticket.current = null;
      clearDraft(draftStorageKey);
      setRestoredDraft(false);
      toast(created.replayed ? '该请求此前已提交，已定位到原物料' : `已建草稿：${created.material.mat_name}`);
      onCreated({ materialId: Number(created.material.id), refId: Number(created.ref_id), materialName: created.material.mat_name });
    } catch (error) {
      // 失败保留输入，只显示原因；请求编号保留，原样重试仍然幂等
      setFailure((error as Error).message);
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal
      open={open}
      closeOnMask={false}
      onClose={onClose}
      title="在目录中新建物料"
      description={`将在「${folderName}」中新建一份物料草稿，建好后可在目录里继续编辑、提交。`}
      wide
      footer={<>
        <Button variant="secondary" onClick={() => { clearDraft(draftStorageKey); setRestoredDraft(false); onClose(); }}>取消</Button>
        <Button loading={pending} onClick={() => void submit()}>创建草稿</Button>
      </>}
    >
      {restoredDraft && <p className="admin-note" role="status">已恢复上次未提交的草稿；创建成功或点“取消”后清除，关闭弹窗则保留。</p>}
      {failure && (
        <div className="issue issue-error" role="alert" style={{ marginBottom: 12 }}>
          创建失败：{failure}
          <span className="cell-sub">输入已保留，可直接重试</span>
        </div>
      )}
      <div className="form-grid">
        <MaterialFormFields
          form={form}
          onChange={setForm}
          errors={errors}
          categoryOptions={categoryOptions}
        />
      </div>
    </Modal>
  );
}

type Candidate = {
  id: number;
  mat_code: string | null;
  mat_name: string;
  mat_spec: string;
  base_uom: string;
  status: string;
};

 
export function AddMaterialRefDialog({
  open,
  folderId,
  folderName,
  onClose,
  onAdded,
}: {
  open: boolean;
  folderId: number | null;
  folderName: string;
  onClose: () => void;
  onAdded: (result: { refId: number; materialId: number; materialName: string; alreadyExists: boolean }) => void;
}) {
  const { toast } = useToast();
  // 单位统一按中文显示（7 项走新口径、历史写法走字典兜底），不把 `tao`/`件` 这种编码直接摆给人看
  const uomLabel = useUomLabel();
  const [keyword, setKeyword] = useState('');
  const debounced = useDebouncedValue(keyword);
  const [items, setItems] = useState<Candidate[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  useEffect(() => {
    if (!open) return;
    setKeyword('');
    setItems([]);
    setTotal(0);
    setFailure(null);
  }, [open]);

  useEffect(() => {
    if (!open || folderId === null) return;
    let cancelled = false;
    setLoading(true);
    setFailure(null);
    workspaceApi
      .listMaterialCandidates(folderId, { q: debounced.trim() || undefined, limit: 20 })
      .then((page) => {
        if (cancelled) return;
        setItems(page.items);
        setTotal(page.total);
      })
      .catch((error: Error) => {
        if (cancelled) return;
        setItems([]);
        setTotal(0);
        setFailure(error.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [open, folderId, debounced]);

  async function add(candidate: Candidate) {
    if (folderId === null || busyId !== null) return;
    setBusyId(candidate.id);
    setFailure(null);
    try {
      const result = await workspaceApi.addMaterialRef({ folderId, objectId: candidate.id });
      toast(result.already_exists ? '本目录已有该物料的引用' : `已引用：${candidate.mat_name}（两个目录共用同一物料）`);
      onAdded({
        refId: Number(result.ref_id),
        materialId: Number(result.material_id),
        materialName: candidate.mat_name,
        alreadyExists: result.already_exists,
      });
    } catch (error) {
      setFailure((error as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Modal
      open={open}
      closeOnMask={false}
      onClose={onClose}
      title="添加已有物料"
      description={`把已有物料引用到「${folderName}」。引用只增加一个位置，两个目录共用同一物料，不会复制本体。`}
      wide
      footer={<Button variant="secondary" onClick={onClose}>关闭</Button>}
    >
      <div className="row" style={{ marginBottom: 10 }}>
        <Input
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
          placeholder="按编码 / 名称 / 规格搜索（只显示你有权读取、且本目录还没有的物料）"
          aria-label="搜索已有物料"
        />
      </div>
      {failure && <div className="issue issue-error" role="alert">{failure}</div>}
      {loading && <div className="muted" style={{ padding: '8px 0' }}>正在搜索…</div>}
      {!loading && !failure && items.length === 0 && (
        <div className="muted" style={{ padding: '8px 0' }}>
          没有可添加的物料：可能都已在本目录，或不在你的权限范围内。
        </div>
      )}
      {!loading && items.length > 0 && (
        <>
          <table className="table">
            <thead>
              <tr><th>编码</th><th>名称</th><th>规格</th><th>单位</th><th>状态</th><th /></tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id}>
                  <td className="mono">{item.mat_code ?? '（未发号）'}</td>
                  <td>{item.mat_name}</td>
                  <td>{item.mat_spec}</td>
                  <td title={item.base_uom}>{uomLabel(item.base_uom)}</td>
                  <td><Badge>{item.status}</Badge></td>
                  <td className="text-right">
                    <Button size="sm" loading={busyId === item.id} disabled={busyId !== null && busyId !== item.id} onClick={() => void add(item)}>
                      添加引用
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="muted" style={{ paddingTop: 8 }}>
            共 {total} 条可添加{total > items.length ? `，当前显示前 ${items.length} 条` : ''}。
          </div>
        </>
      )}
    </Modal>
  );
}

export { materialEntryReason } from './materialEntry';
