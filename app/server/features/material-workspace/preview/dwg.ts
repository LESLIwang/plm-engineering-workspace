/**
 * DWG → 二维轮廓（派生几何）。
 *
 * 来源与许可证（重要）：
 *  - 读取器是 everything-main 的 CAD 模块（`src/cad`，`package.json` 声明 **AGPL-3.0-only**）；
 *  - **不随候选源码分发**：本文件只做动态加载，读取器位置**只由 `PLM_DWG_READER_ROOT`
 *    显式指定**（相对值按项目工作目录解析），不内置主机路径、不向上层目录搜索；
 *  - 交付包不含该读取器；对外分发/上线前需按 AGPL-3.0 评估或更换引擎。
 *
 * 输出只含从文件实体读出的坐标（线/圆弧/多段线/块展开后的几何），
 * 不执行图纸中的文字、标注、脚本或外部参照，不是精密 CAD 转换。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readerProblem, readerState } from './readers';
import {
  invalidProblem, limitProblem,
  type PreviewAccess, type PreviewDwgLayer, type PreviewDwgPath, type PreviewLimits,
  type PreviewManifest, type PreviewSource,
} from './types';

/** 读取器只依赖 CAD 自身的 core/geom，不需要 npm 包（hatch 填充、UI 图标不在此路径） */
type DwgReader = {
  parseDwg: (bytes: Uint8Array) => {
    version?: string;
    release?: string;
    warnings?: unknown[];
    stats?: { skipped?: Record<string, number> };
    drawing: {
      header?: { units?: unknown };
      blocks: Array<{ name: string; bx?: number; by?: number; entities: any[] }>;
      entities: any[];
    };
  };
  tessellate: (entity: any, tolerance: number) => Array<{ pts: number[]; closed?: boolean }>;
  bulgePolyPoints: (loop: any, closed: boolean, tolerance: number) => number[];
};

const GEOMETRY_TYPES = new Set(['line', 'circle', 'arc', 'ellipse', 'polyline', 'spline', 'point']);
const TOLERANCE = 0.05;
const kindOfReader = 'dwg' as const;

let cached: { root: string; reader: DwgReader } | null = null;

async function loadReader(): Promise<DwgReader> {
  // 只认显式配置；未配置/无效都按同一套原因返回，不向上层目录搜索，也不内置主机路径
  const state = readerState('dwg');
  if (state.status !== 'ok' || !state.root) throw readerProblem(kindOfReader);
  const root = state.root;
  if (cached?.root === root) return cached.reader;
  const load = (rel: string) => import(pathToFileURL(path.join(root, rel)).href);
  const [dwg, tess] = await Promise.all([
    load(path.join('io', 'dwg', 'import.js')) as Promise<{ parseDwg: DwgReader['parseDwg'] }>,
    load(path.join('core', 'geom', 'tessellate.js')) as Promise<{
      tessellate: DwgReader['tessellate']; bulgePolyPoints: DwgReader['bulgePolyPoints'];
    }>,
  ]);
  cached = {
    root,
    reader: { parseDwg: dwg.parseDwg, tessellate: tess.tessellate, bulgePolyPoints: tess.bulgePolyPoints },
  };
  return cached.reader;
}

type Bounds = [number, number, number, number];

const EMPTY: Bounds = [Infinity, Infinity, -Infinity, -Infinity];

function grow(box: Bounds, points: number[]): void {
  for (let index = 0; index < points.length; index += 2) {
    const x = points[index];
    const y = points[index + 1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x < box[0]) box[0] = x;
    if (y < box[1]) box[1] = y;
    if (x > box[2]) box[2] = x;
    if (y > box[3]) box[3] = y;
  }
}

