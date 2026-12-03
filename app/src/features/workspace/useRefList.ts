import { useCallback, useEffect, useRef, useState } from 'react';
import { workspaceApi } from './api';
import { classifyError, type WorkspaceErrorInfo } from './errors';
import type { ObjectType, RefItem } from './types';

/**
 * 当前目录的文件列表（引用位置）。
 *
 * 三条与授权有关的规矩：
 * - `total` 是**服务端在授权结果上算的**，不是前端数组长度；
 * - 过滤（文档/物料/清单）走服务端参数，前端不再二次过滤——否则 total 会与列表对不上；
 * - 目录变了就整体重取，不保留上一个目录的条目（避免"看起来还在"的残留）。
 */
export function useRefList(folderId: number | null, objectType: ObjectType | '', scope?: 'home' | 'library') {
  const [items, setItems] = useState<RefItem[]>([]);
  const [total, setTotal] = useState(0);
  const [aclVersion, setAclVersion] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<WorkspaceErrorInfo | null>(null);
  const sequence = useRef(0);
  const inFlight = useRef(false);

  const load = useCallback(async (offset: number, append: boolean) => {
    if (folderId === null) return;
    if (append && inFlight.current) return;
    inFlight.current = true;
    const ticket = ++sequence.current;
    if (append) setLoadingMore(true); else setLoading(true);
    setError(null);
    try {
      const page = await workspaceApi.listRefs(folderId, { objectType, offset, scope });
      if (sequence.current !== ticket) return;
      setItems((current) => {
        if (!append) return page.items;
        const seen = new Set(current.map((item) => item.ref_id));
        return [...current, ...page.items.filter((item) => !seen.has(item.ref_id))];
      });
      setTotal(page.total);
      setAclVersion(page.acl_version);
    } catch (caught) {
      if (sequence.current !== ticket) return;
      const info = classifyError(caught);
      setError(info);
      if (['auth', 'forbidden', 'missing'].includes(info.kind)) { setItems([]); setTotal(0); }
    } finally {
      if (sequence.current === ticket) {
        inFlight.current = false;
        setLoadingMore(false); setLoading(false);
      }
    }
  }, [folderId, objectType, scope]);

  useEffect(() => {
    sequence.current += 1;
    inFlight.current = false;
    setItems([]);
    setTotal(0);
    setLoading(folderId !== null);
    setError(null);
    if (folderId !== null) void load(0, false);
    return () => { sequence.current += 1; inFlight.current = false; };
  }, [folderId, objectType, load]);

  const reload = useCallback(() => load(0, false), [load]);
  const loadMore = useCallback(() => load(items.length, true), [load, items.length]);
  const hasMore = items.length < total;

  return { items, total, aclVersion, loading, loadingMore, error, reload, loadMore, hasMore };
}
