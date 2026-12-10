export interface Experience {
  pause(): void;
  dispose(): void;
}

export const clamp = (value: number, low = 0, high = 1) => Math.max(low, Math.min(high, value));
export const random = (low: number, high: number) => low + Math.random() * (high - low);
export const hangulFont = (size: number) => `${size}px "Apple SD Gothic Neo", "Malgun Gothic", system-ui, sans-serif`;

export class Surface {
  readonly context: CanvasRenderingContext2D;
  width = 1;
  height = 1;
  private frame: number | undefined;
  private previous = 0;
  private readonly observer: ResizeObserver;

  constructor(
    readonly canvas: HTMLCanvasElement,
    private readonly paint: (dt: number, now: number) => void,
    private readonly alpha = false,
  ) {
    const context = canvas.getContext('2d', { alpha });
    if (!context) throw new Error('Canvas is unavailable');
    this.context = context;
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    this.resize();
  }

  private resize() {
    const { width, height } = this.canvas.getBoundingClientRect();
    if (!width || !height) return;
    this.width = width;
    this.height = height;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.context.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  start() {
    if (this.frame !== undefined) return;
    this.previous = performance.now();
    this.frame = requestAnimationFrame(this.tick);
  }

  private tick = (now: number) => {
    const dt = clamp((now - this.previous) / 1000, 0, .04);
    this.previous = now;
    this.frame = requestAnimationFrame(this.tick);
    this.paint(dt, now);
  };

  stop() {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
  }

  dispose() {
    this.stop();
    this.observer.disconnect();
  }

  clear() {
    this.context.globalAlpha = 1;
    if (this.alpha) {
      this.context.clearRect(0, 0, this.width, this.height);
    } else {
      this.context.fillStyle = '#000';
      this.context.fillRect(0, 0, this.width, this.height);
    }
  }
}

export function stopTracks(stream?: MediaStream) {
  stream?.getTracks().forEach((track) => track.stop());
}
