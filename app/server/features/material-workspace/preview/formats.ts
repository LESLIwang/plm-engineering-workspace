/**
 * 格式判定与“为什么不支持”的说明。
 *
 * 单独一份、零依赖：业务进程只读这一份，不需要把 OOXML 解析器（JSZip）加载进业务进程。
 * 需要解析的格式清单也只有这里一份，避免两处各写一套白名单。
 */

export const IMAGE_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
};

export function extOf(name: string): string {
  const index = name.lastIndexOf('.');
  return index >= 0 ? name.slice(index + 1).toLowerCase() : '';
}

/** 预览窗口能**内嵌原件**的格式（仍需下载授权）；其它格式没有通用原字节接口 */
export function isInlineOriginal(ext: string): boolean {
  return ext === 'pdf' || IMAGE_EXT[ext] !== undefined;
}

export const PREVIEWABLE = new Set([
  'pdf', 'docx', 'pptx', 'xlsx', 'doc', 'xls', 'ppt', 'dwg', 'step', 'stp', ...Object.keys(IMAGE_EXT),
]);

export function unsupportedReason(ext: string): string {
  if (ext === 'dxf') return 'DXF 预览尚未接入（本轮先接 DWG）；可下载原件。';
  if (['igs', 'iges'].includes(ext)) return 'IGES 预览尚未接入（本轮先接 STEP）；可下载原件用 CAD 打开。';
  if (ext === 'stl') return 'STL 预览尚未接入（本轮只接 STEP 装配）；可下载原件用本机软件打开。';
  if (['zip', 'rar', '7z'].includes(ext)) return '压缩包不预览，请下载后解压。';
  return `暂不支持预览 .${ext || '未知'} 文件，可下载原件。`;
}
