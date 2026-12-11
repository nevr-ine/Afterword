<div align="right">

[English](README.md) | **Tiếng Việt**

</div>

# Afterword

> *"Some words are meant for another time."*
> *"Một mảnh ký ức của hôm nay, gửi đợi ngày mai."*

**Afterword** là một hộp thời gian số (digital time capsule) riêng tư, miễn phí và tự vận hành để viết thư mã hóa gửi cho chính mình trong tương lai — chạy hoàn toàn trên tài khoản Google cá nhân của bạn (**Google Apps Script**, **Google Sheets**, **Google Drive**, **MailApp** và **Web Crypto API**), không cần máy chủ ngoài, không theo dõi, kèm công cụ giải mã offline.

---

## Hai chế độ niêm phong

Bạn có thể chọn mức độ riêng tư phù hợp cho từng lá thư:

| Tính năng | Dùng mật khẩu (`PASSPHRASE`) | Niêm phong đến ngày hẹn (`UNTIL_DUE`) |
| :--- | :--- | :--- |
| **Mã hóa** | `AES-256-GCM` + `PBKDF2-HMAC-SHA256` (600.000 vòng) ngay trên trình duyệt | `AES-256-GCM` trên trình duyệt với khóa 256-bit riêng từng thư + ràng buộc AAD v2 |
| **Lưu khóa / mật khẩu** | Không bao giờ lưu hay gửi lên máy chủ (chỉ bạn giữ) | Khóa lưu tách biệt trong Apps Script `ScriptProperties` |
| **Khi đến hạn gửi** | Gửi tệp `.json` đã mã hóa đính kèm qua email | Giải mã trong bộ nhớ sau giờ hẹn UTC và gửi nội dung đọc ngay trong thân email |
| **Cách đọc thư** | Mở offline bằng `offline/decrypt.html` (không cần mạng) | Đọc trực tiếp trong Gmail, hoặc bấm **Đọc lại** trong Vault (chỉ chủ sở hữu, khi đã gửi đủ) |
| **Sao lưu & di chuyển** | Bản sao lưu `.json` thông thường + mật khẩu của bạn | Bản sao lưu `.json` + **Gói khôi phục khóa** `.json` + mật khẩu khôi phục |

---

## Điểm nổi bật

- **Không tốn phí duy trì, không cần server riêng:** Vận hành trong tài khoản `@gmail.com` hoặc Google Workspace cá nhân, tiếp tục gửi thư đúng hẹn ngay cả khi máy tính và điện thoại của bạn tắt hoàn toàn.
- **Trình soạn thảo tối giản:** Giao diện giấy tối màu tập trung vào việc viết (tiêu đề, nội dung, tâm trạng, thẻ gắn kèm, đếm ký tự/byte, hỗ trợ Anh/Việt) và tuyệt đối không lưu bản nháp rõ xuống `localStorage`, `sessionStorage` hay `IndexedDB`.
- **Hẹn giờ linh hoạt & an toàn múi giờ:** Chọn mốc sẵn (`1 tháng`, `3 tháng`, `6 tháng`, `1 năm`, `3 năm`, `5 năm`, `10 năm`, `20 năm`) hoặc ngày giờ tùy chọn theo múi giờ IANA (mặc định `Asia/Ho_Chi_Minh`, lưu chuẩn UTC), có kiểm tra giờ lặp/giờ khuyết khi đổi giờ mùa hè (DST).
- **Cơ chế gửi tự động mỗi 15 phút bền bỉ:** Khóa đồng thời `LockService`, cố định người nhận theo từng thư, tự chia nhiều phần theo UTF-16 cho thư `UNTIL_DUE` dài, bảo vệ trạng thái chưa xác định (`DELIVERY_UNCERTAIN`), chống thao tác từ tab cũ (`STALE_LETTER_STATE`), thử lại lùi dần theo hàm mũ và hoãn khi hết quota.
- **Sao lưu & khôi phục an toàn:** Xuất bản mã, metadata và nhật ký `DeliveryLogs` đã khử trùng; kiểm tra thẻ xác thực GCM không cần giải mã; cứu từng thư còn nguyên khi thiếu tệp; hòa giải xung đột trạng thái để không gửi lại thư đã gửi hoặc đã hủy.
- **Công cụ Offline độc lập:** `offline/encrypt.html` và `offline/decrypt.html` chạy hoàn toàn không cần internet hay thư viện ngoài.

