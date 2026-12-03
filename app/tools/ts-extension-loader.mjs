import fs from 'node:fs';

/**
 * 受限 Windows worker 的测试专用 ESM resolver。
 *
 * Node 自带 TypeScript transform 能加载 .ts，但不会像 Bundler 一样为项目内的
 * extensionless import 补扩展名。这里只在本机测试进程补 `.ts`/`.tsx` 和
 * `index.ts`，不转译语法、不启动 esbuild 服务。
 */
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    const relative = specifier.startsWith('./') || specifier.startsWith('../');
    if (!relative || (
      error?.code !== 'ERR_MODULE_NOT_FOUND'
      && error?.code !== 'ERR_UNSUPPORTED_DIR_IMPORT'
    )) throw error;
    const base = new URL(specifier, context.parentURL);
    for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
      const candidate = new URL(`${base.href}${suffix}`);
      if (fs.existsSync(candidate)) return nextResolve(candidate.href, context);
    }
    throw error;
  }
}

export async function load(url, context, nextLoad) {
  if (new URL(url).pathname.endsWith('.json')) {
    return {
      format: 'json',
      source: fs.readFileSync(new URL(url), 'utf8'),
      shortCircuit: true,
    };
  }
  return nextLoad(url, context);
}
