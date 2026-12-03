import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';

export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const [error, setError] = useState<Error | null>(null);
  const sequence = useRef(0);

  const reload = useCallback(async () => {
    if (!path) return;
    const current = ++sequence.current;
    setLoading(true);
    setError(null);
    try {
      const result = await api.get<T>(path);
      if (current === sequence.current) setData(result);
    } catch (cause) {
      if (current === sequence.current) setError(cause instanceof Error ? cause : new Error('加载失败'));
    } finally {
      if (current === sequence.current) setLoading(false);
    }
  }, [path]);

  useEffect(() => { void reload(); }, [reload]);
  return { data, loading, error, reload, setData };
}

export function useDebouncedValue<T>(value: T, delay = 250) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}
