import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, FileSearch, Search } from 'lucide-react';
import type { BomVersion, ControlledDocument, Deviation, Ecn, MaterialListResult, Product, Release, SwitchEvent, TrialBatch } from '../../shared/types';
import { api, ApiError } from '../api';
import { Badge, Button, PageHeader, SearchInput } from '../components/ui';
import { navigate } from '../components/Layout';
import { AsyncBoundary } from './common';
import type { V2ListItem } from './materialLibraryV2/types';

type Result = { id: string; type: string; title: string; subtitle: string; status?: string; link: string };
const matches = (query: string, ...values: unknown[]) => values.join(' ').toLowerCase().includes(query.toLowerCase());
async function visibleData<T>(path: string, empty: T): Promise<T> {
  try { return await api.get<T>(path); }
  catch (error) {
    // 一个模块无权查看或已退役，不应让其他有权查看的检索结果全部消失。
    if (error instanceof ApiError && (error.status === 403 || error.status === 410 || error.code === 'FEATURE_DISABLED')) return empty;
    throw error;
  }
}

export default function SearchPage({ route }: { route: string }) {
  const routeQuery = new URLSearchParams(route.split('?')[1]).get('q')?.trim() ?? '';
  const [input, setInput] = useState(routeQuery);
  const [results, setResults] = useState<Result[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => setInput(routeQuery), [routeQuery]);

  const search = useCallback(async () => {
    if (!routeQuery) { setResults([]); return; }
    setLoading(true); setError(null);
    try {
      const [materials, v2Materials, boms, switches, releases, ecns, deviations, documents, batches, products] = await Promise.all([
        visibleData<{ items: any[] }>(`/md/search?keyword=${encodeURIComponent(routeQuery)}&only_active=false`, { items: [] }), visibleData<{ items: V2ListItem[] }>(`/md/v2/materials?q=${encodeURIComponent(routeQuery)}&limit=100`, { items: [] }), visibleData<BomVersion[]>('/bom-versions', []), visibleData<SwitchEvent[]>('/switches', []),
        visibleData<Release[]>('/releases', []), visibleData<Ecn[]>('/ecns', []), visibleData<Deviation[]>('/deviations', []),
        visibleData<ControlledDocument[]>('/documents', []), visibleData<TrialBatch[]>('/batches', []), visibleData<Product[]>('/products', []),
      ]);
      const found: Result[] = [];
      const unifiedIds = new Set(v2Materials.items.map(row => row.materialId));
      (materials.items ?? []).filter(row => !unifiedIds.has(row.id)).forEach(row => found.push({ id: `material-${row.id}`, type: '物料', title: `${row.mat_code ?? '待取号'} · ${row.mat_name}`, subtitle: `${row.mat_spec} · ${row.mat_type}`, status: row.status, link: `/ledger?id=${row.id}` }));
      (v2Materials.items ?? []).forEach((row) => found.push({ id: `material-v2-${row.materialId}`, type: '物料', title: `${row.plmNo ?? '待取号'} · ${row.displayName ?? ''}`, subtitle: row.displaySpec ?? '', status: row.status, link: `/material-v2?id=${row.materialId}` }));
      boms.filter(row => matches(routeQuery, row.code, row.version, row.productCode, row.productName, row.packageNo, row.sourceEcn)).forEach(row => found.push({ id: `bom-${row.id}`, type: '清单版本', title: `${row.productCode} · ${row.version}`, subtitle: `${row.code} · ${row.packageNo || row.productName || ''}`, status: row.status, link: `/boms?id=${row.id}` }));
      switches.filter(row => matches(routeQuery, row.switchNo, row.fmNo, row.materialName, row.fromNumber, row.toNumber)).forEach(row => found.push({ id: `switch-${row.id}`, type: '切换单', title: row.switchNo, subtitle: `${row.fmNo} · ${row.fromNumber} → ${row.toNumber}`, status: row.status, link: '/switches' }));
      releases.filter(row => matches(routeQuery, row.releaseNo, row.objectCode, row.objectVersion, row.packageNo, row.recipients)).forEach(row => found.push({ id: `release-${row.id}`, type: '发放单', title: row.releaseNo, subtitle: `${row.objectCode} · ${row.objectVersion} · ${row.recipients}`, status: row.status, link: '/releases' }));
      ecns.filter(row => matches(routeQuery, row.ecnNo, row.reason, row.content, row.oldVersion, row.newVersion)).forEach(row => found.push({ id: `ecn-${row.id}`, type: '变更单', title: row.ecnNo, subtitle: `${row.oldVersion} → ${row.newVersion || '待定'} · ${row.reason}`, status: row.status, link: '/ecns' }));
      deviations.filter(row => matches(routeQuery, row.deviationNo, row.batchNo, row.packageNo, row.fmNo, row.materialName, row.content)).forEach(row => found.push({ id: `deviation-${row.id}`, type: '偏离单', title: row.deviationNo, subtitle: `${row.batchNo} · ${row.fmNo} · ${row.materialName}`, status: row.status, link: '/deviations' }));
      documents.filter(row => matches(routeQuery, row.documentNo, row.name, row.version, row.fileName, row.fmNo)).forEach(row => found.push({ id: `document-${row.id}`, type: '文件', title: `${row.documentNo} · ${row.name}`, subtitle: `${row.version} · ${row.fileName}`, status: row.status, link: `/documents?document=${row.id}` }));
      batches.filter(row => matches(routeQuery, row.batchNo, row.productName)).forEach(row => found.push({ id: `batch-${row.id}`, type: '试产批次', title: row.batchNo, subtitle: `${row.productName} · 第 ${row.trialRound} 轮`, status: row.batchStatus, link: '/products' }));
      products.filter(row => matches(routeQuery, row.code, row.name, row.owner)).forEach(row => found.push({ id: `product-${row.id}`, type: '产品', title: `${row.code} · ${row.name}`, subtitle: `${row.productLine} · ${row.owner}`, status: row.status, link: '/products' }));
      setResults(found);
    } catch (cause) { setError(cause instanceof Error ? cause : new Error('搜索失败')); }
    finally { setLoading(false); }
  }, [routeQuery]);
  useEffect(() => { void search(); }, [search]);

  const groups = useMemo(() => Array.from(results.reduce((map, result) => {
    const group = map.get(result.type) ?? []; group.push(result); map.set(result.type, group); return map;
  }, new Map<string, Result[]>()).entries()), [results]);

  function submit() { if (input.trim()) navigate(`/search?q=${encodeURIComponent(input.trim())}`); }
  return <>
    <PageHeader eyebrow="全局检索" title="跨业务搜索" description="一次检索物料、双料号、清单版本、发布包和各类业务单号。" />
    <div style={{ maxWidth: 720, marginBottom: 24 }}><SearchInput value={input} onChange={setInput} onSubmit={submit} placeholder="输入 FM、01/03 料号、ERP 料号、版本、发布包或业务单号" /></div>
    {!routeQuery ? <div className="card state-card"><FileSearch size={26} /><h3>输入关键字开始检索</h3><p>搜索会读取本地工作区的真实业务数据，不会上传至外部服务。</p></div> : <AsyncBoundary loading={loading} error={error} retry={() => void search()}><div className="summary-strip"><span>搜索词<strong>{routeQuery}</strong></span><span>匹配结果<strong>{results.length} 条</strong></span></div>{groups.length ? <div style={{ display: 'grid', gap: 16 }}>{groups.map(([type, rows]) => <section className="card panel" key={type}><div className="section-title"><div><h2>{type}</h2><p>{rows.length} 条匹配记录</p></div></div><div className="priority-list">{rows.map(result => <button className="priority-item" key={result.id} onClick={() => navigate(result.link)} style={{ borderLeft: 0, borderRight: 0, borderTop: 0, background: 'transparent', textAlign: 'left', width: '100%' }}><span className="priority-marker low"><Search size={13} /></span><span className="priority-copy"><strong>{result.title}</strong><span>{result.subtitle}</span></span>{result.status && <Badge>{result.status}</Badge>}<ArrowUpRight size={14} color="#9aa39e" /></button>)}</div></section>)}</div> : <div className="card empty-state"><FileSearch size={26} /><h3>未找到匹配记录</h3><p>请检查编号是否完整，或尝试物料名称、规格等更短的关键字。</p><Button variant="secondary" size="sm" onClick={() => setInput('')}>清空后重新输入</Button></div>}</AsyncBoundary>}
  </>;
}
