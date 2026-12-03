 
import fs from 'node:fs';
import path from 'node:path';
import { PreviewProblem } from './types';

export type ReaderKind = 'dwg' | 'step';
export type ReaderStatus = 'ok' | 'unconfigured' | 'invalid';

export type ReaderState = {
  kind: ReaderKind;
  label: string;
  status: ReaderStatus;
  /** 只有 status=ok 才给出：读取器的绝对路径，仅进程内使用，不往接口/界面回显 */
  root: string | null;
  env: string;
  /** 给工程师看的原因（不含主机路径） */
  reason: string;
  /** 配置指引：该指到哪个目录、目录里应有什么 */
  hint: string;
};

type ReaderSpec = {
  label: string;
  env: string;
  /** 判定“目录里确实是一套完整读取器”的必需文件（相对 root） */
  required: string[];
  hint: string;
};

const SPECS: Record<ReaderKind, ReaderSpec> = {
  dwg: {
    label: 'DWG',
    env: 'PLM_DWG_READER_ROOT',
    required: [path.join('io', 'dwg', 'import.js'), path.join('core', 'geom', 'tessellate.js')],
    hint: '指向 everything-main 的 src/cad/src 目录（内含 io/dwg/import.js 与 core/geom/tessellate.js）；该读取器许可证为 AGPL-3.0-only，不随交付包分发。',
  },
  step: {
    label: 'STEP',
    env: 'PLM_STEP_READER_ROOT',
    required: ['occt-import-js.js', 'occt-import-js.wasm'],
    hint: '指向 occt-import-js 包解压后的 dist 目录（内含 occt-import-js.js 与 occt-import-js.wasm）；该读取器许可证为 LGPL-2.1，不随交付包分发。',
  },
};

/** 解析一次（不做缓存：改环境变量重启即生效，与其它预览配置一致） */
export function readerState(kind: ReaderKind, env: NodeJS.ProcessEnv = process.env): ReaderState {
  const spec = SPECS[kind];
  const raw = (env[spec.env] ?? '').trim();
  if (!raw) {
    return {
      kind, label: spec.label, status: 'unconfigured', root: null, env: spec.env,
      reason: `${spec.label} 读取器未配置：未设置 ${spec.env}。该格式仍可下载原件，PDF / Word / Excel / PowerPoint 不受影响。`,
      hint: spec.hint,
    };
  }
  // 相对值只按项目当前工作目录解析；不再向上层目录搜索
  const root = path.resolve(raw);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(root);
  } catch {
    return {
      kind, label: spec.label, status: 'invalid', root: null, env: spec.env,
      reason: `${spec.label} 读取器路径无效：${spec.env} 指向的目录不存在或不可访问。请检查配置后重启。`,
      hint: spec.hint,
    };
  }
  if (!stat.isDirectory()) {
    return {
      kind, label: spec.label, status: 'invalid', root: null, env: spec.env,
      reason: `${spec.label} 读取器路径无效：${spec.env} 应指向目录，而不是文件。`,
      hint: spec.hint,
    };
  }
  const missing = spec.required.filter((rel) => !fs.existsSync(path.join(root, rel)));
  if (missing.length > 0) {
    return {
      kind, label: spec.label, status: 'invalid', root: null, env: spec.env,
      reason: `${spec.label} 读取器不完整：目录里缺少 ${missing.map((rel) => rel.split(path.sep).join('/')).join('、')}。`,
      hint: spec.hint,
    };
  }
  return {
    kind, label: spec.label, status: 'ok', root, env: spec.env,
    reason: `${spec.label} 读取器已启用。`,
    hint: spec.hint,
  };
}

/** 只给状态与原因，不给路径：接口、日志、界面都用这一份 */
export function readerSummary(env: NodeJS.ProcessEnv = process.env): Array<Omit<ReaderState, 'root' | 'hint'>> {
  return (['dwg', 'step'] as ReaderKind[]).map((kind) => {
    const { root: _root, hint: _hint, ...rest } = readerState(kind, env);
    return rest;
  });
}

/** 读取器不可用时抛带 code 的问题：界面据此区分“读取器没启用”与“格式不支持” */
export function readerProblem(kind: ReaderKind, env: NodeJS.ProcessEnv = process.env): PreviewProblem {
  const state = readerState(kind, env);
  const code = state.status === 'unconfigured' ? 'reader-unconfigured' : 'reader-invalid';
  return new PreviewProblem('invalid', state.reason, code);
}
