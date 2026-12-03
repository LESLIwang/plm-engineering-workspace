import { type FormEvent, useEffect, useMemo, useState } from 'react';
import { Hash, Pencil, Plus, Power } from 'lucide-react';
import type { MaterialCategory } from '../../shared/types';
import { api } from '../api';
import { useApi, useDebouncedValue } from '../hooks';
import { Badge, Button, Field, Input, Modal, PageHeader, SearchInput, Select } from '../components/ui';
import { AsyncBoundary, useAction } from './common';
import { clearDraft, draftKey, readDraft, writeDraft } from '../components/formDraft';
import './admin/admin.css';

const SUPPLY_OPTIONS = ['自制件', '外协件', '采购件', '客供件'];

type CategoryForm = {
  code: string; name: string; prefix: string; digitWidth: string;
  seqStart: string; sortOrder: string; supplyOptions: string[]; active: boolean;
};

const emptyForm: CategoryForm = {
  code: '', name: '', prefix: '', digitWidth: '6', seqStart: '1', sortOrder: '99',
  supplyOptions: ['外协件'], active: true,
};

function previewOf(row: MaterialCategory): string {
  if (row.previewNo) return row.previewNo;
  return `${row.prefix}${String(row.seqStart ?? 1).padStart(row.digitWidth, '0')}`;
}

