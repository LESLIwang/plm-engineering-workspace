/**
 * 表单草稿：只存在本机浏览器，按表单 + 对象键隔离。
 * 失败保留、关闭保留、保存成功或明确“取消”才清；不把草稿送到服务端。
 */
export function draftKey(prefix: string, ...parts: Array<string | number | null | undefined>): string {
  return [prefix, ...parts.map((part) => String(part ?? 'none'))].join(':');
}

export function readDraft<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function writeDraft<T>(key: string, value: T): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 浏览器禁用存储时不影响表单 */
  }
}

export function clearDraft(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    /* 浏览器禁用存储时不影响表单 */
  }
}
