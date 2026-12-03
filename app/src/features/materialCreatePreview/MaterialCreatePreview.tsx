/**
 * 建料预览页（最薄体验页）。
 *
 * 边界：
 *  - 只调用 `/md/material-previews`，不调用任何旧创建/申请/回执接口；
 *  - 不复制规则常量：类型、单位、供应与候选全部来自 GET options；
 *  - 任何输入变化立即让旧预览失效；异步响应按序号丢弃，旧响应不能盖回新输入；
 *  - 只读展示，不出现"创建成功/已发号/ERP 已完成"。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import { Badge, Button, Field, Input, PageHeader, Select, SectionTitle } from '../../components/ui';
import './MaterialCreatePreview.css';
import type {
  PreviewOptionsDto,
  PreviewResponseDto,
} from './types';

type FormState = {
  name: string;
  spec: string;
  engineeringTypeId: string;
  categoryNodeId: string;
  unit: string;
  supply: string;
  financialCategoryOverride: string;
  priceText: string;
  manualAbc: string;
  drawingNo: string;
  drawingVersion: string;
  brand: string;
  legacyCode: string;
  remark: string;
};

const EMPTY_FORM: FormState = {
  name: '', spec: '', engineeringTypeId: '', financialCategoryOverride: '', categoryNodeId: '', unit: '', supply: '',
  priceText: '', manualAbc: '', drawingNo: '', drawingVersion: '', brand: '', legacyCode: '', remark: '',
};

const ERP_FIELD_LABELS: Record<string, string> = {
  materialType: '物料类型',
  inventoryClassCode: '存货类别编码',
  inventoryClassName: '存货类别名称',
  businessAttrCode: '业务属性编码',
  businessAttrName: '业务属性名称',
  materialAttribute: '物料属性',
  selfMade: '可自制',
  outsourced: '可委外',
  purchasable: '可采购',
  bomAllowed: '允许 BOM',
};

function shortDigest(value: string): string {
  return value.length > 22 ? `${value.slice(0, 22)}…` : value;
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404 || error.code === 'FEATURE_DISABLED') {
      return '预览功能未启用：服务端默认关闭该接口。入口存在也不代表可用。';
    }
    if (error.status === 403) return '当前账号没有建料权限（material.create），不能使用预览。';
    if (error.status === 401) return '登录已失效，请重新登录。';
    return `${error.message}${error.requestId ? `（请求号 ${error.requestId}）` : ''}`;
  }
  return error instanceof Error ? error.message : '请求失败';
}

function duplicateTone(status: PreviewResponseDto['duplicate']['status']): 'red' | 'orange' | 'gray' {
  if (status === 'exact_found') return 'red';
  if (status === 'unavailable') return 'gray';
  return 'orange';
}

function duplicateLabel(status: PreviewResponseDto['duplicate']['status']): string {
  if (status === 'exact_found') return '发现同名同规格（当前主档）';
  if (status === 'unavailable') return '未能完成核查';
  return '当前范围未发现（覆盖不足）';
}

export default function MaterialCreatePreviewPage() {
  const [options, setOptions] = useState<PreviewOptionsDto | null>(null);
  const [optionsError, setOptionsError] = useState<unknown>(null);
  const [loadingOptions, setLoadingOptions] = useState(true);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [preview, setPreview] = useState<PreviewResponseDto | null>(null);
  const [previewError, setPreviewError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [staleNotice, setStaleNotice] = useState(false);
  const requestSeq = useRef(0);
  const activeRequests = useRef(0);

  const loadOptions = useCallback(() => {
    setLoadingOptions(true);
    setOptionsError(null);
    api.get<PreviewOptionsDto>('/md/material-previews/options')
      .then((data) => setOptions(data))
      .catch((error: unknown) => setOptionsError(error))
      .finally(() => setLoadingOptions(false));
  }, []);

  useEffect(() => { loadOptions(); }, [loadOptions]);

  const selectedType = useMemo(
    () => options?.engineeringTypes.find((type) => type.id === form.engineeringTypeId) ?? null,
    [options, form.engineeringTypeId],
  );

  const candidates = useMemo(
    () => (options?.categoryCandidates ?? []).filter((node) => form.engineeringTypeId !== '' && node.engineeringTypeIds.includes(form.engineeringTypeId)),
    [options, form.engineeringTypeId],
  );

  const supplyOptions = useMemo(() => {
    if (!options) return [] as string[];
    const category = form.financialCategoryOverride
      ? Number(form.financialCategoryOverride)
      : selectedType?.defaultFinancialCategory;
    const rule = category === undefined ? null : options.supplyRules.byCategory[String(category)];
    return rule ? rule.allowed : options.supplyRules.defaultAllowed;
  }, [options, selectedType, form.financialCategoryOverride]);
  const effectiveFinancialCategory = form.financialCategoryOverride
    ? Number(form.financialCategoryOverride)
    : selectedType?.defaultFinancialCategory ?? null;
  const defaultAbc = effectiveFinancialCategory !== null
    ? options?.abcPolicy.defaultByFinancialCategory[String(effectiveFinancialCategory)]
      ?? options?.abcPolicy.defaultOtherwise ?? 'B'
    : null;

  function invalidate() {
    requestSeq.current += 1;   // 让在途响应作废，旧结果不能盖回新输入
    const hadPreview = preview !== null;
    setPreview(null);
    setPreviewError(null);
    // 没有生成过预览、也没有在途请求时，不谎称"上一次预览已失效"
    setStaleNotice(hadPreview || busy);
  }

  function change(patch: Partial<FormState>) {
    invalidate();
    setForm((current) => ({ ...current, ...patch }));
  }

  function changeType(typeId: string) {
    const type = options?.engineeringTypes.find((item) => item.id === typeId) ?? null;
    const category = type?.defaultFinancialCategory;
    const allowed = category === undefined
      ? options?.supplyRules.defaultAllowed ?? []
      : options?.supplyRules.byCategory[String(category)]?.allowed ?? options?.supplyRules.defaultAllowed ?? [];
    invalidate();
    setForm((current) => ({
      ...current,
      engineeringTypeId: typeId,
      financialCategoryOverride: '',
      categoryNodeId: '',
      supply: allowed.includes(current.supply) ? current.supply : '',
    }));
  }

  function reset() {
    invalidate();
    setStaleNotice(false);
    setForm(EMPTY_FORM);
  }

  async function submit() {
    if (!options) return;
    const seq = ++requestSeq.current;
    activeRequests.current += 1;
    setBusy(true);
    setPreview(null);
    setPreviewError(null);
    setStaleNotice(false);
    try {
      const data = await api.post<PreviewResponseDto>('/md/material-previews', {
        contractVersion: 'material-preview/1.0',
        payload: {
          name: form.name,
          spec: form.spec,
          engineeringTypeId: form.engineeringTypeId,
          financialCategoryOverride: form.financialCategoryOverride ? Number(form.financialCategoryOverride) : null,
          categoryNodeId: form.categoryNodeId || null,
          unit: form.unit || null,
          supply: form.supply || null,
          manualAbc: form.manualAbc || null,
          priceText: form.priceText === '' ? null : form.priceText,
          optional: {
            drawingNo: form.drawingNo || null,
            drawingVersion: form.drawingVersion || null,
            brand: form.brand || null,
            legacyCode: form.legacyCode || null,
            remark: form.remark || null,
          },
        },
        expectedContext: {
          rulesetVersion: options.context.ruleset.version,
          rulesetDigest: options.context.ruleset.digest,
          categorySnapshotVersion: options.context.classification.snapshot.version,
          categorySnapshotDigest: options.context.classification.snapshot.digest,
        },
      });
      if (seq !== requestSeq.current) return;
      setPreview(data);
    } catch (error) {
      if (seq !== requestSeq.current) return;
      setPreviewError(error);
      if (error instanceof ApiError && error.code === 'PREVIEW_CONTEXT_CHANGED') loadOptions();
    } finally {
      activeRequests.current -= 1;
      if (activeRequests.current <= 0) {
        activeRequests.current = 0;
        setBusy(false);
      }
    }
  }

  const fieldErrors = useMemo(() => {
    const map: Record<string, string> = {};
    for (const error of preview?.resolved.errors ?? []) {
      if (!map[error.field]) map[error.field] = error.message;
    }
    return map;
  }, [preview]);

  const disabled = optionsError instanceof ApiError
    && (optionsError.status === 404 || optionsError.code === 'FEATURE_DISABLED');
  const normalized = preview?.resolved.ok ? preview.resolved.normalized : null;
  const derived = preview?.resolved.ok ? preview.resolved.derived : null;
  const abcWarnings = preview?.resolved.warnings.filter((warning) =>
    warning.code === 'ABC_PRICE_REVIEW_RECOMMENDED' || warning.code === 'LEGACY_ABC_CLASS_IGNORED') ?? [];
  const fixture = options?.context.classification.mode === 'fixture';

  return <div className="mcp-page">
    <PageHeader
      eyebrow="隔离预览 · 不写库"
      title="建料预览（测试）"
      description="按服务端当前规则解析并检查重复。只显示预览结果，不创建物料、不占号、不发 ERP。"
      actions={options ? <Badge tone={fixture ? 'orange' : 'blue'}>{fixture ? '示例分类' : '正式分类'}</Badge> : undefined}
    />

    {fixture && <div className="mcp-notice mcp-notice--warn">
      <b>示例分类，尚未用于正式建料。</b>
      当前服务端以示例树运行，仅用于演示与隔离测试；分类位置与候选目录都不是正式主数据。
    </div>}

    {loadingOptions && <div className="mcp-card"><p className="muted">正在读取预览选项…</p></div>}

    {!loadingOptions && optionsError !== null && <div className="mcp-card">
      <div className="mcp-notice mcp-notice--error">
        <b>{disabled ? '预览未启用' : '无法读取预览选项'}</b>
        <p>{errorText(optionsError)}</p>
        {!disabled && <Button variant="secondary" onClick={loadOptions}>重新加载</Button>}
      </div>
    </div>}

    {options && <>
      <section className="mcp-card">
        <SectionTitle title="申请信息" description="名称、规格、工程类型是主输入；单位与供应能力必须明确选择。" />
        <div className="mcp-grid">
          <div className="mcp-span2">
            <Field label="物料名称" required error={fieldErrors.name}>
              <Input aria-label="物料名称" value={form.name} onChange={(event) => change({ name: event.target.value })} placeholder="例：左舷推进器安装支架" />
            </Field>
          </div>
          <div className="mcp-span2">
            <Field label="规格型号" required error={fieldErrors.spec}>
              <Input aria-label="规格型号" value={form.spec} onChange={(event) => change({ spec: event.target.value })} placeholder="例：6061-T6 / 180×120×16 mm" />
            </Field>
          </div>
          <Field label="工程类型" required error={fieldErrors.engineeringTypeId} hint="决定编号前缀、位数与默认财务类别">
            <Select aria-label="工程类型" value={form.engineeringTypeId} onChange={(event) => changeType(event.target.value)}>
              <option value="">请选择</option>
              {options.engineeringTypes.map((type) => (
                <option key={type.id} value={type.id}>{type.name}（{type.code} / {type.digits} 位）</option>
              ))}
            </Select>
          </Field>
          {selectedType && selectedType.allowedFinancialCategories.length > 1 && (
            <Field label="财务类别（申请人改选）" hint={`可不手选，按工程类型默认 ${selectedType.defaultFinancialCategory} 类`}>
              <Select
                aria-label="财务类别（申请人改选）"
                value={form.financialCategoryOverride}
                onChange={(event) => change({
                  financialCategoryOverride: event.target.value,
                  supply: '',
                })}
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
            error={fieldErrors.categoryNodeId}
            hint={candidates.length === 1 ? `自动带出：${candidates[0].path}` : undefined}
            required={candidates.length > 1}
          >
            {candidates.length <= 1
              ? <div className="mcp-readonly">{candidates.length === 1 ? candidates[0].path : form.engineeringTypeId ? '该类型暂无可用末级分类' : '先选择工程类型'}</div>
              : <Select aria-label="技术分类" value={form.categoryNodeId} onChange={(event) => change({ categoryNodeId: event.target.value })}>
                <option value="">请选择（{candidates.length} 个候选）</option>
                {candidates.map((node) => <option key={node.nodeId} value={node.nodeId}>{node.path}</option>)}
              </Select>}
          </Field>

          <Field label="基本单位" required error={fieldErrors.unit} hint="七项法定单位，不默认">
            <Select aria-label="基本单位" value={form.unit} onChange={(event) => change({ unit: event.target.value })}>
              <option value="">请选择</option>
              {options.units.map((unit) => <option key={unit.code} value={unit.code}>{unit.name}（{unit.code}）</option>)}
            </Select>
          </Field>
          <Field label="供应能力" required error={fieldErrors.supply} hint={selectedType?.defaultFinancialCategory === 10 ? '半成品：外购按委外处理' : undefined}>
            <Select aria-label="供应能力" value={form.supply} onChange={(event) => change({ supply: event.target.value })}>
              <option value="">请选择</option>
              {supplyOptions.map((supply) => <option key={supply} value={supply}>{supply}</option>)}
            </Select>
          </Field>
          <Field label="参考单价" error={fieldErrors.priceText} hint="人民币含税每基本单位；可留空表示未知；价格不自动改 ABC">
            <Input aria-label="参考单价" value={form.priceText} onChange={(event) => change({ priceText: event.target.value })} placeholder="例：1200 或 ¥1,200" inputMode="decimal" />
          </Field>
          <Field
            label="ABC / 追溯等级（人工选择）"
            hint={form.engineeringTypeId === 'T03' || form.engineeringTypeId === 'T07'
              ? `默认 ${defaultAbc ?? 'B'}；需要逐件追溯时申请人选 A`
              : '不手选时按财务类别默认；需要逐件追溯时申请人选 A；价格只提示复核'}
          >
            <Select aria-label="ABC 人工选择" value={form.manualAbc} onChange={(event) => change({ manualAbc: event.target.value })}>
            <option value="">{effectiveFinancialCategory !== null ? `不手选（按财务类别 ${effectiveFinancialCategory} 默认 ${defaultAbc}）` : '不手选（按财务类别默认）'}</option>
              {options.abcOptions.map((item) => <option key={item.value} value={item.value}>{item.value}（{item.meaning}）</option>)}
            </Select>
          </Field>
        </div>

        <details className="mcp-optional" open={false}>
          <summary>补充信息（图号 / 品牌 / 旧编码 / 备注，可留空）</summary>
          <div className="mcp-grid">
            <Field label="图号"><Input value={form.drawingNo} onChange={(event) => change({ drawingNo: event.target.value })} /></Field>
            <Field label="图号版本"><Input value={form.drawingVersion} onChange={(event) => change({ drawingVersion: event.target.value })} /></Field>
            <Field label="品牌 / 供应商"><Input value={form.brand} onChange={(event) => change({ brand: event.target.value })} /></Field>
            <Field label="旧编码"><Input value={form.legacyCode} onChange={(event) => change({ legacyCode: event.target.value })} /></Field>
            <div className="mcp-span2">
              <Field label="备注"><Input value={form.remark} onChange={(event) => change({ remark: event.target.value })} /></Field>
            </div>
          </div>
        </details>

        <div className="mcp-actions">
          <Button onClick={submit} loading={busy} disabled={busy}>生成预览</Button>
          <Button variant="secondary" onClick={reset} disabled={busy}>重置</Button>
          <span className="muted">仅预览，不创建物料</span>
        </div>
        {staleNotice && !busy && <p className="hint">输入已修改，上一次预览已失效；请重新生成。</p>}
      </section>

      {previewError !== null && <section className="mcp-card">
        <div className="mcp-notice mcp-notice--error">
          <b>预览失败</b>
          <p>{errorText(previewError)}</p>
        </div>
      </section>}

      {preview && <>
        <section className="mcp-card">
          <SectionTitle title="预览结果" description="由服务端按当前规则解析；不是创建获准，也不代表查重通过。" />
          <div className="mcp-badges">
            <Badge tone={preview.resolved.ok ? 'green' : 'red'}>{preview.resolved.ok ? '字段校验通过' : '存在字段错误'}</Badge>
            <Badge tone={duplicateTone(preview.duplicate.status)}>{duplicateLabel(preview.duplicate.status)}</Badge>
            <Badge tone="gray">仅预览 / 不可提交</Badge>
          </div>

          {!preview.resolved.ok && <div className="mcp-errors">
            {preview.resolved.errors.map((error, index) => <p key={`${error.field}-${error.code}-${index}`}>
              <b>{error.field || '输入'}</b>：{error.message} <span className="mono muted">{error.code}</span>
            </p>)}
          </div>}
          {abcWarnings.length > 0 && <div className="mcp-notice mcp-notice--warn">
            {abcWarnings.map((warning) => <p key={`${warning.code}-${warning.message}`}>
              <b>{warning.code === 'ABC_PRICE_REVIEW_RECOMMENDED' ? '价格复核提示' : '兼容提示'}</b>：{warning.message}
            </p>)}
          </div>}

          {normalized && derived && <div className="mcp-result">
            <div className="mcp-kv">
              <div><span>名称</span><b>{normalized.name}</b></div>
              <div><span>规格型号</span><b>{normalized.spec}</b></div>
              <div><span>工程类型</span><b>{normalized.engineeringType.name}（{normalized.engineeringType.code} / {normalized.engineeringType.digits} 位）</b></div>
              <div><span>技术分类</span><b>{normalized.category ? normalized.category.path : '—'}{normalized.category?.source === 'auto' ? '（自动带出）' : ''}</b></div>
              <div><span>基本单位</span><b>{normalized.unit ? `${normalized.unit.name}（${normalized.unit.code}）` : '—'}</b></div>
              <div><span>供应能力</span><b>{normalized.supply.effective}{normalized.supply.converted ? `（原输入 ${normalized.supply.input}，已归一）` : ''}</b></div>
              <div><span>财务类别</span><b>{normalized.financialCategory.value}（{normalized.financialCategory.source === 'override' ? '申请人改选' : '类型默认'}）</b></div>
              <div><span>ABC / 追溯</span><b>{normalized.abc.effective}（{normalized.abc.source === 'manual' ? '人工选择' : '财务类别默认'}）{normalized.abc.priceReviewRequired ? ' · 需复核' : ''}</b><em>{normalized.abc.reason}</em></div>
              <div><span>参考单价</span><b>{normalized.price.status === 'unknown' ? '未知（留空）' : normalized.price.amount ?? '—'}</b></div>
              <div><span>是否资产</span><b>{derived.asset ? '是' : '否'}</b></div>
              <div><span>初始成熟度</span><b>{derived.maturityInitial ?? '不适用'}</b></div>
              <div><span>物料属性</span><b>{derived.materialAttribute ?? '—'}</b></div>
              <div><span>编号示例</span><b className="mono">{normalized.numberSample.value}</b><em>示例，不占号</em></div>
              <div><span>号池</span><b className="mono">{normalized.numberSample.poolKey}</b>{normalized.numberSample.sharedPool ? <em>共池</em> : null}</div>
            </div>

            <div className="mcp-subsection">
              <h3>ERP 目标（业务规则，不代表租户已验证）</h3>
              <table className="mcp-table">
                <thead><tr><th>字段</th><th>值</th><th>业务状态</th><th>租户状态</th></tr></thead>
                <tbody>
                  {derived.erpTarget.fields.map((field) => <tr key={field.field}>
                    <td title={field.field}>{ERP_FIELD_LABELS[field.field] ?? field.field}</td>
                    <td>{field.value || '—'}</td>
                    <td>{field.businessStatus === 'confirmed' ? '业务已确认' : '待确认'}</td>
                    <td>{field.tenantStatus === 'verified' ? '租户已验证' : field.tenantStatus === 'not_applicable' ? '不适用' : '租户未验证'}</td>
                  </tr>)}
                </tbody>
              </table>
              <p className="hint">本条 ERP 任务：未完成（预览不写 ERP）。业务已确认 ≠ 租户已验证 ≠ 本条已处理。</p>
            </div>

            {normalized.optional && Object.values(normalized.optional).some(Boolean) && <div className="mcp-subsection">
              <h3>补充信息</h3>
              <div className="mcp-kv">
                {normalized.optional.drawingNo && <div><span>图号</span><b>{normalized.optional.drawingNo}</b></div>}
                {normalized.optional.drawingVersion && <div><span>图号版本</span><b>{normalized.optional.drawingVersion}</b></div>}
                {normalized.optional.brand && <div><span>品牌 / 供应商</span><b>{normalized.optional.brand}</b></div>}
                {normalized.optional.legacyCode && <div><span>旧编码</span><b>{normalized.optional.legacyCode}</b></div>}
                {normalized.optional.remark && <div><span>备注</span><b>{normalized.optional.remark}</b></div>}
              </div>
            </div>}
          </div>}
        </section>

        <section className="mcp-card">
          <SectionTitle title="查重" description={preview.duplicate.comparison} />
          <div className="mcp-badges">
            <Badge tone={duplicateTone(preview.duplicate.status)}>{duplicateLabel(preview.duplicate.status)}</Badge>
            <Badge tone="gray">覆盖：部分（{preview.duplicate.coverage}）</Badge>
            <Badge tone="gray">历史：不可核</Badge>
          </div>
          <p className="muted">检查范围：{preview.duplicate.checkedScope}；已扫描 {preview.duplicate.scannedRows} 行。</p>
          {preview.duplicate.status === 'unavailable' && <p className="mcp-notice mcp-notice--warn">{preview.duplicate.unavailableReason}</p>}
          {preview.duplicate.hits.length > 0 && <table className="mcp-table">
            <thead><tr><th>ID</th><th>料号</th><th>名称</th><th>规格</th><th>状态</th></tr></thead>
            <tbody>
              {preview.duplicate.hits.map((hit) => <tr key={hit.materialId}>
                <td className="mono">{hit.materialId}</td>
                <td className="mono">{hit.matCode ?? '—'}</td>
                <td>{hit.name}</td>
                <td>{hit.spec}</td>
                <td>{hit.status}</td>
              </tr>)}
            </tbody>
          </table>}
          {preview.duplicate.hasRestrictedConflict && <p className="mcp-notice mcp-notice--warn">
            另有不可读对象命中，已阻断；其 ID、料号、名称与数量均不显示。
          </p>}
          <ul className="mcp-limits">
            {preview.duplicate.limitations.map((item) => <li key={item}>{item}</li>)}
          </ul>
          <p className="hint">没有当前命中不代表全库通过；本轮不覆盖历史版本，也不做模糊相似推荐。</p>
        </section>

        <section className="mcp-card">
          <SectionTitle title="权限与版本" description="每次请求重新判定；不缓存跨用户授权结果。" />
          <div className="mcp-kv">
            <div><span>建料权限</span><b>{preview.permissions.canCreate ? '有（material.create）' : '无'}</b></div>
            <div><span>归属目录</span><b>{preview.permissions.folder.status === 'not_evaluated' ? '未评估（未指定目录）' : preview.permissions.folder.status === 'allowed' ? '可用' : '不可用'}</b>{preview.permissions.folder.reason && <em>{preview.permissions.folder.reason}</em>}</div>
            <div><span>可提交</span><b>否（仅预览）</b></div>
            <div><span>规则版本</span><b className="mono">{preview.context.ruleset.version}</b><em>{shortDigest(preview.context.ruleset.digest)}</em></div>
            <div><span>代码版本</span><b className="mono">{preview.context.ruleset.moduleVersion}</b></div>
            <div><span>分类来源</span><b>{preview.context.classification.mode === 'fixture' ? '示例分类（未批准）' : preview.context.classification.approved ? '已批准映射' : '未批准'}</b>{preview.context.classification.note && <em>{preview.context.classification.note}</em>}</div>
            <div><span>分类快照</span><b className="mono">{preview.context.classification.snapshot.version}</b><em>{shortDigest(preview.context.classification.snapshot.digest)}</em></div>
            <div><span>输入摘要</span><b className="mono">{shortDigest(preview.inputDigest)}</b><em>用于提交时比对，不等于创建凭据</em></div>
          </div>
        </section>
      </>}
    </>}
  </div>;
}
