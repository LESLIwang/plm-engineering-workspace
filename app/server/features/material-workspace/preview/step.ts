 
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { readerProblem, readerState } from './readers';
import {
  invalidProblem, limitProblem,
  type PreviewAccess, type PreviewLimits, type PreviewManifest,
  type PreviewSource, type PreviewStepDisplay, type PreviewStepPart,
} from './types';

type OcctMesh = {
  name?: string;
  attributes: { position: { array: ArrayLike<number> } };
  index: { array: ArrayLike<number> };
};
type OcctNode = { name: string; meshes: number[]; children: OcctNode[] };
type OcctResult = { success: boolean; root: OcctNode; meshes: OcctMesh[] };
type OcctModule = { ReadStepFile: (bytes: Uint8Array, params: Record<string, unknown>) => OcctResult };
type OcctFactory = (options: { locateFile: (file: string) => string }) => Promise<OcctModule>;

const kindOfReader = 'step' as const;

const PART_COLORS = ['#2563eb', '#ea580c', '#059669', '#7c3aed', '#0891b2', '#b45309', '#be123c', '#4d7c0f'];
const PROXY_COLOR = '#64748b';
const PROXY_TRIANGLES = 12;

let cached: { root: string; module: Promise<OcctModule> } | null = null;

/** 读取器版本与许可证：只在已启用时读，不回显路径 */
export function stepReaderInfo(): { status: string; version: string | null; license: string | null } {
  const state = readerState('step');
  if (state.status !== 'ok' || !state.root) return { status: state.status, version: null, license: null };
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(state.root, '..', 'package.json'), 'utf8')) as { version?: string; license?: string };
    return { status: 'ok', version: pkg.version ?? null, license: pkg.license ?? null };
  } catch {
    return { status: 'ok', version: null, license: null };
  }
}

async function loadReader(): Promise<OcctModule> {
  const state = readerState('step');
  if (state.status !== 'ok' || !state.root) throw readerProblem(kindOfReader);
  const root = state.root;
  if (cached?.root === root) return cached.module;
  const require = createRequire(path.join(process.cwd(), 'package.json'));
  const factory = require(path.join(root, 'occt-import-js.js')) as OcctFactory;
  const module = factory({ locateFile: (file: string) => path.join(root, file) });
  cached = { root, module };
  return module;
}

type Box = [number, number, number, number, number, number];

const EMPTY: Box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];

function grow(box: Box, positions: ArrayLike<number>): void {
  for (let index = 0; index + 2 < positions.length; index += 3) {
    for (let axis = 0; axis < 3; axis += 1) {
      const value = positions[index + axis];
      if (!Number.isFinite(value)) continue;
      if (value < box[axis]) box[axis] = value;
      if (value > box[axis + 3]) box[axis + 3] = value;
    }
  }
}

