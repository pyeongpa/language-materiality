const phrases = [
  '잠깐 머물다', '어디로 가는 걸까', '말끝이 흔들린다', '생각이 떠다닌다',
  '조금 멀어져도', '여기에 남은 숨', '아직 이름 없는 마음', '문득', '살며시', '사이',
];
const leads = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const vowels = 'ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ';
const tails = ' ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ';
const font = (size: number) => `${size}px "Apple SD Gothic Neo", "Malgun Gothic", sans-serif`;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const random = (min: number, max: number) => min + Math.random() * (max - min);

export function jamo(glyph: string): string {
  const index = glyph.charCodeAt(0) - 0xac00;
  if (index < 0 || index >= 11172) return glyph;
  return leads[Math.floor(index / 588)] + vowels[Math.floor((index % 588) / 28)] + (index % 28 ? tails[index % 28] : '');
}

type Letter = { glyph: string; offset: number };
type Ribbon = {
  text: string; x: number; y: number; width: number; size: number;
  phase: number; speed: number; alpha: number; letters: Letter[]; releaseAt: number;
};
type Particle = {
  glyph: string; x: number; y: number; vx: number; vy: number;
  phase: number; age: number; life: number; size: number;
};

export class WindScene {
  private readonly context: CanvasRenderingContext2D;
  private ribbons: Ribbon[] = [];
  private particles: Particle[] = [];
  private width = 0;
  private height = 0;
  private time = 0;
  private front = 0;
  private nextRibbon = 0;
  private readonly reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

