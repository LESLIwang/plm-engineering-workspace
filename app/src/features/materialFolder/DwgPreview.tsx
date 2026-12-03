import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Maximize2, Minus, Plus } from 'lucide-react';
import type { FilePreview } from './api';

type DwgData = Extract<FilePreview, { kind: 'dwg' }>;
/** 显示坐标：x 与 CAD 相同，y = -CAD.y（只翻转一次，保证方向正确） */
type View = [number, number, number, number];

const LAYER_STYLE: Record<string, { stroke: string; width: number; dash?: string }> = {
  Outline: { stroke: '#1f2937', width: 1.05 },
  '0': { stroke: '#475569', width: 0.95 },
  Hidden: { stroke: '#2563eb', width: 0.9, dash: '4 3' },
  Center: { stroke: '#d97706', width: 0.7, dash: '10 3 2 3' },
  Hatch: { stroke: '#a8a29e', width: 0.55 },
  Title: { stroke: '#94a3b8', width: 0.75, dash: '7 4' },
  Dimension: { stroke: '#94a3b8', width: 0.6 },
};

function styleOf(layer: string) {
  return LAYER_STYLE[layer] ?? { stroke: '#64748b', width: 0.9 };
}

function initialView(data: DwgData): View {
  const [minX, minY, maxX, maxY] = data.bounds;
  const width = Math.max(maxX - minX, 1e-6);
  const height = Math.max(maxY - minY, 1e-6);
  // 横纵各留 6%：viewBox 的宽高比与原图一致，配合 preserveAspectRatio 不会拉伸
  const padX = width * 0.06;
  const padY = height * 0.06;
  // 显示坐标 y 取反：CAD 的 maxY 变成显示的顶边
  return [minX - padX, -maxY - padY, width + padX * 2, height + padY * 2];
}

function zoomAt(view: View, point: [number, number], factor: number): View {
  const width = Math.min(Math.max(view[2] * factor, 0.01), 1e7);
  const height = view[3] * (width / view[2]);
  return [
    point[0] - (point[0] - view[0]) * (width / view[2]),
    point[1] - (point[1] - view[1]) * (height / view[3]),
    width, height,
  ];
}

function pointString(points: number[]): string {
  const out: string[] = [];
  for (let index = 0; index < points.length; index += 2) {
    out.push(`${Math.round(points[index] * 1000) / 1000},${Math.round(points[index + 1] * 1000) / 1000}`);
  }
  return out.join(' ');
}

/**
 * DWG 二维轮廓。
 *
 * 数据是文件内的 CAD 坐标（Y 向上）；这里只做一次 `scale(1,-1)` 翻到屏幕坐标，
 * 没有额外的旋转/缩放矩阵，`preserveAspectRatio="xMidYMid meet"` 保证不拉伸。
 * 平移、缩放只改 viewBox，比例始终不变；「恢复全图」回到初始 viewBox。
 */
