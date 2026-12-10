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
      baseOptions: { modelAssetPath: string; delegate: 'CPU' };
      runningMode: 'VIDEO';
      outputCategoryMask: boolean;
      outputConfidenceMasks: boolean;
    }): Promise<Segmenter>;
  };
}

export async function createSegmenter(): Promise<Segmenter> {
  // These requests download public model/runtime files. Camera frames only enter local WASM.
  const moduleUrl = `${packageUrl}/vision_bundle.mjs`;
  const { FilesetResolver, ImageSegmenter } = await import(/* @vite-ignore */ moduleUrl) as VisionModule;
  const files = await FilesetResolver.forVisionTasks(`${packageUrl}/wasm`);
  return ImageSegmenter.createFromOptions(files, {
    baseOptions: { modelAssetPath: modelUrl, delegate: 'CPU' },
    runningMode: 'VIDEO',
    outputCategoryMask: false,
    outputConfidenceMasks: true,
  });
}
