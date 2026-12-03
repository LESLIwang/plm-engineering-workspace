import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Download, FileSpreadsheet, RotateCcw } from 'lucide-react';
import type { MaterialImportPreview, MaterialImportResult, MaterialImportRow } from '../../../shared/types';
import { api, download } from '../../api';
import { Button, Modal } from '../../components/ui';
import { FolderPicker } from './FolderPicker';
import { newRequestId } from './folders';

type Props = {
  open: boolean;
  onClose: () => void;
  onImported: () => void;
  notify: (message: string, tone?: 'success' | 'error') => void;
};

const cell = (row: MaterialImportRow, key: string) => row.values[key] ?? '';

function verdict(row: MaterialImportRow) {
  if (row.errors.length) return { tone: 'bad' as const, text: row.errors[0] };
  if (row.duplicate) return { tone: 'warn' as const, text: '库内已有同名同规格物料' };
  return { tone: 'good' as const, text: '可导入' };
}

export function MaterialImportModal({ open, onClose, onImported, notify }: Props) {
  const [preview, setPreview] = useState<MaterialImportPreview | null>(null);
  const [fileName, setFileName] = useState('');
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<MaterialImportResult | null>(null);
  // 缺资产时的一次性确认：**每次提交都要重新勾**，不做"记住这个选择"
  const [assetConfirmed, setAssetConfirmed] = useState(false);
   
  const [folderId, setFolderId] = useState<number | null>(null);
  const [folderRequired, setFolderRequired] = useState(false);
  const [requestId, setRequestId] = useState(newRequestId);
  const handleFolderPolicy = useCallback((policy: 'compat' | 'require' | null) => {
    setFolderRequired(policy === 'require');
  }, []);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) return;
    setPreview(null); setFileName(''); setError(''); setResult(null);
    setBusy(false); setAssetConfirmed(false); setFolderId(null); setRequestId(newRequestId());
  }, [open]);

  async function handleFile(file?: File | null) {
    if (!file) return;
    if (!/\.xlsx$/i.test(file.name)) { setError('只支持 .xlsx：请在 Excel 里另存为「Excel 工作簿(*.xlsx)」后再导入'); return; }
    setBusy(true); setError(''); setResult(null);
    const form = new FormData();
    form.append('file', file);
    try {
      const data = await api.upload<MaterialImportPreview>('/md/materials/import/preview', form);
      setPreview(data); setFileName(file.name);
      setAssetConfirmed(false);
      // 换了一批文件就是另一批对象：编号必须换
      setRequestId(newRequestId());
    } catch (cause) {
      setPreview(null);
      setError(cause instanceof Error ? cause.message : '解析失败');
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  }

  async function commit() {
    if (!preview) return;
    const rows = preview.rows.filter((row) => !row.errors.length).map((row) => ({ rowNo: row.rowNo, values: row.values }));
    if (!rows.length) { setError('没有可以导入的行'); return; }
    // 服务端要求显式确认时才带这个键；不然它会把"缺资产"当成"用户已经同意按非资产"
    if (preview.asset?.needs_confirm && !assetConfirmed) {
      setError('还有行没有「是否为固定资产」，请先勾选确认，或在模板里把这些行补成 是/否');
      return;
    }
     
    if (folderRequired && folderId === null) {
      setError('请先选择这一批要归到哪个管理目录：导入只建草稿，归属必须显式指定');
      return;
    }
    setBusy(true); setError('');
    try {
      const data = await api.post<MaterialImportResult>('/md/materials/import/commit', {
        duplicateMode: 'skip', rows, confirm_asset_default: assetConfirmed,
        ...(folderId === null ? {} : { folder_id: folderId, request_id: requestId }),
      });
      setResult(data);
      setPreview(null);
      notify(`已导入 ${data.imported} 条物料${data.numbered ? `，分配料号 ${data.numbered} 个` : ''}`
        + (data.asset_defaulted ? `，其中 ${data.asset_defaulted} 条按非固定资产` : ''));
      onImported();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '导入失败');
    } finally {
      setBusy(false);
    }
  }

  const importable = preview?.summary.importable ?? 0;
  const effective = preview ? importable - preview.summary.duplicate : 0;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Excel 导入物料"
      description="导入当前物料台账（MD）的草稿。同名同规格跳过，不覆盖已有数据；正式料号仍由ERP发号并反传。"
      wide
      footer={<>
        <Button variant="secondary" onClick={onClose}>关闭</Button>
        {preview && <Button variant="ghost" onClick={() => { setPreview(null); setFileName(''); }}><RotateCcw size={14} />重选文件</Button>}
        {preview && (
          <Button
            loading={busy}
            disabled={effective <= 0 || Boolean(preview.asset?.needs_confirm && !assetConfirmed)}
            title={preview.asset?.needs_confirm && !assetConfirmed ? '先勾选缺失资产的确认' : undefined}
            onClick={commit}
          >确认导入 {effective} 行</Button>
        )}
        {!preview && result && <Button onClick={onClose}>完成</Button>}
      </>}
    >
      {result ? (
        <div className="import-done">
          <CheckCircle2 size={26} />
          <h3>导入完成</h3>
          <p>新建 {result.created} 条 · 更新 {result.updated} 条 · 分配料号 {result.numbered} 个{result.skipped ? ` · 跳过 ${result.skipped} 行` : ''}</p>
        </div>
      ) : !preview ? (
        <>
          <div
            className={`import-drop ${dragging ? 'is-dragging' : ''}`}
            onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => { event.preventDefault(); setDragging(false); void handleFile(event.dataTransfer.files?.[0]); }}
            onClick={() => inputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') inputRef.current?.click(); }}
          >
            <FileSpreadsheet size={28} />
            <strong>{busy ? '正在解析…' : '把 Excel 拖到这里，或点击选择文件'}</strong>
            <span>支持 .xlsx；请保留新版模板表头，列顺序可调整</span>
          </div>
          <div className="import-hint">
            <button className="link-button" onClick={() => void download('/md/materials/import-template', 'MD物料台账_导入模板.xlsx')}>
              <Download size={14} />下载导入模板（含填写说明）
            </button>
            <span>新版模板是 9 个必需列 + 1 个「是否为固定资产」（预填否、带是/否下拉）；分类节点ID与字典取值见说明页。旧模板仍可预览，但缺口要确认一次。</span>
          </div>
          <input ref={inputRef} type="file" accept=".xlsx" hidden onChange={(event) => void handleFile(event.target.files?.[0])} />
        </>
      ) : (
        <>
          {/* 整批一个目录：一次选择，提交前可改；默认上次选择，但服务端会重新判权 */}
          <FolderPicker
            value={folderId}
            required={folderRequired}
            compact
            onPolicy={handleFolderPolicy}
            onChange={(id) => {
              setFolderId(id);
              setRequestId(newRequestId());
            }}
          />
          <div className="import-summary">
            <span><b>{fileName}</b></span>
            <span>识别 <b>{preview.summary.total}</b> 行{preview.template === 'research' ? '（研发填写模板）' : preview.template === 'ledger' ? '（主数据模板）' : ''}</span>
            <span className="ok">可导入 <b>{importable}</b></span>
            {preview.summary.invalid > 0 && <span className="bad">有错误 <b>{preview.summary.invalid}</b></span>}
            {preview.summary.duplicate > 0 && <span className="warn">库内重复 <b>{preview.summary.duplicate}</b></span>}
            {(preview.summary.asset_missing ?? 0) > 0 && <span className="warn">缺资产标记 <b>{preview.summary.asset_missing}</b></span>}
          </div>

          {/* 缺资产确认：不是错误，但必须人明确点过。旧模板（没有这一列）走的就是这条路 */}
          {preview.asset?.needs_confirm && (
            <div className="import-duplicate" style={{ borderColor: 'var(--color-warning, #d97706)' }}>
              <div>
                <b>有 {preview.asset.missing_rows.length} 行没有「是否为固定资产」</b>
                {preview.asset_column_present === false ? '（这份表没有这一列，是旧模板）' : '（这些行是空的）'}。
                提交后将按<b>非固定资产</b>写入。设备类物料请先在模板里把该行改成「是」再导入 ——
                系统不会按名称或价格去猜。
              </div>
              <div style={{ marginTop: 6 }}>
                第 {preview.asset.missing_rows.slice(0, 20).join('、')}
                {preview.asset.missing_rows.length > 20 ? '…' : ''} 行
              </div>
              <label style={{ display: 'flex', gap: 6, marginTop: 8, alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={assetConfirmed}
                  onChange={(event) => setAssetConfirmed(event.target.checked)}
                />
                <span>我确认：本批缺资产标记的行按「非固定资产」导入</span>
              </label>
            </div>
          )}
          <div className="import-duplicate">重复项保留现有数据并跳过；导入只创建草稿，不自动发布或分配ERP正式编码。</div>
          <div className="import-table-wrap">
            <table className="import-table">
              <thead>
                <tr><th>行</th><th>物料名称</th><th>规格型号</th><th>分类ID</th><th>财务大类</th><th>类型</th><th>级别</th><th>供应属性</th><th>物料属性</th><th>单位</th><th>固定资产</th><th>判断</th></tr>
              </thead>
              <tbody>
                {preview.rows.map((row) => {
                  const state = verdict(row);
                  return (
                    <tr key={row.rowNo} className={state.tone === 'bad' ? 'row-bad' : state.tone === 'warn' ? 'row-warn' : ''}>
                      <td className="muted">{row.rowNo}</td>
                      <td>{cell(row, 'name') || '—'}<span className="cell-sub">{cell(row, 'owner')}</span></td>
                      <td>{cell(row, 'spec') || '—'}</td>
                      <td>{row.derived?.categoryLabel || cell(row, 'category') || '—'}</td>
                      <td>{cell(row, 'prefix') || '—'}</td>
                      <td>{cell(row, 'type') || '—'}{row.derived?.typeGuessed ? <span className="cell-sub">推断</span> : null}</td>
                      <td>{cell(row, 'level') || '—'}</td>
                      <td>{cell(row, 'supplyType') || '—'}</td>
                      <td>{cell(row, 'property') || '—'}</td>
                      <td>{cell(row, 'unit') || '—'}</td>
                      <td>{row.assetMissing ? <span className="warn">未填</span> : (cell(row, 'is_fixed_asset') || '—')}</td>
                      <td><span className={`import-verdict ${state.tone}`} title={row.errors.join('；') || undefined}>{state.tone === 'good' ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}{state.text}{row.errors.length > 1 ? ` 等 ${row.errors.length} 项` : ''}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {preview.template === 'research' && (
            <p className="import-footnote">
              研发填写模板只填「这个物料是什么」，<b>财务大类、物料类型、物料级别、物料属性由系统推导</b>，上表「财务大类 / 类型 / 级别」就是推导结果 ——
              提交前请扫一眼，标「推断」的类型是按分类名关键词猜的，不准就改分类而不是改这里。
            </p>
          )}
          <p className="import-footnote">有错误的行不会被导入；修正后重导即可，已成功的行按「名称 + 规格」判重，不会重复建档。</p>
        </>
      )}
      {error && <div className="import-error"><AlertCircle size={15} />{error}</div>}
    </Modal>
  );
}