export default function DwgPreview({ data }: { data: DwgData }) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [view, setView] = useState<View>(() => initialView(data));
  const drag = useRef<{ x: number; y: number; view: View; scale: number } | null>(null);

  useEffect(() => { setView(initialView(data)); }, [data.source.fileId]);

  const rendered = useMemo(() => data.paths.map((path, index) => ({
    key: `${path.layer}-${index}`,
    points: pointString(path.pts),
    closed: path.closed,
    style: styleOf(path.layer),
  })), [data]);

  const userPoint = (clientX: number, clientY: number): [number, number] | null => {
    const svg = svgRef.current;
    if (!svg) return null;
    const matrix = svg.getScreenCTM();
    if (!matrix) return null;
    const point = svg.createSVGPoint();
    point.x = clientX; point.y = clientY;
    const mapped = point.matrixTransform(matrix.inverse());
    return [mapped.x, mapped.y];
  };

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const point = userPoint(event.clientX, event.clientY);
      if (!point) return;
      const factor = event.deltaY > 0 ? 1.15 : 1 / 1.15;
      setView((current) => zoomAt(current, point, factor));
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, []);

  const zoomButton = (factor: number) => setView((current) => zoomAt(
    current, [current[0] + current[2] / 2, current[1] + current[3] / 2], factor,
  ));

  return <div className="mf-dwg">
    <div className="mf-dwg-toolbar">
      <ButtonLike testid="mf-preview-dwg-zoom-in" label="放大" onClick={() => zoomButton(1 / 1.25)}><Plus size={14} /></ButtonLike>
      <ButtonLike testid="mf-preview-dwg-zoom-out" label="缩小" onClick={() => zoomButton(1.25)}><Minus size={14} /></ButtonLike>
      <ButtonLike testid="mf-preview-dwg-reset" label="恢复全图" onClick={() => setView(initialView(data))}><Maximize2 size={14} /></ButtonLike>
      <span className="mf-dwg-hint">拖动平移 · 滚轮缩放 · 比例锁定</span>
    </div>

    <div className="mf-dwg-stage">
      <svg
        ref={svgRef}
        className="mf-dwg-canvas"
        data-testid="mf-preview-dwg"
        data-viewbox={view.map((value) => Math.round(value * 1000) / 1000).join(' ')}
        viewBox={view.join(' ')}
        preserveAspectRatio="xMidYMid meet"
        onPointerDown={(event) => {
          const matrix = svgRef.current?.getScreenCTM();
          if (!matrix) return;
          event.currentTarget.setPointerCapture?.(event.pointerId);
          drag.current = { x: event.clientX, y: event.clientY, view, scale: matrix.a || 1 };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (!start) return;
          const dx = (event.clientX - start.x) / start.scale;
          const dy = (event.clientY - start.y) / start.scale;
          setView([start.view[0] - dx, start.view[1] - dy, start.view[2], start.view[3]]);
        }}
        onPointerUp={() => { drag.current = null; }}
        onPointerCancel={() => { drag.current = null; }}
        onDoubleClick={() => setView(initialView(data))}
      >
        <g transform="scale(1,-1)">
          {rendered.map((item) => item.closed
            ? <polygon key={item.key} points={item.points} fill="none" stroke={item.style.stroke}
              strokeWidth={item.style.width} strokeDasharray={item.style.dash} vectorEffect="non-scaling-stroke" />
            : <polyline key={item.key} points={item.points} fill="none" stroke={item.style.stroke}
              strokeWidth={item.style.width} strokeDasharray={item.style.dash} vectorEffect="non-scaling-stroke" />)}
        </g>
      </svg>
      <div className="mf-dwg-axis" aria-hidden="true"><b>X →</b><b>Y ↑</b><span>CAD 坐标</span></div>
    </div>

    <div className="mf-dwg-summary" data-testid="mf-preview-dwg-summary">
      <span>图框 <b>{data.sheet.width} × {data.sheet.height}</b> {data.units}</span>
      {data.partBounds && <span>零件本体 <b>{Math.round((data.partBounds[2] - data.partBounds[0]) * 1000) / 1000} × {Math.round((data.partBounds[3] - data.partBounds[1]) * 1000) / 1000}</b> {data.units}</span>}
      <span>{data.version} / {data.release}</span>
      <span>实体 {data.entityCount} · 图元 {data.primitiveCount}</span>
      <span className="muted">已展开块参照；文字、标注、填充线不显示</span>
    </div>

    <div className="mf-dwg-layers" data-testid="mf-preview-dwg-layers">
      {data.layers.slice(0, 6).map((layer) => <span key={layer.name} className="mf-dwg-layer">
        <i style={{ background: styleOf(layer.name).stroke }} />{layer.name} <em>{layer.count}</em>
      </span>)}
      <span className="mf-dwg-note">显示时 Y 翻转一次；坐标数据仍为文件原值，未做镜像或拉伸。</span>
    </div>

    {(data.truncated.length > 0 || data.warnings.length > 0) && <div className="mf-preview-limit" data-testid="mf-preview-dwg-warnings">
      {data.truncated.map((line) => <span key={line}>{line}</span>)}
      {data.warnings.slice(0, 3).map((line) => <span key={line}>读取提示：{line}</span>)}
    </div>}
  </div>;
}

function ButtonLike({ testid, label, onClick, children }: {
  testid: string; label: string; onClick: () => void; children: ReactNode;
}) {
  return <button type="button" className="mf-dwg-btn" data-testid={testid} title={label} onClick={onClick}>
    {children}<span>{label}</span>
  </button>;
}
