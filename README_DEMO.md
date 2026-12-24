# Hướng dẫn chạy demo thực với 2 camera IP

Tài liệu này giúp chạy hệ thống với **2 camera IP thật** (ví dụ TP-Link Tapo C210) trên một máy tính của trường:
camera → Ingest (ffmpeg) → che riêng tư → xem trực tiếp → phát hiện → Risk Engine → cảnh báo → clip bằng chứng có SHA-256 → xác minh.

> **Phạm vi trung thực.** Đây là bản **demo/giai đoạn 0 (SHADOW)**, chưa phải sản phẩm vận hành.
> Xem mục 9 để biết chính xác phần nào là thật, phần nào còn là suy luận hoặc chưa có.

## 1. Chuẩn bị máy tính (Windows, macOS hoặc Linux)

| Cần có | Ghi chú |
|---|---|
| Node.js 20 trở lên | https://nodejs.org |
| ffmpeg (có `ffprobe`) trong `PATH` | Windows: `winget install Gyan.FFmpeg`; macOS: `brew install ffmpeg`; Ubuntu: `sudo apt install ffmpeg` |
| Mạng LAN chung với 2 camera | Máy chủ và camera cùng dải mạng |
| (khuyến nghị) CPU từ 4 nhân | 2 camera luồng SD + phát hiện người ~4 khung/giây |

```bash
git clone https://github.com/thichhochoi35/shool_safe.git
cd shool_safe
npm install
npm run models:download      # tải YOLOX-nano (Apache-2.0); đã kèm sẵn trong models/ nên thường chạy nhanh
```

## 2. Cấu hình camera Tapo C210

1. Ứng dụng Tapo → chọn camera → **Cài đặt → Cài đặt nâng cao → Tài khoản camera**: tạo tài khoản + mật khẩu riêng cho camera (không phải tài khoản Tapo cloud).
2. Gán IP tĩnh/giữ chỗ IP (DHCP reservation) cho từng camera.
3. Tắt **Chế độ riêng tư** (Privacy Mode) của camera, bật micro nếu cần thu âm.
4. Địa chỉ luồng: `rtsp://<IP>:554/stream1` (độ phân giải cao) hoặc `rtsp://<IP>:554/stream2` (SD, nhẹ CPU).
   **Demo nên dùng `stream2`.** (Kiểm tra theo firmware của bạn.)
5. Camera C210 chỉ hỗ trợ Wi-Fi 2.4 GHz: nếu mất gói nhiều, chuyển sang camera có dây PoE (Đặc tả 2.4).
6. Theo Đặc tả 2.4/3.7: đổi mật khẩu mặc định, tắt cloud của hãng, cập nhật firmware, đặt camera vào VLAN riêng chặn ra Internet.

Tạo hai tệp (không đưa lên git, đã nằm trong `.gitignore`):

```bash
cp config/cameras.example.json config/cameras.json      # sửa IP, tên, khu vực
cp secrets/cameras.example.json secrets/cameras.json    # điền tài khoản/mật khẩu camera
cp .env.demo.example .env                               # sửa ADMIN_BOOT_PASSWORD
```

- `rtsp_url` **không** chứa tài khoản/mật khẩu. Mật khẩu chỉ nằm trong `secrets/cameras.json` hoặc biến môi trường
  `CAMERA_CAM_01_USER`, `CAMERA_CAM_01_PASS`. Mật khẩu không hiển thị trên giao diện, không ghi log, không lưu trong cơ sở dữ liệu.
- `audio_approved` của khu vực chỉ nên là `true` ở sân, hành lang, cầu thang **sau khi nhà trường phê duyệt** (Đặc tả 8.3, 8.4).
  Khu vực chưa duyệt: Ingest **cắt track âm thanh ngay từ đầu**.
- Không lắp camera ở nhà vệ sinh, phòng thay đồ hay khu vực riêng tư.

## 3. Kiểm tra trước khi chạy

```bash
npm run demo:check
```

Công cụ kiểm tra: ffmpeg, Node, mô hình, biến môi trường, rồi **kết nối từng camera**, đọc độ phân giải/codec/âm thanh và
thử đọc 4 giây để đánh giá độ ổn định. Sửa hết `[LỖI]` trước khi sang bước sau.

