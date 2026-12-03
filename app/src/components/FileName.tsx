import type { ReactNode } from 'react';

/**
 * 长文件名：中间省略，扩展名完整保留。
 *
 * 不用 CSS 末尾省略，是因为那会把 `.pdf/.step` 一起截掉；这里把名字拆成
 * “主干 + 扩展名”两个 span：主干可缩，扩展名不缩。完整名字仍放 title。
 */
export function FileName({ name, className }: { name: string; className?: string }): ReactNode {
  const dot = name.lastIndexOf('.');
  const hasExtension = dot > 0 && dot < name.length - 1 && name.length - dot <= 16;
  const stem = hasExtension ? name.slice(0, dot) : name;
  const extension = hasExtension ? name.slice(dot) : '';
  return <span className={`file-name${className ? ` ${className}` : ''}`} title={name}>
    <span className="file-name-stem">{stem}</span>
    {extension && <span className="file-name-ext">{extension}</span>}
  </span>;
}
