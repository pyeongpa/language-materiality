import { clamp, hangulFont, random, stopTracks, Surface } from './experience.js';
import type { Experience } from './experience.js';
import { createSegmenter, personConfidenceChannel } from './rain-model.js';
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
const BUILD_ID = import.meta.env.VITE_BUILD_ID || `local-${import.meta.env.MODE}`;
const FRAME_TIMEOUT = 6500;
const MODEL_TIMEOUT = 18000;

function errorText(error: unknown) {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

export function mountRain(root: HTMLElement): Experience {
  const start = root.querySelector<HTMLButtonElement>('[data-start]')!;
  const retryModel = root.querySelector<HTMLButtonElement>('[data-rain-retry-model]')!;
  const previewToggle = root.querySelector<HTMLButtonElement>('[data-preview-toggle]')!;
  const manual = root.querySelector<HTMLButtonElement>('[data-manual]')!;
  const status = root.querySelector<HTMLElement>('[role=status]')!;
  const canvas = root.querySelector('canvas')!;
  const diagnostic = root.querySelector<HTMLDetailsElement>('[data-rain-diagnostics]')!;
  const diagnosticReadout = diagnostic.querySelector('pre')!;
  const overlay = document.createElement('canvas');
  const overlayContext = overlay.getContext('2d')!;
  const sampler = document.createElement('canvas');
  const sampleContext = sampler.getContext('2d', { alpha: false })!;
  const video = root.querySelector<HTMLVideoElement>('video')!;
  video.muted = video.defaultMuted = video.autoplay = video.playsInline = true;
  let stream: MediaStream | undefined;
  let model: Segmenter | undefined;
  let mask: Mask | undefined;
  let maskAt = 0;
  let maskClock = '';
  let modelReadyAt = 0;
  let modelStatus = '대기';
  let modelError = '';
  let inferenceError = '';
  let cameraError = '';
  let modelLoad: AbortController | undefined;
  let modelTimer: ReturnType<typeof setTimeout> | undefined;
  let playbackAttempt = 0;
  let frameDeadline = 0;
  let frameAt = 0;
  let frameClock = '';
  let frameTime = -1;
  let canvasPreview = false;
  let previewError = '';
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
  const surface = new Surface(canvas, tick, true);

  function stopModel() {
    modelLoad?.abort();
    modelLoad = undefined;
    if (modelTimer !== undefined) clearTimeout(modelTimer);
    modelTimer = undefined;
    model?.close();
    model = undefined;
    mask = undefined;
  }

  function endMedia() {
    stamp++;
    playbackAttempt++;
    stopTracks(stream);
    stream = undefined;
    video.pause();
    video.srcObject = null;
    previewToggle.hidden = true;
    previewError = '';
    stopModel();
    frameAt = frameDeadline = maskAt = 0;
    frameTime = lastVideoTime = -1;
    start.disabled = false;
    start.textContent = '카메라로 시작';
    retryModel.hidden = true;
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

  function playbackFailure(error: string) {
    frameDeadline = 0;
    cameraError = error;
    start.disabled = false;
    start.textContent = '영상 재생 다시 시도';
  }

  function playPreview(token: number) {
    const attempt = ++playbackAttempt;
    cameraError = '';
    frameAt = 0;
    frameTime = video.readyState >= 2 ? video.currentTime : -1;
    frameDeadline = performance.now() + FRAME_TIMEOUT;
    start.textContent = '영상 재생 대기 중';
    start.disabled = true;
    announce('카메라의 첫 영상을 기다리고 있어요.');
    surface.start();
    // On a user retry this runs in the click handler, before any await.
    void video.play().catch((error: unknown) => {
      if (token === stamp && attempt === playbackAttempt && !frameAt) playbackFailure(errorText(error));
    });
  }

  async function camera() {
    endMedia();
    finger = undefined;
    mode = 'idle';
    surface.stop();
    surface.clear();
    modelStatus = '대기';
    cameraError = modelError = inferenceError = frameClock = maskClock = '';
    channelInfo = cameraDimensions = '—';
    if (!navigator.mediaDevices?.getUserMedia) {
      cameraError = 'getUserMedia를 사용할 수 없습니다.';
      touch('카메라를 사용할 수 없어요. 화면을 눌러 받침을 움직여 보세요.');
      return;
    }
    const token = stamp;
    start.disabled = true;
    announce('전면 카메라 권한을 확인하고 있어요.');
    report();
    try {
      const opened = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 20, max: 30 } },
        audio: false,
      });
      if (token !== stamp) { stopTracks(opened); return; }
      stream = opened;
      video.srcObject = opened;
      mode = 'camera';
      for (const track of opened.getVideoTracks()) {
        track.addEventListener('ended', () => {
          if (token !== stamp) return;
          cameraError = '카메라 트랙이 종료됐습니다.';
          touch('카메라 연결이 끊겼어요. 다시 시작하거나 손가락 받침을 사용하세요.');
        }, { once: true });
      }
      playPreview(token);
    } catch (error) {
      if (token !== stamp) return;
      cameraError = errorText(error);
      touch('카메라를 열 수 없어요. 권한을 확인하고 다시 시작하거나 손가락 받침을 사용하세요.');
    }
  }

  function modelFailure(stage: string, error: string, inference = false) {
    stopModel();
    modelStatus = stage;
    if (inference) inferenceError = error;
    else modelError = error;
    retryModel.hidden = false;
  }

  async function loadModel() {
    const attempt = new AbortController();
    modelLoad = attempt;
    retryModel.hidden = true;
    modelError = inferenceError = '';
    modelTimer = setTimeout(() => {
      if (modelLoad !== attempt) return;
      modelFailure('로드 시간 초과', `${modelStatus} 단계가 ${MODEL_TIMEOUT / 1000}초 안에 끝나지 않았습니다.`);
    }, MODEL_TIMEOUT);
    try {
      const loaded = await createSegmenter(attempt.signal, (stage) => {
        if (modelLoad === attempt) modelStatus = stage;
      });
      if (modelLoad !== attempt) { loaded.close(); return; }
      model = loaded;
      modelReadyAt = performance.now();
      maskAt = 0;
      modelStatus = 'WASM 초기화 완료 · 첫 마스크 대기';
      lastVideoTime = -1;
      nextMask = 0;
    } catch (error) {
      if (modelLoad !== attempt) return;
      modelFailure(`${modelStatus} 실패`, errorText(error));
    } finally {
      if (modelLoad === attempt) {
        if (modelTimer !== undefined) clearTimeout(modelTimer);
        modelTimer = undefined;
        modelLoad = undefined;
      }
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
      const channels = result.confidenceMasks ?? [];
      const labelsInfo = labels.length ? labels.map((label, i) => `${i}=${label || '—'}`).join(', ') : '없음';
      const outputInfo = `confidenceMasks ${channels.length}개 · 라벨 ${labelsInfo}`;
      channelInfo = outputInfo;
      const person = personConfidenceChannel(channels.length, labels);
      const output = channels[person];
      channelInfo = `${outputInfo} · 사용 채널 ${person} · 반전 없음`;
      mask = extractMask(output.getAsFloat32Array(), output.width, output.height, mask);
      channelInfo += ` · ${output.width}×${output.height}`;
      maskAt = now;
      maskClock = new Date().toLocaleTimeString('ko-KR');
      modelStatus = '추론 성공';


    });
  }

  function report() {
    if (!diagnostic.open) return;
    const track = stream?.getVideoTracks()[0];
    const trackState = track ? `${track.readyState} · ${track.enabled ? 'enabled' : 'disabled'} · ${track.muted ? 'muted' : 'unmuted'}` : '—';
    const summary = [
      `빌드 ${BUILD_ID}`,
      `트랙 ${trackState} · 재생 ${video.paused ? '정지' : '진행'} · readyState ${video.readyState}`,
      `카메라 ${cameraDimensions} · currentTime ${video.currentTime.toFixed(3)}s · 마지막 프레임 ${frameClock || '—'}`,
      `체험 영역 ${Math.round(surface.width)}×${Math.round(surface.height)} CSS px · Canvas ${canvas.width}×${canvas.height} px`,
      `미리보기 ${canvasPreview ? 'Canvas' : '인라인 영상'} · 표시 오류 ${previewError || '—'}`,
      `카메라 오류 ${cameraError || '—'}`,
      `모델 ${modelStatus} · 오류 ${modelError || '—'}`,
      `출력 ${channelInfo}`,
      `마지막 성공 추론 ${maskClock || '—'} · 추론 오류 ${inferenceError || '—'}`,
      `인물 확률 최솟값 / 최댓값 ${mask ? mask.min.toFixed(3) + ' / ' + mask.max.toFixed(3) : '—'}`,
      `인물 픽셀 ${mask ? (100 * mask.occupied / mask.pixels.length).toFixed(1) + '%' : '—'} · 임계값 진입 ${ENTER_CONFIDENCE} / 유지 ${KEEP_CONFIDENCE}`,
      `접촉 ${ribbons.flatMap(r => r.letters).filter(l => l.contact).length}개`,
    ].join('\n');
    if (diagnosticReadout.textContent !== summary) diagnosticReadout.textContent = summary;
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
      const hasImage = video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
      if (hasImage) {
        const dimensions = `${video.videoWidth}×${video.videoHeight}`;
        if (cameraDimensions !== dimensions) {
          cameraDimensions = dimensions;
          mask = undefined;
          lastVideoTime = -1;
          nextMask = 0;
        }
        const transform = cameraCover(video.videoWidth, video.videoHeight, width, height);
        if (!video.paused && video.currentTime !== frameTime) {
          frameTime = video.currentTime;
          frameAt = now;
          frameClock = new Date().toLocaleTimeString('ko-KR');
          frameDeadline = 0;
          cameraError = '';
          start.disabled = false;
          start.textContent = '카메라 다시 시작';
          previewToggle.hidden = false;
        }
        if (frameAt && now - frameAt < 2200 && !video.paused) {
          if (canvasPreview) {
            try {
              paintCameraSpace(ctx, video, transform);
            } catch (error) {
              previewError = errorText(error);
              setCanvasPreview(false);
            }
          }
          if (!model && !modelLoad && !modelError && !inferenceError) void loadModel();
          if (model) {
            try {
              sample(now);
              if (now - (maskAt || modelReadyAt) > 2200) throw new Error('새 인물 마스크가 2.2초 동안 도착하지 않았습니다.');
            } catch (error) {
              modelFailure('추론 중지', errorText(error), true);
            }
          }
          if (mask && now - maskAt < 480) {
            support = maskSurface(mask, transform);
            if (diagnostic.open) paintMask(ctx, transform, mask);
            announce(mask.occupied
              ? '카메라 충돌이 켜졌어요. 손바닥과 팔을 화면 안에서 들어 보세요.'
              : '카메라 영상은 재생 중이지만 인물 마스크가 비어 있어요.');
          } else if (modelError || inferenceError) {
            announce('카메라 영상은 재생 중이에요. 인물 인식을 다시 시도하거나 손가락 받침을 사용하세요.');
          } else {
            announce('카메라 영상은 재생 중이에요. 인물 마스크를 기다리고 있어요.');
          }
        }
      }
      if (!cameraError && (frameDeadline && now >= frameDeadline || frameAt && (video.paused || now - frameAt >= 2200))) {
        playbackFailure(frameAt ? '카메라 프레임 갱신이 멈췄습니다.' : '첫 카메라 프레임이 6.5초 동안 도착하지 않았습니다.');
      }
      if (cameraError) announce('카메라 영상을 재생할 수 없어요. 영상 재생을 다시 시도하거나 손가락 받침을 사용하세요.');
      if (support === empty) {
        for (const r of ribbons) for (const l of r.letters) {
          l.held = false;
          l.contact = undefined;
        }
        report();
        return;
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
  function setCanvasPreview(enabled: boolean) {
    canvasPreview = enabled;
    previewToggle.textContent = enabled ? '인라인 영상으로 전환' : '영상이 검으면 표시 방식 바꾸기';
    previewToggle.setAttribute('aria-pressed', String(enabled));
  }

  previewToggle.addEventListener('click', () => {
    previewError = '';
    setCanvasPreview(!canvasPreview);
  });
  video.addEventListener('error', () => {
    if (mode !== 'camera' || !stream || !video.error) return;
    playbackFailure(`MediaError ${video.error.code}: ${video.error.message || '브라우저 재생 오류'}`);
  });
  diagnostic.addEventListener('toggle', report);
  start.addEventListener('click', () => {
    if (mode === 'camera' && stream && cameraError) playPreview(stamp);
    else void camera();
  });
  retryModel.addEventListener('click', () => {
    if (mode === 'camera' && frameAt && !modelLoad) void loadModel();
  });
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
