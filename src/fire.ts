import { clamp, hangulFont, random, stopTracks, Surface } from './experience.js';
import type { Experience } from './experience.js';

interface SpeechResult {
  readonly isFinal: boolean;
  readonly 0: { transcript: string };
}
interface Recognizer extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  abort(): void;
}
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognizer;
  webkitSpeechRecognition?: new () => Recognizer;
};
type Falling = { text: string; strength: number; origin: number; x: number; y: number; speed: number };
type Ember = { text: string; strength: number; start: number; next: number; cursor: number };
type Spark = {
  char: string; start: number; life: number; phase: number; lane: number;
  sourceX: number; sourceY: number; size: number;
};

export function fireTokens(transcript: string) {
  return Array.from(transcript.normalize('NFC').matchAll(/[가-힣]+/g), (match) => match[0].slice(0, 6)).slice(0, 4);
}

export function utteranceLevel(frames: number[]) {
  const active = frames.filter((x) => x > -63).sort((a, b) => a - b);
  return active.length < 3 ? undefined : active[Math.floor((active.length - 1) * .72)];
}

export class FireField {
  time = 0;
  heat = 0;
  arrivals = 0;
  private falling: Falling[] = [];
  private queue: { text: string; strength: number }[] = [];
  private embers: Ember[] = [];
  private sparks: Spark[] = [];
  private next = 0;

  add(text: string, strength: number) {
    for (const token of fireTokens(text)) {
      if (this.queue.length >= 12) break;
      this.queue.push({ text: token, strength: clamp(strength) });
    }
  }

  private emit(ember: Ember, limit: number, sourceX = .5, sourceY = .83, char?: string) {
    if (this.sparks.length >= limit) return;
    this.sparks.push({
      char: char ?? ember.text[ember.cursor++ % ember.text.length], start: this.time, life: random(.96, 2.25),
      phase: random(0, 6.28), lane: random(-1, 1), sourceX, sourceY,
      size: random(.72, 1.2) * (9 + 6 * ember.strength),
    });
  }

  advance(dt: number, limit: number) {
    this.time += dt;
    if (this.time >= this.next && this.queue.length && this.falling.length < 10) {
      const item = this.queue.shift()!;
      const x = random(.16, .84);
      this.falling.push({ ...item, x, origin: x, y: .1, speed: .09 });
      this.next = this.time + .55;
    }
    const alive: Falling[] = [];
    this.embers = this.embers.filter((e) => this.time - e.start < 4.5);
    this.sparks = this.sparks.filter((p) => this.time - p.start < p.life).slice(-limit);
    for (const item of this.falling) {
      item.speed = Math.min(.24, item.speed + dt * .078);
      item.y += item.speed * dt;
      const progress = clamp((item.y - .10) / .73);
      item.x = .5 + (item.origin - .5) * (1 - progress) ** 1.55;
      if (item.y < .83) { alive.push(item); continue; }
      // Removing the falling word in the same step guarantees a single fuel pulse.
      const ember: Ember = { text: item.text, strength: item.strength, start: this.time, next: this.time, cursor: 0 };
      this.embers.push(ember);
      this.arrivals++;
      Array.from(item.text).forEach((char, i) => this.emit(ember, limit, .5 + (i - (item.text.length - 1) / 2) * .022, .83, char));
    }
    this.falling = alive;
    let energy = 0;
    for (const ember of this.embers) {
      const remaining = clamp(1 - (this.time - ember.start) / 4.5);
      energy += (.11 + 1.55 * ember.strength) * remaining ** 2;
      if (remaining > .11 && this.time >= ember.next) {
        this.emit(ember, limit);
        ember.next = this.time + 1 / ((4 + 20 * ember.strength) * remaining);
      }
    }
    this.heat += (clamp(Math.sqrt(energy / 2.6)) - this.heat) * (1 - Math.exp(-dt * 4));
  }

  draw(ctx: CanvasRenderingContext2D, width: number, height: number) {
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.globalAlpha = 1;
    for (const word of this.falling) {
      ctx.fillStyle = '#f2ede3';
      ctx.font = hangulFont(10 + 13 * word.strength);
      ctx.fillText(word.text, word.x * width, word.y * height);
    }
    for (const p of this.sparks) {
      const age = this.time - p.start;
      const t = age / p.life;
      const lean = Math.sin(age * 4 + p.phase) * (.012 + this.heat * .026) * Math.sin(Math.PI * t);
      const wide = (.028 + this.heat * .18) * (1 - .82 * t);
      const attach = Math.max(0, 1 - age / .25);
      const x = (.5 + p.lane * wide * (1 - attach) + lean + (p.sourceX - .5) * attach) * width;
      const y = (p.sourceY - t * (.13 + .5 * this.heat) * (.75 + p.size / 60)) * height;
      ctx.fillStyle = `rgb(255 ${Math.round(67 + 154 * t)} ${Math.round(25 + 90 * t)})`;
      ctx.globalAlpha = clamp((1 - t) * 2.1) * .94;
      ctx.font = hangulFont(p.size);
      ctx.fillText(p.char, x, y);
    }
    ctx.globalAlpha = 1;
  }
}

