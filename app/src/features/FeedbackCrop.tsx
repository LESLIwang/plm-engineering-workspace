import { useEffect, useRef, useState } from 'react';
import { Button } from '../components/ui';
import { selectionRect, sourcePoint, type SourcePoint, type SourceRect } from './feedbackPicture';

export default function FeedbackCrop({ bitmap, onApply, onCancel }: {
  bitmap: ImageBitmap; onApply: (area: SourceRect) => void; onCancel: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{ id: number; start: SourcePoint } | null>(null);
  const [area, setArea] = useState<SourceRect | null>(null);
  useEffect(() => {
    const view = canvas.current!;
    const scale = Math.min(1, 1000 / Math.max(bitmap.width, bitmap.height));
    view.width = Math.max(1, Math.round(bitmap.width * scale));
    view.height = Math.max(1, Math.round(bitmap.height * scale));
    view.getContext('2d')!.drawImage(bitmap, 0, 0, view.width, view.height);
  }, [bitmap]);
  function point(e: React.PointerEvent<HTMLDivElement>) {
    return sourcePoint(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect(), bitmap);
  }
  return <div className="tf-crop">
    <p>在原图上拖出要发送的区域。可以重新拖选。</p>
    <div className="tf-crop-stage" style={{ width: `min(100%, ${bitmap.width}px, ${36 * bitmap.width / bitmap.height}vh)` }}
      onPointerDown={e => {
        if (e.button !== 0 || drag.current) return;
        e.preventDefault();
        drag.current = { id: e.pointerId, start: point(e) };
        e.currentTarget.setPointerCapture(e.pointerId);
        setArea(null);
      }}
      onPointerMove={e => {
        if (drag.current?.id === e.pointerId) setArea(selectionRect(drag.current.start, point(e)));
      }}
      onPointerUp={e => {
        if (drag.current?.id !== e.pointerId) return;
        setArea(selectionRect(drag.current.start, point(e)));
        drag.current = null;
      }}
      onLostPointerCapture={() => { if (drag.current) { drag.current = null; setArea(null); } }}>
      <canvas ref={canvas} aria-label="拖动选择配图区域" />
      {area && <span className="tf-crop-box" style={{ left: 100 * area.x / bitmap.width + '%',
        top: 100 * area.y / bitmap.height + '%', width: 100 * area.width / bitmap.width + '%', height: 100 * area.height / bitmap.height + '%' }} />}
    </div>
    <div className="tf-file-actions">
      <Button variant="secondary" onClick={onCancel}>取消框选</Button>
      <Button disabled={!area?.width || !area?.height} onClick={() => { if (area?.width && area.height) onApply(area); }}>使用选区</Button>
      {area && area.width > 0 && area.height > 0 && <span>{area.width} × {area.height} 原图像素</span>}
    </div>
  </div>;
}