function finished(box: Bounds): Bounds | null {
  return box[0] === Infinity ? null : box;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function roundedBounds(box: Bounds | null): Bounds | null {
  return box ? [round4(box[0]), round4(box[1]), round4(box[2]), round4(box[3])] : null;
}

function multiply(m: number[], n: number[]): number[] {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

function insertMatrix(entity: any, block: { bx?: number; by?: number }): number[] {
  const cos = Math.cos(entity.rot || 0);
  const sin = Math.sin(entity.rot || 0);
  const sx = entity.sx ?? 1;
  const sy = entity.sy ?? 1;
  const bx = block.bx || 0;
  const by = block.by || 0;
  const a = cos * sx;
  const b = sin * sx;
  const c = -sin * sy;
  const d = cos * sy;
  return [a, b, c, d, entity.x - (a * bx + c * by), entity.y - (b * bx + d * by)];
}

function transform(points: number[], matrix: number[]): number[] {
  const out: number[] = [];
  for (let index = 0; index < points.length; index += 2) {
    out.push(
      matrix[0] * points[index] + matrix[2] * points[index + 1] + matrix[4],
      matrix[1] * points[index] + matrix[3] * points[index + 1] + matrix[5],
    );
  }
  return out;
}

/**
 * 解析 DWG，返回只含几何的清单。
 *
 * 坐标保持文件内的 CAD 坐标（Y 向上），由界面负责一次 Y 翻转；
 * 图框（Title）与中心线（Center）不计入 `partBounds`，但保留在全图 `bounds` 里。
 */
export async function dwgManifest(
  buffer: Buffer, source: PreviewSource, limits: PreviewLimits, access: PreviewAccess,
): Promise<PreviewManifest> {
  const magic = buffer.subarray(0, 6).toString('ascii');
  if (!/^AC10\d\d$/.test(magic)) {
    throw invalidProblem('这个文件不是 DWG（文件头不是 AC10xx），可能已损坏或扩展名与实际格式不符');
  }
  const reader = await loadReader();
  let parsed: ReturnType<DwgReader['parseDwg']>;
  try {
    parsed = reader.parseDwg(new Uint8Array(buffer));
  } catch (error) {
    const message = (error as Error)?.message?.slice(0, 160) ?? '未知错误';
    throw invalidProblem(`DWG 无法解析：${message}`);
  }

  const drawing = parsed.drawing;
  const blocks = new Map(drawing.blocks.map((block) => [block.name, block]));
  const paths: PreviewDwgPath[] = [];
  const typeCounts: Record<string, number> = {};
  const layerBox = new Map<string, { count: number; box: Bounds }>();
  const overall = EMPTY.slice() as Bounds;
  const truncated: string[] = [];
  let entityCount = 0;
  let pointCount = 0;

  const addLayer = (layer: string, points: number[]) => {
    const entry = layerBox.get(layer) ?? { count: 0, box: EMPTY.slice() as Bounds };
    entry.count += 1;
    grow(entry.box, points);
    layerBox.set(layer, entry);
  };

  const emit = (entity: any, matrix: number[], stack: Set<string>) => {
    entityCount += 1;
    if (entityCount > limits.maxDwgEntities) {
      throw limitProblem(`展开块后实体超过 ${limits.maxDwgEntities} 个，超出 DWG 预览上限`);
    }
    typeCounts[entity.type] = (typeCounts[entity.type] || 0) + 1;

    if (entity.type === 'insert') {
      const block = blocks.get(entity.name);
      if (!block) return;
      if (stack.has(entity.name)) return;
      if (stack.size >= limits.maxDwgBlockDepth) {
        if (!truncated.some((line) => line.includes('块参照嵌套'))) {
          truncated.push(`块参照嵌套超过 ${limits.maxDwgBlockDepth} 层，深层内容未展开`);
        }
        return;
      }
      const next = multiply(matrix, insertMatrix(entity, block));
      const nested = new Set(stack);
      nested.add(entity.name);
      for (const child of block.entities) emit(child, next, nested);
      return;
    }

    let primitives: Array<{ pts: number[]; closed?: boolean }> = [];
    if (entity.type === 'hatch') {
      primitives = (entity.loops || []).map((loop: any) => ({
        pts: reader.bulgePolyPoints(loop, true, TOLERANCE), closed: true,
      }));
    } else if (GEOMETRY_TYPES.has(entity.type)) {
      primitives = reader.tessellate(entity, TOLERANCE);
    }

    for (const primitive of primitives) {
      if (!primitive.pts?.length) continue;
      if (paths.length >= limits.maxDwgPrimitives) {
        throw limitProblem(`几何图元超过 ${limits.maxDwgPrimitives} 个，超出 DWG 预览上限`);
      }
      const points = transform(primitive.pts, matrix);
      pointCount += points.length / 2;
      if (pointCount > limits.maxDwgPoints) {
        throw limitProblem(`几何点超过 ${limits.maxDwgPoints} 个，超出 DWG 预览上限`);
      }
      const layer = String(entity.layer || '0');
      paths.push({
        pts: points.map(round4), closed: Boolean(primitive.closed), layer,
      });
      grow(overall, points);
      addLayer(layer, points);
    }
  };

  for (const entity of drawing.entities) emit(entity, [1, 0, 0, 1, 0, 0], new Set());
  if (paths.length === 0) throw invalidProblem('DWG 里没有可显示的几何（可能只有文字/标注，或全部实体被跳过）');

  const sheetBox = finished(overall);
  if (!sheetBox) throw invalidProblem('DWG 几何范围为空');

  // 零件本体：排除图框与中心线；这两层只用于定位与参考
  const partBox = EMPTY.slice() as Bounds;
  for (const item of paths) {
    if (item.layer === 'Title' || item.layer === 'Center') continue;
    grow(partBox, item.pts);
  }

  const layers: PreviewDwgLayer[] = Array.from(layerBox.entries())
    .map(([name, value]) => ({
      name, count: value.count,
      bounds: (() => { const box = finished(value.box) ?? [0, 0, 0, 0]; return [round4(box[0]), round4(box[1]), round4(box[2]), round4(box[3])] as Bounds; })(),
    }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const warnings = Array.isArray(parsed.warnings)
    ? parsed.warnings.slice(0, 20).map((message) => String(message).slice(0, 160))
    : [];
  const skipped = parsed.stats?.skipped && typeof parsed.stats.skipped === 'object' ? parsed.stats.skipped : {};

  return {
    kind: 'dwg', source, access,
    version: String(parsed.version ?? 'unknown'),
    release: String(parsed.release ?? 'unknown'),
    units: String(drawing.header?.units ?? 'unknown'),
    bounds: [round4(sheetBox[0]), round4(sheetBox[1]), round4(sheetBox[2]), round4(sheetBox[3])],
    sheet: { width: round4(sheetBox[2] - sheetBox[0]), height: round4(sheetBox[3] - sheetBox[1]) },
    partBounds: roundedBounds(finished(partBox)),
    titleBounds: roundedBounds(finished(layerBox.get('Title')?.box ?? (EMPTY.slice() as Bounds))),
    layers, paths,
    entityCount: drawing.entities.length,
    primitiveCount: paths.length,
    pointCount: Math.round(pointCount),
    typeCounts, warnings, skipped: skipped as Record<string, number>,
    truncated,
    note: '只读二维几何：线、圆弧、多段线与块参照展开；文字、标注、填充线与外部参照不参与显示。坐标按文件内 CAD 坐标（Y 向上）输出，界面显示时翻转一次 Y。',
  };
}
