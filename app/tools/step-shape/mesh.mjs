import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const [source, dest] = process.argv.slice(2);
const load = file => import(pathToFileURL(path.resolve('server/features/material-workspace/preview',file)));
const {stepManifest} = await load('step.ts');
const {DEFAULT_PREVIEW_LIMITS:limits} = await load('types.ts');
if(fs.statSync(source).size>limits.maxInputBytes) throw Error('输入超出预览预算');
const input=fs.readFileSync(source);
const start=performance.now();
let result;
try {
  result=await stepManifest(input,{},limits,{});
} catch (problem) {
  // The parent receives a fixed exit code. Parser text and file paths stay in the child.
  if (problem.code?.startsWith('reader-')) process.exit(24);
  if (problem.kind==='limit') process.exit(23);
  if (problem.kind==='invalid') process.exit(22);
  throw problem;
}
const elapsed=performance.now()-start;
fs.writeFileSync(dest,JSON.stringify(result));
const {coverage,sourcePartCount,sourcePartCountExact,meshPartCount,proxyPartCount,omittedPartCount} = result.display;
fs.writeFileSync(path.join(path.dirname(dest),'coverage.json'),JSON.stringify({
  coverage,sourcePartCount,sourcePartCountExact,meshPartCount,proxyPartCount,omittedPartCount,
}));
console.log(JSON.stringify({inputBytes:input.length,parts:result.partCount,triangles:result.triangleCount,mode:result.display.mode,conversionMs:Math.round(elapsed),processPeakKiB:process.resourceUsage().maxRSS}));
