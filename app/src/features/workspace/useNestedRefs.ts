import { useCallback, useEffect, useRef, useState } from 'react';
import { workspaceApi } from './api';
import { classifyError } from './errors';
import type { ObjectType, RefItem } from './types';

export type NestedRefPage = { items: RefItem[]; total: number; loading: boolean; error?: string };

/** Lazy reference pages for expanded engineering-table folders. Never manufactures object rows. */
export function useNestedRefs(objectType: ObjectType | '', revision: number) {
  const [pages, setPages] = useState<Record<number, NestedRefPage>>({});
  const current = useRef(pages);
  const epoch = useRef(0);
  const flights = useRef(new Set<number>());
  const write = (next: Record<number, NestedRefPage>) => { current.current = next; setPages(next); };

  const load = useCallback(async (folderId: number, append = false) => {
    if (flights.current.has(folderId)) return;
    flights.current.add(folderId);
    const generation = epoch.current;
    const previous = current.current[folderId];
    const offset = append ? previous?.items.length ?? 0 : 0;
    write({ ...current.current, [folderId]: { items: append ? previous?.items ?? [] : [], total: previous?.total ?? 0, loading: true } });
    try {
      const page = await workspaceApi.listRefs(folderId, { objectType, offset });
      if (generation !== epoch.current) return;
      const merged = new Map((append ? previous?.items ?? [] : []).map((ref) => [ref.ref_id, ref]));
      for (const ref of page.items) merged.set(ref.ref_id, ref);
      write({ ...current.current, [folderId]: { items: [...merged.values()], total: page.total, loading: false } });
    } catch (error) {
      if (generation !== epoch.current) return;
      write({ ...current.current, [folderId]: { items: [], total: 0, loading: false, error: classifyError(error).detail } });
    } finally {
      if (generation === epoch.current) flights.current.delete(folderId);
    }
  }, [objectType]);

  useEffect(() => {
    epoch.current += 1;
    flights.current = new Set();
    write({});
    return () => { epoch.current += 1; flights.current = new Set(); };
  }, [objectType, revision]);

  return { pages, load, ensure: (folderId: number) => { if (!current.current[folderId]) void load(folderId); } };
}
