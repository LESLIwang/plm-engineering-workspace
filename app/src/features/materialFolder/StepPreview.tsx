import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Box, Maximize2, Minus, Plus, RotateCcw } from 'lucide-react';
import type { FilePreview } from './api';

type StepData = Extract<FilePreview, { kind: 'step' }>;
type Vec3 = [number, number, number];

const DEG = Math.PI / 180;
/** 初始视角：从左前上方看，和常见 CAD 的等轴测接近 */
const INITIAL_YAW = -38;
const INITIAL_PITCH = 26;
const LIGHT: Vec3 = (() => {
  const raw: Vec3 = [-0.35, 0.55, 0.76];
  const length = Math.hypot(...raw);
  return [raw[0] / length, raw[1] / length, raw[2] / length];
})();

function rgbOf(hex: string): Vec3 {
  const value = hex.replace('#', '');
  return [
    parseInt(value.slice(0, 2), 16),
    parseInt(value.slice(2, 4), 16),
    parseInt(value.slice(4, 6), 16),
  ];
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

type Triangle = { a: Vec3; b: Vec3; c: Vec3; color: Vec3 };

type Projected = { x: number; y: number; depth: number };

/**
 * STEP 三角网格。
 *
 * 只用 canvas 2D 的画家算法：按视角旋转后按深度排序、逐面填色（带方向光）。
 * 不引入三维库，也不做透视——正交投影对“判断形状与相对位置”足够，
 * 且不会让远处零件看起来更小而产生误判。
 */
export default function StepPreview({ data }: { data: StepData }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [yaw, setYaw] = useState(INITIAL_YAW);
  const [pitch, setPitch] = useState(INITIAL_PITCH);
  const [zoom, setZoom] = useState(1);
  const [size, setSize] = useState({ width: 720, height: 460 });
  const [drawn, setDrawn] = useState(0);
  const drag = useRef<{ x: number; y: number; yaw: number; pitch: number } | null>(null);

  /** 摊平成三角形列表；一次算好，旋转时只重投影 */
  const triangles = useMemo<Triangle[]>(() => {
    const list: Triangle[] = [];
    for (const part of data.parts) {
      const color = rgbOf(part.color);
      const position = part.position;
      const index = part.index;
      for (let cursor = 0; cursor + 2 < index.length; cursor += 3) {
        const ia = index[cursor] * 3;
        const ib = index[cursor + 1] * 3;
        const ic = index[cursor + 2] * 3;
        if (ia + 2 >= position.length || ib + 2 >= position.length || ic + 2 >= position.length) continue;
        list.push({
          a: [position[ia], position[ia + 1], position[ia + 2]],
          b: [position[ib], position[ib + 1], position[ib + 2]],
          c: [position[ic], position[ic + 1], position[ic + 2]],
          color,
        });
      }
    }
    return list;
  }, [data]);

  const center = useMemo<Vec3>(() => {
    const [minX, minY, minZ, maxX, maxY, maxZ] = data.bounds;
    return [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
  }, [data]);

  useEffect(() => { setYaw(INITIAL_YAW); setPitch(INITIAL_PITCH); setZoom(1); }, [data.source.fileId]);

  /** 容器尺寸跟随，保证画布按设备像素比清晰 */
  useEffect(() => {
    const element = wrapRef.current;
    if (!element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      setSize({ width: Math.max(320, Math.round(rect.width)), height: Math.max(300, Math.round(rect.height)) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || triangles.length === 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = size.width;
    const height = size.height;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    const context = canvas.getContext('2d');
    if (!context) return;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, width, height);

    const cosY = Math.cos(yaw * DEG);
    const sinY = Math.sin(yaw * DEG);
    const cosP = Math.cos(pitch * DEG);
    const sinP = Math.sin(pitch * DEG);
    const [cx, cy, cz] = center;

    const rotate = (point: Vec3): Projected => {
      const dx = point[0] - cx;
      const dy = point[1] - cy;
      const dz = point[2] - cz;
      const x1 = dx * cosY - dy * sinY;
      const y1 = dx * sinY + dy * cosY;
      const y2 = y1 * cosP - dz * sinP;
      const z2 = y1 * sinP + dz * cosP;
      return { x: x1, y: -y2, depth: z2 };
    };

    // 先按当前角度量一次投影范围，再按画布贴合；缩放只影响贴合系数，不改比例
    const [minX, minY, minZ, maxX, maxY, maxZ] = data.bounds;
    let spanX = 1;
    let spanY = 1;
    {
      let x0 = Infinity; let x1 = -Infinity; let y0 = Infinity; let y1 = -Infinity;
      for (const corner of [
        [minX, minY, minZ], [maxX, minY, minZ], [minX, maxY, minZ], [maxX, maxY, minZ],
        [minX, minY, maxZ], [maxX, minY, maxZ], [minX, maxY, maxZ], [maxX, maxY, maxZ],
      ] as Vec3[]) {
        const projected = rotate(corner);
        x0 = Math.min(x0, projected.x); x1 = Math.max(x1, projected.x);
        y0 = Math.min(y0, projected.y); y1 = Math.max(y1, projected.y);
      }
      spanX = Math.max(x1 - x0, 1e-6);
      spanY = Math.max(y1 - y0, 1e-6);
    }
    const scale = Math.min(width / spanX, height / spanY) * 0.86 * zoom;
    const toScreen = (projected: Projected): [number, number] => [
      width / 2 + projected.x * scale,
      height / 2 + projected.y * scale,
    ];

    const faces: Array<{ points: Array<[number, number]>; depth: number; shade: number; color: Vec3 }> = [];
    for (const triangle of triangles) {
      const pa = rotate(triangle.a);
      const pb = rotate(triangle.b);
      const pc = rotate(triangle.c);
      // 视图坐标下的法向（屏幕 y 已翻转，这里用翻转后的分量计算朝向不影响 |点积|）
      const ux = pb.x - pa.x; const uy = pb.y - pa.y; const uz = pb.depth - pa.depth;
      const vx = pc.x - pa.x; const vy = pc.y - pa.y; const vz = pc.depth - pa.depth;
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const length = Math.hypot(nx, ny, nz) || 1;
      const shade = 0.34 + 0.66 * Math.abs((nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]) / length);
      faces.push({
        points: [toScreen(pa), toScreen(pb), toScreen(pc)],
        depth: (pa.depth + pb.depth + pc.depth) / 3,
        shade,
        color: triangle.color,
      });
    }
    // 远 → 近
    faces.sort((left, right) => left.depth - right.depth);

    context.lineJoin = 'round';
    context.lineWidth = 0.6;
    for (const face of faces) {
      const [p0, p1, p2] = face.points;
      const stroke = `rgb(${Math.round(face.color[0] * face.shade)},${Math.round(face.color[1] * face.shade)},${Math.round(face.color[2] * face.shade)})`;
      context.beginPath();
      context.moveTo(p0[0], p0[1]);
      context.lineTo(p1[0], p1[1]);
      context.lineTo(p2[0], p2[1]);
      context.closePath();
      context.fillStyle = stroke;
      context.strokeStyle = stroke;
      context.fill();
      context.stroke();
    }
    setDrawn(faces.length);
  }, [triangles, center, data.bounds, yaw, pitch, zoom, size]);

  useEffect(() => { draw(); }, [draw]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      setZoom((current) => clamp(current * (event.deltaY > 0 ? 1 / 1.12 : 1.12), 0.2, 12));
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, []);

  const reset = () => { setYaw(INITIAL_YAW); setPitch(INITIAL_PITCH); setZoom(1); };
  const overview = data.display.mode === 'overview';
  const legend = overview ? data.display.representatives : data.parts;

  return <div className="mf-step">
    <div className="mf-step-toolbar">
      <ButtonLike testid="mf-preview-step-zoom-in" label="放大" onClick={() => setZoom((value) => clamp(value * 1.25, 0.2, 12))}><Plus size={14} /></ButtonLike>
      <ButtonLike testid="mf-preview-step-zoom-out" label="缩小" onClick={() => setZoom((value) => clamp(value / 1.25, 0.2, 12))}><Minus size={14} /></ButtonLike>
      <ButtonLike testid="mf-preview-step-reset" label="恢复视角" onClick={reset}><Maximize2 size={14} /></ButtonLike>
      <ButtonLike testid="mf-preview-step-front" label="前视" onClick={() => { setYaw(0); setPitch(0); }}><RotateCcw size={14} /></ButtonLike>
      <ButtonLike testid="mf-preview-step-iso" label="等轴测" onClick={() => { setYaw(INITIAL_YAW); setPitch(INITIAL_PITCH); }}><Box size={14} /></ButtonLike>
      <span className={`mf-step-mode ${overview ? 'is-overview' : ''}`} data-testid="mf-preview-step-mode">
        {overview ? `简化总览 · ${data.display.coverage === 'complete' ? '全覆盖' : '部分覆盖'}` : '完整显示'}
      </span>
      <span className="mf-step-hint">拖动旋转 · 滚轮缩放 · 正交投影，不随远近变形</span>
    </div>

    <div className="mf-step-stage" ref={wrapRef}>
      <canvas
        ref={canvasRef}
        className="mf-step-canvas"
        data-testid="mf-preview-step"
        data-yaw={Math.round(yaw * 100) / 100}
        data-pitch={Math.round(pitch * 100) / 100}
        data-zoom={Math.round(zoom * 1000) / 1000}
        data-display-mode={data.display.mode}
        data-coverage={data.display.coverage}
        data-parts={data.partCount}
        data-output-parts={data.parts.length}
        data-mesh-parts={data.display.meshPartCount}
        data-proxy-parts={data.display.proxyPartCount}
        data-triangles={drawn}
        style={{ width: '100%', height: '100%' }}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture?.(event.pointerId);
          drag.current = { x: event.clientX, y: event.clientY, yaw, pitch };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (!start) return;
          setYaw(start.yaw - (event.clientX - start.x) * 0.45);
          setPitch(clamp(start.pitch + (event.clientY - start.y) * 0.45, -89, 89));
        }}
        onPointerUp={() => { drag.current = null; }}
        onPointerCancel={() => { drag.current = null; }}
        onDoubleClick={reset}
      />
      <div className="mf-step-axis" aria-hidden="true"><b>Z ↑</b><span>装配坐标 · 正交视图</span></div>
    </div>

    <div className="mf-step-summary" data-testid="mf-preview-step-summary">
      <span>包围盒 <b>{data.size[0]} × {data.size[1]} × {data.size[2]}</b> {data.units}</span>
      <span>零件总数 <b>{data.partCount}</b>{data.display.sourcePartCountExact ? '' : '（至少）'}</span>
      <span>源网格三角面 <b>{data.triangleCount}</b>{data.display.sourceTriangleCountExact ? '' : '（至少）'}</span>
      {overview && <span>当前显示 <b>{data.display.outputTriangleCount}</b> 三角面 · <b>{data.display.meshPartCount}</b> 件真实网格</span>}
      {overview && data.display.proxyPartCount > 0 && <span>外框代理 <b>{data.display.proxyPartCount}</b> 件</span>}
      <span>{data.schema}</span>
      <span className="muted">
        {data.declaredUnits === 'mm' || data.declaredUnits === 'unknown'
          ? `文件声明 ${data.declaredUnits}；显示单位 mm`
          : `文件声明 ${data.declaredUnits}，已换算为 mm`}
        ；只读派生几何，不能测量
      </span>
    </div>

    <div className="mf-step-parts" data-testid="mf-preview-step-parts">
      {legend.slice(0, 8).map((part, index) => <span key={`${part.name}-${index}`} className="mf-step-part" title={part.path}>
        <i style={{ background: part.color }} />
        {part.name}
        <em>{'representation' in part && part.representation === 'bounds'
          ? '外框代理'
          : `${part.size[0]}×${part.size[1]}×${part.size[2]}`}</em>
      </span>)}
      {legend.length > 8 && <span className="mf-step-part"><em>另有 {legend.length - 8} 个代表项</em></span>}
      <span className="mf-step-note">
        位置为装配坐标：各件包围盒和网格按文件里的变换展开后计算。
        {overview ? ' 简化总览不改变真实位置与比例。' : ''}
      </span>
    </div>

    {data.warnings.length > 0 && <div className="mf-preview-limit" data-testid="mf-preview-step-overview">
      {data.warnings.map((line) => <span key={line}>{line}</span>)}
    </div>}
    {data.truncated.length > 0 && <div className="mf-preview-limit" data-testid="mf-preview-step-warnings">
      {data.truncated.map((line) => <span key={line}>{line}</span>)}
    </div>}
  </div>;
}

function ButtonLike({ testid, label, onClick, children }: {
  testid: string; label: string; onClick: () => void; children: ReactNode;
}) {
  return <button type="button" className="mf-step-btn" data-testid={testid} title={label} onClick={onClick}>
    {children}<span>{label}</span>
  </button>;
}
