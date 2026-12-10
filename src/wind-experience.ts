import { WindScene } from './wind.js';
import type { Experience } from './experience.js';

export function mountWind(root: HTMLElement): Experience {
  const stage = root.querySelector<HTMLDivElement>('#stage')!;
  const start = root.querySelector<HTMLButtonElement>('#start')!;
  const hold = root.querySelector<HTMLButtonElement>('#hold')!;
  const status = root.querySelector<HTMLParagraphElement>('#status')!;
  const meter = root.querySelector<HTMLSpanElement>('#level')!;
  const scene = new WindScene(root.querySelector<HTMLCanvasElement>('#wind')!);

  type Microphone = {
    stream: MediaStream;
    context: AudioContext;
    analyser: AnalyserNode;
    waveform: Float32Array<ArrayBuffer>;
    spectrum: Float32Array<ArrayBuffer>;
    calibration: number[];
    calibrateUntil: number;
    floor: number;
    onset: number;
    lastSignal: number;
    latched: boolean;
  };

  let mic: Microphone | undefined;
  let request = 0;
  let pending = false;
  let requestedContext: AudioContext | undefined;
  let pointer: number | undefined;
  let pressedAt = 0;
  let origin = .5;
  let keyboardHeld = false;
  let wind = 0;
  let previous = performance.now();

  function releaseHold() {
    pointer = undefined;
    keyboardHeld = false;
    hold.removeAttribute('data-held');
  }

  function closeMicrophone() {
    request++;
    pending = false;
    if (requestedContext) {
      void requestedContext.close().catch(() => undefined);
      requestedContext = undefined;
    }
    if (mic) {
      mic.stream.getTracks().forEach((track) => track.stop());
      void mic.context.close().catch(() => undefined);
      mic = undefined;
    }
    releaseHold();
    start.disabled = false;
    start.hidden = false;
    start.textContent = '시작하기';
    stopFrames();
    hold.hidden = true;
    status.textContent = '마이크를 켜고 가볍게 숨을 불어 보세요.';
  }

  function useHold(message: string) {
    runFrames();
    pending = false;
    status.textContent = message;
    start.hidden = true;
    hold.hidden = false;
  }

  async function openMicrophone() {
    if (pending || mic) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      useHold('이 주소에서는 마이크를 사용할 수 없어요.');
      hold.focus();
      return;
    }
    runFrames();
    const token = ++request;
    pending = true;
    start.disabled = true;
    status.textContent = '마이크 권한을 확인하고 있어요.';

    let context: AudioContext | undefined;
    let stream: MediaStream | undefined;
    try {
      requestedContext = context = new AudioContext();
      // Resume immediately inside the button gesture for mobile browsers.
      const resumed = context.resume().then(() => true, () => false);
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        video: false,
      });
      if (token !== request) {
        stream.getTracks().forEach((track) => track.stop());
        await context.close();
        return;
      }
      if (!(await resumed) || context.state !== 'running') throw new Error('Audio is unavailable.');
      if (token !== request) {
        stream.getTracks().forEach((track) => track.stop());
        await context.close();
        return;
      }
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = .15;
      context.createMediaStreamSource(stream).connect(analyser);
      mic = {
        stream, context, analyser, waveform: new Float32Array(analyser.fftSize),
        spectrum: new Float32Array(analyser.frequencyBinCount), calibration: [],
        calibrateUntil: performance.now() + 1000, floor: -60, onset: 0, lastSignal: 0, latched: false,
      };
      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => {
          if (mic?.stream !== stream) return;
          closeMicrophone();
          useHold('마이크 연결이 끊겼어요.');
        }, { once: true });
      }
      requestedContext = undefined;
      pending = false;
      start.hidden = true;
      hold.hidden = false;
      status.textContent = '주변 소리를 보정하고 있어요. 잠시 기다려 주세요.';
    } catch {
      stream?.getTracks().forEach((track) => track.stop());
      if (context && context.state !== 'closed') await context.close().catch(() => undefined);
      if (token === request) {
        requestedContext = undefined;
        useHold('마이크를 사용할 수 없어요. 길게 눌러 바람을 만들어 보세요.');
        hold.focus();
      }
    }
  }

  function breathLevel(input: Microphone, now: number) {
    input.analyser.getFloatTimeDomainData(input.waveform);
    let energy = 0;
    for (const sample of input.waveform) energy += sample * sample;
    const db = Math.max(-90, 10 * Math.log10(energy / input.waveform.length || 1e-9));
    if (now < input.calibrateUntil) {
      input.calibration.push(db);
      return 0;
    }
    if (input.calibration.length) {
      input.calibration.sort((a, b) => a - b);
      input.floor = Math.max(-78, Math.min(-34, input.calibration[Math.floor(input.calibration.length * .25)]));
      input.calibration = [];
      status.textContent = '마이크 켜짐 · 가볍게 숨을 불어 보세요.';
    }
    input.analyser.getFloatFrequencyData(input.spectrum);
    let total = 0;
    let peak = 0;
    let brightness = 0;
    const binHz = input.context.sampleRate / input.analyser.fftSize;
    for (let i = Math.ceil(250 / binHz); i * binHz <= 4700 && i < input.spectrum.length; i++) {
      const power = 10 ** (input.spectrum[i] / 10);
      total += power;
      peak = Math.max(power, peak);
      if (i * binHz >= 850) brightness += power;
    }
    const threshold = Math.max(-49, input.floor + 11);
    const above = db - threshold;
    const wideband = above > 3 && total > 0 && peak / total < .34 && brightness / total > .15;
    if (wideband) {
      input.onset ||= now;
      input.lastSignal = now;
      if (now - input.onset >= 280) input.latched = true;
    } else if (now - input.lastSignal > 95) {
      input.onset = 0;
      input.latched = false;
    }
    return input.latched ? Math.max(.12, Math.min(1, above / 25)) : 0;
  }

  function beginPointer(event: PointerEvent) {
    if (document.hidden || pointer !== undefined || keyboardHeld || event.button !== 0) return;
    runFrames();
    pointer = event.pointerId;
    pressedAt = performance.now();
    const rect = stage.getBoundingClientRect();
    origin = event.currentTarget === stage ? Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)) : .5;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    hold.dataset.held = '';
  }

  function endPointer(event: PointerEvent) {
    if (pointer === event.pointerId) releaseHold();
  }

  for (const element of [stage, hold] as HTMLElement[]) {
    element.addEventListener('pointerdown', beginPointer);
    element.addEventListener('pointerup', endPointer);
    element.addEventListener('pointercancel', endPointer);
    element.addEventListener('lostpointercapture', endPointer);
    element.addEventListener('contextmenu', (event) => event.preventDefault());
  }
  hold.addEventListener('keydown', (event) => {
    if (event.code !== 'Space' && event.code !== 'Enter') return;
    event.preventDefault();
    if (event.repeat || pointer !== undefined || keyboardHeld) return;
    keyboardHeld = true;
    pressedAt = performance.now();
    origin = .5;
    hold.dataset.held = '';
  });
  hold.addEventListener('keyup', (event) => {
    if (event.code === 'Space' || event.code === 'Enter') releaseHold();
  });
  hold.addEventListener('blur', () => { if (keyboardHeld) releaseHold(); });

  start.addEventListener('click', () => void openMicrophone());
  const onBlur = () => releaseHold();
  window.addEventListener('blur', onBlur);

  let frame: number | undefined;
  function runFrames() {
    if (frame !== undefined) return;
    previous = performance.now();
    frame = requestAnimationFrame(animate);
  }
  function stopFrames() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    wind = 0;
    meter.style.transform = 'scaleX(0)';
  }

  function animate(now: number) {
    const dt = Math.min(.04, Math.max(0, (now - previous) / 1000));
    previous = now;
    const held = pointer !== undefined || keyboardHeld;
    const virtualWind = held ? Math.min(.94, Math.max(0, (now - pressedAt - 190) / 900)) : 0;
    const audioWind = mic ? breathLevel(mic, now) : 0;
    const target = Math.max(virtualWind, audioWind);
    wind += (target - wind) * (1 - Math.exp(-dt / (wind < target ? .12 : .21)));
    meter.style.transform = `scaleX(${wind})`;
    scene.step(dt, wind, virtualWind > 0 ? origin : .5);
    frame = requestAnimationFrame(animate);
  }

  if (!document.hidden) runFrames();

  return {
    pause: closeMicrophone,
    dispose() {
      closeMicrophone();
      window.removeEventListener('blur', onBlur);
      scene.dispose();
    },
  };
}
