import {feedbackObject} from '../feedbackContext';
import StepShapeDialog from './StepShapeDialog';
import type {ComponentProps} from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ChevronLeft, ChevronRight, Download, FileText, LoaderCircle } from 'lucide-react';
import { api, ApiError, formatBytes } from '../../api';
import { Badge, Button, Modal } from '../../components/ui';
import { materialFolderApi, type FilePreview } from './api';
import DwgPreview from './DwgPreview';
import StepPreview from './StepPreview';
import './filePreview.css';

type PreviewFile = { id: number; name: string };

const KIND_LABEL: Record<FilePreview['kind'], string> = {
  pdf: 'PDF', image: '图片', docx: 'Word', pptx: 'PowerPoint', xlsx: 'Excel', dwg: 'DWG', step: 'STEP',
  unsupported: '暂不支持预览', limited: '超出预览上限',
};

/**
 * 轻量预览窗口（工作区接入）。
 *
 * 三处入口（Home / 资料库 / 物料库）共用：打开时只传「物料 + 版本 + 附件」，
 * 由服务端核对应关系并按该版本文件读取权判定；这里不自行判断权限。
 * 关闭后由调用方把焦点还给原选中行。
 */
function FullPreviewDialog({
  open, materialId, revisionId, document, file, canDownload, onClose, onDownload,
}: {
  open: boolean;

  file: PreviewFile | null;
  canDownload: boolean;
  onClose: () => void;
  onDownload: (file: PreviewFile) => void;
} & ({document:true; materialId?:never; revisionId?:never} | {document?:false; materialId:number; revisionId:number})) {
  const [data, setData] = useState<FilePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState(0);
  const [pdfPage, setPdfPage] = useState(1);
  const [pdfPageError, setPdfPageError] = useState(false);
  const [pdfPageLoading, setPdfPageLoading] = useState(false);
  const [sheet, setSheet] = useState(0);
  const [slide, setSlide] = useState(0);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const pdfImgRef = useRef<HTMLImageElement | null>(null);

  const fileId = file?.id;
  const seq = useRef(0);
  const load = useCallback(async () => {
    const current = ++seq.current;
    if (!fileId) return;
    setLoading(true); setError(null); setData(null);
    setPage(0); setSheet(0); setSlide(0);
    setPdfPage(1); setPdfPageError(false); setPdfPageLoading(false);
    try {
      const result = document
        ? await api.get<FilePreview>(`/documents/${fileId}/preview`)
        : await materialFolderApi.filePreview(materialId, revisionId, fileId);
      if (seq.current === current) setData(result);
    } catch (caught) {
      if (seq.current !== current) return;
      setError(caught instanceof ApiError
        ? caught.message
        : (caught instanceof Error ? caught.message : '预览读取失败'));
    } finally {
      if (seq.current === current) setLoading(false);
    }
  }, [fileId, document, materialId, revisionId]);

  useEffect(() => {
    if (!open || !fileId) return;
    void load();
    return () => { ++seq.current; };
  }, [open, fileId, load]);

  /* 翻页用键盘：左右箭头；弹窗自带 Esc 关闭 */
  const pages = data?.kind === 'docx' ? data.pages.length : 0;
  const slides = data?.kind === 'pptx' ? data.slides.length : 0;
  const pdfPages = data?.kind === 'pdf' && data.pagePreview
    ? Math.max(1, Math.min(
      data.pagePreview.viewablePageCount ?? data.pagePreview.maxViewablePages,
      data.pagePreview.maxViewablePages,
    ))
    : 0;
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft') {
        setPage((value) => Math.max(0, value - 1));
        setSlide((value) => Math.max(0, value - 1));
        setPdfPage((value) => Math.max(1, value - 1));
      } else if (event.key === 'ArrowRight') {
        setPage((value) => (pages > 0 ? Math.min(pages - 1, value + 1) : value));
        setSlide((value) => (slides > 0 ? Math.min(slides - 1, value + 1) : value));
        setPdfPage((value) => (pdfPages > 0 ? Math.min(pdfPages, value + 1) : value));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, pages, pdfPages, slides]);

  useEffect(() => { bodyRef.current?.scrollTo({ top: 0 }); }, [page, pdfPage, slide, sheet]);

  const currentPage = useMemo(() => (data?.kind === 'docx' ? data.pages[page] ?? [] : []), [data, page]);
  const currentSheet = useMemo(() => (data?.kind === 'xlsx' ? data.sheets[sheet] ?? data.sheets[0] : null), [data, sheet]);
  const currentSlide = useMemo(() => (data?.kind === 'pptx' ? data.slides[slide] ?? data.slides[0] : null), [data, slide]);

  /**
   * 只有服务端明确给了“原件可内嵌”才拼接原字节地址。
   * 只读账号的 PDF/图片没有 streamUrl，界面显示受限说明，不发任何原字节请求。
   */
  const rawUrl = data && (data.kind === 'pdf' || data.kind === 'image')
    && data.access.inlineOriginal && data.streamUrl && !data.restricted
    ? data.streamUrl
    : null;
  const pdfPageUrl = data?.kind === 'pdf' && data.pagePreview
    ? data.pagePreview.pageUrlTemplate.replace('{page}', String(pdfPage))
    : null;
  const truncations = data && 'truncation' in data ? (data.truncation ?? []) : [];

  useEffect(() => {
    if (!pdfPageUrl) return;
    // 缓存命中时 <img> 可能在 onLoad 挂上之前就已 complete，单靠 onLoad 会把
    // “正在生成本页图片…”永久留在页面上。这里在挂载后立即、下一帧与 240ms
    // 各复核一次；未加载完仍交给 onLoad/onError 收口（只影响加载态，不改内容）。
    const settle = () => {
      const image = pdfImgRef.current;
      if (image && image.complete && image.naturalWidth > 0) {
        setPdfPageLoading(false);
        setPdfPageError(false);
        return true;
      }
      return false;
    };
    if (settle()) return;
    setPdfPageLoading(true);
    setPdfPageError(false);
    const frame = requestAnimationFrame(() => { settle(); });
    const timer = window.setTimeout(() => { settle(); }, 240);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [pdfPageUrl]);

  return <Modal feedbackObject={file && !document ? feedbackObject(materialId,revisionId,null,file.id) : undefined}
    open={open && Boolean(file)}
    onClose={onClose}
    title={file?.name ?? '预览'}
    description={data
      ? `${(data.kind === 'unsupported' || data.kind === 'limited') && data.reasonCode?.startsWith('reader-')
        ? '读取器未启用'
        : KIND_LABEL[data.kind]} · 版本 ${data.source.revisionLabel ?? '草稿'} · ${formatBytes(data.source.size)} · 只读预览`
      : (error ? '只读预览' : '正在读取…')}
    wide
    portal
    footer={<>
      {data && data.kind !== 'unsupported' && data.kind !== 'limited' && <span className="mf-preview-foot-note">
        {data.kind === 'docx' ? data.note : data.kind === 'pptx' ? data.note : data.kind === 'xlsx' ? data.note : data.kind === 'pdf' ? data.note : data.kind === 'image' ? data.note : data.kind === 'dwg' ? data.note : data.kind === 'step' ? data.note : ''}
      </span>}
      {file && (data ? data.access.download : canDownload) && <Button size="sm" variant="secondary" data-testid="mf-preview-download"
        onClick={() => onDownload(file)}><Download size={13} />下载原件</Button>}
      <Button size="sm" data-testid="mf-preview-close" onClick={onClose}>关闭</Button>
    </>}
  >
    <div className="mf-preview" data-testid="mf-preview">
      {loading && <div className="mf-preview-state" data-testid="mf-preview-loading">
        <LoaderCircle className="spin" size={20} /><span>正在读取附件内容…</span>
      </div>}
      {!loading && error && <div className="mf-preview-state is-error" data-testid="mf-preview-error">
        <AlertCircle size={20} />
        <div><b>预览打不开</b><p>{error}</p></div>
      </div>}
      {!loading && !error && data && <>
        <div className="mf-preview-meta">
          {(data.kind === 'unsupported' || data.kind === 'limited') && data.reasonCode?.startsWith('reader-')
            ? <Badge tone="gray">读取器未启用</Badge>
            : <Badge tone="gray">{KIND_LABEL[data.kind]}</Badge>}
          <span className="mono">{data.source.ext ? `.${data.source.ext}` : '—'}</span>
          <span className="muted">{document ? '普通文档' : data.source.area === 'rd' ? '研发资料' : '采购资料'}</span>
          {data.kind === 'pdf' && data.pageCount !== null && <span className="muted">约 {data.pageCount} 页</span>}
          {data.kind === 'dwg' && <span className="muted">{data.version} · {data.units} · 二维轮廓</span>}
          {data.kind === 'step' && <span className="muted">
            {data.schema} · 文件声明 {data.declaredUnits} · 显示 {data.units} · 三维装配
          </span>}
          {data.kind === 'step' && <span className="muted" data-testid="mf-preview-step-display-mode">
            {data.display.mode === 'overview'
              ? `简化总览 · ${data.display.coverage === 'complete' ? '全覆盖' : '部分覆盖'}`
              : '完整网格'}
          </span>}
          {data.kind === 'pdf' && data.pagePreview && <span className="muted">
            {data.pagePreview.renderer === 'pymupdf' ? 'PyMuPDF' : 'Poppler'} 逐页图
          </span>}
          {data.kind === 'pdf' && !data.pagePreview && !data.restricted && <span className="muted">浏览器阅读器内可翻页、缩放、查找</span>}
          <span className="muted" data-testid="mf-preview-access">
            {data.access.inlineOriginal ? '原件内嵌（下载授权）' : data.access.download ? '下载授权可用' : '只读（无原件权）'}
          </span>
        </div>
        {truncations.length > 0 && <div className="mf-preview-limit" data-testid="mf-preview-truncation">
          {truncations.map((line) => <span key={line}>{line}</span>)}
        </div>}

        {data.kind === 'pdf' && data.pagePreview && pdfPageUrl && <>
          <div className="mf-preview-toolbar">
            <Button size="sm" variant="secondary" data-testid="mf-preview-pdf-prev" disabled={pdfPage <= 1}
              onClick={() => { setPdfPageError(false); setPdfPage((value) => Math.max(1, value - 1)); }}>
              <ChevronLeft size={14} />上一页
            </Button>
            <span className="mf-preview-counter" data-testid="mf-preview-pdf-page">
              第 {pdfPage} / {pdfPages} 页
            </span>
            <Button size="sm" variant="secondary" data-testid="mf-preview-pdf-next" disabled={pdfPage >= pdfPages}
              onClick={() => { setPdfPageError(false); setPdfPage((value) => Math.min(pdfPages, value + 1)); }}>
              下一页<ChevronRight size={14} />
            </Button>
          </div>
          {data.pagePreview.truncated && <div className="mf-preview-limit" data-testid="mf-preview-pdf-truncated">
            PDF 共 {data.pagePreview.pageCount ?? '多'} 页，当前仅开放前 {data.pagePreview.maxViewablePages} 页。
          </div>}
          <div className="mf-preview-image" data-testid="mf-preview-pdf-pages">
            {pdfPageLoading && !pdfPageError && <div className="mf-preview-state">
              <LoaderCircle className="spin" size={20} /><span>正在生成本页图片…</span>
            </div>}
            {pdfPageError && <div className="mf-preview-state is-error" data-testid="mf-preview-pdf-page-error">
              <AlertCircle size={20} />
              <div><b>第 {pdfPage} 页打不开</b><p>本页图片生成失败或已撤回读取权限，请刷新后重试。</p></div>
            </div>}
            <img
              key={pdfPageUrl}
              ref={pdfImgRef}
              src={pdfPageUrl}
              alt={`${file?.name ?? 'PDF'} 第 ${pdfPage} 页`}
              data-testid="mf-preview-pdf-page-image"
              onLoad={() => { setPdfPageLoading(false); setPdfPageError(false); }}
              onError={() => { setPdfPageLoading(false); setPdfPageError(true); }}
            />
          </div>
        </>}

        {data.kind === 'pdf' && rawUrl && !data.pagePreview && <iframe className="mf-preview-frame" title={file?.name ?? 'PDF 预览'}
          data-testid="mf-preview-pdf" src={rawUrl} />}

        {data.kind === 'pdf' && rawUrl && data.pagePreview && <details className="mf-preview-original">
          <summary>原件内嵌（当前账号有下载授权）</summary>
          <iframe className="mf-preview-frame" title={`${file?.name ?? 'PDF'} 原件`}
            data-testid="mf-preview-pdf-original" src={rawUrl} />
        </details>}

        {data.kind === 'pdf' && data.restricted && <div className="mf-preview-state" data-testid="mf-preview-restricted">
          <AlertCircle size={22} />
          <div>
            <b>这份 PDF 的原件不向只读账号内嵌</b>
            <p>{data.access.restrictedReason}</p>
            <p className="muted">派生视图（Word / Excel / PowerPoint 的文字与表格）不受影响，同一窗口照常可读。</p>
          </div>
        </div>}

        {data.kind === 'image' && rawUrl && <div className="mf-preview-image">
          <img src={rawUrl} alt={file?.name ?? '图片预览'} data-testid="mf-preview-image" />
        </div>}

        {data.kind === 'image' && data.restricted && <div className="mf-preview-state" data-testid="mf-preview-restricted">
          <AlertCircle size={22} />
          <div>
            <b>这张图片的原件不向只读账号内嵌</b>
            <p>{data.access.restrictedReason}</p>
            <p className="muted">需要看原件时，请向维护人申请下载授权。</p>
          </div>
        </div>}

        {data.kind === 'dwg' && <DwgPreview data={data} />}

        {data.kind === 'step' && <StepPreview data={data} />}

        {data.kind === 'docx' && <>
          <div className="mf-preview-toolbar">
            <Button size="sm" variant="secondary" data-testid="mf-preview-prev" disabled={page <= 0}
              onClick={() => setPage((value) => Math.max(0, value - 1))}><ChevronLeft size={14} />上一页</Button>
            <span className="mf-preview-counter" data-testid="mf-preview-page">第 {page + 1} / {data.pageCount} 页</span>
            <Button size="sm" variant="secondary" data-testid="mf-preview-next" disabled={page >= data.pageCount - 1}
              onClick={() => setPage((value) => Math.min(data.pageCount - 1, value + 1))}>下一页<ChevronRight size={14} /></Button>
            <span className="muted">共 {data.imageCount} 张配图</span>
          </div>
          <div className="mf-preview-paper" ref={bodyRef} data-testid="mf-preview-docx">
            {currentPage.length === 0 && <p className="muted">这一页没有可读内容。</p>}
            {currentPage.map((block, index) => block.type === 'img'
              ? <figure key={`img-${index}`} className="mf-preview-figure">
                <img src={block.src} alt={block.alt} />
                <figcaption>{block.alt}</figcaption>
              </figure>
              : block.text === ''
                ? <p key={`p-${index}`} className="mf-preview-blank">&nbsp;</p>
                : <p key={`p-${index}`} className={block.heading ? 'mf-preview-heading' : undefined}>{block.text}</p>)}
          </div>
        </>}

        {data.kind === 'pptx' && currentSlide && <>
          <div className="mf-preview-toolbar">
            <Button size="sm" variant="secondary" data-testid="mf-preview-slide-prev" disabled={slide <= 0}
              onClick={() => setSlide((value) => Math.max(0, value - 1))}><ChevronLeft size={14} />上一张</Button>
            <span className="mf-preview-counter" data-testid="mf-preview-slide">第 {slide + 1} / {data.slides.length} 张</span>
            <Button size="sm" variant="secondary" data-testid="mf-preview-slide-next" disabled={slide >= data.slides.length - 1}
              onClick={() => setSlide((value) => Math.min(data.slides.length - 1, value + 1))}>下一张<ChevronRight size={14} /></Button>
          </div>
          <div className="mf-preview-slide" data-testid="mf-preview-slide-body">
            {currentSlide.lines.length === 0 && <p className="muted">这张幻灯片没有可读文字。</p>}
            {currentSlide.lines.map((line, index) => <p key={`line-${index}`} className={index === 0 ? 'mf-preview-heading' : undefined}>{line}</p>)}
            {currentSlide.images.map((src, index) => <figure key={`image-${index}`} className="mf-preview-figure">
              <img src={src} alt={`第 ${currentSlide.index} 张配图 ${index + 1}`} />
            </figure>)}
          </div>
        </>}

        {data.kind === 'xlsx' && currentSheet && <>
          <div className="mf-preview-tabs" role="tablist" aria-label="工作表">
            {data.sheets.map((item, index) => <button key={item.name} type="button" role="tab"
              aria-selected={index === sheet}
              className={`mf-preview-tab ${index === sheet ? 'active' : ''}`}
              data-testid={`mf-preview-sheet-${index}`}
              onClick={() => setSheet(index)}>{item.name}</button>)}
            {currentSheet.truncated && <span className="muted">仅显示前 200 行 / 40 列</span>}
          </div>
          <div className="mf-preview-grid" ref={bodyRef}>
            <table data-testid="mf-preview-table">
              <tbody>
                {currentSheet.rows.map((row, rowIndex) => <tr key={`row-${rowIndex}`}>
                  <th className="mf-preview-rownum">{rowIndex + 1}</th>
                  {row.map((cell, cellIndex) => <td key={`cell-${rowIndex}-${cellIndex}`}>{cell}</td>)}
                </tr>)}
              </tbody>
            </table>
            {currentSheet.rows.length === 0 && <p className="muted">这个工作表没有值。</p>}
          </div>
        </>}

        {(data.kind === 'unsupported' || data.kind === 'limited') && <div className="mf-preview-state"
          data-testid={data.kind === 'limited' ? 'mf-preview-limited' : 'mf-preview-unsupported'}>
          <FileText size={22} />
          <div>
            <b>{data.kind === 'limited'
              ? '这份文件超出预览上限'
              : data.reasonCode === 'reader-unconfigured'
                ? '这个格式的读取器还没启用'
                : data.reasonCode === 'reader-invalid'
                  ? '这个格式的读取器配置无效'
                  : '这个格式暂不支持预览'}</b>
            <p>{data.reason}</p>
            {data.canDownload
              ? <p className="muted">可以下载原件，用本机对应软件打开；下载仍按原权限并留痕。</p>
              : <p className="muted">当前账号也没有下载授权；如需查看请向维护人申请。</p>}
          </div>
        </div>}
      </>}
    </div>
  </Modal>;
}


type DialogProps = ComponentProps<typeof FullPreviewDialog>;
function StepEntry(props: DialogProps & {document?:false; materialId:number; revisionId:number}){
  const [interactive,setInteractive]=useState(false);
  if(interactive)return <FullPreviewDialog {...props}/>;
  const file=props.file!;
  const base=`/api/md/v2/materials/${props.materialId}/versions/${props.revisionId}/files/${file.id}/preview/step-shape`;
  return <StepShapeDialog feedbackSource={feedbackObject(props.materialId,props.revisionId,null,file.id)} name={file.name} base={base} canDownload={props.canDownload} onClose={props.onClose}
    onDownload={()=>props.onDownload(file)} onInteractive={()=>setInteractive(true)}/>;
}
export default function FilePreviewDialog(props:DialogProps){
  if(!props.document && props.file && /\.(?:stp|step)$/i.test(props.file.name)){
    if(!props.open)return null;
    return <StepEntry {...props} key={`${props.materialId}:${props.revisionId}:${props.file.id}`}/>;
  }
  return <FullPreviewDialog {...props}/>;
}
