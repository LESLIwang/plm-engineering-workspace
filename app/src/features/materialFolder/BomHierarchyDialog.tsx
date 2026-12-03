import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Download, Info } from 'lucide-react';
import { Button, Modal } from '../../components/ui';
import { classifyError } from '../workspace/errors';
import { downloadPost } from '../../api';
import { materialFolderApi, type BomHierarchyView } from './api';
import { revisionMaturityText } from '../revisionPresentation';

 
export default function BomHierarchyDialog({
  open, onClose, materialId, revisionId, parentLabel,
}: {
  open: boolean;
  onClose: () => void;
  materialId: number;
  revisionId: number;
  parentLabel: string;
}) {
  const [view, setView] = useState<BomHierarchyView | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = async () => {
    const mine = ++seq.current;
    setLoading(true); setError(null);
    try {
      const data = await materialFolderApi.bomHierarchyPreview(materialId, revisionId);
      if (mine === seq.current) setView(data);
    } catch (caught) {
      if (mine === seq.current) setError(classifyError(caught).detail || classifyError(caught).title);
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
    if (!view || busy) return;
    setBusy(true); setError(null);
    try {
      await downloadPost(
        materialFolderApi.bomHierarchyExportUrl(materialId, revisionId),
        { format: 'hierarchy' },
        `BOM层级表-${view.parent.displayNo}-${view.parent.revisionLabel ?? revisionId}.xlsx`,
      );
    } catch (caught) {
      setError(classifyError(caught).detail || classifyError(caught).title);
    } finally { setBusy(false); }
  }

  return <Modal
    open={open}
    onClose={onClose}
    title="BOM 层级表（讲解用，不是 ERP 模板）"
    description={`${parentLabel} · 按实际 BOM 逐父子路径展开；同一组件在不同父项下重复出现时各占一行。`}
    wide
    portal
    footer={<>
      <Button size="sm" variant="ghost" onClick={() => void load()} disabled={loading || busy}>刷新预览</Button>
      <Button size="sm" onClick={() => void doDownload()} disabled={!view || loading || busy} loading={busy}
        data-testid="bom-hierarchy-download">
        <Download size={13} />下载层级表 Excel
      </Button>
    </>}
  >
    {loading && !view && <p className="mf-hint">正在展开 BOM 层级…</p>}
    {error && <div className="notice danger" data-testid="bom-hierarchy-error"><Info size={14} /><span>{error}</span></div>}
    {view && <>
      <div className="notice" data-testid="bom-hierarchy-note" style={{ marginBottom: 8 }}>
        <Info size={14} />
        <span>
          <b>讲解用表格</b>：含层级/父子标识、PLM 号、具体版本、该行成熟度、逐行 ERP 编码、名称规格、用量单位与已有位号；
          成熟度只取该行明确修订自己的 T1/T2/T3，缺失写“成熟度缺失”，不从 ERP 码或同料最新版推断；
          未绑定行明确写“未绑定”，不借同料其他版本或 PLM 号顶替；
          不作 ERP 导入，也不改变 PLM 工程 BOM。只列已发布父版本的冻结 BOM。
        </span>
      </div>
      <div className="mf-erp-meta" data-testid="bom-hierarchy-meta">
        <span><b>父项</b> {view.parent.displayNo} {view.parent.name} / {view.parent.revisionLabel ?? '—'}</span>
        <span data-testid="bom-hierarchy-maturity"><b>成熟度</b> {revisionMaturityText(view.parent.maturity)}</span>
        <span><b>层级</b> {view.summary.maxLevel}</span>
        <span><b>行数</b> {view.summary.total}</span>
        <span><b>ERP 已绑定</b> {view.summary.erpBound}</span>
        <span><b>未绑定</b> {view.summary.erpUnbound}</span>
        <span><b>重复组件行</b> {view.summary.repeatedComponents}</span>
      </div>
      {view.warnings.length > 0 && <ul className="mf-erp-warnings" data-testid="bom-hierarchy-warnings">
        {view.warnings.map((item) => <li key={item}><AlertTriangle size={12} />{item}</li>)}
      </ul>}
      <div style={{ maxHeight: 420, overflow: 'auto', marginTop: 8 }}>
        <table className="mf-erp-table" data-testid="bom-hierarchy-table">
          <thead>
            <tr>
              <th>层级</th><th>父子</th><th>PLM 号</th><th>版本</th><th>成熟度</th><th>ERP 编码</th><th>名称</th><th>规格</th>
              <th>用量</th><th>累计</th><th>单位</th><th>位号</th>
            </tr>
          </thead>
          <tbody>
            {view.rows.map((row, index) => <tr key={`${row.path}-${index}`}
              style={{ fontWeight: row.kind === 'parent' ? 600 : 400 }}>
              <td className="mono">{row.level}</td>
              <td>{row.kind === 'parent' ? '父' : '子'}</td>
              <td className="mono" style={{ paddingLeft: 8 + row.level * 14 }}>{row.displayNo}</td>
              <td>{row.revisionLabel ?? '—'}</td>
              <td style={{ whiteSpace: 'nowrap' }} data-testid={`bom-hierarchy-maturity-${index}`}>{revisionMaturityText(row.maturity)}</td>
              <td className="mono" style={{ whiteSpace: 'nowrap' }}>{row.erpCode ?? '未绑定'}</td>
              <td>{row.name}</td>
              <td>{row.spec}</td>
              <td>{row.qty ?? ''}</td>
              <td>{row.accumulatedQty ?? ''}</td>
              <td>{row.unit}</td>
              <td>{row.positionText || ''}</td>
            </tr>)}
          </tbody>
        </table>
      </div>
    </>}
  </Modal>;
}
