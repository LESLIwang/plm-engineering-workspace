import { useState } from 'react';
import { FileText, GitBranch, Package, Search, ArrowRightLeft, PackageOpen, Scale, Merge, BarChart3 } from 'lucide-react';
import { api } from '../api';
import { useApi } from '../hooks';
import { Badge, Button, DataTable, Field, Input, Select } from '../components/ui';
import { PageHeader } from '../components/ui';
import { AsyncBoundary, useAction } from './common';

 

const MODULES = [
  { key: 'quality', label: '质量看板', icon: BarChart3, what: '看主数据质量指标的当前值，不替代业务审批。', source: '/md/quality/metrics', limit: '指标按当前库计算；period 为统计期间。' },
  { key: 'audit', label: '审计', icon: FileText, what: '按对象与动作查变更留痕，回答“谁在什么时候改了什么”。', source: '/md/audit', limit: '只读；不提供修改或删除留痕。' },
  { key: 'changes', label: '变更单', icon: GitBranch, what: '按物料查变更单号、类型、状态与原因。', source: '/md/materials/:id/changes', limit: '需先输入物料 ID；不在此页发起变更。' },
  { key: 'suite', label: '套件', icon: Package, what: '按 BOM 展开销售套件，核对组件与库存件标记。', source: '/md/boms/:id/expand-suite', limit: '需先输入 BOM ID；只展开，不修改 BOM。' },
  { key: 'usage', label: '反查', icon: Search, what: '按物料反查被哪些 BOM 引用，定位影响范围。', source: '/md/materials/:id/usage/flat', limit: '需先输入物料 ID；按当前可读对象返回。' },
  { key: 'mbom', label: 'MBOM', icon: ArrowRightLeft, what: '把 EBOM 转为 MBOM，供制造侧使用。', source: '/md/boms/:id/convert-mbom', limit: '写操作；本页只按 BOM ID 触发，不批量。' },
  { key: 'package', label: '包装', icon: PackageOpen, what: '查销售套件 BOM 对应的包装 BOM。', source: '/md/boms/:id/packages', limit: '需先输入销售套件 BOM ID；只读。' },
  { key: 'reconcile', label: '对账', icon: Scale, what: '把 ERP 物料清单与 PLM 已发号做差异核对。', source: '/md/reconcile', limit: '手工粘贴清单，不直连真实 ERP。' },
  { key: 'merge', label: '归并', icon: Merge, what: '查疑似重复物料与相似项，供人工判断合并。', source: '/md/merge/candidates', limit: '只列候选；合并动作不在本页自动执行。' },
] as const;

type ModuleKey = typeof MODULES[number]['key'];

export default function DataCenterPage() {
  const [active, setActive] = useState<ModuleKey>('quality');
  const meta = MODULES.find((item) => item.key === active)!;
  return <div className="wb-home admin-shell">
    <aside className="wb-home-tree" aria-label="数据中心模块">
      <div className="wb-pane-head"><h2>数据中心</h2><span className="wb-home-count">{MODULES.length} 个模块</span></div>
      <div className="wb-pane-scroll admin-list">
        {MODULES.map((item) => {
          const Icon = item.icon;
          return <button key={item.key} type="button" className="admin-list-row" aria-selected={active === item.key} data-dc-module={item.key} onClick={() => setActive(item.key)}>
            <span className="admin-avatar" aria-hidden><Icon size={13} /></span>
            <span className="admin-list-copy"><strong>{item.label}</strong><span>{item.what}</span></span>
          </button>;
        })}
      </div>
    </aside>

    <section className="wb-home-main" aria-label="数据中心内容">
      <PageHeader eyebrow="系统管理 · 数据中心" title={meta.label} description={meta.what} />
      <nav className="wb-home-crumbs" aria-label="当前位置"><span>数据中心</span><span aria-hidden> / </span><span aria-current="page">{meta.label}</span></nav>
      <div className="admin-dc-panel">
        {active === 'quality' && <QualityPanel />}
        {active === 'audit' && <AuditPanel />}
        {active === 'changes' && <ChangesPanel />}
        {active === 'suite' && <SuitePanel />}
        {active === 'usage' && <UsagePanel />}
        {active === 'mbom' && <MbomPanel />}
        {active === 'package' && <PackagePanel />}
        {active === 'reconcile' && <ReconcilePanel />}
        {active === 'merge' && <MergePanel />}
      </div>
    </section>

    <aside className="wb-home-detail" aria-label="模块说明">
      <div className="wb-pane-head"><h2>模块说明</h2><span className="wb-home-count">当前</span></div>
      <div className="wb-home-detail-body">
        <div className="admin-role-head"><div><h3>{meta.label}</h3><code>{meta.key}</code></div><Badge tone="gray">只读优先</Badge></div>
        <p className="admin-role-desc">{meta.what}</p>
        <div className="admin-verdict is-ok"><FileText size={16} /><div><strong>数据来源</strong><span className="mono">{meta.source}</span></div></div>
        <p className="admin-note">{meta.limit}</p>
        <p className="admin-note">数据中心是主数据治理的支撑区，不替代 Home／物料库／流程中心的主流程；无数据的模块不再铺一张空表。</p>
      </div>
    </aside>
  </div>;
}

