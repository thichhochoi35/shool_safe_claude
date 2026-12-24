# Mô hình phát hiện người (tầng 1)

- `yolox_nano.onnx`: YOLOX-nano của Megvii (giấy phép **Apache-2.0**), nguồn:
  https://github.com/Megvii-BaseDetection/YOLOX/releases/tag/0.1.1rc0
- Chạy cục bộ bằng `onnxruntime-node`; không gửi dữ liệu ra ngoài trường.
- Chỉ dùng lớp `person` (COCO lớp 0). Không nhận diện khuôn mặt, danh tính hay cảm xúc.
- Tải lại: `npm run models:download`.
