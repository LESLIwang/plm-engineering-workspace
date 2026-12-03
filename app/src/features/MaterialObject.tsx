import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FileText, FolderClosed, FolderOpen, GitBranch, Package } from 'lucide-react';
import type { ControlledDocument, Material, MaterialRevision } from '../../shared/types';
import { useApi } from '../hooks';
import { Badge } from '../components/ui';
import { AsyncBoundary } from './common';
import { useTabs } from '../components/tabs';

type NodeKey = string;

const MATURITY_LABEL: Record<string, string> = { T1: 'T1 原型机', T2: 'T2 试产', T3: 'T3 量产' };

/** 上级零组件条目：谁用了我、用的是哪个版本、用多少 */
type UsedInEntry = {
  lineId: number;
  parentMaterialId: number;
  parentMaterialNo: string | null;
  parentName: string;
  parentLabel: string;
  revisionId: number;
  revisionNo: string | null;
  maturity: string | null;
  qty: number;
  unit: string;
  reference: string | null;
  domain: string | null;
  level: number;
  released: boolean;
};

/**
 * 料号对象页：按版本组织的虚拟文件夹树。
 * 有版本号的文件夹是已发布版本（冻结只读）；没有版本号的是修改中（可改）。
 */
export default function MaterialObjectPage({ route }: { route: string }) {
  const id = Number(new URLSearchParams(route.split('?')[1]).get('id')) || null;
  const material = useApi<Material>(id ? `/materials/${id}` : null);
  const documents = useApi<ControlledDocument[]>(id ? '/documents' : null);
  // 「关联零组件」改为读物料级 BOM 反查：能显示到具体版本与用量，不再是产品级快照
  const usedIn = useApi<UsedInEntry[]>(id ? `/materials/${id}/used-in` : null);

  const [expanded, setExpanded] = useState<Set<NodeKey>>(new Set(['root']));
  const [selected, setSelected] = useState<NodeKey>('overview');

  const revisions = material.data?.revisions ?? [];
  const edit = revisions.find((item) => !item.revisionNo);
  const released = revisions.filter((item) => item.revisionNo);
  const docs = (documents.data ?? []).filter((item) => item.materialId === id);

  const toggle = (key: NodeKey) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  const folderChildren = useMemo(() => ['物料信息单', 'BOM', '技术文档', '关联文档', '关联零组件'], []);

  function renderFolder(key: NodeKey, label: string, meta: string, options: { locked: boolean }) {
    const isOpen = expanded.has(key);
    return <div className="obj-folder" key={key}>
      <div className={`obj-row ${selected === key ? 'active' : ''}`} onClick={() => { toggle(key); setSelected(key); }}>
        {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {isOpen ? <FolderOpen size={15} /> : <FolderClosed size={15} />}
        <span className="obj-label">{label}</span>
        {meta && <span className={`obj-meta ${options.locked ? 'locked' : ''}`}>{meta}</span>}
      </div>
      {isOpen && <div className="obj-children">
        {folderChildren.map((child) => {
          const childKey = `${key}/${child}`;
          return <div
            key={childKey}
            className={`obj-row leaf ${selected === childKey ? 'active' : ''}`}
            onClick={() => setSelected(childKey)}
          >
            {child === 'BOM' ? <GitBranch size={13} /> : child === '关联零组件' ? <Package size={13} /> : <FileText size={13} />}
            <span className="obj-label">{child}</span>
          </div>;
        })}
      </div>}
    </div>;
  }

  if (!id) return <div className="empty-state"><h3>未指定料号</h3><p>请从物料库双击一行打开。</p></div>;

  return <AsyncBoundary loading={material.loading} error={material.error} retry={() => void material.reload()}>
    {!material.data ? null : <>
      <div className="obj-header">
        <div>
          <h1 className="mono">{material.data.materialNo ?? '待取号'}</h1>
          <p>{material.data.name} · {material.data.spec || '无规格'}</p>
        </div>
        <div className="obj-badges">
          <Badge>{material.data.lifecycle}</Badge>
          <Badge tone="gray">{material.data.categoryName ?? '—'}</Badge>
          {material.data.latestRevision && <Badge tone="green">{material.data.latestRevision}-{material.data.latestMaturity}</Badge>}
        </div>
      </div>

      <div className="obj-layout">
        <aside className="obj-tree">
          {edit && renderFolder('edit', `${material.data.materialNo ?? '待取号'} ${material.data.name}`, '修改中 · 可改', { locked: false })}
          {released.length === 0 && !edit && (
            <p className="muted" style={{ fontSize: 12, padding: '8px 10px' }}>尚无版本。提交取号并发布后会生成 A010。</p>
          )}
          {released.map((revision: MaterialRevision) => renderFolder(
            `rev-${revision.id}`,
            `${material.data!.materialNo}/${revision.revisionNo} ${material.data!.name}`,
            `${revision.maturity ?? ''} · 冻结`,
            { locked: true },
          ))}
        </aside>

        <section className="obj-content">
          <ObjectPanel
            selected={selected}
            material={material.data}
            edit={edit}
            revisions={released}
            documents={docs}
            usedIn={usedIn.data ?? []}
          />
        </section>
      </div>
    </>}
  </AsyncBoundary>;
}

function ObjectPanel({ selected, material, edit, revisions, documents, usedIn }: {
  selected: NodeKey;
  material: Material;
  edit?: MaterialRevision;
  revisions: MaterialRevision[];
  documents: ControlledDocument[];
  usedIn: UsedInEntry[];
}) {
  const leaf = selected.split('/')[1];
  const { open } = useTabs();

  const openParent = (entry: UsedInEntry) => open({
    kind: 'object',
    title: entry.parentMaterialNo ? `${entry.parentMaterialNo} ${entry.parentName}` : entry.parentName,
    route: `/object?id=${entry.parentMaterialId}`,
    closable: true,
  });

  if (leaf === '物料信息单') {
    const revisionId = selected.split('/')[0];
    const revision = revisionId === 'edit' ? edit : revisions.find((item) => `rev-${item.id}` === revisionId);
    return <>
      <h2>物料信息单</h2>
      <dl className="key-values obj-kv">
        <dt>料号</dt><dd className="mono">{material.materialNo ?? '尚未取号'}</dd>
        <dt>名称</dt><dd>{material.name}</dd>
        <dt>规格型号</dt><dd>{revision?.spec || material.spec || '—'}</dd>
        <dt>分类</dt><dd>{material.categoryName}</dd>
        <dt>级别</dt><dd>{material.level}</dd>
        <dt>供应属性</dt><dd>{material.supplyType}</dd>
        <dt>单位</dt><dd>{material.unit}</dd>
        <dt>单价</dt><dd>{material.unitPrice == null ? '—' : `¥ ${material.unitPrice}`}</dd>
        <dt>归属人</dt><dd>{material.owner}</dd>
        <dt>版本</dt><dd>{revision?.revisionNo ?? '修改中'}{revision?.maturity ? ` · ${MATURITY_LABEL[revision.maturity]}` : ''}</dd>
        {revision?.releasedAt && <><dt>发布于</dt><dd>{revision.releasedAt} · {revision.releasedBy ?? '—'}</dd></>}
      </dl>
    </>;
  }

  if (leaf === 'BOM') {
    // 这里以前直接把「版本 id」当「BOM id」传给新的 BOM 编辑器 —— 两个是不同的编号空间，
    // 结果要么查不到、要么查到别的物料的 BOM。BOM 归属新模块（md_bom_header），
    // 入口统一放在「物料台账」里，由那里按父项查/建，不再凭 id 猜。
    return <div className="empty-state">
      <h3>BOM 已移到「物料台账」</h3>
      <p>新版 BOM 按物料组织，请在「物料台账」里找到该物料，点操作列的「BOM」按钮打开。</p>
    </div>;
  }

  if (leaf === '技术文档' || leaf === '关联文档') {
    return <>
      <h2>{leaf}</h2>
      {leaf === '关联文档' && <p className="muted" style={{ fontSize: 12 }}>当前仅覆盖直接关联到本物料的文档；跨物料关联在后续版本补充。</p>}
      {documents.length === 0
        ? <div className="empty-state" style={{ padding: '28px 0' }}><h3>暂无文档</h3><p>在资料库中上传并关联到本物料后，会出现在这里。</p></div>
        : <div className="obj-doc-list">
          {documents.map((document) => (
            <div className="obj-doc" key={document.id}>
              <FileText size={14} />
              <div>
                <strong>{document.name}</strong>
                <span>{document.documentNo} · {document.version} · {document.documentType}</span>
              </div>
              <Badge>{document.status}</Badge>
            </div>
          ))}
        </div>}
    </>;
  }

  if (leaf === '关联零组件') {
    const working = usedIn.filter((entry) => !entry.released);
    const released = usedIn.filter((entry) => entry.released);
    const renderRow = (entry: UsedInEntry) => (
      <div className="obj-doc used-in-row" key={entry.lineId} onClick={() => openParent(entry)} role="button" tabIndex={0}
        onKeyDown={(event) => { if (event.key === 'Enter') openParent(entry); }}>
        <Package size={14} />
        <div>
          <strong>{entry.parentLabel} · {entry.parentName}</strong>
          <span>
            用量 {entry.qty}{entry.unit}
            {entry.reference ? ` · 位号 ${entry.reference}` : ''}
            {entry.domain ? ` · ${entry.domain}` : ''}
            {` · 位于第 ${entry.level} 层`}
          </span>
        </div>
        <Badge tone={entry.released ? 'green' : 'orange'}>{entry.released ? '已发布' : '修改中'}</Badge>
      </div>
    );

    return <>
      <h2>关联零组件</h2>
      <p className="muted" style={{ fontSize: 12 }}>
        反查所有用到本物料的上级组件。这里指的是<strong>上级</strong>——即 BOM 中含有本物料的那一层，不含下级子件。
      </p>
      {usedIn.length === 0
        ? <div className="empty-state" style={{ padding: '28px 0' }}>
          <h3>没有被引用</h3>
          <p>该物料尚未出现在任何上级组件的 BOM 中。它可能是最顶层产品，或还没被搭进结构。</p>
        </div>
        : <>
          {working.length > 0 && <>
            <h3 className="used-in-title">修改中（{working.length}）</h3>
            <div className="obj-doc-list">{working.map(renderRow)}</div>
          </>}
          {released.length > 0 && <>
            <h3 className="used-in-title">已发布（{released.length}）</h3>
            <div className="obj-doc-list">{released.map(renderRow)}</div>
          </>}
        </>}
    </>;
  }

  return <>
    <h2>{material.materialNo ?? material.name}</h2>
    <p className="muted">在左侧展开一个版本文件夹，查看其中的物料信息单、BOM、技术文档与关联关系。</p>
    <dl className="key-values obj-kv">
      <dt>当前状态</dt><dd>{material.lifecycle}</dd>
      <dt>版本数</dt><dd>{revisions.length}</dd>
      <dt>修改中</dt><dd>{edit ? '有编辑态' : '无'}</dd>
      <dt>归属人</dt><dd>{material.owner}</dd>
    </dl>
  </>;
}
