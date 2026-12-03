import { useState } from 'react';
import { Clipboard, Columns, Layout, RefreshCw, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useApi } from '../hooks';
import { Badge, Button, PageHeader } from '../components/ui';
import { AsyncBoundary, useAction } from './common';
import './admin/admin.css';

type ClipboardItem = { id: number; item_type: string; item_id: number; source: string };
type ViewConfig = { id: number; view_key: string; name: string; config: string; is_default: number };
type Section = 'clipboard' | 'columns' | 'layout';

const SECTIONS: Array<{ key: Section; label: string; icon: typeof Clipboard; what: string }> = [
  { key: 'clipboard', label: '剪贴板', icon: Clipboard, what: '只暂存“位置引用”，不复制对象本体；粘贴才写目标目录。' },
  { key: 'columns', label: '列配置', icon: Columns, what: '保存物料台账的列方案；本版只读取和删除已有方案。' },
  { key: 'layout', label: '布局偏好', icon: Layout, what: '三栏宽度与右栏折叠的本地偏好，自动记忆。' },
];

/** 工作区设置：左侧分区，中间当前设置，右侧影响与状态；不再用旧 Tabs 平铺。 */
export default function WorkspaceSettingsPage() {
  const [section, setSection] = useState<Section>('clipboard');
  const { pending, run } = useAction();
  const clipboard = useApi<ClipboardItem[]>('/md/clipboard');
  const viewConfigs = useApi<ViewConfig[]>('/md/view-configs/material-ledger');
  const layout = useApi<{ value: string } | null>('/md/layout/three-column');

  const active = SECTIONS.find((item) => item.key === section)!;
  const layoutValue = (() => {
    try { return layout.data?.value ? JSON.parse(layout.data.value) : null; } catch { return null; }
  })();

  async function clearClipboard() {
    await run(() => api.post('/md/clipboard/clear', {}), '剪贴板已清空', () => { void clipboard.reload(); });
  }

  async function removeFromClipboard(itemType: string, itemId: number) {
    await run(() => api.post('/md/clipboard/remove', { item_type: itemType, item_id: itemId }), '已移除', () => { void clipboard.reload(); });
  }

  async function deleteViewConfig(id: number) {
    await run(() => api.delete(`/md/view-configs/${id}`), '配置已删除', () => { void viewConfigs.reload(); });
  }

  return <div className="wb-home admin-shell">
    <aside className="wb-home-tree" aria-label="工作区设置分区">
      <div className="wb-pane-head"><h2>工作区设置</h2><span className="wb-home-count">3 项</span></div>
      <div className="wb-pane-scroll admin-list">
        {SECTIONS.map((item) => {
          const Icon = item.icon;
          const count = item.key === 'clipboard' ? clipboard.data?.length ?? 0 : item.key === 'columns' ? viewConfigs.data?.length ?? 0 : layout.data ? 1 : 0;
          return <button key={item.key} type="button" className="admin-list-row" aria-selected={section === item.key} onClick={() => setSection(item.key)}>
            <span className="admin-avatar" aria-hidden><Icon size={14} /></span>
            <span className="admin-list-copy"><strong>{item.label}</strong><span>{item.what}</span></span>
            <span className="admin-backup-kind">{count}</span>
          </button>;
        })}
      </div>
    </aside>

    <section className="wb-home-main" aria-label="工作区设置详情">
      <PageHeader
        eyebrow="系统管理 · 工作区设置"
        title={active.label}
        description={active.what}
        actions={<Button variant="secondary" onClick={() => { void clipboard.reload(); void viewConfigs.reload(); void layout.reload(); }}><RefreshCw size={15} />刷新</Button>}
      />
      <nav className="wb-home-crumbs" aria-label="当前位置"><span>系统管理</span><span aria-hidden> / </span><span aria-current="page">工作区设置</span></nav>

      {section === 'clipboard' && <AsyncBoundary loading={clipboard.loading} error={clipboard.error} retry={() => void clipboard.reload()}>
        <section className="admin-section">
          <div className="admin-section-head"><div><h2>剪贴板引用</h2><p>当前 {clipboard.data?.length ?? 0} 项；只存引用，粘贴时才写入目标目录。</p></div>
            <Button size="sm" variant="secondary" disabled={!clipboard.data?.length || pending} onClick={() => void clearClipboard()}><Trash2 size={13} />清空</Button></div>
          {clipboard.data?.length ? <div className="wb-home-table-wrap"><table className="wb-home-table">
            <thead><tr><th>类型</th><th>对象 ID</th><th>来源</th><th /></tr></thead>
            <tbody>{clipboard.data.map((row) => <tr key={row.id}>
              <td>{row.item_type}</td><td className="mono">{row.item_id}</td><td>{row.source}</td>
              <td className="text-right"><Button size="sm" variant="ghost" onClick={() => void removeFromClipboard(row.item_type, row.item_id)}>移除</Button></td>
            </tr>)}</tbody>
          </table></div> : <p className="admin-note">剪贴板为空。在 Home／资料库复制一个位置后，这里会显示引用。</p>}
        </section>
      </AsyncBoundary>}

      {section === 'columns' && <AsyncBoundary loading={viewConfigs.loading} error={viewConfigs.error} retry={() => void viewConfigs.reload()}>
        <section className="admin-section">
          <div className="admin-section-head"><div><h2>物料台账列方案</h2><p>本版只读取已有方案和删除；新建列方案的表单未在本段实现，不放假入口。</p></div><Badge>{viewConfigs.data?.length ?? 0} 个方案</Badge></div>
          {viewConfigs.data?.length ? <div className="wb-home-table-wrap"><table className="wb-home-table">
            <thead><tr><th>方案名</th><th>view key</th><th>默认</th><th /></tr></thead>
            <tbody>{viewConfigs.data.map((row) => <tr key={row.id}>
              <td>{row.name}</td><td className="mono">{row.view_key}</td><td>{row.is_default ? <Badge tone="green">默认</Badge> : '—'}</td>
              <td className="text-right"><Button size="sm" variant="ghost" onClick={() => void deleteViewConfig(row.id)}>删除</Button></td>
            </tr>)}</tbody>
          </table></div> : <p className="admin-note">还没有保存的列方案。等列方案表单实现后再从这里创建。</p>}
        </section>
      </AsyncBoundary>}

      {section === 'layout' && <AsyncBoundary loading={layout.loading} error={layout.error} retry={() => void layout.reload()}>
        <section className="admin-section">
          <div className="admin-section-head"><div><h2>三栏布局偏好</h2><p>当前账号的本地记忆；不改变其他账号的宽度。</p></div></div>
          {layoutValue ? <dl className="wb-detail-list admin-detail-list">
            {Object.entries(layoutValue).map(([key, value]) => <div key={key} style={{ display: 'contents' }}><dt>{key}</dt><dd className="mono">{typeof value === 'string' ? value : JSON.stringify(value)}</dd></div>)}
          </dl> : <p className="admin-note">使用默认布局：左栏与右栏按窗口宽度自动分配。</p>}
        </section>
      </AsyncBoundary>}
    </section>

    <aside className="wb-home-detail" aria-label="设置说明">
      <div className="wb-pane-head"><h2>影响与状态</h2></div>
      <div className="wb-home-detail-body">
        <div className="admin-role-head"><div><h3>{active.label}</h3><code>{section}</code></div><Badge tone="gray">本账号</Badge></div>
        <p className="admin-role-desc">{active.what}</p>
        <div className="admin-role-stats">
          <div><b>{clipboard.data?.length ?? 0}</b><span>剪贴板</span></div>
          <div><b>{viewConfigs.data?.length ?? 0}</b><span>列方案</span></div>
          <div><b>{layout.data ? 1 : 0}</b><span>布局记忆</span></div>
        </div>
        <p className="admin-note">这些设置只影响当前账号的界面与引用暂存，不改变物料、BOM、权限或服务端数据。</p>
        <p className="admin-note">列方案新建、列顺序编辑不在本段；保留已有方案的读取与删除，避免用假按钮占位。</p>
      </div>
    </aside>
  </div>;
}