---

## Cấu trúc dự án

```text
Afterwords/
├── src/
│   ├── Code.gs            # Web App doGet(), trigger entrypoint & API công khai
│   ├── Config.gs          # Hằng số, schema bảng dữ liệu & Script Properties
│   ├── Auth.gs            # Xác thực chỉ chủ sở hữu & khóa người nhận theo từng thư
│   ├── Validation.gs      # Kiểm tra phong bì, AAD v2, DST & chống chèn công thức
│   ├── ServerCrypto.gs    # Giải mã AES-256-GCM & kiểm tra tag thuần V8 (UNTIL_DUE)
│   ├── Storage.gs         # Lưu trữ tệp mã hóa riêng tư trên Google Drive
│   ├── Database.gs        # Lưu trữ metadata & nhật ký gửi trên Google Sheets
│   ├── Mailer.gs          # Gửi email qua MailApp & mẫu email HTML
│   ├── Scheduler.gs       # Trigger 15 phút, khóa đồng thời, retry & chống gửi trùng
│   ├── Backup.gs          # Xuất/nhập sao lưu, gói khóa & hòa giải xung đột
│   ├── Health.gs          # Chẩn đoán tách biệt sức khỏe trigger và hàng đợi gửi
│   ├── Index.html         # Khung HTML của Web App
│   ├── Styles.html        # Giao diện CSS tối giản (dark mode)
│   ├── Locales.html       # Bản dịch Tiếng Anh & Tiếng Việt
│   ├── Crypto.html        # Triển khai Web Crypto API (AES-256-GCM / PBKDF2)
│   ├── Components.html    # Helper DOM an toàn, tính múi giờ & đếm ngược
│   ├── App.html           # Trạng thái & giao diện (Trang chủ, Viết thư, Kho, Cài đặt)
│   └── appsscript.json    # Manifest GAS (MYSELF, USER_DEPLOYING, V8, OAuth scopes)
├── offline/
│   ├── encrypt.html       # Trình niêm phong thư offline độc lập
│   └── decrypt.html       # Trình giải mã thư offline độc lập
├── tests/
│   ├── gas-mocks.js       # Bộ giả lập Google Apps Script trong bộ nhớ
│   ├── crypto.test.js     # Test Web Crypto & tương thích chéo giữa các công cụ
│   ├── backend.test.js    # Test scheduler, bảo mật, sao lưu & múi giờ
│   ├── ui.test.js         # Test trên giao diện thật & luồng E2E tiếng Việt
│   ├── static-security.test.js # Kiểm tra tĩnh (không CDN, không storage, không Math.random)
│   └── run-all.js         # Trình chạy toàn bộ bộ test (120 tests)
├── docs/
│   ├── ARCHITECTURE.md
│   ├── DEPLOYMENT.md
│   ├── SECURITY.md
│   └── BACKUP_AND_RECOVERY.md
├── README.md
├── README.vi.md
├── CONTRIBUTING.md
├── SECURITY.md
├── AGENTS.md
├── LICENSE
└── .gitignore
```

---

## Bắt đầu nhanh

1. **Triển khai trong 12 bước trên trình duyệt** (không cần cài CLI hay Node.js) theo hướng dẫn tại [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
2. **Chạy bộ kiểm thử tự động** (cần Node.js 18+; đã kiểm chứng trên Node 18, 20 và 22):

```bash
node tests/run-all.js
```

3. **Tìm hiểu ranh giới bảo mật & khôi phục:** Đọc [docs/SECURITY.md](docs/SECURITY.md) và [docs/BACKUP_AND_RECOVERY.md](docs/BACKUP_AND_RECOVERY.md). Afterword được thiết kế cho quy mô sử dụng cá nhân (vài chục đến vài trăm lá thư trong nhiều năm).

---

## Tài liệu & Cộng đồng

- [Kiến trúc hệ thống](docs/ARCHITECTURE.md)
- [Hướng dẫn triển khai](docs/DEPLOYMENT.md)
- [Mô hình bảo mật & Threat Model](docs/SECURITY.md)
- [Sao lưu & Khôi phục](docs/BACKUP_AND_RECOVERY.md)
- [Hướng dẫn đóng góp](CONTRIBUTING.md) · [Chính sách bảo mật](SECURITY.md) · [Giấy phép MIT](LICENSE)
