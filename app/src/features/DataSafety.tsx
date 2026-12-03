import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Database, FolderOpen, HardDriveDownload, RefreshCw, ShieldCheck, ShieldX } from 'lucide-react';
import type { DataInfo } from '../../shared/types';
import { api } from '../api';
import { useApi } from '../hooks';
import { Badge, Button, PageHeader, useToast } from '../components/ui';
import { useAuth } from '../auth';
import './admin/admin.css';

function formatBytes(bytes: number) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN');
}

type BackupEntry =
  | { key: string; kind: 'full'; name: string; at: string; bytes: number; dir: string }
  | { key: string; kind: 'snapshot'; name: string; at: string; bytes: number; dir?: undefined };

type VerifyState = { state: 'idle' | 'checking' | 'ok' | 'fail'; message?: string; checkedAt?: string };

 
export default function DataPage() {
  const info = useApi<DataInfo>('/system/data-info');
  const { toast } = useToast();
  const { user } = useAuth();
  const canBackup = Boolean(user?.isAdmin || user?.permissions.includes('system.backup'));
  const [pending, setPending] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [verify, setVerify] = useState<VerifyState>({ state: 'idle' });

  const data = info.data;
  const entries = useMemo<BackupEntry[]>(() => {
    const full = (data?.fullBackups ?? []).map((item) => ({
      key: `full:${item.name}`, kind: 'full' as const, name: item.name, at: item.at, bytes: item.bytes, dir: item.dir,
    }));
    const snapshots = (data?.backups ?? []).map((item) => ({
      key: `db:${item.name}`, kind: 'snapshot' as const, name: item.name, at: item.at, bytes: item.bytes,
    }));
    return [...full, ...snapshots].sort((a, b) => b.at.localeCompare(a.at) || b.name.localeCompare(a.name));
  }, [data]);

  useEffect(() => {
    if (selectedKey && entries.some((item) => item.key === selectedKey)) return;
    setSelectedKey(entries[0]?.key ?? null);
  }, [entries, selectedKey]);

  useEffect(() => {
    setVerify({ state: 'idle' });
  }, [selectedKey]);

  const selected = entries.find((item) => item.key === selectedKey) ?? null;
  const fullCount = data?.fullBackupCount ?? 0;
  const snapshotCount = data?.backupCount ?? 0;

  async function backupNow() {
    setPending(true);
    try {
      const result = await api.post<{ ok: boolean; message: string }>('/system/backup', {});
      toast(result.message, result.ok ? 'success' : 'error');
      await info.reload();
    } catch (error) {
      toast(error instanceof Error ? error.message : '备份失败', 'error');
    } finally {
      setPending(false);
    }
  }

  async function verifySelected() {
    if (!selected || selected.kind !== 'full') return;
    setVerify({ state: 'checking' });
    try {
      const result = await api.post<{ ok: boolean; message: string; checkedAt?: string }>('/system/backups/check', { name: selected.name });
      setVerify({ state: result.ok ? 'ok' : 'fail', message: result.message, checkedAt: result.checkedAt });
      toast(result.message, result.ok ? 'success' : 'error');
    } catch (error) {
      setVerify({ state: 'fail', message: error instanceof Error ? error.message : '核验失败' });
    }
  }

  return <div className="wb-home admin-shell">
    <aside className="wb-home-tree" aria-label="备份与快照">
      <div className="wb-pane-head">
        <h2>备份与快照</h2>
        <span className="wb-home-count">{entries.length} 个恢复点</span>
      </div>
      <div className="admin-filters">
        <span className="admin-list-legend"><ShieldCheck size={11} />完整 {fullCount}</span>
        <span className="admin-list-legend"><Database size={11} />快照 {snapshotCount}</span>
      </div>
      <div className="wb-pane-scroll admin-list">
        {entries.map((item) => <button
          key={item.key}
          type="button"
          className="admin-list-row admin-backup-row"
          aria-selected={item.key === selectedKey}
          data-backup-key={item.key}
          onClick={() => setSelectedKey(item.key)}
        >
          <span className={`admin-avatar ${item.kind === 'full' ? 'is-full' : ''}`} aria-hidden>
            {item.kind === 'full' ? <ShieldCheck size={14} /> : <Database size={14} />}
          </span>
          <span className="admin-list-copy">
            <strong>{item.name}</strong>
            <span>{formatTime(item.at)} · {formatBytes(item.bytes)}</span>
          </span>
          <span className={`admin-backup-kind ${item.kind === 'full' ? 'is-full' : ''}`}>{item.kind === 'full' ? '完整' : '仅库'}</span>
        </button>)}
        {!entries.length && <p className="wb-home-detail-empty">还没有备份。用右上角「立即全量备份」生成第一个可恢复点。</p>}
      </div>
    </aside>

    <section className="wb-home-main" aria-label="数据与备份详情">
      <PageHeader
        eyebrow="系统管理 · 数据"
        title="数据与备份"
        description="数据库与附件在固定数据区；换程序包、换解压目录不影响这里。恢复只在停服后按脚本执行。"
        actions={<>
          <Button variant="secondary" onClick={() => void info.reload()}><RefreshCw size={15} />刷新</Button>
          {canBackup && <Button loading={pending} onClick={() => void backupNow()}><HardDriveDownload size={15} />立即全量备份</Button>}
        </>}
      />
      <nav className="wb-home-crumbs" aria-label="当前位置">
        <span>系统管理</span><span aria-hidden> / </span><span aria-current="page">数据与备份</span>
      </nav>

      {info.error ? <div className="admin-section"><p className="admin-note">读取失败：{info.error.message}</p></div> : null}

      {data ? <>
        <div className="admin-kpi-grid">
          <div className="admin-kpi"><span>完整恢复点</span><b>{fullCount} 份</b><em>数据库 + 附件成对</em></div>
          <div className="admin-kpi"><span>数据库快照</span><b>{snapshotCount} 份</b><em>仅 plm.db，不含附件</em></div>
          <div className="admin-kpi"><span>最近完整备份</span><b>{data.lastFullBackupAt ? formatTime(data.lastFullBackupAt) : '尚未生成'}</b><em>{data.lastFullBackupAt ? '可作恢复点' : '先点右上角生成'}</em></div>
          <div className="admin-kpi"><span>结构版本</span><b>v{data.schemaVersion}</b><em>{formatTime(data.schemaUpdatedAt)}</em></div>
        </div>

        <section className="admin-section">
          <div className="admin-section-head">
            <div><h2>数据位置</h2><p>服务运行时不要直接覆盖 plm.db；WAL 里可能还有未合并的写入。</p></div>
          </div>
          <dl className="wb-detail-list admin-detail-list">
            <dt>数据根目录</dt><dd className="mono">{data.dataDir}</dd>
            <dt>数据库</dt><dd className="mono">{data.databasePath}</dd>
            <dt>主文件 / 日志</dt><dd>{formatBytes(data.databaseBytes)} / {formatBytes(data.walBytes)}</dd>
            <dt>附件目录</dt><dd className="mono">{data.uploadDir}</dd>
            <dt>备份目录</dt><dd className="mono">{data.backupDir}</dd>
          </dl>
        </section>

        <section className="admin-section">
          <div className="admin-section-head">
            <div><h2>记录规模</h2><p>只统计当前账号可见的文档与目录，不用全量数反推隐藏规模。</p></div>
          </div>
          <div className="admin-count-grid">
            <div><b>{data.counts.materials}</b><span>物料</span></div>
            <div><b>{data.counts.revisions}</b><span>物料版本</span></div>
            <div><b>{data.counts.products}</b><span>产品</span></div>
            <div><b>{data.counts.bomVersions}</b><span>清单版本</span></div>
            <div><b>{data.counts.documents}</b><span>文档</span></div>
            <div><b>{data.counts.audit}</b><span>变更留痕</span></div>
          </div>
          {data.sequences.length > 0 && <>
            <h3 className="admin-subtitle">料号流水（大于 1 表示确实发出过号）</h3>
            <div className="admin-seq">
              {data.sequences.map((item) => <span key={item.name} className={item.nextValue > 1 ? 'is-active' : ''}>
                {item.name} <b>{item.prefix}{String(item.nextValue).padStart(4, '0')}</b>
              </span>)}
            </div>
          </>}
        </section>
      </> : <div className="admin-section">正在读取数据位置…</div>}
    </section>

    <aside className="wb-home-detail" aria-label="恢复点详情">
      <div className="wb-pane-head">
        <h2>恢复点详情</h2>
        <span className="wb-home-count">{selected ? (selected.kind === 'full' ? '完整' : '仅数据库') : '—'}</span>
      </div>
      <div className="wb-home-detail-body">
        {selected ? <>
          <div className={`admin-backup-hero ${selected.kind === 'full' ? 'is-full' : 'is-snapshot'}`}>
            <div className="admin-backup-hero-head">
              <Badge tone={selected.kind === 'full' ? 'green' : 'gray'}>{selected.kind === 'full' ? '完整备份' : '数据库快照'}</Badge>
              <span>{formatBytes(selected.bytes)}</span>
            </div>
            <h3>{selected.name}</h3>
            <p>{formatTime(selected.at)}</p>
          </div>

          <dl className="wb-detail-list admin-detail-list">
            <dt>类型</dt><dd>{selected.kind === 'full' ? '数据库 + 附件（manifest 清单）' : '仅 plm.db 数据库快照'}</dd>
            <dt>位置</dt><dd className="mono">{selected.dir ?? data?.backupDir ?? '—'}</dd>
            <dt>生成时间</dt><dd>{formatTime(selected.at)}</dd>
            <dt>大小</dt><dd>{formatBytes(selected.bytes)}</dd>
          </dl>

          <div className="admin-verdict-block">
            <h3>能否恢复</h3>
            <div className={`admin-verdict ${selected.kind === 'full' ? 'is-ok' : 'is-warn'}`}>
              {selected.kind === 'full' ? <CheckCircle2 size={16} /> : <ShieldX size={16} />}
              <div>
                <strong>{selected.kind === 'full' ? '可完整恢复（需停服）' : '不能完整恢复'}</strong>
                <span>{selected.kind === 'full'
                  ? '数据库与附件成对保存；恢复后两者一致。'
                  : '这个快照只有数据库，不含附件；只能用于数据库排障。'}</span>
              </div>
            </div>
            <ul className="admin-check-list">
              <li><b>数据库</b><span>{selected.kind === 'full' ? '包含 plm.db' : '包含 plm.db'}</span></li>
              <li><b>附件</b><span>{selected.kind === 'full' ? '包含 uploads 全部文件' : '不包含'}</span></li>
              <li><b>清单</b><span>{selected.kind === 'full' ? '包含 manifest.json' : '无清单'}</span></li>
              <li><b>逐文件哈希</b><span>{selected.kind !== 'full' ? '不适用' : verify.state === 'ok' ? '已核验通过' : verify.state === 'fail' ? '核验未通过' : '尚未核验'}</span></li>
            </ul>
            {selected.kind === 'full' && <Button size="sm" variant="secondary" loading={verify.state === 'checking'} onClick={() => void verifySelected()}>
              <ShieldCheck size={13} />核验此备份
            </Button>}
            {verify.state !== 'idle' && verify.message && <p className={`admin-verify-msg ${verify.state === 'ok' ? 'is-ok' : verify.state === 'fail' ? 'is-fail' : ''}`}>
              {verify.state === 'checking' ? '正在逐文件核对清单与哈希…' : verify.message}
              {verify.checkedAt ? `（${formatTime(verify.checkedAt)}）` : ''}
            </p>}
          </div>

          <div className="admin-restore-block">
            <h3>恢复前检查</h3>
            <ol className="admin-steps">
              <li><b>先停服务</b><span>不要在运行中覆盖 plm.db；等进程完全退出。</span></li>
              <li><b>保留现数据</b><span>把当前数据目录整体改名备份，不删除原目录。</span></li>
              <li><b>按脚本恢复</b><span>运行 <code>node scripts/restore.mjs --help</code> 查看用法，再用完整包目录恢复。</span></li>
              <li><b>启动后复核</b><span>先看记录数、最近登录与附件是否一致，再交给业务使用。</span></li>
            </ol>
            <p className="admin-note">恢复只在停服后执行；界面不提供在线覆盖，也不把“有备份文件”当成“已经能恢复”。</p>
          </div>
        </> : <div className="wb-home-detail-empty">选择一个恢复点，查看它包含什么、能否恢复。</div>}
      </div>
    </aside>
  </div>;
}
