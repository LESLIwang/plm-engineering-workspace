import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, FolderTree, Search } from 'lucide-react';
import type { ManagedFolderCandidate } from '../../../shared/types';
import { readLastFolderId, rememberFolderId, useManagedFolders } from './folders';

 
export function FolderPicker({
  value,
  onChange,
  required,
  disabled,
  compact,
  onPolicy,
  defaultFolderId,
  subject = 'material',
  forceRequired = false,
}: {
  value: number | null;
  onChange: (folderId: number | null) => void;
  /** 是否标必填（由服务端 policy 决定，仅用于提示） */
  required: boolean;
  disabled?: boolean;
  /** 导入预览页空间紧张时用紧凑版（列表更矮） */
  compact?: boolean;
  /** 把策略回传给调用方，用于禁用"保存/导入"按钮（真正的拦截仍在服务端） */
  onPolicy?: (policy: 'compat' | 'require' | null) => void;
  /**
   * 优先预填的目录（如"父物料的现有管理目录"）。
   * 只在用户还没选、且它确实出现在候选里时生效；**仍然只是预填**，提交时服务端重判。
   */
  defaultFolderId?: number | null;
  /**
   * 选择器服务的对象类型，只影响**文案**（"新建的物料/BOM 会归到这里"）。
   * 权限判定与后端保持一致，不因文案不同而不同。
   */
  subject?: 'material' | 'bom';
   
  forceRequired?: boolean;
}) {
  const { items, loading, error, policy } = useManagedFolders();
  const [query, setQuery] = useState('');
  // 选中项的完整信息：搜索过滤后它可能不在当前列表里，靠这份快照显示"已选什么"
  const [picked, setPicked] = useState<ManagedFolderCandidate | null>(null);
  const defaulted = useRef(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => `${item.name} ${item.path} ${item.project_name}`.toLowerCase().includes(q));
  }, [items, query]);

  // 外部给了 id（例如再次打开弹窗）就同步显示
  useEffect(() => {
    if (value === null) { setPicked(null); return; }
    const hit = items.find((item) => item.folder_id === value);
    if (hit) setPicked(hit);
  }, [value, items]);

  // 策略回传：调用方据此把"必须选目录"提示到按钮上
  useEffect(() => { onPolicy?.(policy); }, [policy, onPolicy]);

   
  useEffect(() => {
    if (defaulted.current || value !== null || !items.length) return;
    defaulted.current = true;
     
    const preferred = [defaultFolderId ?? null, readLastFolderId()];
    for (const candidate of preferred) {
      if (candidate === null) continue;
      if (items.some((item) => item.folder_id === candidate)) { onChange(candidate); return; }
    }
  }, [items, value, onChange, defaultFolderId]);

  function pick(item: ManagedFolderCandidate) {
    setPicked(item);
    rememberFolderId(item.folder_id);
    onChange(item.folder_id);
  }

  return <div className="folder-picker">
    <div className="folder-picker-head">
      <span className="field-label">
        管理目录{required && <span className="required"> *</span>}
      </span>
      <span className="folder-picker-hint">
        {policy === 'require' || forceRequired
          ? `必选：新建的${subject === 'bom' ? 'BOM' : '物料'}会归到这个目录，权限按目录继承`
          : '可选：选了才写归属（锚点），不选沿用旧行为'}
      </span>
    </div>

    {picked && <div className="folder-picker-picked">
      <FolderTree size={14} />
      <span className="folder-picker-path">{picked.path}</span>
      <span className="folder-picker-project">{picked.project_name}</span>
      <button
        type="button"
        className="link-button"
        disabled={disabled}
        onClick={() => { setPicked(null); onChange(null); setQuery(''); }}
      >更换</button>
    </div>}

    {!picked && <>
      <div className="folder-picker-search">
        <Search size={14} />
        <input
          value={query}
          disabled={disabled}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索目录或项目名"
          aria-label="搜索管理目录"
        />
      </div>
      <div className={`folder-picker-list${compact ? ' is-compact' : ''}`} role="listbox" aria-label="管理目录">
        {loading && <div className="folder-picker-empty">正在读取可用目录…</div>}
        {!loading && error && <div className="folder-picker-empty is-bad">
          读不到可用目录：{error.message}。需要「新建物料」权限，并在目标目录上有新增/读取/编辑权限。
        </div>}
        {!loading && !error && filtered.length === 0 && <div className="folder-picker-empty">
          {items.length === 0
            ? '没有可用的管理目录：需要资料库中已绑定项目、且你在该目录上有新增/读取/编辑权限。请联系项目管理员授权。'
            : '没有匹配的目录，换个关键字试试。'}
        </div>}
        {!loading && !error && filtered.map((item) => <button
          key={item.folder_id}
          type="button"
          role="option"
          aria-selected={value === item.folder_id}
          className={`folder-picker-item${value === item.folder_id ? ' is-active' : ''}`}
          disabled={disabled}
          onClick={() => pick(item)}
        >
          <span className="folder-picker-item-main">
            <span className="folder-picker-item-name">{item.name}</span>
            <span className="folder-picker-item-path">{item.path}</span>
          </span>
          <span className="folder-picker-item-project">{item.project_name}</span>
          {value === item.folder_id && <Check size={14} />}
        </button>)}
      </div>
    </>}
  </div>;
}