/** 分类与编码：左分类列表，中规则详情，右编码预览与锁定影响。 */
export default function CategoriesPage() {
  const categories = useApi<MaterialCategory[]>('/categories');
  const { pending, run } = useAction();
  const [query, setQuery] = useState('');
  const debounced = useDebouncedValue(query);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [editing, setEditing] = useState<MaterialCategory | 'new' | null>(null);
  const [form, setForm] = useState<CategoryForm>(emptyForm);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const rows = useMemo(() => (categories.data ?? []).filter((item) => {
    const needle = debounced.trim().toLowerCase();
    if (!needle) return true;
    return [item.code, item.name, item.prefix].join(' ').toLowerCase().includes(needle);
  }), [categories.data, debounced]);

  useEffect(() => {
    if (selectedId !== null && rows.some((item) => item.id === selectedId)) return;
    if (rows.length) setSelectedId(rows[0].id);
  }, [rows, selectedId]);

  const selected = rows.find((item) => item.id === selectedId) ?? null;
  const locked = Boolean(selected && (selected.materialCount ?? 0) > 0);
  const draftStorageKey = draftKey('plm.draft.category.v1', editing === 'new' ? 'new' : editing?.id ?? 'none');

  useEffect(() => {
    if (editing === null) return;
    writeDraft(draftStorageKey, form);
  }, [editing, draftStorageKey, form]);

  function openForm(target: MaterialCategory | 'new') {
    setErrors({});
    setEditing(target);
    const base = target === 'new' ? { ...emptyForm, sortOrder: String((categories.data?.length ?? 0) + 1) } : {
      code: target.code,
      name: target.name,
      prefix: target.prefix,
      digitWidth: String(target.digitWidth),
      seqStart: String(target.seqStart),
      sortOrder: String(target.sortOrder),
      supplyOptions: target.supplyOptionsList?.length ? target.supplyOptionsList : JSON.parse(target.supplyOptions || '[]'),
      active: Boolean(target.active),
    };
    const saved = readDraft<Partial<CategoryForm>>(draftKey('plm.draft.category.v1', target === 'new' ? 'new' : target.id));
    setForm(saved ? { ...base, ...saved } : base);
  }

  function toggleSupply(value: string) {
    const next = form.supplyOptions.includes(value)
      ? form.supplyOptions.filter((item) => item !== value)
      : [...form.supplyOptions, value];
    setForm({ ...form, supplyOptions: next });
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (editing === 'new' && !/^[A-Za-z0-9_-]{2,20}$/.test(form.code.trim())) next.code = '分类代码 2-20 位，字母数字或 _ -';
    if (!form.name.trim()) next.name = '请输入分类名称';
    if (!/^[A-Za-z]{1,6}$/.test(form.prefix.trim())) next.prefix = '前缀 1-6 位字母';
    const width = Number(form.digitWidth);
    if (!Number.isInteger(width) || width < 1 || width > 10) next.digitWidth = '位数 1-10';
    if (!form.supplyOptions.length) next.supplyOptions = '至少允许一种供应属性';
    setErrors(next);
    if (Object.keys(next).length) return;

    const payload: Record<string, unknown> = {
      name: form.name.trim(),
      prefix: form.prefix.trim().toUpperCase(),
      digitWidth: width,
      seqStart: Number(form.seqStart) || 1,
      sortOrder: Number(form.sortOrder) || 0,
      supplyOptions: form.supplyOptions,
      active: form.active,
    };
    if (editing === 'new') payload.code = form.code.trim().toUpperCase();

    const ok = await run(
      () => (editing === 'new' ? api.post('/categories', payload) : api.patch(`/categories/${(editing as MaterialCategory).id}`, payload)),
      editing === 'new' ? '分类已创建，新号将按新前缀生成' : '分类规则已更新（仅影响新号）',
      () => void categories.reload(),
    );
    if (ok) { clearDraft(draftStorageKey); setEditing(null); }
  }

  async function toggleActive(row: MaterialCategory) {
    await run(
      () => api.patch(`/categories/${row.id}`, { active: !row.active }),
      row.active ? '分类已停用，历史物料仍可查看' : '分类已启用',
      () => void categories.reload(),
    );
  }

  return <div className="wb-home admin-shell">
    <aside className="wb-home-tree" aria-label="分类列表">
      <div className="wb-pane-head"><h2>分类</h2><span className="wb-home-count">{rows.length} / {categories.data?.length ?? 0}</span></div>
      <div className="wb-tree-search"><SearchInput value={query} onChange={setQuery} placeholder="搜索名称、代码或前缀" /></div>
      <div className="wb-pane-scroll admin-list">
        {rows.map((row) => <button key={row.id} type="button" className="admin-list-row" aria-selected={row.id === selectedId} data-category-id={row.id} onClick={() => setSelectedId(row.id)}>
          <span className="admin-avatar" aria-hidden><Hash size={13} /></span>
          <span className="admin-list-copy"><strong>{row.name}</strong><span className="mono">{row.code} · {row.prefix}+{row.digitWidth}</span></span>
          <span className={`admin-backup-kind ${row.active ? 'is-full' : ''}`}>{row.active ? '启用' : '停用'}</span>
        </button>)}
        {!rows.length && <p className="wb-home-detail-empty">没有匹配分类。清空搜索，或新建第一个分类。</p>}
      </div>
    </aside>

    <section className="wb-home-main" aria-label="分类规则">
      {selected ? <>
        <PageHeader
          eyebrow="系统管理 · 分类与编码"
          title={selected.name}
          description={`${selected.code} · 前缀 ${selected.prefix} + ${selected.digitWidth} 位。规则只影响新号，已发料号不重编。`}
          actions={<>
            <Button variant="secondary" onClick={() => openForm(selected)}><Pencil size={15} />编辑规则</Button>
            <Button variant="secondary" onClick={() => void toggleActive(selected)}><Power size={15} />{selected.active ? '停用分类' : '启用分类'}</Button>
            <Button onClick={() => openForm('new')}><Plus size={15} />新增分类</Button>
          </>}
        />
        <nav className="wb-home-crumbs" aria-label="当前位置"><span>分类与编码</span><span aria-hidden> / </span><span aria-current="page">{selected.name}</span></nav>
        <div className="admin-kpi-grid">
          <div className="admin-kpi"><span>编码规则</span><b className="mono">{selected.prefix} + {selected.digitWidth} 位</b><em>总长 {selected.totalWidth ?? selected.prefix.length + selected.digitWidth} 位</em></div>
          <div className="admin-kpi"><span>下一个号</span><b className="mono">{previewOf(selected)}</b><em>按当前流水只增不减</em></div>
          <div className="admin-kpi"><span>已用物料</span><b>{selected.materialCount ?? 0}</b><em>{locked ? '已发号，前缀与位数锁定' : '未发号，可调整规则'}</em></div>
          <div className="admin-kpi"><span>状态</span><b>{selected.active ? '启用' : '停用'}</b><em>{selected.active ? '出现在新建物料分类中' : '历史物料仍可查看'}</em></div>
        </div>

        <section className="admin-section">
          <div className="admin-section-head"><div><h2>规则详情</h2><p>前缀与位数决定料号式样；已发出料号的分类不能再改这两项。</p></div><Badge tone={selected.active ? 'green' : 'gray'}>{selected.active ? '启用' : '停用'}</Badge></div>
          <dl className="wb-detail-list admin-detail-list">
            <dt>分类代码</dt><dd className="mono">{selected.code}</dd>
            <dt>分类名称</dt><dd>{selected.name}</dd>
            <dt>编码前缀</dt><dd className="mono">{selected.prefix}</dd>
            <dt>数字位数</dt><dd>{selected.digitWidth}</dd>
            <dt>起始流水</dt><dd>{selected.seqStart ?? 1}</dd>
            <dt>排序</dt><dd>{selected.sortOrder ?? '—'}</dd>
            <dt>允许供应属性</dt><dd><span className="role-permissions">{(selected.supplyOptionsList ?? JSON.parse(selected.supplyOptions || '[]')).map((item: string) => <span className="role-chip" key={item}>{item}</span>)}</span></dd>
          </dl>
          {locked && <p className="admin-note">该分类已发出 {selected.materialCount} 个料号。改前缀或位数必须重编历史料号，代价过大；需要新规则时请新建分类承接新物料。</p>}
        </section>
      </> : <div className="wb-home-detail-empty">左侧选择一个分类；若列表为空，先新增分类。</div>}
    </section>

    <aside className="wb-home-detail" aria-label="编码预览">
      <div className="wb-pane-head"><h2>编码预览</h2><span className="wb-home-count">{selected ? (locked ? '已锁定' : '可调整') : '—'}</span></div>
      <div className="wb-home-detail-body">
        {selected ? <>
          <div className="admin-code-preview">
            <span>下一个料号</span>
            <strong className="mono">{previewOf(selected)}</strong>
            <em>{selected.prefix} + {selected.digitWidth} 位数字</em>
          </div>
          <div className={`admin-verdict ${locked ? 'is-warn' : 'is-ok'}`}>
            {locked ? <Power size={16} /> : <Hash size={16} />}
            <div><strong>{locked ? '前缀与位数已锁定' : '规则尚未发号'}</strong><span>{locked ? '因为已有历史料号，改规则会要求重编；不自动改写历史。' : '可调整前缀与位数；调整后只影响新号。'}</span></div>
          </div>
          <p className="admin-note">停用分类只把它从新建物料的选项里移除，不改变历史物料的归属与料号。</p>
        </> : <div className="wb-home-detail-empty">选择分类后显示编码预览与锁定原因。</div>}
      </div>
    </aside>

    <Modal
      open={editing !== null}
      closeOnMask={false}
      onClose={() => setEditing(null)}
      title={editing === 'new' ? '新增物料分类' : `编辑分类 · ${editing?.name ?? ''}`}
      description={editing === 'new'
        ? '分类一经用于取号，前缀与位数即锁定。'
        : locked ? '该分类已发出料号，前缀与位数已锁定，其余规则仍可调整。' : '该分类尚未发出料号，编码规则可自由调整。'}
      wide
      footer={<>
        <Button variant="secondary" onClick={() => { clearDraft(draftStorageKey); setEditing(null); }}>取消</Button>
        <Button loading={pending} onClick={() => document.getElementById('category-form-submit')?.click()}>
          {editing === 'new' ? '创建分类' : '保存规则'}
        </Button>
      </>}
    >
      <form id="category-form" onSubmit={save} className="form-grid">
        <Field label="分类代码" required error={errors.code} hint="供接口与模板识别，创建后不建议修改">
          <Input value={form.code} disabled={editing !== 'new'} onChange={(event) => setForm({ ...form, code: event.target.value })} placeholder="如 MACH" />
        </Field>
        <Field label="分类名称" required error={errors.name}>
          <Input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="如 机加工件" />
        </Field>
        <Field label="编码前缀" required error={errors.prefix} hint={locked ? '已发号，不可修改' : '1-6 位字母'}>
          <Input value={form.prefix} disabled={locked} onChange={(event) => setForm({ ...form, prefix: event.target.value })} placeholder="如 P、PC、PK" />
        </Field>
        <Field label="数字位数" required error={errors.digitWidth} hint={locked ? '已发号，不可修改' : '前缀 + 位数 = 料号总长'}>
          <Input type="number" min={1} max={10} value={form.digitWidth} disabled={locked} onChange={(event) => setForm({ ...form, digitWidth: event.target.value })} />
        </Field>
        <Field label="起始流水" hint="仅新建时生效；此后只增不减">
          <Input type="number" min={0} value={form.seqStart} disabled={editing !== 'new'} onChange={(event) => setForm({ ...form, seqStart: event.target.value })} />
        </Field>
        <Field label="排序">
          <Input type="number" value={form.sortOrder} onChange={(event) => setForm({ ...form, sortOrder: event.target.value })} />
        </Field>
        <div className="span-2">
          <Field label="允许的供应属性" required error={errors.supplyOptions} hint="新建物料时只能从这些值里选">
            <div className="permission-items" style={{ marginTop: 6 }}>
              {SUPPLY_OPTIONS.map((item) => (
                <label className="permission-item" key={item}>
                  <input type="checkbox" checked={form.supplyOptions.includes(item)} onChange={() => toggleSupply(item)} />
                  <span>{item}</span>
                </label>
              ))}
            </div>
          </Field>
        </div>
        <Field label="启用状态" hint="停用后不再出现在新建物料的可选分类中，历史物料不受影响">
          <Select value={form.active ? '启用' : '停用'} onChange={(event) => setForm({ ...form, active: event.target.value === '启用' })}>
            <option>启用</option><option>停用</option>
          </Select>
        </Field>
        <div className="span-2">
          <div className="import-summary">
            <span>编码预览</span>
            <span className="mono"><Hash size={12} style={{ verticalAlign: -2 }} /> {form.prefix.toUpperCase() || '?'}{String(Number(form.seqStart) || 1).padStart(Math.max(1, Number(form.digitWidth) || 1), '0')}</span>
            <span className="muted">总长 {(form.prefix.length || 0) + (Number(form.digitWidth) || 0)} 位</span>
          </div>
        </div>
        <button id="category-form-submit" type="submit" hidden />
      </form>
    </Modal>
  </div>;
}
