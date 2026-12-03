import { useState } from 'react';
import { AlertCircle } from 'lucide-react';
import { ErrorState, LoadingBlock, useToast } from '../components/ui';

export function useAction() {
  const [pending, setPending] = useState(false);
  const { toast } = useToast();
  async function run<T>(operation: () => Promise<T>, success: string, after?: (result: T) => void | Promise<void>) {
    if (pending) return false;
    setPending(true);
    try {
      const result = await operation();
      toast(success);
      await after?.(result);
      return true;
    } catch (error) {
      toast(error instanceof Error ? error.message : '操作失败', 'error');
      return false;
    } finally { setPending(false); }
  }
  return { pending, run, toast };
}

export function AsyncBoundary({ loading, error, retry, children }: { loading: boolean; error: Error | null; retry: () => void; children: React.ReactNode }) {
  if (loading) return <LoadingBlock />;
  if (error) return <ErrorState error={error} retry={retry} />;
  return children;
}

export function RequiredNote() {
  return <div className="notice"><AlertCircle size={16} /><span>标记 * 的字段为必填项。保存后数据将立即写入本地受控工作区。</span></div>;
}

export function required(value: unknown) { return value === '' || value === null || value === undefined; }
