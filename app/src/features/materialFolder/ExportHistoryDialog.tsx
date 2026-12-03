import { useEffect, useRef, useState } from 'react';
import { Download, Info } from 'lucide-react';
import { Button, Modal } from '../../components/ui';
import { classifyError } from '../workspace/errors';
import { download, formatBytes, formatDateTime } from '../../api';
import { materialFolderApi, type ErpExportSummary } from './api';

 
const TEMPLATE_LABEL: Record<string, string> = {
  'pdm_mftbom-236': '金蝶 ERP 模板',
  'hierarchy-v1': 'BOM 层级表',
  // 11 列内部清单不再作为新导出格式，历史记录沿用后端写入的 'drill'
  drill: '内部清单（11 列·历史）',
  'drill-11col': '内部清单（11 列·历史）',
};

function templateLabel(template: string | null): string {
  if (!template) return '历史清单（未标模板）';
  return TEMPLATE_LABEL[template] ?? template;
}

export default function ExportHistoryDialog({
  open, onClose, materialId, revisionId, parentLabel,
}: {
  open: boolean;
  onClose: () => void;
  materialId: number;
  revisionId: number;
  parentLabel: string;
}) {
  const [items, setItems] = useState<ErpExportSummary[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = async () => {
    const mine = ++seq.current;
    setLoading(true); setError(null);
    try {
      const data = await materialFolderApi.erpExports(materialId, revisionId);
      if (mine === seq.current) setItems(data.items ?? []);
    } catch (caught) {
      const info = classifyError(caught);
      if (mine === seq.current) setError(info.detail || info.title);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setItems(null);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, materialId, revisionId]);

  async function doDownload(item: ErpExportSummary) {
    if (busyId !== null) return;
    setBusyId(item.id); setError(null);
    try {
      await download(
        materialFolderApi.erpExportUrl(materialId, revisionId, item.id),
        item.fileName,
      );
    } catch (caught) {
      const info = classifyError(caught);
      setError(info.detail || info.title);
    } finally { setBusyId(null); }
  }

  return <Modal
    open={open}
    onClose={onClose}
    title="导出记录"
    description={`${parentLabel} · 已生成的历史文件可按权限原样重下；不重新计算、不改动 PLM BOM。`}
    wide
    portal
    footer={<Button size="sm" variant="ghost" onClick={() => void load()} disabled={loading}>刷新</Button>}
  >
    {loading && !items && <p className="mf-hint">正在读取导出记录…</p>}
    {error && <div className="notice danger" data-testid="export-history-error"><Info size={14} /><span>{error}</span></div>}
    {items && items.length === 0 && <p className="mf-hint" data-testid="export-history-empty">
      本版本还没有导出记录。
    </p>}
    {items && items.length > 0 && <>
      <div className="notice" data-testid="export-history-note" style={{ marginBottom: 8 }}>
        <Info size={14} />
        <span>
          重新下载只比对存档字节与记录的 sha256，不重算、不要求重新确认；权限仍按「能读该 BOM」判定。
        </span>
      </div>
      <div style={{ maxHeight: 400, overflow: 'auto' }}>
        <table className="mf-erp-table" data-testid="export-history-table">
          <thead>
            <tr><th>时间</th><th>格式</th><th>文件</th><th>行数</th><th>大小</th><th>操作者</th><th /></tr>
          </thead>
          <tbody>
            {items.map((item) => <tr key={item.id} data-testid={`export-history-row-${item.id}`}>
              <td>{formatDateTime(item.exportedAt)}</td>
              <td>{templateLabel(item.template)}</td>
              <td className="mono" style={{ maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {item.fileName}
              </td>
              <td>{item.rowCount}</td>
              <td>{formatBytes(item.fileSize)}</td>
              <td>{item.operator}</td>
              <td>
                <Button size="sm" variant="ghost" loading={busyId === item.id}
                  onClick={() => void doDownload(item)}
                  data-testid={`export-history-download-${item.id}`}>
                  <Download size={12} />重下
                </Button>
              </td>
            </tr>)}
          </tbody>
        </table>
      </div>
      {items.some((item) => item.note) && <ul className="mf-erp-warnings" style={{ marginTop: 8 }}>
        {items.filter((item) => item.note).map((item) => <li key={`note-${item.id}`}>
          <Info size={12} />#{item.id}：{item.note}
        </li>)}
      </ul>}
    </>}
  </Modal>;
}
