import { clamp, hangulFont, random, stopTracks, Surface } from './experience.js';
import type { Experience } from './experience.js';
import { createSegmenter } from './rain-model.js';
import type { Segmenter } from './rain-model.js';
import { cameraCover, ENTER_CONFIDENCE, extractMask, KEEP_CONFIDENCE, maskSurface, paintCameraSpace, rollingSlope, sweepFoot } from './rain-geometry.js';
import type { Mask, Point, Support } from './rain-geometry.js';

const vocabulary = [
  ['마음이', 1], ['기억이', 1], ['말이', 1],
  ['천천히', 2], ['조용히', 2], ['가만히', 2],
  ['흐른다', 4], ['머문다', 4], ['쌓인다', 4], ['흩어진다', 4],
] as const;
type Part = { text: string; role: number };
type Letter = { glyph: string; x: number; y: number; vy: number; held: boolean; contact?: Point };
type Ribbon = { id: number; parts: Part[]; letters: Letter[]; anchor: number; vx: number; flash: number; rearrange: number };
export function joinParts(a: Part[], b: Part[]) {
  const combined = [...a, ...b];
  return new Set(combined.map((p) => p.role)).size === combined.length
    ? combined.sort((left, right) => left.role - right.role)
    : undefined;
}

const empty: Support = () => undefined;