const QUALITY_LABELS: Record<string, string> = {
  dup_check_coverage: '查重覆盖率',
  a_level_completeness: 'A 档完整率',
  duplicate_rate: '重复率',
  naming_compliance: '命名合规率',
  b_level_completeness: 'B 档完整率',
};

// 质量看板
function QualityPanel() {
  const metrics = useApi<any>('/md/quality/metrics');
  return <AsyncBoundary loading={metrics.loading} error={metrics.error} retry={() => void metrics.reload()}>
    <div className="metrics-grid">
      {metrics.data && Object.entries(metrics.data).filter(([k]) => k !== 'period').map(([key, value]) => (
        <div className="metric-card" key={key}>
          <div className="metric-label">{QUALITY_LABELS[key] ?? key.replaceAll('_', ' ')}</div>
          <div className="metric-value">{String(value)}%</div>
        </div>
      ))}
      {metrics.data?.period && <p className="admin-note">统计期间：{metrics.data.period}</p>}
    </div>
  </AsyncBoundary>;
}

// 审计
function AuditPanel() {
  const audit = useApi<any[]>('/md/audit');
  return <AsyncBoundary loading={audit.loading} error={audit.error} retry={() => void audit.reload()}>
    <DataTable
      rows={audit.data ?? []}
      rowKey={(row) => row.id}
      columns={[
        { key: 'entity_type', title: '对象', render: (row) => `${row.entity_type}#${row.entity_id}` },
        { key: 'action', title: '动作', render: (row) => row.action },
        { key: 'operator', title: '操作人', render: (row) => row.operator ?? '—' },
        { key: 'created_at', title: '时间', render: (row) => row.created_at },
      ]}
    />
  </AsyncBoundary>;
}

// 变更单
function ChangesPanel() {
  const [matId, setMatId] = useState('');
  const changes = useApi<any[]>(matId ? `/md/materials/${matId}/changes` : null);
  return <>
    <Field label="物料 ID"><Input value={matId} onChange={(e) => setMatId(e.target.value)} placeholder="输入物料 ID 查询变更单" /></Field>
    {matId && <AsyncBoundary loading={changes.loading} error={changes.error} retry={() => void changes.reload()}>
      <DataTable
        rows={changes.data ?? []}
        rowKey={(row) => row.id}
        columns={[
          { key: 'change_no', title: '变更单号', render: (row) => row.change_no },
          { key: 'change_type', title: '类型', render: (row) => row.change_type },
          { key: 'status', title: '状态', render: (row) => <Badge>{row.status}</Badge> },
          { key: 'reason', title: '原因', render: (row) => row.reason ?? '—' },
        ]}
      />
    </AsyncBoundary>}
  </>;
}

// 套件
function SuitePanel() {
  const [bomId, setBomId] = useState('');
  const items = useApi<any[]>(bomId ? `/md/boms/${bomId}/expand-suite` : null);
  return <>
    <Field label="BOM ID"><Input value={bomId} onChange={(e) => setBomId(e.target.value)} placeholder="输入 BOM ID 展开套件" /></Field>
    {bomId && <AsyncBoundary loading={items.loading} error={items.error} retry={() => void items.reload()}>
      <DataTable
        rows={items.data ?? []}
        rowKey={(row) => row.mat_id}
        columns={[
          { key: 'mat_code', title: '编码', render: (row) => row.mat_code },
          { key: 'mat_name', title: '名称', render: (row) => row.mat_name },
          { key: 'qty', title: '数量', render: (row) => row.qty },
          { key: 'is_stock_item', title: '库存件', render: (row) => row.is_stock_item ? <Badge tone="green">是</Badge> : <Badge tone="gray">否</Badge> },
        ]}
      />
    </AsyncBoundary>}
  </>;
}

