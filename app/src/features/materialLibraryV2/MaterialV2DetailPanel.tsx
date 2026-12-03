/**
 * 物料详情面板（B3D）：只展示已实现的能力。
 *
 * 已接：改名、发起发布、升版/打开现有草稿，以及到正式物料文件夹编辑器搭建/查看 BOM。
 * 规格等通用修改仍留在物料文件夹页。
 */
import { useEffect, useRef, useState } from 'react';
import { Copy, FolderOpen, GitBranch, Info, Layers, Pencil, Send } from 'lucide-react';
import { Badge, Button, useToast } from '../../components/ui';
import type { V2Detail, V2Options } from './types';
import { describeError, fieldErrorsOf, newKey, v2Api } from './api';
import RevisionErpIdentityCard from '../materialFolder/RevisionErpIdentityCard';
import { revisionEntryState } from '../materialFolder/revisionEntry';
import { revisionMaturityText, revisionStatusText } from '../revisionPresentation';

export default function MaterialV2DetailPanel({
  detail, options, onRefresh, onOpenHome, onOpenMaterial, onOpenBom, onPublish, canRevise, canSubmitDraft,
}: {
  detail: V2Detail;
  options: V2Options;
  onRefresh: () => void;
  onOpenHome: (folderId: number) => void;
  /** 打开物料文件夹（升版后落到同一页继续维护） */
  onOpenMaterial: (materialId: number, revisionId?: number) => void;
  /** 直接打开正式 BOM 编辑器；草稿入口会落到新增子件，发布版入口只读查看 */
  onOpenBom: (materialId: number, revisionId: number, add?: boolean) => void;
   
  onPublish: () => void;
  /** 没有 material.revise 就不出现升版按钮：界面与服务端同一判据。 */
  canRevise: boolean;
  canSubmitDraft: boolean;
}) {
  const { toast } = useToast();
  const draft = detail.draft;
  const published = detail.published;
  const currentRevision = draft ?? published;
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(draft?.name ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [revising, setRevising] = useState(false);
  const requestRef = useRef<string>('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setName(draft?.name ?? '');
    setRenaming(false);
    setError(null);
    setFieldError(null);
    requestRef.current = '';
  }, [detail.materialId, draft?.revisionId, draft?.lockVersion, draft?.name]);

  const type = options.engineeringTypes.find((item) => item.id === detail.engineeringTypeId) ?? null;
  /** 冻结草稿只读：改名与发布都不给入口，避免点了才吃 409 */
  const canRename = Boolean(options.canEdit && draft && draft.status === 'draft');
  /**
   * 起草/升版资格（补修1）：与物料文件夹页同一组条件，不另算一套——
   * 当前维护人 + 有升版权 + 已发布版存在 + 未达版本上限 + 没有在审冻结版本。
   * 任何一条不满足都写明原因，而不是给一个点了会 409 的按钮。
   */
  const limit = detail.versionLimit ?? null;
  const frozenDraft = Boolean(draft && draft.status === 'frozen');
  const reviseEntry = revisionEntryState({
    canRevise,
    isMaintainer: Boolean(detail.isMaintainer),
    maintainer: detail.maintainer ?? '',
    versions: [
      ...(draft ? [{
        status: draft.status === 'frozen' ? 'frozen' : 'draft',
        revisionSeq: draft.revisionSeq,
      }] : []),
      ...(published ? [{
        status: 'published',
        revisionSeq: published.revisionSeq,
        maturity: published.maturity,
      }] : []),
    ],
    limitReached: Boolean(limit?.reached),
    limitMessage: limit?.message ?? null,
  });
  const reviseBlockedReason = reviseEntry.reason;

  async function submitRename() {
    if (!draft || busy) return;
    const next = name.trim();
    if (!next) { setFieldError('名称不能为空'); inputRef.current?.focus(); return; }
    if (next === draft.name) { setRenaming(false); return; }
    if (!requestRef.current) requestRef.current = newKey('ren');
    setBusy(true);
    setError(null);
    setFieldError(null);
    try {
      await v2Api.rename(detail.materialId, {
        requestId: requestRef.current,
        revisionId: draft.revisionId,
        newName: next,
        expectedRevision: draft.lockVersion,
      });
      toast('名称已保存', 'success');
      setRenaming(false);
      requestRef.current = '';
      onRefresh();
    } catch (cause) {
      setError(cause);
      const fields = fieldErrorsOf(cause);
      if (fields.newName) setFieldError(fields.newName);
      const code = (cause as { code?: string }).code;
      if (code === 'MI_REVISION_CONFLICT' || code === 'MI_IDEMPOTENCY_CONFLICT') {
        requestRef.current = '';
        onRefresh();
      }
    } finally {
      setBusy(false);
    }
  }

   
  async function startRevision() {
    if (revising) return;
    setRevising(true);
    setError(null);
    try {
      const outcome = await v2Api.revise(detail.materialId);
      const label = outcome.source?.revisionLabel ?? published?.revisionLabel ?? '上一版';
      toast(outcome.reused
        ? `这颗料已有一份草稿（${outcome.owner}）：直接打开继续维护`
        : `已从 ${label} 起草：保留 PLM 号、无正式 A 号；研发与采购资料从空开始，BOM 已带入`,
      'success');
      onRefresh();
      onOpenMaterial(detail.materialId, outcome.draft?.revisionId);
    } catch (cause) {
      setError(cause);
    } finally {
      setRevising(false);
    }
  }

  async function copyNo() {
    try {
      await navigator.clipboard.writeText(detail.plmNo);
      toast(`已复制 ${detail.plmNo}`, 'success');
    } catch {
      toast('浏览器未允许剪贴板访问，请手动选中复制', 'error');
    }
  }

  return <div className="ml2-detail">
    <div className="wb-inspector-title">{detail.displayName ?? '（无名称）'}</div>
    <div className="wb-inspector-subtitle mono">{detail.plmNo}</div>

    <div className="ml2-badges">
      <Badge tone={draft ? (draft.status === 'frozen' ? 'blue' : 'orange') : published ? 'green' : 'gray'}>
        {draft ? (draft.status === 'frozen' ? '草稿 · 冻结（在审）' : '草稿（未发版）') : published ? `已发布 ${published.revisionLabel ?? ''}`.trim() : detail.status}
      </Badge>
      <Badge tone="gray">{published ? `A 版号 ${published.revisionLabel ?? '—'}` : '无 A 版号'}</Badge>
      {currentRevision && <Badge tone={currentRevision.maturity ? 'teal' : 'red'}>
        {revisionMaturityText(currentRevision.maturity)}
      </Badge>}
    </div>

    <RevisionErpIdentityCard
      materialId={detail.materialId}
      revisionId={draft?.revisionId ?? published?.revisionId ?? null}
    />

    {draft === null && published && <>
      <p className="ml2-hint">当前没有草稿；以下为最近已发布版本 {published.revisionLabel ?? ''}（只读）。如需改动，用下方「升版」起草下一版。</p>
      <dl className="wb-detail-list">
        <dt>规格型号</dt><dd>{published.spec || '—'}</dd>
        <dt>工程类型</dt><dd>{type ? `${type.name}（${type.code} / ${type.digits} 位）` : detail.engineeringTypeId ?? '—'}</dd>
        <dt>技术分类</dt><dd>{published.categoryPath ?? detail.categoryPath ?? '—'}</dd>
        <dt>单位 / 供应</dt><dd>{published.unit ?? '—'} / {published.supply ?? '—'}</dd>
        <dt>ABC</dt><dd>{published.abc ?? '—'}</dd>
        <dt>参考单价</dt><dd>{published.priceText ?? '未知'}</dd>
        <dt>版本状态</dt><dd>{revisionStatusText('published')}</dd>
        <dt>版本成熟度</dt><dd data-testid="ml2-published-maturity">{revisionMaturityText(published.maturity)}</dd>
        <dt>财务类别</dt><dd>{detail.financialCategory ?? '—'}</dd>
      </dl>
      <div className="wb-inspector-actions ml2-detail-actions">
        <Button size="sm" variant="ghost" onClick={() => void copyNo()}><Copy size={13} />复制永久号</Button>
        <Button size="sm" variant="secondary" onClick={() => onOpenBom(detail.materialId, published.revisionId)}>
          <Layers size={13} />查看已发布 BOM
        </Button>
        {detail.ownership?.folderId ? <Button size="sm" variant="ghost" onClick={() => onOpenHome(detail.ownership!.folderId!)}>
          <FolderOpen size={13} />去 Home/新建物料
        </Button> : null}
      </div>
      {reviseBlockedReason === null
        ? <div className="ml2-publish-entry">
          <Button size="sm" variant="secondary" loading={revising} onClick={() => void startRevision()}
            title={`从最新已发布版 ${published!.revisionLabel ?? ''} 起草：两个资料区清空，BOM 带入并逐行确认子件版本`}>
            <GitBranch size={13} />从 {published!.revisionLabel ?? '最新已发布版'} 升版
          </Button>
          <span className="muted">升版起草的是下一版草稿；{published!.revisionLabel ?? '已发布版'} 等历史版本保持只读可查</span>
        </div>
        : <p className="ml2-hint" data-testid="ml2-revise-blocked">{reviseBlockedReason}</p>}
    </>}

    {draft === null && published === null && <p className="ml2-hint">这条物料当前没有草稿，也没有已发布版本。</p>}

    {draft && <>
      <dl className="wb-detail-list">
        <dt>规格型号</dt><dd>{draft.spec}</dd>
        <dt>工程类型</dt><dd>{type ? `${type.name}（${type.code} / ${type.digits} 位）` : detail.engineeringTypeId ?? '—'}</dd>
        <dt>技术分类</dt><dd>{draft.categoryPath ?? detail.categoryPath ?? '—'}</dd>
        <dt>单位 / 供应</dt><dd>{draft.unit ?? '—'} / {draft.supply ?? '—'}</dd>
        <dt>ABC</dt><dd>{draft.abc ?? '—'}</dd>
        <dt>参考单价</dt><dd>{draft.priceText ?? '未知'}</dd>
        <dt>版本状态</dt><dd>{revisionStatusText(draft.status)}</dd>
        <dt>版本成熟度</dt><dd data-testid="ml2-draft-maturity">{revisionMaturityText(draft.maturity)}</dd>
        <dt>财务类别</dt><dd>{detail.financialCategory ?? '—'}</dd>
      </dl>

      <div className="wb-inspector-actions ml2-detail-actions">
        {canRename && !renaming && <Button size="sm" variant="secondary" onClick={() => { setRenaming(true); setTimeout(() => inputRef.current?.focus(), 0); }}>
          <Pencil size={13} />改名
        </Button>}
        <Button size="sm" variant="ghost" onClick={() => void copyNo()}><Copy size={13} />复制永久号</Button>
        {detail.ownership?.folderId ? <Button size="sm" variant="ghost" onClick={() => onOpenHome(detail.ownership!.folderId!)}>
          <FolderOpen size={13} />去 Home/新建物料
        </Button> : null}
        {draft && <Button size="sm" variant="secondary" onClick={() => onOpenMaterial(detail.materialId, draft.revisionId)}>
          <GitBranch size={13} />打开当前草稿
        </Button>}
        {draft && <Button size="sm" onClick={() => onOpenBom(detail.materialId, draft.revisionId, draft.status === 'draft')}>
          <Layers size={13} />{draft.status === 'draft' ? '搭建当前草稿 BOM' : '查看在审 BOM'}
        </Button>}
      </div>

      {frozenDraft && <p className="ml2-hint" data-testid="ml2-draft-frozen">当前草稿已随发布申请冻结（在审）：资料与基础信息只读，被审批人退回后才能修改。</p>}

      {renaming && <div className="ml2-rename">
        <input
          className="input"
          ref={inputRef}
          aria-label="新名称"
          value={name}
          onChange={(event) => { setName(event.target.value); setFieldError(null); }}
          onKeyDown={(event) => { if (event.key === 'Enter') void submitRename(); if (event.key === 'Escape') setRenaming(false); }}
        />
        {fieldError && <span className="field-error">{fieldError}</span>}
        <div className="ml2-rename-actions">
          <Button size="sm" onClick={() => void submitRename()} loading={busy}>保存名称</Button>
          <Button size="sm" variant="ghost" onClick={() => setRenaming(false)} disabled={busy}>取消</Button>
        </div>
        <p className="ml2-hint">只改名称；规格等修改本轮未实现。锁版本 {draft.lockVersion}。</p>
      </div>}

      {error !== null && <div className="ml2-error" role="alert">
        <p>{describeError(error).text}</p>
        {(error as { code?: string }).code === 'MI_REVISION_CONFLICT' && <p className="ml2-hint">已重新读取最新内容，请确认后再改。</p>}
      </div>}

      {canSubmitDraft && !frozenDraft && <div className="ml2-publish-entry">
        <Button size="sm" variant="secondary" onClick={onPublish}
          title="物料库、Home、资料库、物料文件夹共用同一发布流程；提交即冻结"><Send size={13} />发布物料…</Button>
        <span className="muted">同一有权草稿：物料库 / Home / 资料库 / 物料文件夹页同一动作</span>
      </div>}
    </>}

    <p className="ml2-note"><Info size={14} />父草稿可直接搭建 BOM；可选已发布子件或其当前草稿，在审冻结件不能作为新引用。BOM 与资料仍在正式物料文件夹编辑器维护。{canSubmitDraft
      ? '发布从这里发起：提交即冻结，审批人可逐条退回。'
      : '发布由当前维护人（有发布权的账号）发起；提交即冻结，审批人可逐条退回。'}</p>
  </div>;
}
