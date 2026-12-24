# Báo cáo kiểm thử độc lập và hoàn thiện demo 2 camera IP

Căn cứ: Đặc tả v3.0, Hồ sơ giao việc 00–04, Sổ đăng ký 182 chức năng. Ngày: 18/12/2026.

## 1. Kết luận ngắn

- Trước khi sửa: bộ test độc lập 105 test, **100 không đạt** (`docs/qa-truoc-khi-sua.json`).
- Sau khi sửa và bổ sung: **145 test đạt, 2 bỏ qua có chủ đích** (giao diện giữ nguyên hiện trạng), 0 lỗi; `tsc` sạch; `npm run build` thành công; `npm install` không còn xung đột.
- Đã bổ sung đường ống **camera IP thật** (RTSP) và kiểm thử đầu–cuối với máy chủ RTSP có xác thực giả lập hai camera Tapo.
- **Chưa kiểm tra với camera Tapo C210 thật** và **chưa kiểm tra giao diện trên trình duyệt/thiết bị thật** (chỉ test render jsdom).

## 2. Đã kiểm tra những gì

| Nhóm | Số test | Kết quả |
|---|---|---|
| Độc lập theo Đặc tả (Sổ đăng ký, bảo mật, Risk Engine, SHADOW, cảnh báo, bộ định thời, bằng chứng, camera, trực ca, fail-visible, gán nhãn, diễn tập, báo cáo, ma trận quyền, SSE) | 106 | 104 đạt, 2 bỏ qua |
| Bộ test cũ của dự án (đã cập nhật theo Đặc tả) | 19 | 19 đạt |
| Render giao diện đã chỉnh (jsdom) | 4 | 4 đạt |
| Edge: chất lượng hình, hành vi hình học, âm thanh, YOLOX, Ingest, vùng che, cắt clip, mất nguồn | 17 | 17 đạt |
| Edge đầu–cuối 2 camera: ONLINE, MJPEG, diễn tập, clip thật + SHA-256, hình mờ, đổi vùng che hai người, OFFLINE, lưu bền vững | 1 | đạt |
| Thủ công: `server.ts` thật + mediamtx (RTSP/TCP có xác thực) + `npm run demo:check` | — | đạt |

## 3. Lỗi đã phát hiện và sửa (mã D-01…D-42)

Nghiêm trọng: tín hiệu mặc định không phải SHADOW; API tiêm sự kiện mở cho mọi vai trò; SSE không xác thực; chỉ số "GO" bịa; không có bộ định thời (không leo thang, không hết hạn tạm hoãn/bảo trì);
giao diện không bật báo động Mức 1 theo thời gian thực; Sổ đăng ký trong repo có 181/182 chức năng LIVE và R1/R5 ghi được; dữ liệu tự chứng nhận "HOÀN THÀNH/ĐẠT"; dữ liệu mẫu lẫn trong dịch vụ thật.
Cao/trung bình: Risk Engine S0–S4, R-01…R-14; máy trạng thái cảnh báo; duyệt hai người theo vai trò; liên kết tải có chữ ký; vùng che/khu vực/camera; fail-visible; nhận ca, bàn giao; mật khẩu, khóa tài khoản,
bootstrap; gán nhãn, Replay, chỉ số; diễn tập, báo cáo; Phụ lục A; ma trận quyền; JSON lỗi; Idempotency-Key; tiêu đề bảo mật. Chi tiết nằm trong lịch sử commit và các test `[D-xx]`.

## 4. Bổ sung để chạy demo thực với 2 camera IP