export function mountFire(root: HTMLElement): Experience {
  const start = root.querySelector<HTMLButtonElement>('[data-start]')!;
  const manual = root.querySelector<HTMLButtonElement>('[data-manual]')!;
  const form = root.querySelector<HTMLFormElement>('form')!;
  const input = form.querySelector<HTMLInputElement>('input')!;
  const hold = form.querySelector<HTMLButtonElement>('[data-hold]')!;
  const status = root.querySelector<HTMLElement>('[role=status]')!;
  const meter = root.querySelector<HTMLElement>('[data-meter]')!;
  const speechWindow = window as SpeechWindow;
  const Speech = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
  const field = new FireField();
  const surface = new Surface(root.querySelector('canvas')!, tick);
  let session = 0;
  let stream: MediaStream | undefined;
  let audio: AudioContext | undefined;
  let analyser: AnalyserNode | undefined;
  let recognition: Recognizer | undefined;
  let restart: ReturnType<typeof setTimeout> | undefined;
  let wave = new Float32Array(1024);
  let spokenFrames: number[] = [];
  let fallbackFrames: number[] = [];
  let preRoll: number[] = [];
  let speaking = false;
  let nowSpeaking = false;
  let measured = 0;
  let lastUtteranceLevel: number | undefined;
  let heldAt = 0;
  let holdCommitted = false;
  let lastTyped = '';

  function release() { heldAt = 0; hold.removeAttribute('data-held'); }

  function endInput() {
    session++;
    if (restart !== undefined) clearTimeout(restart);
    restart = undefined;
    const old = recognition;
    recognition = undefined;
    try { old?.abort(); } catch { /* Browser already closed recognition. */ }
    stopTracks(stream);
    stream = undefined;
    analyser = undefined;
    if (audio && audio.state !== 'closed') void audio.close().catch(() => undefined);
    audio = undefined;
    start.disabled = false;
    release();
  }

  function useManual(message: string) {
    endInput();
    form.hidden = false;
    status.textContent = message;
    surface.start();
  }

  function listen(token: number) {
    if (!Speech || token !== session) return;
    const instance = new Speech();
    recognition = instance;
    const valid = () => token === session && recognition === instance;
    const seen = new Set<number>();
    spokenFrames = [];
    fallbackFrames = [];
    preRoll = [];
    speaking = nowSpeaking = false;
    lastUtteranceLevel = undefined;
    instance.lang = 'ko-KR';
    instance.continuous = false;
    instance.interimResults = false;
    instance.addEventListener('speechstart', () => {
      if (!valid()) return;
      speaking = nowSpeaking = true;
      spokenFrames = preRoll.slice();
    });
    instance.addEventListener('speechend', () => {
      if (!valid()) return;
      nowSpeaking = false;
      lastUtteranceLevel = utteranceLevel(spokenFrames);
    });
    instance.addEventListener('result', (event) => {
      if (!valid()) return;
      const { resultIndex, results } = event as Event & { resultIndex: number; results: ArrayLike<SpeechResult> };
      for (let i = resultIndex; i < results.length; i++) {
        const result = results[i];
        if (!result.isFinal || seen.has(i)) continue;
        seen.add(i);
        const db = lastUtteranceLevel ?? utteranceLevel(speaking ? spokenFrames : fallbackFrames);
        if (db === undefined) {
          status.textContent = '발화 음량을 읽지 못했어요. 조금 더 길게 다시 말해 보세요.';
          continue;
        }
        field.add(result[0].transcript, clamp((db + 48) / 33));
      }
    });
    instance.addEventListener('error', (event) => {
      if (!valid()) return;
      const error = (event as Event & { error: string }).error;
      if (error === 'no-speech') {
        status.textContent = '말소리를 기다리고 있어요.';
        return;
      }
      useManual('음성 인식이 중단됐어요. 직접 입력하거나 길게 눌러 체험할 수 있어요.');
    });
    instance.addEventListener('end', () => {
      if (!valid()) return;
      recognition = undefined;
      restart = setTimeout(() => {
        restart = undefined;
        if (token === session) listen(token);
      }, 380);
    });
    try { instance.start(); }
    catch { useManual('음성 인식을 시작할 수 없어요. 직접 입력으로 체험할 수 있어요.'); }
  }

  async function open() {
    endInput();
    form.hidden = true;
    if (!Speech || !navigator.mediaDevices?.getUserMedia) {
      useManual('이 브라우저는 음성 인식을 지원하지 않아요. 직접 입력으로 체험할 수 있어요.');
      return;
    }
    const token = session;
    start.disabled = true;
    status.textContent = '마이크 권한을 확인하고 있어요.';
    try {
      const context = new AudioContext();
      audio = context;
      const resumed = context.resume().then(() => true, () => false);
      const opened = await navigator.mediaDevices.getUserMedia({
        video: false, audio: { channelCount: 1, autoGainControl: false, noiseSuppression: false },
      });
      if (token !== session) { stopTracks(opened); return; }
      stream = opened;
      if (!(await resumed)) throw new Error('Audio unavailable');
      if (token !== session) return;
      analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      wave = new Float32Array(analyser.fftSize);
      context.createMediaStreamSource(stream).connect(analyser);
      for (const track of opened.getAudioTracks()) track.addEventListener('ended', () => {
        if (token === session) useManual('마이크 연결이 끊겼어요. 직접 입력으로 체험할 수 있어요.');
      }, { once: true });
      status.textContent = '듣고 있어요. 한국어로 짧게 말해 보세요.';
      surface.start();
      listen(token);
    } catch {
      if (token === session) useManual('마이크를 사용할 수 없어요. 직접 입력으로 체험할 수 있어요.');
    }
  }

  function tick(dt: number, now: number) {
    if (analyser) {
      analyser.getFloatTimeDomainData(wave);
      let energy = 0;
      for (const value of wave) energy += value * value;
      const db = 10 * Math.log10(Math.max(1e-9, energy / wave.length));
      measured = clamp((db + 63) / 43);
      preRoll.push(db);
      if (preRoll.length > 7) preRoll.shift();
      if (recognition) {
        if (nowSpeaking && spokenFrames.length < 600) spokenFrames.push(db);
        if (db > -56 && fallbackFrames.length < 600) fallbackFrames.push(db);
      }
    } else measured = 0;
    if (heldAt) {
      const charge = clamp((now - heldAt) / 950);
      measured = charge;
      if (charge >= .7 && !holdCommitted) {
        holdCommitted = true;
        const text = input.value || lastTyped;
        if (fireTokens(text).length) field.add(text, charge);
        else status.textContent = '길게 누르기 전에 짧은 한글을 입력해 주세요.';
      }
    }
    meter.style.transform = `scaleX(${measured})`;
    surface.clear();
    field.advance(dt, surface.width < 520 ? 72 : 115);
    field.draw(surface.context, surface.width, surface.height);
  }

  function press(event: PointerEvent | KeyboardEvent) {
    if (event instanceof KeyboardEvent && ![' ', 'Enter'].includes(event.key)) return;
    if (event instanceof PointerEvent && event.button !== 0) return;
    event.preventDefault();
    if (heldAt) return;
    heldAt = performance.now();
    holdCommitted = false;
    hold.dataset.held = '';
    if (event instanceof PointerEvent) hold.setPointerCapture(event.pointerId);
  }
  hold.addEventListener('pointerdown', press);
  hold.addEventListener('keydown', press);
  hold.addEventListener('keyup', (event) => { if ([' ', 'Enter'].includes(event.key)) release(); });
  hold.addEventListener('pointerup', release);
  hold.addEventListener('pointercancel', release);
  hold.addEventListener('lostpointercapture', release);
  hold.addEventListener('blur', release);
  hold.addEventListener('contextmenu', (event) => event.preventDefault());
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!fireTokens(input.value).length) {
      status.textContent = '짧은 한글 단어를 입력해 주세요.';
      return;
    }
    lastTyped = input.value;
    field.add(lastTyped, .46);
    input.value = '';
  });
  manual.addEventListener('click', () => useManual('직접 입력 모드예요. 입력한 글로만 불을 지펴요.'));
  start.addEventListener('click', () => void open());
  if (!Speech) status.textContent = '이 브라우저에서는 직접 입력으로 체험할 수 있어요.';
  function pause() {
    endInput();
    surface.stop();
    surface.clear();
    form.hidden = true;
    meter.style.transform = 'scaleX(0)';
    status.textContent = '중지됐어요. 다시 시작하거나 직접 입력을 선택할 수 있어요.';
  }
  return { pause, dispose() { pause(); surface.dispose(); } };
}
