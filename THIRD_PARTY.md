# RAIN의 인물 분할 모델

RAIN의 카메라 모드는 Google MediaPipe Tasks Vision 0.10.21의 JavaScript와 WASM을 jsDelivr에서, Google의 MediaPipe Selfie Segmentation FP16 일반 모델을 Google Cloud Storage에서 다운로드합니다. 이 요청들은 정적 런타임과 모델 파일을 가져옵니다. 카메라 프레임은 브라우저 안에서 CPU/WASM으로 처리되며 업로드·저장되지 않습니다. 모델이나 런타임을 가져올 수 없으면 손가락 받침 체험을 사용할 수 있습니다.

- [MediaPipe 소스와 Apache 2.0 라이선스](https://github.com/google-ai-edge/mediapipe/blob/master/LICENSE)
- [MediaPipe Selfie Segmentation 모델 카드와 Apache 2.0 라이선스](https://storage.googleapis.com/mediapipe-assets/Model%20Card%20MediaPipe%20Selfie%20Segmentation.pdf)
- [모델 파일](https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite)

FIRE는 브라우저가 제공하는 SpeechRecognition을 사용합니다. 브라우저에 따라 인식용 음성이 브라우저의 서비스로 전달될 수 있습니다. 직접 입력 모드는 마이크를 사용하지 않습니다.