| Hạng mục | Nội dung | Mã Đặc tả |
|---|---|---|
| Ingest | Một kết nối RTSP/TCP mỗi camera, tự kết nối lại, OFFLINE sau 30 giây, đo FPS thật | C02, CAM-05, CAM-08 |
| Quyền riêng tư | Vùng che áp ngay sau giải mã cho mọi đầu ra; cắt audio khu vực chưa duyệt; đổi vùng che (hai người) khởi động lại Ingest | ZONE-05, 8.1 |
| Bộ đệm vòng | Video đã che 90 giây trên đĩa tạm; audio chỉ 30 giây trong RAM | C04 |
| Xem trực tiếp | MJPEG qua đúng trường `preview_image` (không cần sửa giao diện), giới hạn kết nối, nhật ký, R1 theo cửa sổ | CAM-06, EVD-04 |
| Chất lượng hình | Độ sáng, độ nét, đứng hình, bị che; camera DEGRADED, cảnh báo kỹ thuật | QLT-01…04 |
| Phát hiện | YOLOX-nano (Apache-2.0) phát hiện người; suy luận hình học VID-02/03/05/06/07/08; âm thanh AUD-01/03/04/05 theo cường độ và phổ | C06, C08 |
| Bằng chứng thật | Ảnh chụp ngay, clip 10 s trước + 20 s sau, SHA-256 vào chuỗi nhật ký, hình mờ động khi xem/tải | C13, EVD-01…05 |
| Watchdog | Nhịp tim thành phần, mất nhịp > 60 giây → cảnh báo kỹ thuật | C19, SYS-02 |
| Bền vững | Lưu trạng thái `data/state.json` (ghi nguyên tử); khởi động lại không mất dữ liệu | (tạm thay C16) |
| Công cụ | `npm run demo:check`, `config/cameras.example.json`, `README_DEMO.md`, chế độ demo trong bộ nhớ | — |

## 5. Giao diện

Theo yêu cầu, phần giao diện chưa kiểm chứng được thì **giữ nguyên hiện trạng**:
- Giữ nguyên: `index.html` (vẫn tải Google Fonts), đăng ký Web Push (vẫn gửi endpoint `webpush://` giả lập; máy chủ chấp nhận có điều kiện ngoài PILOT và gắn nhãn mô phỏng), điều hướng (SCR-35 vẫn chưa có trên menu).
- Đã sửa và có test kiểm chứng: báo động Mức 1 theo thời gian thực (`App.tsx` + `utils.ts`, có test SSE đầu–cuối); màn hình gán nhãn, chỉ số chất lượng "chưa đủ dữ liệu", UPS chưa kết nối, trạng thái đầu ra các đội (test render jsdom).
- Camera thật hiển thị qua thẻ `<img src={preview_image}>` sẵn có: không phải đổi giao diện.

## 6. Chưa làm được / còn mở

1. **VID-04** (đấm, đá), **AUD-02** (khóc, kêu cứu), từ khóa **AUD-06/07**: cần mô hình riêng. Các tín hiệu VID-02/03/05/06/07/08 hiện là *suy luận hình học*, độ tin cậy ≤ 0,7; chưa đo được Recall/Precision thật.
2. Gửi Web Push/SMS/Zalo thật, còi phần cứng, Heartbeat ngoài trường, giám sát UPS/NTP, sao lưu tự động, PostgreSQL, mã hóa ổ bằng chứng (hiện dựa vào mã hóa ổ của hệ điều hành).
3. 13 chỉ tiêu Go/No-Go: cần ≥ 300 camera-giờ dữ liệu nền thật, kịch bản diễn tập ≥ 60 lần, công cụ đo WP-DEV-15.
4. Phạm vi "G" theo khu vực/camera/ca trực của ma trận quyền; cookie `SameSite=None` mặc định; CSRF chấp nhận yêu cầu không có `Origin`; cảnh báo kỹ thuật chưa tự leo thang; phân trang mới có ở 4 danh sách; tệp OpenAPI chưa cập nhật (cần yêu cầu thay đổi cho QLDA).
5. Giao diện chưa kiểm thử trên thiết bị thật (WCAG, thao tác một tay, âm báo, Web Push iOS/Android).
6. Mật khẩu camera xuất hiện trong tham số tiến trình `ffmpeg` trên máy chủ (hạn chế của RTSP).
7. Cần QLDA/nhà trường quyết định: quy tắc "ngã chưa đứng dậy" (đang đặt Mức 3), người duyệt hai người của 5.5 so với ma trận 9.2, công tắc tắt khẩn cấp từ khóa, mã CF/OC/DP không có trong Phụ lục A.