function finished(box: Box): Box | null {
  return box[0] === Infinity ? null : box;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function rounded(box: Box): Box {
  return box.map(round3) as Box;
}

type SourcePart = {
  name: string;
  path: string;
  depth: number;
  color: string;
  bbox: Box;
  size: [number, number, number];
  triangles: number;
  vertices: number;
  position: ArrayLike<number>;
  index: ArrayLike<number>;
};

type GeometryUnit = Omit<PreviewStepPart, 'id' | 'sourceParts' | 'representation'> & {
  sourceParts: number;
  representation: 'mesh' | 'bounds';
};

type StepSummary = {
  parts: PreviewStepPart[];
  bounds: Box;
  triangleCount: number;
  vertexCount: number;
  maxDepth: number;
  nodeCount: number;
  truncated: string[];
  warnings: string[];
  display: PreviewStepDisplay;
};

function unionBox(target: Box, source: Box): void {
  for (let axis = 0; axis < 3; axis += 1) {
    if (source[axis] < target[axis]) target[axis] = source[axis];
    if (source[axis + 3] > target[axis + 3]) target[axis + 3] = source[axis + 3];
  }
}

function diagonal(box: Box): number {
  return Math.hypot(box[3] - box[0], box[4] - box[1], box[5] - box[2]);
}

 
function boxGeometry(box: Box): { position: number[]; index: number[] } {
  const [x0, y0, z0, x1, y1, z1] = box;
  return {
    position: [
      x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0,
      x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1,
    ],
    index: [
      0, 2, 1, 0, 3, 2,
      4, 5, 6, 4, 6, 7,
      0, 1, 5, 0, 5, 4,
      1, 2, 6, 1, 6, 5,
      2, 3, 7, 2, 7, 6,
      3, 0, 4, 3, 4, 7,
    ],
  };
}

function copyMesh(position: ArrayLike<number>, index: ArrayLike<number>): { position: number[]; index: number[] } {
  const flatPosition: number[] = [];
  for (let cursor = 0; cursor < position.length; cursor += 1) flatPosition.push(round3(position[cursor]));
  const flatIndex: number[] = [];
  for (let cursor = 0; cursor < index.length; cursor += 1) flatIndex.push(index[cursor]);
  return { position: flatPosition, index: flatIndex };
}

function mergeUnits(group: GeometryUnit[], id: number): PreviewStepPart {
  const position: number[] = [];
  const index: number[] = [];
  const bbox: Box = EMPTY.slice() as Box;
  let triangles = 0;
  let vertices = 0;
  let sourceParts = 0;
  const kinds = new Set<GeometryUnit['representation']>();
  for (const unit of group) {
    const offset = vertices;
    for (const value of unit.position) position.push(value);
    for (const value of unit.index) index.push(value + offset);
    vertices += unit.vertices;
    triangles += unit.triangles;
    sourceParts += unit.sourceParts;
    kinds.add(unit.representation);
    unionBox(bbox, unit.bbox);
  }
  const representation: PreviewStepPart['representation'] = kinds.size > 1
    ? 'mixed'
    : (kinds.has('mesh') ? 'mesh' : 'bounds');
  const first = group[0];
  const label = group.length === 1
    ? first.name
    : `${first.name} 等 ${group.length} 个显示单元`;
  return {
    id,
    name: label,
    path: group.length === 1 ? first.path : `${first.path} 等`,
    depth: Math.min(...group.map((unit) => unit.depth)),
    color: first.color,
    bbox: rounded(bbox),
    size: [
      round3(bbox[3] - bbox[0]),
      round3(bbox[4] - bbox[1]),
      round3(bbox[5] - bbox[2]),
    ],
    triangles,
    vertices,
    sourceParts,
    representation,
    position,
    index,
  };
}

 
function packUnits(units: GeometryUnit[], maxParts: number): PreviewStepPart[] {
  if (units.length <= maxParts) {
    return units.map((unit, id) => ({
      ...unit,
      id,
      position: [...unit.position],
      index: [...unit.index],
    }));
  }
  const groupSize = Math.ceil(units.length / maxParts);
  const packed: PreviewStepPart[] = [];
  for (let cursor = 0; cursor < units.length; cursor += groupSize) {
    packed.push(mergeUnits(units.slice(cursor, cursor + groupSize), packed.length));
  }
  return packed;
}

/**
 * 把 XDE 树摊平成零件列表。
 *
 * 只统计**带网格的节点**：装配节点本身没有三角形，作为路径前缀保留，
 * 这样界面能说清“哪个子装配下的哪个零件”。
 */
export function summarizeStep(result: OcctResult, limits: PreviewLimits): StepSummary {
  const captured: SourcePart[] = [];
  const truncated: string[] = [];
  const warnings: string[] = [];
  const overall: Box = EMPTY.slice() as Box;
  let triangleCount = 0;
  let vertexCount = 0;
  let partCount = 0;
  let nodeCount = 0;
  let maxDepth = 0;
  let depthLimited = false;
  const captureLimit = Math.max(
    1,
    Math.min(limits.maxStepSources, Math.max(1, Math.floor(limits.maxStepTriangles / PROXY_TRIANGLES))),
  );

  const walk = (node: OcctNode, pathNames: string[], depth: number) => {
    nodeCount += 1;
    if (depth > maxDepth) maxDepth = depth;
    const label = String(node.name || '').trim();
    const name = label || '未命名';
    // 根节点常常没有名字：不把它塞进路径，避免每件都带一个“未命名 /”
    const trail = label ? [...pathNames, label] : pathNames;

    if (node.meshes?.length) {
      if (depth > limits.maxStepDepth) {
        depthLimited = true;
      } else {
        for (const meshIndex of node.meshes) {
          const mesh = result.meshes[meshIndex];
          if (!mesh) continue;
          const position = mesh.attributes?.position?.array ?? [];
          const index = mesh.index?.array ?? [];
          const triangles = Math.floor(index.length / 3);
          if (triangles === 0) continue;
          const bbox: Box = EMPTY.slice() as Box;
          grow(bbox, position);
          const box = finished(bbox);
          if (!box) continue;
          const vertices = Math.floor(position.length / 3);
          if (captured.length < captureLimit) {
            captured.push({
              name,
              path: trail.join(' / '),
              depth,
              color: PART_COLORS[partCount % PART_COLORS.length],
              bbox: rounded(box),
              size: [round3(box[3] - box[0]), round3(box[4] - box[1]), round3(box[5] - box[2])],
              triangles,
              vertices,
              position,
              index,
            });
          }
          partCount += 1;
          grow(overall, position);
          triangleCount += triangles;
          vertexCount += vertices;
        }
      }
    }

    for (const child of node.children ?? []) walk(child, trail, depth + 1);
  };

  walk(result.root, [], 0);
  if (depthLimited) truncated.push(`装配层级超过 ${limits.maxStepDepth} 层，更深层零件未展开`);
  const omittedPartCount = Math.max(0, partCount - captured.length);
  const bounds = finished(overall) ?? ([0, 0, 0, 0, 0, 0] as Box);
  const overBudget = partCount > limits.maxStepParts
    || triangleCount > limits.maxStepTriangles
    || omittedPartCount > 0;
  const coverageComplete = !depthLimited && omittedPartCount === 0;

  if (!overBudget) {
    const units: GeometryUnit[] = captured.map((part) => {
      const mesh = copyMesh(part.position, part.index);
      return {
        name: part.name,
        path: part.path,
        depth: part.depth,
        color: part.color,
        bbox: part.bbox,
        size: part.size,
        triangles: part.triangles,
        vertices: part.vertices,
        position: mesh.position,
        index: mesh.index,
        sourceParts: 1,
        representation: 'mesh',
      };
    });
    const parts = packUnits(units, limits.maxStepParts);
    return {
      parts,
      bounds: rounded(bounds),
      triangleCount,
      vertexCount,
      maxDepth,
      nodeCount,
      truncated,
      warnings,
      display: {
        mode: 'full',
        coverage: coverageComplete ? 'complete' : 'partial',
        sourcePartCount: partCount,
        sourcePartCountExact: !depthLimited,
        sourceTriangleCount: triangleCount,
        sourceTriangleCountExact: !depthLimited,
        meshPartCount: captured.length,
        proxyPartCount: 0,
        outputPartCount: parts.length,
        outputTriangleCount: triangleCount,
        omittedPartCount,
        sourceScanLimit: captureLimit,
        representatives: captured.slice(0, 12).map((part) => ({
          name: part.name,
          path: part.path,
          size: part.size,
          color: part.color,
          representation: 'mesh',
        })),
      },
    };
  }

  /**
   * 超预算总览：默认每个实例先预留 12 个代理三角面。面数还够时把网格
   * 替换回代理；选择顺序先照顾大轮廓件，再照顾小件，最后按面数从少到多填满。
   * 这样能在同一硬上限下尽量保留原几何，且不因为“小”而把零件静默丢掉。
   */
  const selected = new Set<number>();
  let outputTriangles = captured.length * PROXY_TRIANGLES;
  const selectionOrder: number[] = [];
  const addOrder = (index: number) => {
    if (!selectionOrder.includes(index)) selectionOrder.push(index);
  };
  captured
    .map((part, index) => ({ index, diagonal: diagonal(part.bbox) }))
    .sort((left, right) => right.diagonal - left.diagonal)
    .slice(0, 12)
    .forEach((item) => addOrder(item.index));
  captured
    .map((part, index) => ({ index, diagonal: diagonal(part.bbox) }))
    .sort((left, right) => left.diagonal - right.diagonal)
    .slice(0, 24)
    .forEach((item) => addOrder(item.index));
  captured
    .map((part, index) => ({ index, triangles: part.triangles }))
    .sort((left, right) => left.triangles - right.triangles)
    .forEach((item) => addOrder(item.index));

  for (const index of selectionOrder) {
    const part = captured[index];
    const nextCost = outputTriangles - PROXY_TRIANGLES + part.triangles;
    if (nextCost <= limits.maxStepTriangles) {
      selected.add(index);
      outputTriangles = nextCost;
    }
  }
  if (outputTriangles > limits.maxStepTriangles) {
    throw limitProblem(
      `装配实例和三角面均超过安全总览预算（${limits.maxStepTriangles} 个显示三角面），当前读取器无法在不伪造几何的前提下给出总览`,
    );
  }

  const units: GeometryUnit[] = [];
  captured.forEach((part, index) => {
    const isMesh = selected.has(index);
    const geometry = isMesh
      ? copyMesh(part.position, part.index)
      : boxGeometry(part.bbox);
    units.push({
      name: isMesh ? part.name : `${part.name}（外框）`,
      path: part.path,
      depth: part.depth,
      color: isMesh ? part.color : PROXY_COLOR,
      bbox: part.bbox,
      size: part.size,
      triangles: isMesh ? part.triangles : PROXY_TRIANGLES,
      vertices: isMesh ? part.vertices : 8,
      position: geometry.position,
      index: geometry.index,
      sourceParts: 1,
      representation: isMesh ? 'mesh' : 'bounds',
    });
  });
  const parts = packUnits(units, limits.maxStepParts);
  const proxyPartCount = captured.length - selected.size;
  warnings.push(
    `简化总览：源文件 ${partCount} 件${depthLimited ? '（至少）' : ''}、${triangleCount} 个三角面超过单次完整显示预算；`
    + `本次以 ${parts.length} 个输出批次显示，${selected.size} 件保留真实网格，${proxyPartCount} 件使用真实包围盒代理。`,
  );
  if (proxyPartCount > 0) {
    warnings.push('灰色外框仅表示该实例的真实范围和装配位置，不是零件外形；其余彩色实体才是读取器生成的可信网格。');
  }
  if (omittedPartCount > 0) {
    warnings.push(
      `件数超过安全扫描上限 ${captureLimit}，本次仅覆盖前 ${captured.length} 件；`
      + `还有 ${omittedPartCount} 件未进入总览，当前结果不是整机完整范围。`,
    );
  }
  if (depthLimited) warnings.push('装配层级触顶，深层零件未统计或绘制；件数与包围盒均为部分结果。');

  const representativeOrder = [
    ...selectionOrder.filter((index) => selected.has(index)),
    ...captured.map((_part, index) => index).filter((index) => !selected.has(index)),
  ].slice(0, 12);

  return {
    parts,
    bounds: rounded(bounds),
    triangleCount,
    vertexCount,
    maxDepth,
    nodeCount,
    truncated,
    warnings,
    display: {
      mode: 'overview',
      coverage: coverageComplete ? 'complete' : 'partial',
      sourcePartCount: partCount,
      sourcePartCountExact: !depthLimited,
      sourceTriangleCount: triangleCount,
      sourceTriangleCountExact: !depthLimited,
      meshPartCount: selected.size,
      proxyPartCount,
      outputPartCount: parts.length,
      outputTriangleCount: outputTriangles,
      omittedPartCount,
      sourceScanLimit: captureLimit,
      representatives: representativeOrder.map((index) => {
        const part = captured[index];
        return {
          name: part.name,
          path: part.path,
          size: part.size,
          color: selected.has(index) ? part.color : PROXY_COLOR,
          representation: selected.has(index) ? 'mesh' : 'bounds',
        };
      }),
    },
  };
}

/** 从 STEP 文本里读长度单位声明：只认文本证据，不看文件名 */
export function declaredUnitOf(text: string): string {
  if (/CONVERSION_BASED_UNIT\s*\(\s*'INCH'/i.test(text)) return 'inch';
  if (/CONVERSION_BASED_UNIT\s*\(\s*'FOOT'/i.test(text)) return 'foot';
  if (/CONVERSION_BASED_UNIT\s*\(\s*'MILLIMETRE'/i.test(text)) return 'mm';
  if (/SI_UNIT\s*\(\s*\.MILLI\.\s*,\s*\.METRE\.\s*\)/i.test(text)) return 'mm';
  if (/SI_UNIT\s*\(\s*\$\s*,\s*\.METRE\.\s*\)/i.test(text)) return 'm';
  return 'unknown';
}

const SCHEMA_LABEL: Array<[RegExp, string]> = [
  [/AUTOMOTIVE_DESIGN/i, 'AP214（汽车设计）'],
  [/CONFIG_CONTROL_DESIGN|CONFIGURATION_CONTROL/i, 'AP203（配置控制）'],
  [/AP242|MANAGED_MODEL_BASED_3D_ENGINEERING/i, 'AP242（基于模型的三维工程）'],
  [/AUTOMOTIVE_DESIGN_CC2/i, 'AP214 CC2'],
];

/**
 * 解析 STEP，返回零件列表与三角网格。
 *
 * 单位：读取器把几何统一换算为**毫米**（`occt-import-js` 默认行为，已由毫米/米/英寸三份
 * 同尺寸立方体样本登记在 evidence 中），因此界面不再做单位换算。
 */
export async function stepManifest(
  buffer: Buffer, source: PreviewSource, limits: PreviewLimits, access: PreviewAccess,
): Promise<PreviewManifest> {
  const head = buffer.subarray(0, 64).toString('latin1').replace(/^\uFEFF/, '').trimStart();
  if (!head.startsWith('ISO-10303-21')) {
    throw invalidProblem('这个文件不是 STEP（缺少 ISO-10303-21 文件头），可能已损坏或扩展名与实际格式不符');
  }
  const headText = buffer.subarray(0, 8192).toString('latin1');
  const declaredUnits = declaredUnitOf(headText);
  const schemaText = buffer.subarray(0, 2048).toString('latin1');
  const schemaMatch = /FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'/i.exec(schemaText);
  const rawSchema = schemaMatch?.[1] ?? '';
  const schema = SCHEMA_LABEL.find(([pattern]) => pattern.test(rawSchema))?.[1]
    ?? (rawSchema ? rawSchema.slice(0, 60) : '未声明');

  const reader = await loadReader();
  let result: OcctResult;
  try {
    result = reader.ReadStepFile(new Uint8Array(buffer), {
      linearDeflection: 0.5,
      angularDeflection: 0.5,
      linearUnit: 'millimeter',
    });
  } catch (error) {
    const message = (error as Error)?.message?.slice(0, 160) ?? '未知错误';
    throw invalidProblem(`STEP 无法解析：${message}`);
  }
  if (!result?.success) {
    throw invalidProblem('STEP 读取失败：文件可能已损坏、含有不支持的外部引用，或不是实体模型');
  }

  const summary = summarizeStep(result, limits);
  if (summary.parts.length === 0) {
    throw invalidProblem('STEP 里没有可显示的实体：可能只有曲线/曲面、全部被跳过，或模型为空');
  }

  const bounds = summary.bounds;
  return {
    kind: 'step', source, access,
    units: 'mm',
    declaredUnits,
    schema,
    bounds,
    size: [round3(bounds[3] - bounds[0]), round3(bounds[4] - bounds[1]), round3(bounds[5] - bounds[2])],
    parts: summary.parts,
    partCount: summary.display.sourcePartCount,
    triangleCount: summary.display.sourceTriangleCount,
    vertexCount: summary.vertexCount,
    maxDepth: summary.maxDepth,
    nodeCount: summary.nodeCount,
    display: summary.display,
    truncated: summary.truncated,
    warnings: summary.warnings,
    note: summary.display.mode === 'overview'
      ? '只读派生几何：本次是受预算约束的装配总览。彩色实体为读取器生成的真实网格，灰色外框为真实包围盒代理；坐标沿用装配变换并统一换算为毫米。可旋转、缩放、恢复视角，但不能用于测量，原件仍需按下载授权获取。'
      : '只读派生几何：把 STEP 的实体离散成三角面显示，坐标已统一换算为毫米；可旋转、缩放、恢复视角，用于判断形状与相对位置，不能用于测量。原件仍需按下载授权获取。',
  };
}