  private readonly observer: ResizeObserver;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Canvas 2D is unavailable.');
    this.context = context;
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    this.resize();
  }

  dispose() { this.observer.disconnect(); }

  private measure(ribbon: Ribbon) {
    const remaining = ribbon.letters.length;
    const hadLayout = ribbon.width > 0;
    const size = clamp(this.width * .037, 13, 19) + ribbon.phase % 2;
    this.context.font = font(size);
    let cursor = 0;
    ribbon.letters = Array.from(ribbon.text, (glyph) => {
      const width = this.context.measureText(glyph).width;
      const letter = { glyph, offset: cursor + width / 2 };
      cursor += width + .5;
      return letter;
    });
    if (hadLayout) ribbon.letters = ribbon.letters.slice(-remaining);
    ribbon.size = size;
    ribbon.width = cursor;
  }

  private resize() {
    const { width, height } = this.canvas.getBoundingClientRect();
    if (!width || !height) return;
    const ratio = Math.min(devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(width * ratio);
    this.canvas.height = Math.round(height * ratio);
    this.context.setTransform(ratio, 0, 0, ratio, 0, 0);
    for (const ribbon of this.ribbons) {
      ribbon.x *= width / this.width;
      ribbon.y *= height / this.height;
    }
    this.width = width;
    this.height = height;
    for (const ribbon of this.ribbons) this.measure(ribbon);
    if (!this.ribbons.length && this.time === 0) {
      for (let i = 0; i < 5; i++) this.addRibbon();
    }
    this.draw();
  }

  private addRibbon() {
    const candidates = phrases.filter((text) => !this.ribbons.some((ribbon) => ribbon.text === text));
    const text = candidates[Math.floor(Math.random() * candidates.length)];
    if (!text) return;
    const ribbon = {
      text, x: this.width / 2, y: this.height / 2, width: 0, size: 0,
      phase: random(0, 6.28), speed: random(6, 15), alpha: random(.76, .99),
      letters: [], releaseAt: 0,
    };
    this.measure(ribbon);
    let best = -1;
    for (let i = 0; i < 36; i++) {
      const x = random(ribbon.width / 2 + 12, this.width - ribbon.width / 2 - 12);
      const y = random(24, this.height - 24);
      const separation = Math.min(3, ...this.ribbons.map((other) =>
        Math.hypot((other.x - x) / ((other.width + ribbon.width) / 2 + 16), (other.y - y) / 42)));
      if (separation > best) {
        best = separation;
        ribbon.x = x;
        ribbon.y = y;
      }
    }
    if (best >= .85) this.ribbons.push(ribbon);
  }

  private pose(ribbon: Ribbon, letter: Letter) {
    const offset = letter.offset - ribbon.width / 2;
    const curve = this.reducedMotion.matches ? 1.5 : 4;
    const phase = offset * .033 + this.time * .85 + ribbon.phase;
    return {
      x: ribbon.x + offset,
      y: ribbon.y + curve * Math.sin(phase),
      angle: curve * .032 * Math.cos(phase),
    };
  }

  step(dt: number, wind: number, origin: number) {
    if (!this.width) return;
    this.time += dt;
    const motion = this.reducedMotion.matches ? .45 : 1;
    this.front = wind > .09
      ? Math.min(this.width * (.22 + wind * 1.25), this.front + (180 + wind * 420) * dt)
      : Math.max(0, this.front - 700 * dt);
    this.particles = this.particles.filter((particle) => particle.age < particle.life);
    for (const ribbon of this.ribbons) {
      const padding = ribbon.width / 2 + 10;
      const vx = Math.sin(this.time * .28 + ribbon.phase) * ribbon.speed * motion;
      const vy = Math.sin(this.time * .52 + ribbon.phase) * 7 * motion;
      let separation = 0;
      for (const other of this.ribbons) {
        if (other === ribbon || Math.abs(other.x - ribbon.x) > (other.width + ribbon.width) / 2 + 10) continue;
        const dy = ribbon.y - other.y;
        if (Math.abs(dy) < 28) separation += Math.sign(dy || ribbon.phase - other.phase) * (28 - Math.abs(dy)) * .72;
      }
      ribbon.x += clamp(vx, (padding - ribbon.x) * 1.5, (this.width - padding - ribbon.x) * 1.5) * dt;
      ribbon.y += clamp(vy + separation, (20 - ribbon.y) * 1.5, (this.height - 20 - ribbon.y) * 1.5) * dt;
      const letter = ribbon.letters[0];
      if (letter && wind > .09 && this.time >= ribbon.releaseAt) {
        const pose = this.pose(ribbon, letter);
        if (Math.hypot(pose.x, (pose.y - origin * this.height) * 1.06) < this.front) {
          ribbon.letters.shift();
          while (ribbon.letters[0]?.glyph === ' ') ribbon.letters.shift();
          for (const [index, glyph] of Array.from(jamo(letter.glyph)).entries()) {
            this.particles.push({
              glyph, x: pose.x + (index - 1) * 4, y: pose.y + (index - 1) * 3,
              vx: random(18, 54) * (wind + .3), vy: random(-33, 30),
              phase: random(0, 6.28), age: 0, life: random(.85, 2.3), size: ribbon.size * .76,
            });
          }
          ribbon.releaseAt = this.time + .17 - wind * .1;
        }
      }
    }
    this.ribbons = this.ribbons.filter((ribbon) => ribbon.letters.length > 0);
    this.particles = this.particles.slice(-220);
    for (const particle of this.particles) {
      particle.age += dt;
      particle.x += (particle.vx + wind * 95) * dt * motion;
      particle.y += (particle.vy + Math.sin(particle.age * 5 + particle.phase) * 35) * dt * motion;
    }
    if (wind < .09 && this.time >= this.nextRibbon && this.ribbons.length < (this.width < 460 ? 5 : 7)) {
      this.addRibbon();
      this.nextRibbon = this.time + random(5, 8);
    }
    this.draw();
  }

  private draw() {
    const ctx = this.context;
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, this.width, this.height);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#fff';
    for (const ribbon of this.ribbons) {
      ctx.font = font(ribbon.size);
      ctx.globalAlpha = ribbon.alpha;
      for (const letter of ribbon.letters) {
        if (letter.glyph === ' ') continue;
        const { x, y, angle } = this.pose(ribbon, letter);
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(angle);
        ctx.fillText(letter.glyph, 0, 0);
        ctx.restore();
      }
    }
    for (const particle of this.particles) {
      const opacity = Math.max(0, 1 - particle.age / particle.life);
      ctx.font = font(particle.size);
      if (!this.reducedMotion.matches) {
        ctx.globalAlpha = opacity * .17;
        ctx.fillText(particle.glyph, particle.x - (particle.vx + 40) * .065, particle.y - particle.vy * .065);
      }
      ctx.globalAlpha = opacity * .9;
      ctx.fillText(particle.glyph, particle.x, particle.y);
    }
  }
}
