/**
 * 单建对话框（B3D）：输入 → 服务端预览 → 创建草稿。
 *
 * 三条不能省的规矩：
 *  1. **预览与提交同源**：预览返回的分类快照/规则摘要必须与 `/md/v2/options` 一致，
 *     不一致就阻断创建（不静默按另一份分类建料）。
 *  2. **请求号随内容稳定**：同一份内容重试沿用同一个 `requestId`；改内容才换号。
 *     网络结果未知时界面给"原样重试"，不换号重发。
 *  3. **创建草稿不是发布**：成功区明确写"草稿、无 A 版号"，不出现"已发布/已生效"。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Info } from 'lucide-react';
import { Badge, Button, Field, Input, Modal, Select } from '../../components/ui';
import { clearDraft, draftKey, readDraft, writeDraft } from '../../components/formDraft';
import type { MaterialPayload, PendingSingle, PreviewResult, V2CreateResult, V2Options } from './types';
import { basisOf, basisState, describeError, fieldErrorsOf, outcomeOf, newKey, previewApi, v2Api, writePending, type PendingScope } from './api';

type FormState = {
  name: string;
  spec: string;
  engineeringTypeId: string;
  financialCategoryOverride: string;
  categoryNodeId: string;
  unit: string;
  supply: string;
  priceText: string;
  manualAbc: string;
  drawingNo: string;
  drawingVersion: string;
  brand: string;
  legacyCode: string;
  remark: string;
};

const EMPTY: FormState = {
  name: '', spec: '', engineeringTypeId: '', financialCategoryOverride: '', categoryNodeId: '', unit: '', supply: '',
  priceText: '', manualAbc: '', drawingNo: '', drawingVersion: '', brand: '', legacyCode: '', remark: '',
};

const REQUIRED: Array<{ key: keyof FormState; label: string }> = [
  { key: 'name', label: '物料名称' },
  { key: 'spec', label: '规格型号' },
  { key: 'engineeringTypeId', label: '工程类型' },
  { key: 'unit', label: '基本单位' },
  { key: 'supply', label: '供应能力' },
];

export default function CreateMaterialDialog({
  options, defaultCategory, pending, scope, onPendingChange, onClose, onCreated, onOpenHome,
}: {
  options: V2Options;
  defaultCategory: { nodeId: string | null; path: string; engineeringTypeIds: string[] } | null;
  /**
   * 上一次结果未知的请求。存在时本对话框进入**恢复模式**：
   * 业务内容锁死、只能用原 requestId 原样重试；结果确认前不允许改内容另起一单。
   */
  pending?: PendingSingle | null;
  scope: PendingScope | null;
  onPendingChange: (work: PendingSingle | null) => void;
  onClose: () => void;
  onCreated: (result: V2CreateResult) => void;
  onOpenHome?: (folderId: number) => void;
}) {
  const draftStorageKey = draftKey('plm.draft.materialCreate.v2', scope?.userId, scope?.dataScope);
  const [form, setForm] = useState<FormState>(() => ({
    ...EMPTY,
    ...(!pending ? (readDraft<Partial<FormState>>(draftStorageKey) ?? {}) : {}),
    ...(pending ? {
      name: pending.payload.name,
      spec: pending.payload.spec,
      engineeringTypeId: pending.payload.engineeringTypeId,
      financialCategoryOverride: pending.payload.financialCategoryOverride ? String(pending.payload.financialCategoryOverride) : '',
      categoryNodeId: pending.payload.categoryNodeId ?? '',
      unit: pending.payload.unit ?? '',
      supply: pending.payload.supply ?? '',
      priceText: pending.payload.priceText ?? '',
      manualAbc: pending.payload.manualAbc ?? '',
      drawingNo: pending.payload.optional?.drawingNo ?? '',
      drawingVersion: pending.payload.optional?.drawingVersion ?? '',
      brand: pending.payload.optional?.brand ?? '',
      legacyCode: pending.payload.optional?.legacyCode ?? '',
      remark: pending.payload.optional?.remark ?? '',
    } : {
      engineeringTypeId: defaultCategory?.engineeringTypeIds[0] ?? '',
      categoryNodeId: defaultCategory?.nodeId ?? '',
    }),
  }));
  const [localErrors, setLocalErrors] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<unknown>(null);
  const [previewDisabled, setPreviewDisabled] = useState(false);
  const [busy, setBusy] = useState<'preview' | 'create' | null>(null);
  const [createError, setCreateError] = useState<unknown>(null);
  const [unknownOutcome, setUnknownOutcome] = useState(false);
  const [result, setResult] = useState<V2CreateResult | null>(null);
  const [stale, setStale] = useState(false);
  /** 恢复模式：内容锁定，只能原样重试（结果确认前不允许改内容换键） */
  const [recovering, setRecovering] = useState(Boolean(pending));
  const [discardAsk, setDiscardAsk] = useState(false);
  /** 本地存储写失败时的提示：不能宣称"刷新后还能恢复" */
  const [storeWarning, setStoreWarning] = useState<string | null>(null);
  /** 提交依据：保存在记录里，重试前与当前值比对（规则/分类变了就不能"原样重试"） */
  const currentBasis = useMemo(() => basisOf(options), [options]);
  const basisStatus = pending ? basisState(pending.basis, currentBasis) : 'same';
  const [checkResult, setCheckResult] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const busyRef = useRef(false);

  useEffect(() => {
    if (pending || result || recovering) return;
    writeDraft(draftStorageKey, form);
  }, [draftStorageKey, form, pending, result, recovering]);

  const nameRef = useRef<HTMLInputElement>(null);
  const specRef = useRef<HTMLInputElement>(null);
  const typeRef = useRef<HTMLSelectElement>(null);
  const unitRef = useRef<HTMLSelectElement>(null);
  const supplyRef = useRef<HTMLSelectElement>(null);

  const payload: MaterialPayload = useMemo(() => ({
    name: form.name.trim(),
    spec: form.spec.trim(),
    engineeringTypeId: form.engineeringTypeId,
    categoryNodeId: form.categoryNodeId || null,
    unit: form.unit || null,
    supply: form.supply || null,
    financialCategoryOverride: form.financialCategoryOverride ? Number(form.financialCategoryOverride) : null,
    priceText: form.priceText.trim() === '' ? null : form.priceText.trim(),
    manualAbc: form.manualAbc || null,
    optional: {
      drawingNo: form.drawingNo.trim() || null,
      drawingVersion: form.drawingVersion.trim() || null,
      brand: form.brand.trim() || null,
      legacyCode: form.legacyCode.trim() || null,
      remark: form.remark.trim() || null,
    },
  }), [form]);

  const signature = useMemo(() => JSON.stringify(payload), [payload]);
  /**
   * 同内容同号：重试沿用、改内容换号。
   * 恢复模式下**只用原 requestId**，不参与"内容变了就换号"的推导。
   */
  const requestId = useMemo(() => {
    if (recovering && pending) return pending.requestId;
    if (pending && JSON.stringify(pending.payload) === signature) return pending.requestId;
    return newKey('mat');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, pending, recovering]);

  const selectedType = options.engineeringTypes.find((type) => type.id === form.engineeringTypeId) ?? null;
  const candidates = options.categoryLeaves.filter((leaf) => form.engineeringTypeId !== '' && leaf.engineeringTypeIds.includes(form.engineeringTypeId));
  const effectiveFinancialCategory = form.financialCategoryOverride
    ? Number(form.financialCategoryOverride)
    : selectedType?.defaultFinancialCategory ?? null;
  const supplyOptions = selectedType
    ? (options.supplyRules.byCategory[String(effectiveFinancialCategory)]?.allowed ?? options.supplyRules.defaultAllowed)
    : [];
  const defaultAbc = effectiveFinancialCategory !== null
    ? options.abcPolicy.defaultByFinancialCategory[String(effectiveFinancialCategory)] ?? options.abcPolicy.defaultOtherwise
    : null;
  const abcHint = form.engineeringTypeId === 'T03' || form.engineeringTypeId === 'T07'
    ? `默认 ${defaultAbc ?? 'B'}；需要逐件追溯时申请人选 A`
    : '不手选时按财务类别默认；需要逐件追溯时申请人选 A；价格只提示复核';

  useEffect(() => {
    // 类型变化后，若当前分类不在候选里就清空（不替用户猜一个分类）
    if (form.categoryNodeId && !candidates.some((leaf) => leaf.nodeId === form.categoryNodeId)) {
      setForm((current) => ({ ...current, categoryNodeId: candidates.length === 1 ? (candidates[0].nodeId ?? '') : '' }));
    }
  }, [candidates, form.categoryNodeId]);

  /**
   * 恢复模式进来先跑一次预览（预览不改请求号），把「原样重试」压缩成一次点击。
   * 预览失败不影响重试：若服务端预览未启用，可直接提交由服务端校验。
   */
  const autoPreviewedRef = useRef(false);
  useEffect(() => {
    if (!recovering || result || autoPreviewedRef.current) return;
    autoPreviewedRef.current = true;
    void runPreview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recovering]);

  function patch(next: Partial<FormState>) {
    setForm((current) => ({ ...current, ...next }));
    setPreview(null);
    setPreviewError(null);
    setCreateError(null);
    setUnknownOutcome(false);
    setStale(Boolean(preview));
    setLocalErrors({});
  }

  function validate(): boolean {
    const errors: Record<string, string> = {};
    for (const item of REQUIRED) {
      if (!String(form[item.key] ?? '').trim()) errors[item.key] = `请填写${item.label}`;
    }
    if (form.engineeringTypeId && candidates.length > 1 && !form.categoryNodeId) {
      errors.categoryNodeId = '请选择技术分类';
    }
    setLocalErrors(errors);
    const order: Array<[keyof FormState, React.RefObject<HTMLInputElement | HTMLSelectElement | null>]> = [
      ['name', nameRef], ['spec', specRef], ['engineeringTypeId', typeRef], ['unit', unitRef], ['supply', supplyRef],
    ];
    const first = order.find(([key]) => errors[key as string]);
    first?.[1].current?.focus();
    return Object.keys(errors).length === 0;
  }

  async function runPreview() {
    if (busyRef.current || !validate()) return;
    if (!options.context.ruleset || !options.context.classification.snapshot) {
      setPreviewDisabled(true);
      setPreviewError(new Error('服务端未提供分类来源，无法预览；可直接提交，由服务端校验。'));
      return;
    }
    busyRef.current = true;
    setBusy('preview');
    setPreviewError(null);
    setCreateError(null);
    setStale(false);
    try {
      const data = await previewApi.preview(payload, {
        rulesetVersion: options.context.ruleset.version,
        rulesetDigest: options.context.ruleset.digest,
        categorySnapshotVersion: options.context.classification.snapshot.version,
        categorySnapshotDigest: options.context.classification.snapshot.digest,
      });
      setPreview(data);
    } catch (error) {
      if (outcomeOf(error) === 'unknown') setPreviewError(error);
      else if ((error as { status?: number }).status === 404) {
        setPreviewDisabled(true);
        setPreviewError(error);
      } else setPreviewError(error);
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }

  const sourceMismatch = Boolean(preview && (
    preview.context.ruleset.version !== options.context.ruleset?.version
    || preview.context.ruleset.digest !== options.context.ruleset?.digest
    || preview.context.classification.snapshot.digest !== options.context.classification.snapshot?.digest
  ));

  /**
   * 恢复模式下**不因查重命中而阻断**：那次命中的很可能就是"上一次其实已写入"的这一条。
   * 只有原样重试（同 requestId）才能把它认回来；此时改成提示，不改键另建才该被拦。
   */
  const duplicateHit = preview?.duplicate.status === 'exact_found';
  const duplicateBlocked = duplicateHit && !recovering;
  const previewOk = Boolean(preview?.resolved.ok) && !sourceMismatch && !duplicateBlocked;
  const canCreate = options.readiness.write.ready
    && (previewOk || previewDisabled)
    && !busy
    && !result;

  async function submit() {
    if (busyRef.current || !validate()) return;
    if (!canCreate) return;
    busyRef.current = true;
    setBusy('create');
    setCreateError(null);
    setUnknownOutcome(false);
    try {
      const data = await v2Api.create({
        requestId,
        payload,
        expectedRuleset: options.context.ruleset
          ? { version: options.context.ruleset.version, digest: options.context.ruleset.digest }
          : undefined,
      });
      setResult(data);
      clearDraft(draftStorageKey);
      writePending(scope, null);
      onPendingChange(null);
      setStoreWarning(null);
    } catch (error) {
      setCreateError(error);
      if (outcomeOf(error) === 'unknown') {
        // 结果未知：保留原请求号、锁住内容，只能原样重试
        const work: PendingSingle = {
          kind: 'single', requestId, payload, basis: currentBasis, createdAt: new Date().toISOString(),
        };
        setUnknownOutcome(true);
        setRecovering(true);
        const saved = writePending(scope, work);
        onPendingChange(work);
        setStoreWarning(saved.ok
          ? null
          : `${saved.reason ?? '浏览器本地存储不可用'}：这条记录只保留在当前页面，请**不要刷新或关闭**，直接点「原样重试」。`);
      } else {
        // 明确拒绝：服务端没有写入，放开表单让用户改
        setUnknownOutcome(false);
        setRecovering(false);
        setStoreWarning(null);
        writePending(scope, null);
        onPendingChange(null);
      }
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }

  const fieldErrors = { ...fieldErrorsOf(createError), ...localErrors };
  const previewNormalized = preview?.resolved.ok ? preview.resolved.normalized : undefined;
  const previewDerived = preview?.resolved.ok ? preview.resolved.derived : undefined;
  const abcWarnings = preview?.resolved.warnings.filter((warning) =>
    warning.code === 'ABC_PRICE_REVIEW_RECOMMENDED' || warning.code === 'LEGACY_ABC_CLASS_IGNORED') ?? [];
  /** 恢复模式且结果未确认：业务内容一律锁死 */
  const locked = recovering && !result;

  return <Modal
    open
    wide
    closeOnMask={false}
    onClose={() => {
      // 成功后再关窗（点遮罩、点 X、按 Esc）也必须让父组件刷新列表；
      // 否则列表会停留在建料前的状态，看起来像"没建成"。
      if (busy) return;
      if (result) onCreated(result); else onClose();
    }}
    title="新建物料草稿"
    description="名称、规格、工程类型是主输入；自动结果在下方确认区。创建的是草稿，不会发布、不发 ERP。"
    footer={result ? <>
      <Button variant="secondary" onClick={() => {
        // 先去 Home，再让父组件收尾（关对话框 + 刷新列表 + 清未知记录）：
        // 否则用户从 Home 再回来时，列表还停留在建料前的状态。
        if (result.folderId) onOpenHome?.(result.folderId);
        onCreated(result);
      }} disabled={!result.folderId}>去 Home/新建物料</Button>
      <Button onClick={() => onCreated(result)}>打开详情</Button>
    </> : <>
      <Button variant="secondary" onClick={() => { if (!locked) clearDraft(draftStorageKey); onClose(); }} disabled={Boolean(busy)}>{locked ? '退出（保留记录）' : '取消'}</Button>
      {!locked && <Button variant="secondary" onClick={() => void runPreview()} loading={busy === 'preview'} disabled={Boolean(busy) || Boolean(result)}>预览并确认</Button>}
      <Button onClick={() => void submit()} loading={busy === 'create'} disabled={!canCreate || (locked && basisStatus !== 'same')}
        title={locked && basisStatus !== 'same' ? '规则/分类已变化：请先核对，再按当前规则重新提交' : canCreate ? undefined : '先完成必填项并生成预览'}>
        {locked ? '原样重试' : '创建草稿'}
      </Button>
    </>}
  >
    {locked && <div className="ml2-recover-note" role="alert">
      <b>上一次提交结果未知，内容已锁定。</b>
      <span>只能用原请求号「原样重试」：如果上次其实已经建成，服务端会返回同一颗物料，不会重复建。结果确认前不能改内容另起一单；也可以先退出，记录会保留。</span>
      <span className="ml2-hint mono">请求号 {requestId}</span>
      {basisStatus !== 'same' && <div className="ml2-unknown">
        <b>{basisStatus === 'missing' ? '这条记录来自旧版本，没有保存提交依据。' : '规则或分类在提交之后更新了。'}</b>
        <span>不能直接重发：同一份内容可能落到不同分类节点或编号规则上。请先核对服务端有没有结果；确认没有之后，再按当前规则重新预览并作为<b>新提交</b>发起。原请求记录会保留。</span>
        <span className="ml2-recover-actions">
          <Button size="sm" variant="secondary" loading={checking} onClick={async () => {
            setChecking(true);
            try {
              const status = await v2Api.requestStatus({ kind: 'single', requestId });
              setCheckResult(status.state === 'completed'
                ? `服务端已有结果：${status.materials.map((item) => item.plmNo).join('、')}（状态：${status.materials[0]?.status ?? '—'}）`
                : status.state === 'completed_hidden'
                  ? '服务端已有结果，但当前账号已无权查看，请联系管理员核对。'
                  : status.state === 'pending'
                    ? '服务端仍在处理中，请稍后再核对。'
                    : '服务端查不到这条请求号的记录。这**不代表没有创建**，请到列表里按名称/规格核对。');
            } catch (error) {
              setCheckResult(describeError(error).text);
            } finally { setChecking(false); }
          }}>核对服务端结果</Button>
          <Button size="sm" variant="secondary" onClick={() => {
            writePending(scope, null);
            onPendingChange(null);
            setRecovering(false);
            setPreview(null);
            setCheckResult(null);
          }}>按当前规则重新提交（新请求号）</Button>
        </span>
        {checkResult && <span className="ml2-hint">{checkResult}</span>}
      </div>}
      {storeWarning && <span className="ml2-error-text">{storeWarning}</span>}
      {discardAsk
        ? <span className="ml2-recover-actions">
          <span className="ml2-hint">放弃后原请求号会丢失；若服务端其实已写入，需要去列表里人工核对。</span>
          <Button size="sm" variant="ghost" onClick={() => {
            writePending(scope, null);
            onPendingChange(null);
            setRecovering(false);
            setDiscardAsk(false);
            setUnknownOutcome(false);
            setCreateError(null);
            setPreview(null);
          }}>确认放弃</Button>
          <Button size="sm" variant="ghost" onClick={() => setDiscardAsk(false)}>取消</Button>
        </span>
        : <Button size="sm" variant="ghost" onClick={() => setDiscardAsk(true)}>放弃这条记录，改为新提交…</Button>}
    </div>}
    {result ? <div className="ml2-created">
      <div className="ml2-created-head"><CheckCircle2 size={20} /><b>已创建草稿</b><Badge tone="orange">草稿 · 未发布</Badge></div>
      <dl className="ml2-kv">
        <div><dt>永久 PLM 号</dt><dd className="mono ml2-strong">{result.plmNo}</dd></div>
        <div><dt>名称 / 规格</dt><dd>{result.name} · {result.spec}</dd></div>
        <div><dt>状态</dt><dd>草稿（无 A 版号；正式版本号在发布后产生）</dd></div>
        <div><dt>归属</dt><dd>{result.projectId === null ? '我的空间 / 新建物料' : '指定资料库目录'}</dd></div>
        {result.replayed && <div><dt>说明</dt><dd>这是一次重放：服务端返回了该请求号此前建成的同一颗物料。</dd></div>}
      </dl>
      <p className="ml2-note"><Info size={14} />创建草稿 ≠ 发布完成。下一步：到物料文件夹补齐采购资料与 BOM，再发起发布；升版从已发布版本发起。</p>
    </div> : <>
      {!options.readiness.write.ready && <div className="ml2-block-note">
        <b>服务端写入尚未就绪，本次不能创建。</b>
        <ul>{options.readiness.write.checks.filter((check) => !check.ok).map((check) => <li key={check.name}>{check.name === 'schema' ? '新模型结构未安装' : check.name === 'classification' ? '分类批准未完成' : '历史占用回填未完成'}</li>)}</ul>
      </div>}

      <fieldset className="ml2-form-lock" disabled={locked}>
      <div className="ml2-form-grid">
        <div className="ml2-span2">
          <Field label="物料名称" required error={fieldErrors.name}>
            <input className="input" ref={nameRef} aria-label="物料名称" value={form.name} onChange={(event) => patch({ name: event.target.value })} placeholder="例：左舷推进器安装支架" autoFocus />
          </Field>
        </div>
        <div className="ml2-span2">
          <Field label="规格型号" required error={fieldErrors.spec}>
            <input className="input" ref={specRef} aria-label="规格型号" value={form.spec} onChange={(event) => patch({ spec: event.target.value })} placeholder="例：6061-T6 / 180×120×16 mm" />
          </Field>
        </div>
        <Field label="工程类型" required error={fieldErrors.engineeringTypeId} hint="决定编号前缀、位数与默认财务类别">
          <select className="input select" ref={typeRef} aria-label="工程类型" value={form.engineeringTypeId} onChange={(event) => {
            const typeId = event.target.value;
            const type = options.engineeringTypes.find((item) => item.id === typeId);
            const allowed = type ? (options.supplyRules.byCategory[String(type.defaultFinancialCategory)]?.allowed ?? options.supplyRules.defaultAllowed) : [];
            patch({
              engineeringTypeId: typeId,
              financialCategoryOverride: '',
              categoryNodeId: '',
              supply: allowed.includes(form.supply) ? form.supply : '',
            });
          }}>
            <option value="">请选择</option>
            {options.engineeringTypes.map((type) => <option key={type.id} value={type.id}>{type.name}（{type.code} / {type.digits} 位）</option>)}
          </select>
        </Field>
        {selectedType && selectedType.allowedFinancialCategories.length > 1 && (
          <Field label="财务类别（申请人改选）" hint={`可不手选，按工程类型默认 ${selectedType.defaultFinancialCategory} 类`}>
            <Select
              aria-label="财务类别（申请人改选）"
              value={form.financialCategoryOverride}
              onChange={(event) => {
                const value = event.target.value;
                const category = value ? Number(value) : selectedType.defaultFinancialCategory;
                const allowed = options.supplyRules.byCategory[String(category)]?.allowed ?? options.supplyRules.defaultAllowed;
                patch({
                  financialCategoryOverride: value,
                  supply: allowed.includes(form.supply) ? form.supply : '',
                });
              }}
            >
              <option value="">不手选（类型默认 {selectedType.defaultFinancialCategory} 类）</option>
              {selectedType.allowedFinancialCategories.map((category) => (
                <option key={category} value={category}>{category} 类{category === 5 ? '（产成品）' : category === 2 ? '（外购成品）' : ''}</option>
              ))}
            </Select>
          </Field>
        )}
        <Field
          label="技术分类"
          required={candidates.length > 1}
          error={fieldErrors.categoryNodeId}
          hint={candidates.length === 1 ? `按工程类型自动带出：${candidates[0].path}` : candidates.length === 0 ? '先选择工程类型' : undefined}
        >
          {candidates.length <= 1
            ? <div className="ml2-readonly">{candidates.length === 1 ? candidates[0].path : form.engineeringTypeId ? '该类型暂无可用末级分类' : '先选择工程类型'}</div>
            : <Select aria-label="技术分类" value={form.categoryNodeId} onChange={(event) => patch({ categoryNodeId: event.target.value })}>
              <option value="">请选择（{candidates.length} 个候选）</option>
              {candidates.map((leaf) => <option key={leaf.path} value={leaf.nodeId ?? ''}>{leaf.path}</option>)}
            </Select>}
        </Field>
        <Field label="基本单位" required error={fieldErrors.unit}>
          <select className="input select" ref={unitRef} aria-label="基本单位" value={form.unit} onChange={(event) => patch({ unit: event.target.value })}>
            <option value="">请选择</option>
            {options.units.map((unit) => <option key={unit.code} value={unit.code}>{unit.name}（{unit.code}）</option>)}
          </select>
        </Field>
        <Field label="供应能力" required error={fieldErrors.supply} hint={effectiveFinancialCategory === 10 ? '半成品：外购按委外处理' : undefined}>
          <select className="input select" ref={supplyRef} aria-label="供应能力" value={form.supply} onChange={(event) => patch({ supply: event.target.value })}>
            <option value="">请选择</option>
            {supplyOptions.map((supply) => <option key={supply} value={supply}>{supply}</option>)}
          </select>
        </Field>
        <Field label="参考单价"><Input aria-label="参考单价" value={form.priceText} onChange={(event) => patch({ priceText: event.target.value })} placeholder="可留空表示未知" inputMode="decimal" /></Field>
        <Field label="ABC / 追溯等级（人工选择）" hint={abcHint}>
          <Select aria-label="ABC 人工选择" value={form.manualAbc} onChange={(event) => patch({ manualAbc: event.target.value })}>
            <option value="">{effectiveFinancialCategory !== null ? `不手选（按财务类别 ${effectiveFinancialCategory} 默认 ${defaultAbc}）` : '不手选（按财务类别默认）'}</option>
            {options.abcOptions.map((item) => <option key={item.value} value={item.value}>{item.value}（{item.meaning}）</option>)}
          </Select>
        </Field>
      </div>

      <details className="ml2-optional">
        <summary>补充信息（图号 / 品牌 / 旧编码 / 备注，可留空）</summary>
        <div className="ml2-form-grid">
          <Field label="图号"><Input value={form.drawingNo} onChange={(event) => patch({ drawingNo: event.target.value })} /></Field>
          <Field label="图号版本"><Input value={form.drawingVersion} onChange={(event) => patch({ drawingVersion: event.target.value })} /></Field>
          <Field label="品牌 / 供应商"><Input value={form.brand} onChange={(event) => patch({ brand: event.target.value })} /></Field>
          <Field label="旧编码"><Input value={form.legacyCode} onChange={(event) => patch({ legacyCode: event.target.value })} /></Field>
          <div className="ml2-span2"><Field label="备注"><Input value={form.remark} onChange={(event) => patch({ remark: event.target.value })} /></Field></div>
        </div>
      </details>
      </fieldset>

      {stale && !preview && <p className="ml2-hint">输入已修改，上一次预览已失效；请重新预览后创建。</p>}

      {previewError !== null && !preview && <div className="ml2-error">
        <p>{describeError(previewError).text}</p>
        {previewDisabled && <p className="ml2-hint">预览模块未启用时可跳过预览直接创建；服务端仍会做同样的规则校验。</p>}
      </div>}

      {preview && <section className="ml2-confirm" aria-label="确认区">
        <div className="ml2-confirm-head">
          <b>确认区（服务端解析结果）</b>
          <div className="ml2-badges">
            <Badge tone={preview.resolved.ok ? 'green' : 'red'}>{preview.resolved.ok ? '字段校验通过' : '存在字段错误'}</Badge>
            <Badge tone={duplicateBlocked ? 'red' : duplicateHit ? 'orange' : preview.duplicate.status === 'unavailable' ? 'gray' : 'orange'}>
              {duplicateBlocked
                ? '同名同规格已存在'
                : duplicateHit
                  ? '查重命中（可能就是上次那条）'
                  : preview.duplicate.status === 'unavailable' ? '查重未完成' : '当前范围未发现重复'}
            </Badge>
          </div>
        </div>
        {!preview.resolved.ok && <ul className="ml2-errors">
          {preview.resolved.errors.map((error, index) => <li key={`${error.field}-${index}`}><b>{error.field}</b>：{error.message}</li>)}
        </ul>}
        {sourceMismatch && <div className="ml2-block-note"><b>预览与提交的分类来源不一致，已阻断创建。</b>请刷新页面后重试。</div>}
        {duplicateBlocked && <div className="ml2-block-note">
          <b>已存在同名同规格物料（{preview.duplicate.hits.map((hit) => hit.matCode ?? `#${hit.materialId}`).join('、')}）。</b>
          不能重复创建。
        </div>}
        {duplicateHit && recovering && <div className="ml2-recover-note">
          <b>查重命中了一条同名同规格的物料（{preview.duplicate.hits.map((hit) => hit.matCode ?? `#${hit.materialId}`).join('、')}）。</b>
          <span>这很可能就是上一次已经写入的那一条：请直接「原样重试」，服务端会按原请求号返回同一颗物料（重放，不会新增）；不要改内容另建。</span>
        </div>}
        {abcWarnings.length > 0 && <ul className="ml2-errors">
          {abcWarnings.map((warning) => <li key={`${warning.code}-${warning.message}`}>
            <b>{warning.code === 'ABC_PRICE_REVIEW_RECOMMENDED' ? '价格复核提示' : '兼容提示'}</b>：{warning.message}
          </li>)}
        </ul>}
        {previewNormalized && previewDerived && <dl className="ml2-kv">
          <div><dt>名称</dt><dd>{previewNormalized.name}</dd></div>
          <div><dt>规格</dt><dd>{previewNormalized.spec}</dd></div>
          <div><dt>工程类型</dt><dd>{previewNormalized.engineeringType.name}（{previewNormalized.engineeringType.code} / {previewNormalized.engineeringType.digits} 位）</dd></div>
          <div><dt>技术分类</dt><dd>{previewNormalized.category?.path ?? '—'}</dd></div>
          <div><dt>单位 / 供应</dt><dd>{previewNormalized.unit ? `${previewNormalized.unit.name}（${previewNormalized.unit.code}）` : '—'} / {previewNormalized.supply.effective}</dd></div>
          <div><dt>财务类别</dt><dd>{previewNormalized.financialCategory.value}（{previewNormalized.financialCategory.source === 'override' ? '申请人改选' : '类型默认'}）</dd></div>
          <div><dt>ABC / 追溯</dt><dd>{previewNormalized.abc.effective}{previewNormalized.abc.priceReviewRequired ? ' · 需复核' : ''}{previewNormalized.abc.reason ? <span className="muted"> · {previewNormalized.abc.reason}</span> : null}</dd></div>
          <div><dt>初始成熟度</dt><dd>{previewDerived.maturityInitial ?? '不适用'}</dd></div>
          <div><dt>编号示例</dt><dd className="mono">{previewNormalized.numberSample.value}（不占号）</dd></div>
        </dl>}
        <p className="ml2-note"><Info size={14} />预览不是创建获准；点「创建草稿」才真正写入。</p>
      </section>}

      {createError !== null && <div className="ml2-error" role="alert">
        <p><AlertCircle size={14} />{describeError(createError).text}</p>
        {unknownOutcome && <div className="ml2-unknown">
          <b>结果未知，内容已锁定。</b>
          <span>请直接点「原样重试」用同一请求号重发：若上一次已成功，服务端会返回同一颗物料（不会重复建）。也可以先退出，记录会保留。</span>
          {storeWarning && <span className="ml2-error-text">{storeWarning}</span>}
        </div>}
        {describeError(createError).detail && <details><summary>详情</summary><p className="mono">{describeError(createError).detail}</p></details>}
      </div>}
    </>}
  </Modal>;
}