## 4. Chạy

```bash
npm run build
npm run demo
```

Mở `http://localhost:3000` (hoặc `http://<IP-máy>:3000` từ điện thoại trong cùng mạng).
Đăng nhập: `kythuat@truonghoc.vn` / giá trị `ADMIN_BOOT_PASSWORD`.

- Tạo thêm tài khoản (mỗi người một tài khoản) ở màn hình **Người dùng** (SCR-32): người trực (R4), quản trị dữ liệu (R2), người quản lý (R5), người đánh giá (R3).
- Chế độ `DEMO_ENABLE_ALL_FEATURES=true` bật tạm mọi chức năng **trong bộ nhớ** ở môi trường STAGING để trình diễn.
  `feature-status.json` trên đĩa **không bị sửa**; màn hình Sổ đăng ký ghi rõ "DEMO tạm thời — chưa nghiệm thu".
- Trạng thái lưu trong thư mục `data/` (người dùng, cảnh báo, vụ việc, nhật ký, bằng chứng). Khởi động lại không mất dữ liệu.
- Chẩn đoán Edge: `GET /api/v1/system/edge` (trạng thái từng camera, FPS, audio, mô hình, số khung bị bỏ).

## 5. Kịch bản demo gợi ý (≈ 20 phút)

1. **Giám sát**: Dashboard hiển thị camera ONLINE, khu vực "Đang giám sát", trạng thái AI. Rút nguồn một camera → trong ~30 giây khu vực chuyển
   "Mất khả năng giám sát", có cảnh báo kỹ thuật; cắm lại → tự kết nối lại.
2. **Xem trực tiếp** (SCR-14): luồng thật đã che riêng tư, mỗi camera chỉ một kết nối RTSP dù nhiều người xem. R1 chỉ xem khi R2 cấp cửa sổ có thời hạn.
3. **Vùng che riêng tư** (SCR-15): R1 đề xuất, R2 duyệt (hai người) → Ingest khởi động lại và vùng che có hiệu lực **trên mọi luồng** (xem, AI, clip).
4. **Diễn tập Mức 1** (SCR-30): tạo diễn tập trên camera thật → báo động toàn màn hình, tiếp nhận một chạm, mở xác minh.
   Sau ~25 giây có **clip thật** (10 giây trước + 20 giây sau, đã che, mã băm SHA-256 ghi vào chuỗi nhật ký). Không tiếp nhận để xem **tự leo thang** 60/120/180 giây.
5. **Phát hiện thật (SHADOW)**: người lớn tình nguyện (có biên bản đồng ý, ngoài giờ học, **không dùng học sinh**) diễn ngã, đứng sát nhau, tụ tập.
   Sự kiện SHADOW vào hàng đợi gán nhãn (SCR-19); người đánh giá gán Đúng/Sai/Không rõ + mã lý do.
6. **Bật cảnh báo thật** (SCR-23): đổi chế độ tín hiệu SHADOW → ALERT_LOW → ALERT_FULL, cần hai người duyệt; ở STAGING không bắt buộc chờ 4 tuần.
7. **Tải clip** (SCR-34): yêu cầu → hai người duyệt → liên kết ký, dùng một lần, hết hạn 15 phút, clip có hình mờ tên người tải.

## 6. Bảo mật khi demo

- Dùng HTTPS nếu mở ra ngoài LAN (Web Push, PWA yêu cầu HTTPS; có thể dùng Caddy hoặc tunnel có xác thực). `COOKIE_SECURE=false` chỉ dành cho HTTP trong LAN.
- Đặt `QLDA_API_TOKEN` nếu cần ghi Sổ đăng ký bằng công cụ QLDA (header `X-QLDA-Token`). Vai trò R1..R7 không có quyền ghi Sổ đăng ký.
- Không chia sẻ `secrets/cameras.json`; mật khẩu camera xuất hiện trong tham số tiến trình `ffmpeg` trên máy chủ (hạn chế của RTSP), vì vậy chỉ cho người quản trị đăng nhập máy chủ.
- Thư mục `data/ring` (bộ đệm video 90 giây) nên đặt trên ổ **mã hóa** (BitLocker/LUKS/FileVault) theo Đặc tả 3.7.