export function mountRain(root: HTMLElement): Experience {
  const start = root.querySelector<HTMLButtonElement>('[data-start]')!;
  const manual = root.querySelector<HTMLButtonElement>('[data-manual]')!;
  const status = root.querySelector<HTMLElement>('[role=status]')!;
  const canvas = root.querySelector('canvas')!;
  const diagnostic = root.querySelector<HTMLDetailsElement>('[data-rain-diagnostics]')!;
  const diagnosticReadout = diagnostic.querySelector('pre')!;
  const overlay = document.createElement('canvas');
  const overlayContext = overlay.getContext('2d')!;
  const sampler = document.createElement('canvas');
  const sampleContext = sampler.getContext('2d', { alpha: false })!;
  const video = document.createElement('video');
  video.muted = video.playsInline = true;
  let stream: MediaStream | undefined;
  let model: Segmenter | undefined;
  let mask: Mask | undefined;
  let maskAt = 0;
  let maskClock = '';
  let modelReadyAt = 0;
  let modelStatus = '대기';
  let inferenceError = '—';
  let channelInfo = '—';
  let cameraDimensions = '—';
  let overlayMask: Mask | undefined;
  let layout = {width: 0, height: 0};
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
    maskAt = 0;
    lastVideoTime = -1;
    start.disabled = false;
  }

  function announce(message: string) {
    if (status.textContent !== message) status.textContent = message;
  }

  function touch(message: string) {
    endMedia();
    mode = 'touch';
    announce(message);
    surface.start();
    report();
  }

  async function camera() {
    endMedia();
    finger = undefined;
    mode = 'idle';
    surface.stop();
    surface.clear();
    modelStatus = '대기';
    inferenceError = channelInfo = cameraDimensions = '—';
    maskClock = '';
    report();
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
      modelStatus = '불러오는 중';
      report();
      const loaded = await createSegmenter();
      if (token !== stamp) { loaded.close(); return; }
      model = loaded;
      modelReadyAt = performance.now();
      modelStatus = '로드 완료';
      mode = 'camera';
      nextMask = 0;
      start.disabled = false;
      status.textContent = '첫 인물 마스크를 기다리고 있어요.';
      surface.start();
    } catch (error) {
      if (token !== stamp) return;
      const loading = modelStatus === '불러오는 중';
      modelStatus = loading ? '로드 실패' : '카메라 시작 실패';
      inferenceError = error instanceof Error ? error.message : String(error);
      touch(loading
        ? '인물 인식 모델을 불러오지 못했어요. 카메라를 다시 시작하거나 손가락 받침을 사용하세요.'
        : '카메라를 열 수 없어요. 권한을 확인하고 다시 시작하거나 손가락 받침을 사용하세요.');
    }
  }

  function sample(now: number) {
    if (!model || video.readyState < 2 || now < nextMask || video.currentTime === lastVideoTime) return;
    nextMask = now + (surface.width < 520 ? 110 : 83);
    lastVideoTime = video.currentTime;
    const scale = Math.min(1, 256 / Math.max(video.videoWidth, video.videoHeight));
    const w = Math.max(1, Math.round(video.videoWidth * scale));
    const h = Math.max(1, Math.round(video.videoHeight * scale));
    if (sampler.width !== w || sampler.height !== h) {
      sampler.width = w;
      sampler.height = h;
      mask = undefined;
    }
    // Preserve the whole camera image for inference. The display and mask share the crop afterwards.
    sampleContext.drawImage(video, 0, 0, w, h);
    const labels = model.getLabels();
    model.segmentForVideo(sampler, now, (result) => {
      const channels = result.confidenceMasks;
      if (channels?.length !== 2) throw new Error(`인물 신뢰도 채널 2개 예상, 실제 ${channels?.length ?? 0}개`);
      const named = labels.findIndex((label) => /person|foreground|human/i.test(label));
      const person = named < 0 ? 1 : named;
      const output = channels[person];
      if (!output) throw new Error('인물 신뢰도 채널을 찾지 못했습니다.');
      mask = extractMask(output.getAsFloat32Array(), output.width, output.height, mask);
      maskAt = now;
      maskClock = new Date().toLocaleTimeString('ko-KR');
      channelInfo = `confidenceMasks[${person}] / ${channels.length} · ${output.width}×${output.height}`;
      announce(mask.occupied
        ? '인물 충돌 켜짐 · 손바닥과 팔을 화면 안에서 들어 보세요.'
        : '인물 마스크가 비어 있어요. 조명을 확인하고 몸과 팔을 화면 안에 넣어 보세요.');
    });
  }

  function report() {
    if (!diagnostic.open) return;
    diagnosticReadout.textContent = [
      `카메라 ${cameraDimensions} · 체험 영역 ${Math.round(surface.width)}×${Math.round(surface.height)} CSS px`,
      `모델 ${modelStatus} · 추론 오류 ${inferenceError}`,
      `출력 ${channelInfo}`,
      `마스크 갱신 ${maskClock || '—'} · 인물 픽셀 ${mask ? (100 * mask.occupied / mask.pixels.length).toFixed(1) + '%' : '—'}`,
      `마스크 임계값 진입 ${ENTER_CONFIDENCE} / 유지 ${KEEP_CONFIDENCE} · 접촉 ${ribbons.flatMap(r => r.letters).filter(l => l.contact).length}개`,
    ].join('\n');
  }

  function paintMask(ctx: CanvasRenderingContext2D, cover: ReturnType<typeof cameraCover>, active: Mask) {
    if (overlayMask !== active) {
      overlay.width = active.width;
      overlay.height = active.height;
      const bitmap = overlayContext.createImageData(active.width, active.height);
      for (let i = 0; i < active.pixels.length; i++) {
        if (!active.pixels[i]) continue;
        bitmap.data.set([43, 226, 193, 118], i * 4);
      }
      overlayContext.putImageData(bitmap, 0, 0);
      overlayMask = active;
    }
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    paintCameraSpace(ctx, overlay, cover);
    ctx.restore();
  }

  function size(y: number) {
    return clamp(surface.width * .026, 11, 16) * (1 + .57 * clamp(y / surface.height));
  }

  const glyphMetrics = new Map<string, {width: number; descent: number}>();
  function ink(glyph: string, y: number) {
    const fontSize = Math.round(size(y));
    const key = `${fontSize}:${glyph}`;
    let measured = glyphMetrics.get(key);
    if (!measured) {
      const ctx = surface.context;
      ctx.font = hangulFont(fontSize);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      const metrics = ctx.measureText(glyph);
      measured = {
        width: metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight || metrics.width || fontSize,
        descent: Math.max(0, metrics.actualBoundingBoxDescent || 0),
      };
      glyphMetrics.set(key, measured);
    }
    return measured;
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
    const slope = anchor ? rollingSlope(support, anchor.x, anchor.y, clamp(size(anchor.y), 9, 21)) : 0;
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
      const nextX = l.x + (target - l.x) * (1 - Math.exp(-dt * (r.rearrange ? 4 : 12)));
      x += w;
      const metrics = ink(l.glyph, l.y);
      l.vy = Math.min(106, l.vy + dt * 50);
      const bottom = l.y + l.vy * dt;
      const result = sweepFoot(support, l, {x: nextX, y: bottom}, metrics.width, l.held);
      l.held = result !== undefined;
      l.contact = result?.contact;
      l.x = result?.x ?? nextX;
      l.y = result?.y ?? bottom;
      if (result) l.vy = 0;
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
    if (layout.width !== width || layout.height !== height) {
      if (layout.width && layout.height) {
        for (const r of ribbons) {
          r.anchor *= width / layout.width;
          for (const l of r.letters) {
            l.x *= width / layout.width;
            l.y *= height / layout.height;
            l.held = false;
            l.contact = undefined;
          }
        }
        finger = undefined;
        contacts.clear();
      }
      layout = {width, height};
    }
    let support: Support = empty;
    if (mode === 'camera') {
      try {
        if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
          const dimensions = `${video.videoWidth}×${video.videoHeight}`;
          if (cameraDimensions !== dimensions) {
            cameraDimensions = dimensions;
            mask = undefined;
            lastVideoTime = -1;
            nextMask = 0;
          }
          sample(now);
          const transform = cameraCover(video.videoWidth, video.videoHeight, width, height);
          ctx.globalAlpha = .58;
          paintCameraSpace(ctx, video, transform);
          ctx.globalAlpha = 1;
          if (mask && now - maskAt < 480) {
            support = maskSurface(mask, transform);
            if (diagnostic.open) paintMask(ctx, transform, mask);
          }
        }
        if (support === empty) announce('인물 마스크 갱신을 기다리는 중이에요. 카메라 충돌이 일시정지됐어요.');
        if (now - (maskAt || modelReadyAt) > 2200) throw new Error('새 인물 마스크가 2.2초 동안 도착하지 않았습니다.');
      } catch (error) {
        inferenceError = error instanceof Error ? error.message : String(error);
        modelStatus = '로드 완료 · 추론 중지';
        touch('인물 추론이 중단됐어요. 카메라로 다시 시작하거나 손가락 받침을 사용하세요.');
      }
    }
    if (mode === 'touch') support = shelf();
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
      ctx.font = hangulFont(Math.round(size(l.y)));
      ctx.fillStyle = r.flash > .19 ? '#d1edf2' : l.held ? '#fff' : '#cfced4';
      ctx.fillText(l.glyph, l.x, l.y - ink(l.glyph, l.y).descent);
      if (diagnostic.open && l.contact) {
        ctx.fillStyle = '#ffcf70';
        ctx.beginPath();
        ctx.arc(l.contact.x, l.contact.y, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    report();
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
  diagnostic.addEventListener('toggle', report);
  start.addEventListener('click', () => void camera());
  manual.addEventListener('click', () => touch('손가락을 누른 채 움직여 단어를 받아 보세요.'));
  function pause() {
    endMedia();
    mode = 'idle';
    finger = undefined;
    surface.stop();
    surface.clear();
    modelStatus = '중지';
    report();
    status.textContent = '중지됐어요. 다시 시작하거나 손가락 받침을 선택할 수 있어요.';
  }
  return {pause, dispose() { pause(); surface.dispose(); }};
}
