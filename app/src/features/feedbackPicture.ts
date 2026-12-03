export type SourcePoint = { x: number; y: number };
export type SourceRect = SourcePoint & { width: number; height: number };
export type Pixels = { width: number; height: number; pixels: string; preview: string };

export function sourcePoint(clientX: number, clientY: number, bounds: DOMRect, bitmap: ImageBitmap): SourcePoint {
  // Use CSS pixels for both coordinates, including at browser zoom or high display DPI.
  const unit = (value: number) => Math.max(0, Math.min(1, value));
  return {
    x: Math.round(unit((clientX - bounds.left) / bounds.width) * bitmap.width),
    y: Math.round(unit((clientY - bounds.top) / bounds.height) * bitmap.height),
  };
}

export function selectionRect(start: SourcePoint, end: SourcePoint): SourceRect {
  return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) };
}

export function readPixels(bitmap: ImageBitmap, crop?: SourceRect): Pixels {
  const region = crop ?? { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
  const ratio = Math.min(1, 480 / Math.max(region.width, region.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(region.width * ratio));
  canvas.height = Math.max(1, Math.round(region.height * ratio));
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, region.x, region.y, region.width, region.height, 0, 0, canvas.width, canvas.height);
  const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  let raw = '';
  for (let i = 0; i < rgba.length; i += 4) raw += String.fromCharCode(rgba[i], rgba[i + 1], rgba[i + 2]);
  return { width: canvas.width, height: canvas.height, pixels: btoa(raw), preview: canvas.toDataURL('image/png') };
}
