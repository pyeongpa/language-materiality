import { clamp, hangulFont, random, stopTracks, Surface } from './experience.js';
import type { Experience } from './experience.js';
import { createSegmenter } from './rain-model.js';
import type { Segmenter } from './rain-model.js';

const vocabulary = [
  ['마음이', 1], ['기억이', 1], ['말이', 1],
  ['천천히', 2], ['조용히', 2], ['가만히', 2],
  ['흐른다', 4], ['머문다', 4], ['쌓인다', 4], ['흩어진다', 4],
] as const;
type Part = { text: string; role: number };
type Letter = { glyph: string; x: number; y: number; vy: number; held: boolean };
type Ribbon = { id: number; parts: Part[]; letters: Letter[]; anchor: number; vx: number; flash: number; rearrange: number };
type Mask = { pixels: Uint8Array; width: number; height: number; person: number };
type Support = (x: number, from: number, to: number) => number | undefined;

export function joinParts(a: Part[], b: Part[]) {
  const combined = [...a, ...b];
  return new Set(combined.map((p) => p.role)).size === combined.length
    ? combined.sort((left, right) => left.role - right.role)
    : undefined;
}

export function maskSurface(mask: Mask, width: number, height: number): Support {
  return (x, from, to) => {
    if (x < 0 || x >= width || to < 0 || from > height) return;
    const column = Math.min(mask.width - 1, Math.floor(x * mask.width / width));
    const scale = height / mask.height;
    const first = Math.max(0, Math.floor(from / scale));
    const last = Math.min(mask.height - 1, Math.floor(to / scale));
    for (let row = first; row <= last; row++) {
      if (mask.pixels[row * mask.width + column] !== mask.person) continue;
      // Find the top of this continuous silhouette section if it moved into the letter.
      while (row > 0 && mask.pixels[(row - 1) * mask.width + column] === mask.person) row--;
      return row * scale;
    }
  };
}

const empty: Support = () => undefined;

function frameVideo(context: CanvasRenderingContext2D, video: HTMLVideoElement, width: number, height: number) {
  const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
  const w = video.videoWidth * scale;
  const h = video.videoHeight * scale;
  context.save();
  context.translate(width, 0);
  context.scale(-1, 1);
  context.drawImage(video, (width - w) / 2, (height - h) / 2, w, h);
  context.restore();
}