## 7. Xử lý sự cố

| Hiện tượng | Cách xử lý |
|---|---|
| Camera luôn RECONNECTING/OFFLINE | `npm run demo:check`; kiểm tra IP, tài khoản camera, cổng 554, Chế độ riêng tư, giới hạn số kết nối của camera |
| CPU cao | Dùng `stream2`, giảm `EDGE_DETECT_FPS` (mặc định 4); mục "số khung bị bỏ" trong `/system/edge` cho biết hệ thống đang hạ cấp |
| Không có hình mờ trên clip (lỗi 503 `WATERMARK_UNAVAILABLE`) | Đặt `WATERMARK_FONT` tới một tệp `.ttf` |
| Không đăng nhập được từ điện thoại | Đặt `COOKIE_SECURE=false` và `COOKIE_SAMESITE=lax` (chỉ trong LAN) hoặc dùng HTTPS |
| AI báo không chạy | `npm run models:download`; xem cảnh báo kỹ thuật `AI-MODEL-MISSING` |
| Muốn đặt lại dữ liệu demo | Dừng server, xóa thư mục `data/` |

## 8. Kiểm thử

```bash
npm test                     # toàn bộ test (cần ffmpeg cho nhóm Edge)
```

Nhóm `tests/edge*.test.ts` chạy **luồng giả lập đi qua đúng mã Ingest** (vùng che, bộ đệm vòng, clip, mất kết nối) và
đầu–cuối API. Đã kiểm tra thêm bằng máy chủ RTSP có xác thực (mediamtx) giả lập hai camera Tapo.
**Chưa kiểm tra với camera Tapo C210 thật**: hãy chạy `npm run demo:check` và đối chiếu.

## 9. Phần nào thật, phần nào chưa (đọc kỹ trước khi demo cho người khác)

**Thật, đã kiểm thử:** kết nối RTSP/TCP có xác thực và tự kết nối lại; chuyển OFFLINE sau 30 giây; vùng che áp ngay sau giải mã
(kiểm tra bằng điểm ảnh); cắt audio ở khu vực chưa duyệt; bộ đệm vòng chỉ chứa video đã che, âm thanh chỉ trong RAM 30 giây;
xem trực tiếp MJPEG có giới hạn kết nối; ảnh chụp và clip bằng chứng thật + SHA-256 trong chuỗi nhật ký; hình mờ động trong clip;
đo chất lượng hình (sáng, nét, đứng hình, bị che); phát hiện người bằng YOLOX; Watchdog theo nhịp tim; lưu trạng thái ra đĩa;
leo thang, tạm hoãn, bảo trì, xóa theo chính sách lưu bằng bộ định thời; duyệt hai người; tải clip bằng liên kết ký.

**Là suy luận hình học, độ tin cậy bị giới hạn ≤ 0,7, chỉ SHADOW mặc định:** VID-02 (tiếp xúc), VID-03 (xô đẩy), VID-05/06/07 (ngã, nằm bất động),
VID-08 (vây quanh) — suy ra từ hộp bao người, **chưa phải mô hình nhận dạng hành động**. Âm thanh AUD-01/03/04/05 — suy ra từ cường độ và phổ,
chưa phân biệt được cười/reo hò/chuông trường. Số liệu Recall/Precision thật cần dữ liệu gán nhãn theo Đặc tả 2.5–2.6.

**Chưa có:** VID-04 (đấm, đá), AUD-02 (khóc/kêu cứu), từ khóa AUD-06/07 (cần mô hình riêng); gửi Web Push/SMS/Zalo thật; còi phần cứng
(hiện còi trong trình duyệt); Heartbeat ngoài trường; giám sát UPS/NTP; sao lưu tự động; PostgreSQL (hiện lưu JSON `data/state.json`);
chỉ tiêu Go/No-Go (cần ≥ 300 camera-giờ dữ liệu nền thật và kịch bản diễn tập). Hệ thống **không thay thế bảo vệ, giáo viên trực** và
quy trình ứng phó của nhà trường (Đặc tả 1.4).
