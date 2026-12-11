export const ENTER_CONFIDENCE = .47;
export const KEEP_CONFIDENCE = .41;

export type Mask = { pixels: Uint8Array; width: number; height: number; occupied: number; min: number; max: number };
export type Support = (x: number, from: number, to: number) => number | undefined;
export type Point = { x: number; y: number };

export function cameraCover(videoWidth: number, videoHeight: number, stageWidth: number, stageHeight: number) {
  const scale = Math.max(stageWidth / videoWidth, stageHeight / videoHeight);
  const width = videoWidth * scale;
  const height = videoHeight * scale;
  return { left: (stageWidth - width) / 2, top: (stageHeight - height) / 2, width, height, stageWidth, stageHeight };
}

type Cover = ReturnType<typeof cameraCover>;

export function paintCameraSpace(ctx: CanvasRenderingContext2D, image: CanvasImageSource, cover: Cover) {
  ctx.save();
  ctx.translate(cover.left + cover.width, cover.top);
  ctx.scale(-1, 1);
  try {
    ctx.drawImage(image, 0, 0, cover.width, cover.height);
  } finally {
    ctx.restore();
  }
}

export function extractMask(scores: Float32Array, width: number, height: number, previous?: Mask): Mask {
  if (width < 1 || height < 1 || scores.length !== width * height) throw new Error('인물 마스크 크기가 올바르지 않습니다.');
  const prior = previous?.width === width && previous.height === height ? previous.pixels : undefined;
  const pixels = new Uint8Array(scores.length);
  let occupied = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < scores.length; i++) {
    const value = scores[i];
    if (!Number.isFinite(value)) continue;
    min = Math.min(min, value);
    max = Math.max(max, value);
    if (value < (prior?.[i] ? KEEP_CONFIDENCE : ENTER_CONFIDENCE)) continue;
    pixels[i] = 1;
    occupied++;
  }
  if (!Number.isFinite(min)) throw new Error('인물 마스크에 유효한 확률값이 없습니다.');
  return { pixels, width, height, occupied, min, max };
}

export function maskSurface(mask: Mask, cover: Cover): Support {
  const pixelH = cover.height / mask.height;
  return (x, from, to) => {
    if (x < 0 || x >= cover.stageWidth || to < 0 || from >= cover.stageHeight || from > to) return;
    const column = mask.width - 1 - Math.min(mask.width - 1, Math.max(0, Math.floor((x - cover.left) * mask.width / cover.width)));
    const first = Math.max(0, Math.floor((Math.max(0, from) - cover.top) / pixelH));
    const last = Math.min(mask.height - 1, Math.floor((Math.min(cover.stageHeight, to) - cover.top) / pixelH));
    for (let row = first; row <= last; row++) {
      if (!mask.pixels[row * mask.width + column]) continue;
      while (row > 0 && mask.pixels[(row - 1) * mask.width + column]) row--;
      const top = cover.top + row * pixelH;
      if (top >= Math.max(0, from) - .001) return top;
      // A part cropped at the top cannot catch letters at an invisible edge.
      while (row < last && mask.pixels[row * mask.width + column]) row++;
    }
  };
}

export function sweepFoot(support: Support, from: Point, to: Point, inkWidth: number, wasHeld: boolean) {
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y)) / 2.5));
  const lift = wasHeld ? 13 : 2;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = from.x + (to.x - from.x) * t;
    const previous = from.y + (to.y - from.y) * (i - 1) / steps;
    const bottom = from.y + (to.y - from.y) * t;
    let contact: Point | undefined;
    for (const offset of [0, -.22, .22, -.43, .43]) {
      const sampleX = x + inkWidth * offset;
      const y = support(sampleX, previous - lift, bottom + (wasHeld ? 6 : 1));
      if (y === undefined || y < previous - lift || (contact && contact.y <= y)) continue;
      contact = {x: sampleX, y};
    }
    if (contact) return { x, y: contact.y, contact };
  }
}

export function rollingSlope(support: Support, x: number, y: number, reach: number) {
  const left = support(x - reach, y - 20, y + 20);
  const right = support(x + reach, y - 20, y + 20);
  if (left === undefined || right === undefined || Math.abs(left - y) > 20 || Math.abs(right - y) > 20) return 0;
  const slope = (right - left) / (reach * 2);
  return Math.abs(slope) < .10 ? 0 : Math.max(-1, Math.min(1, slope));
}