// 引用反查
function UsagePanel() {
  const [matId, setMatId] = useState('');
  const usage = useApi<any[]>(matId ? `/md/materials/${matId}/usage/flat` : null);
  return <>
    <Field label="物料 ID"><Input value={matId} onChange={(e) => setMatId(e.target.value)} placeholder="输入物料 ID 反查引用" /></Field>
    {matId && <AsyncBoundary loading={usage.loading} error={usage.error} retry={() => void usage.reload()}>
      <DataTable
        rows={usage.data ?? []}
        rowKey={(row) => row.bom_id}
        columns={[
          { key: 'bom_no', title: 'BOM', render: (row) => row.bom_no },
          { key: 'parent_mat_name', title: '父项', render: (row) => row.parent_mat_name },
          { key: 'qty', title: '用量', render: (row) => row.qty },
          { key: 'path', title: '路径', render: (row) => row.path },
        ]}
      />
    </AsyncBoundary>}
  </>;
}

// MBOM
function MbomPanel() {
  const [bomId, setBomId] = useState('');
  const { pending, run } = useAction();
  async function convert() {
    if (!bomId) return;
    await run(() => api.post(`/md/boms/${bomId}/convert-mbom`, {}), 'MBOM 已生成', () => setBomId(''));
  }
  return <Field as="group" label="EBOM ID">
    <Input value={bomId} onChange={(e) => setBomId(e.target.value)} placeholder="输入 EBOM ID 转换为 MBOM" />
    <Button onClick={() => void convert()} disabled={!bomId} loading={pending}>转换为 MBOM</Button>
  </Field>;
}

// 包装 BOM
function PackagePanel() {
  const [suiteId, setSuiteId] = useState('');
  const packages = useApi<any[]>(suiteId ? `/md/boms/${suiteId}/packages` : null);
  return <>
    <Field label="销售套件 BOM ID"><Input value={suiteId} onChange={(e) => setSuiteId(e.target.value)} placeholder="输入销售套件 BOM ID 查询包装" /></Field>
    {suiteId && <AsyncBoundary loading={packages.loading} error={packages.error} retry={() => void packages.reload()}>
      <DataTable
        rows={packages.data ?? []}
        rowKey={(row) => row.id}
        columns={[
          { key: 'bom_no', title: 'BOM', render: (row) => row.bom_no },
          { key: 'bom_type', title: '类型', render: (row) => row.bom_type },
          { key: 'version', title: '版本', render: (row) => row.version },
          { key: 'status', title: '状态', render: (row) => <Badge>{row.status}</Badge> },
        ]}
      />
    </AsyncBoundary>}
  </>;
}

 
function ReconcilePanel() {
  const [erpData, setErpData] = useState('');
  const { pending, run } = useAction();
  const [result, setResult] = useState<any>(null);
  async function reconcile() {
    const erpMaterials = erpData.split('\n').filter(Boolean).map((line) => {
      const [code, name] = line.split(',');
      return { mat_code: code?.trim(), mat_name: name?.trim() ?? '' };
    });
    const res = await api.post('/md/reconcile', { erp_materials: erpMaterials });
    setResult(res);
  }
  return <>
    <Field label="ERP 物料（每行：编码,名称）">
      <textarea value={erpData} onChange={(e) => setErpData(e.target.value)} rows={5} style={{ width: '100%' }} placeholder="10000007701,螺钉A&#10;10000007702,螺钉B" />
    </Field>
    <Button onClick={() => void reconcile()} loading={pending}>对账</Button>
    {result && (
      <div className="card panel" style={{ marginTop: 16 }}>
        <p>PLM 已发号：{result.plm_count}，ERP 物料：{result.erp_count}</p>
        <p>PLM 有而 ERP 无：{result.plm_only.length} 条</p>
        <p>ERP 有而 PLM 无：{result.erp_only.length} 条</p>
      </div>
    )}
  </>;
}

// 归并
function MergePanel() {
  const candidates = useApi<any[]>('/md/merge/candidates');
  return <AsyncBoundary loading={candidates.loading} error={candidates.error} retry={() => void candidates.reload()}>
    <DataTable
      rows={candidates.data ?? []}
      rowKey={(row) => row.mat_id}
      columns={[
        { key: 'mat_code', title: '编码', render: (row) => row.mat_code },
        { key: 'mat_name', title: '名称', render: (row) => row.mat_name },
        { key: 'mat_spec', title: '规格', render: (row) => row.mat_spec },
        { key: 'reason', title: '疑似原因', render: (row) => row.reason },
        { key: 'similar', title: '相似数', render: (row) => row.similar.length },
      ]}
    />
  </AsyncBoundary>;
}
