const version = '0.10.21';
const packageUrl = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${version}`;
const modelUrl = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite';

interface SegmentResult {
  confidenceMasks?: {
    width: number;
    height: number;
    getAsFloat32Array(): Float32Array;
  }[];
}

export interface Segmenter {
  getLabels(): string[];
  segmentForVideo(source: HTMLCanvasElement, timestamp: number, callback: (result: SegmentResult) => void): void;
  close(): void;
}

interface VisionModule {
  FilesetResolver: { forVisionTasks(path: string): Promise<unknown> };
  ImageSegmenter: {
    createFromOptions(files: unknown, options: {
      baseOptions: { modelAssetBuffer: Uint8Array; delegate: 'CPU' };
      runningMode: 'VIDEO';
      outputCategoryMask: boolean;
      outputConfidenceMasks: boolean;
    }): Promise<Segmenter>;
  };
}

export async function createSegmenter(signal: AbortSignal, stage: (label: string) => void): Promise<Segmenter> {
  // Only public code and weights are downloaded. The camera frame stays in browser memory.
  stage('MediaPipe JavaScript 다운로드');
  const moduleUrl = `${packageUrl}/vision_bundle.mjs`;
  const { FilesetResolver, ImageSegmenter } = await import(/* @vite-ignore */ moduleUrl) as VisionModule;
  signal.throwIfAborted();

  stage('WASM 런타임 경로 확인');
  const files = await FilesetResolver.forVisionTasks(`${packageUrl}/wasm`);
  signal.throwIfAborted();

  stage('Selfie Segmentation 모델 다운로드');
  const response = await fetch(modelUrl, {signal, credentials: 'omit'});
  if (!response.ok) throw new Error(`모델 다운로드 HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length < 8 || String.fromCharCode(...bytes.subarray(4, 8)) !== 'TFL3') {
    throw new Error('다운로드한 파일에 TFLite 식별자가 없습니다.');
  }
  signal.throwIfAborted();
  stage(`WASM 다운로드·초기화 · 모델 ${Math.round(bytes.length / 1024)} KiB 수신`);
  const segmenter = await ImageSegmenter.createFromOptions(files, {
    baseOptions: { modelAssetBuffer: bytes, delegate: 'CPU' },
    runningMode: 'VIDEO',
    outputCategoryMask: false,
    outputConfidenceMasks: true,
  });
  if (signal.aborted) {
    segmenter.close();
    signal.throwIfAborted();
  }
  return segmenter;
}
