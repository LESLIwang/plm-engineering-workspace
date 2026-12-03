import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import typescript from 'typescript';

const sourceFile = /\.(?:m?ts|tsx)$/i;
const relativeRequest = /^(?:\.{1,2}\/|\/)/;

export async function resolve(specifier, context, nextResolve) {
  if (!relativeRequest.test(specifier)) return nextResolve(specifier, context);
  const candidates = [specifier, `${specifier}.ts`, `${specifier}.tsx`, `${specifier}/index.ts`, `${specifier}/index.tsx`];
  for (const candidate of candidates) {
    try {
      const url = new URL(candidate, context.parentURL);
      if (!(await stat(fileURLToPath(url))).isFile()) continue;
      return { url: url.href, shortCircuit: true };
    } catch {
      // 试下一个扩展名；最终交回 Node 报准确的未解析路径。
    }
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (new URL(url).pathname.endsWith('.json')) {
    const source = await readFile(fileURLToPath(url), 'utf8');
    return {
      format: 'module',
      source: `export default ${JSON.stringify(JSON.parse(source))};`,
      shortCircuit: true,
    };
  }
  if (!sourceFile.test(new URL(url).pathname)) return nextLoad(url, context);
  const fileName = fileURLToPath(url);
  const source = await readFile(fileName, 'utf8');
  const result = typescript.transpileModule(source, {
    fileName,
    compilerOptions: {
      target: typescript.ScriptTarget.ES2022,
      module: typescript.ModuleKind.ESNext,
      moduleResolution: typescript.ModuleResolutionKind.Bundler,
      jsx: typescript.JsxEmit.ReactJSX,
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
      isolatedModules: true,
      verbatimModuleSyntax: false,
      sourceMap: false,
    },
    reportDiagnostics: false,
  });
  return { format: 'module', source: result.outputText, shortCircuit: true };
}
