import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Download, Info } from 'lucide-react';
import { Button, Modal } from '../../components/ui';
import { classifyError } from '../workspace/errors';
import { downloadPost } from '../../api';
import { materialFolderApi, type KingdeeBomView } from './api';
import { revisionMaturityText } from '../revisionPresentation';

 
export default function KingdeeBomDialog({
  open, onClose, materialId, revisionId, parentLabel,
}: {
  open: boolean;
  onClose: () => void;
  materialId: number;
  revisionId: number;
  parentLabel: string;
}) {
  const [view, setView] = useState<KingdeeBomView | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = async () => {
    const mine = ++seq.current;
    setLoading(true); setError(null);
    try {
      const data = await materialFolderApi.kingdeeBomPreview(materialId, revisionId);
      if (mine === seq.current) setView(data);
    } catch (caught) {
      const info = classifyError(caught);
      if (mine === seq.current) setError(info.detail || info.title);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setView(null);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, materialId, revisionId]);

  async function doDownload() {
    if (!view || busy || view.blockers.length > 0) return;
    setBusy(true); setError(null);
    try {
      await downloadPost(
        materialFolderApi.kingdeeBomExportUrl(materialId, revisionId),
        { format: 'kingdee' },
        `金蝶BOM引入-${view.parent.displayNo}-${view.parent.revisionLabel ?? revisionId}.xlsx`,
      );
    } catch (caught) {
      const info = classifyError(caught);
      setError(info.detail || info.title);
    } finally { setBusy(false); }
  }

  const ready = Boolean(view) && view!.blockers.length === 0;

  return <Modal
    open={open}
    onClose={onClose}
    title="金蝶 BOM 模板（pdm_mftbom · 236 字段）"
    description={`${parentLabel} · 按原厂 pdm_mftbom 236 字段模板生成；供物料管理员线下补填后导入，不推送、不排队、不写金蝶。`}
    wide
    portal
    footer={<>
      <Button size="sm" variant="ghost" onClick={() => void load()} disabled={loading || busy}>刷新预览</Button>
      <Button size="sm" onClick={() => void doDownload()} disabled={!ready || loading || busy} loading={busy}
        data-testid="kingdee-bom-download">
        <Download size={13} />下载金蝶模板 Excel
      </Button>
    </>}
  >
    {loading && !view && <p className="mf-hint">正在按金蝶模板整理…</p>}
    {error && <div className="notice danger" data-testid="kingdee-bom-error"><Info size={14} /><span>{error}</span></div>}
    {view && <>
      {view.offline && <div className="notice danger" data-testid="kingdee-bom-offline" style={{ marginBottom: 8 }}>
        <AlertTriangle size={14} />
        <span>
          <b>仅供线下替换</b>：{view.notes[0]} 文件名为「-线下替换」，不得作为推送或排队的依据。
        </span>
      </div>}

      <div className="mf-erp-meta" data-testid="kingdee-bom-meta">
        <span><b>父项</b> {view.parent.displayNo} {view.parent.name} / {view.parent.revisionLabel ?? '—'}</span>
        <span data-testid="kingdee-bom-maturity"><b>成熟度</b> {revisionMaturityText(view.parent.maturity)}</span>
        <span><b>产品编码</b> {view.parent.erpCode ?? '缺'}</span>
        <span><b>子项</b> {view.lines.length} 行</span>
        <span><b>模板</b> {view.template.name} / {view.template.version} / {view.template.fieldCount} 列</span>
      </div>

      {view.blockers.length > 0 && <div className="notice danger" data-testid="kingdee-bom-blockers">
        <AlertTriangle size={14} />
        <span>
          <b>还不能生成文件（{view.blockers.length} 项）</b>
          <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
            {view.blockers.map((item, i) => <li key={`${item.message}-${i}`}>{item.message}</li>)}
          </ul>
        </span>
      </div>}

      {view.fillIns.length > 0 && <div className="notice danger" data-testid="kingdee-bom-fillins" style={{ marginBottom: 8 }}>
        <AlertTriangle size={14} />
        <span>
          <b>导出后仍需线下补填 {view.fillIns.length} 项（文件会照常生成）</b>
          <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
            {view.fillIns.map((item) => <li key={item.column} data-testid={`kingdee-fill-${item.column}`}>
              <b>{item.column} 列 {item.label}</b>
              {item.impact === 'blocks_import' ? '（不补则导入会被拒）' : '（不确认会导致业务行为错）'}：{item.action}
              {item.verify && <div style={{ color: '#8a3a2a', marginTop: 2 }}>需验证：{item.verify}</div>}
            </li>)}
          </ul>
        </span>
      </div>}

      {view.highRisk.length > 0 && <div className="notice" data-testid="kingdee-bom-highrisk" style={{ marginBottom: 8 }}>
        <Info size={14} />
        <span>
          <b>以下 {view.highRisk.length} 项取自原厂样例、模板未规定，且会影响生产计算或物权，请确认</b>
          <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
            {view.highRisk.map((item) => <li key={item.column}>
              <b>{item.column} {item.label} = {item.value}</b>：{item.note}
            </li>)}
          </ul>
          <div style={{ marginTop: 4 }}>
            其余 {view.sampleImpact.length - view.highRisk.length} 项为分类/开关类，不改变数量计算（明细见字段映射文档）。
          </div>
        </span>
      </div>}

      <div className="notice" data-testid="kingdee-bom-unmapped" style={{ marginBottom: 8 }}>
        <Info size={14} />
        <span>
          <b>不写入模板的 PLM 字段</b>：
          {view.unmapped.map((item) => `${item.field}（${item.reason.split('；')[0]}）`).join('；')}
        </span>
      </div>

      <div style={{ maxHeight: 360, overflow: 'auto', marginTop: 8 }}>
        <table className="mf-erp-table" data-testid="kingdee-bom-table">
          <thead>
            <tr>
              <th>#</th><th>子项编码</th><th>名称</th><th>规格型号</th>
              <th>用量</th><th>BOM 单位</th><th>GG 编码</th><th>GH 名称</th><th>位号（仅 PLM）</th>
            </tr>
          </thead>
          <tbody>
            {view.lines.map((line) => <tr key={line.no}>
              <td className="mono">{line.no}</td>
              <td className="mono">{line.erpCode ?? '缺'}</td>
              <td>{line.name}</td>
              <td>{line.spec}</td>
              <td>{line.qty}</td>
              <td>{line.unit}</td>
              <td className="mono" title={line.unitIssue ?? undefined}>{line.unitCode ?? '待补'}</td>
              <td title={line.unitIssue ?? undefined}>{line.unitName ?? '待补'}</td>
              <td>{line.positions || ''}</td>
            </tr>)}
          </tbody>
        </table>
      </div>

      <ul className="mf-erp-warnings" data-testid="kingdee-bom-notes" style={{ marginTop: 8 }}>
        {view.notes.map((note) => <li key={note}><Info size={12} />{note}</li>)}
      </ul>
    </>}
  </Modal>;
}