export function mountRain(root: HTMLElement): Experience {
  const start = root.querySelector<HTMLButtonElement>('[data-start]')!;
  const manual = root.querySelector<HTMLButtonElement>('[data-manual]')!;
  const status = root.querySelector<HTMLElement>('[role=status]')!;
  const canvas = root.querySelector('canvas')!;
  const sampler = document.createElement('canvas');
  const sampleContext = sampler.getContext('2d', { alpha: false })!;
  const video = document.createElement('video');
  video.muted = video.playsInline = true;
  let stream: MediaStream | undefined;
  let model: Segmenter | undefined;
  let mask: Mask | undefined;
  let stamp = 0;
  let nextMask = 0;
  let lastVideoTime = -1;
  let mode: 'idle' | 'camera' | 'touch' = 'idle';
  let finger: { id: number; x: number; y: number } | undefined;
  let ribbons: Ribbon[] = [];
  let serial = 0;
  let nextWord = 0;
  let bag: (typeof vocabulary)[number][] = [];
  let time = 0;
  const contacts = new Map<string, { held: number; seen: number }>();
  const surface = new Surface(canvas, tick);

  function endMedia() {
    stamp++;
    stopTracks(stream);
    stream = undefined;
    video.pause();
    video.srcObject = null;
    model?.close();
    model = undefined;
    mask = undefined;
    lastVideoTime = -1;
    start.disabled = false;
  }

  function touch(message: string) {
    endMedia();
    mode = 'touch';
    status.textContent = message;
    surface.start();
  }

  async function camera() {
    endMedia();
    finger = undefined;
    mode = 'idle';
    surface.stop();
    surface.clear();
    if (!navigator.mediaDevices?.getUserMedia) {
      touch('카메라를 사용할 수 없어요. 화면을 눌러 받침을 움직여 보세요.');
      return;
    }
    const token = stamp;
    start.disabled = true;
    status.textContent = '전면 카메라와 인물 인식 모델을 준비하고 있어요.';
    try {
      const opened = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 480 }, height: { ideal: 640 }, frameRate: { ideal: 20, max: 30 } },
        audio: false,
      });
      if (token !== stamp) { stopTracks(opened); return; }
      stream = opened;
      video.srcObject = stream;
      for (const track of opened.getVideoTracks()) {
        track.addEventListener('ended', () => {
          if (token === stamp) touch('카메라 연결이 끊겼어요. 화면을 눌러 받침을 움직여 보세요.');
        }, { once: true });
      }
      await video.play();
      if (token !== stamp) return;
      const loaded = await createSegmenter();
      if (token !== stamp) { loaded.close(); return; }
      model = loaded;
      mode = 'camera';
      nextMask = 0;
      start.disabled = false;
      status.textContent = '휴대폰을 세워 두고 머리와 팔, 몸이 화면 안에 들어오게 해 보세요.';
      surface.start();
    } catch {
      if (token === stamp) touch('카메라 또는 인물 인식을 시작할 수 없어요. 화면을 눌러 받침을 움직여 보세요.');
    }
  }

  function sample(now: number) {
    if (!model || video.readyState < 2 || now < nextMask || video.currentTime === lastVideoTime) return;
    nextMask = now + (surface.width < 520 ? 110 : 83);
    lastVideoTime = video.currentTime;
    const scale = 224 / Math.max(surface.width, surface.height);
    const w = Math.max(32, Math.round(surface.width * scale));
    const h = Math.max(32, Math.round(surface.height * scale));
    if (sampler.width !== w || sampler.height !== h) {
      sampler.width = w;
      sampler.height = h;
    }
    sampleContext.fillStyle = "#000";
    sampleContext.fillRect(0, 0, w, h);
    frameVideo(sampleContext, video, w, h);
    const person = model.getLabels().findIndex((label) => /person|foreground|human/i.test(label));
    model.segmentForVideo(sampler, now, (result) => {
      const category = result.categoryMask;
      if (category) mask = {
        pixels: new Uint8Array(category.getAsUint8Array()), width: category.width, height: category.height,
        person: person < 0 ? 1 : person,
      };
    });
  }

  function size(y: number) {
    return clamp(surface.width * .026, 11, 16) * (1 + .57 * clamp(y / surface.height));
  }

  function add() {
    if (!bag.length) bag = [...vocabulary];
    const [text, role] = bag.splice(Math.floor(random(0, bag.length)), 1)[0];
    const x = random(0.12, .85) * surface.width;
    const letters = Array.from(text, (glyph, i) => ({ glyph, x: x + i * 12, y: -16, vy: random(20, 37), held: false }));
    ribbons.push({ id: ++serial, parts: [{text, role}], letters, anchor: x, vx: 0, flash: 0, rearrange: 0 });
  }

  function shelf(): Support {
    const point = finger;
    if (!point) return empty;
    const half = clamp(surface.width * .18, 34, 88);
    return (x, from, to) => {
      const t = (x - point.x) / half;
      const y = point.y + 13 * t * t;
      return Math.abs(t) <= 1 && y >= from && y <= to ? y : undefined;
    };
  }

  function move(r: Ribbon, dt: number, support: Support) {
    const held = r.letters.filter((glyph) => glyph.held);
    const anchor = held[Math.floor(held.length / 2)];
    let slope = 0;
    if (anchor) {
      const near = (x: number) => support(x, anchor.y - 20, anchor.y + 25) ?? anchor.y;
      slope = clamp((near(anchor.x + 11) - near(anchor.x - 11)) / 22, -1, 1);
    }
    r.vx += (slope * 34 - r.vx) * (1 - Math.exp(-3 * dt));
    r.anchor = clamp(r.anchor + r.vx * dt, 8, surface.width - 20);
    let x = r.anchor;
    const widths = r.letters.map((letter) => size(letter.y) + 1.3);
    const span = widths.reduce((sum, w, i) => sum + w + (r.letters[i].glyph === ' ' ? 1 : 0), 0);
    x = Math.min(x, Math.max(8, surface.width - span - 8));
    r.rearrange = Math.max(0, r.rearrange - dt);
    r.flash = Math.max(0, r.flash - dt);
    for (let i = 0; i < r.letters.length; i++) {
      const l = r.letters[i];
      const w = widths[i];
      if (l.glyph === ' ') { x += w * .43; continue; }
      const target = x + w / 2;
      l.x += (target - l.x) * (1 - Math.exp(-dt * (r.rearrange ? 4 : 12)));
      x += w;
      l.vy = Math.min(106, l.vy + dt * 50);
      const next = l.y + l.vy * dt;
      const seats = [-.32, 0, .32].map((offset) => support(l.x + w * offset, l.y - (l.held ? 12 : 3), next + 2.5))
        .filter((seat): seat is number => seat !== undefined && seat >= l.y - 38);
      const floor = seats.length ? Math.min(...seats) : undefined;
      l.held = floor !== undefined;
      if (floor !== undefined) {
        l.y += clamp(floor - l.y, -140 * dt, 60 * dt);
        l.vy = 0;
      } else l.y = next;
    }
  }

  function connect(dt: number) {
    const used = new Set<number>();
    for (let i = 0; i < ribbons.length; i++) {
      const a = ribbons[i];
      if (used.has(a.id)) continue;
      for (const b of ribbons.slice(i + 1)) {
        if (used.has(b.id)) continue;
        const parts = joinParts(a.parts, b.parts);
        if (!parts) continue;
        const key = `${a.id}:${b.id}`;
        const close = a.letters.some((p) => p.glyph !== ' ' && p.held && b.letters.some((q) =>
          q.glyph !== ' ' && q.held && Math.hypot(Math.max(0, Math.abs(p.x - q.x) - (size(p.y) + size(q.y)) * .44), p.y - q.y) <= (contacts.has(key) ? 20 : 15)));
        const previous = contacts.get(key);
        if (!close) continue;
        const held = dt + (previous && time - previous.seen < .15 ? previous.held : 0);
        contacts.set(key, {held, seen: time});
        if (held < .4) continue;
        const byRole = new Map<number, Letter[]>();
        for (const r of [a, b]) {
          let index = 0;
          for (const p of r.parts) {
            byRole.set(p.role, r.letters.slice(index, index + p.text.length));
            index += p.text.length + 1;
          }
        }
        const letters: Letter[] = [];
        for (const p of parts) {
          if (letters.length) letters.push({glyph: ' ', x: 0, y: 0, vy: 0, held: false});
          letters.push(...byRole.get(p.role)!);
        }
        a.anchor = Math.min(a.anchor, b.anchor);
        a.parts = parts;
        a.letters = letters;
        a.rearrange = .8;
        a.flash = parts.some((p) => p.role === 1) && parts.some((p) => p.role === 4) ? .85 : 0;
        used.add(a.id);
        used.add(b.id);
        b.letters = [];
        break;
      }
    }
    for (const [key, pair] of contacts) if (time - pair.seen > .15) contacts.delete(key);
  }

  function tick(dt: number, now: number) {
    const { context: ctx, width, height } = surface;
    surface.clear();
    if (mode === 'camera' && video.readyState >= 2) {
      try { sample(now); }
      catch { touch('인물 인식을 사용할 수 없어요. 손가락 받침으로 체험할 수 있어요.'); }
      if (mode === 'camera') {
        ctx.globalAlpha = .46;
        frameVideo(ctx, video, width, height);
        ctx.globalAlpha = 1;
      }
    }
    const support = mode === 'camera' && mask ? maskSurface(mask, width, height) : shelf();
    if (mode === 'touch' && finger) {
      const half = clamp(width * .18, 34, 88);
      ctx.strokeStyle = '#d8e3b0';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(finger.x - half, finger.y + 13);
      ctx.quadraticCurveTo(finger.x, finger.y - 13, finger.x + half, finger.y + 13);
      ctx.stroke();
    }
    time += dt;
    if (time >= nextWord && ribbons.length < (width < 520 ? 10 : 15)) {
      add();
      nextWord = time + random(.57, 1.0);
    }
    for (const r of ribbons) move(r, dt, support);
    connect(dt);
    ribbons = ribbons.filter((r) => r.letters.some((l) => l.glyph !== ' ' && l.y < height + 28));
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    for (const r of ribbons) for (const l of r.letters) {
      if (l.glyph === ' ') continue;
      ctx.font = hangulFont(size(l.y));
      ctx.fillStyle = r.flash > .19 ? '#d1edf2' : l.held ? '#fff' : '#cfced4';
      ctx.fillText(l.glyph, l.x, l.y);
    }
  }

  function moveFinger(event: PointerEvent) {
    if (finger?.id !== event.pointerId) return;
    const rect = canvas.getBoundingClientRect();
    finger.x = clamp(event.clientX - rect.left, 0, rect.width);
    finger.y = clamp(event.clientY - rect.top, 0, rect.height);
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (mode !== 'touch' || finger) return;
    finger = {id: event.pointerId, x: 0, y: 0};
    canvas.setPointerCapture(event.pointerId);
    moveFinger(event);
  });
  canvas.addEventListener('pointermove', moveFinger);
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    canvas.addEventListener(name, (event) => { if (finger?.id === event.pointerId) finger = undefined; });
  }
  start.addEventListener('click', () => void camera());
  manual.addEventListener('click', () => touch('손가락을 누른 채 움직여 단어를 받아 보세요.'));
  function pause() {
    endMedia();
    mode = 'idle';
    finger = undefined;
    surface.stop();
    surface.clear();
    status.textContent = '중지됐어요. 다시 시작하거나 손가락 받침을 선택할 수 있어요.';
  }
  return {pause, dispose() { pause(); surface.dispose(); }};
}
