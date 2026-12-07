# SP-Local-DNS

Hệ thống **Split-DNS (DoH/DoT/UDP)** + **HTTP/2 TLS Proxy** tự host **cả LAN lẫn Public VPS (Wi-Fi + 4G/5G)** cho ứng dụng Spotify iOS mà **không cần Shadowrocket hay VPN trả phí**. Cài đặt 1 lần qua file cấu hình Apple `.mobileconfig`.

---

## Kiến trúc & Quy trình hoạt động

### Tại sao không chặn quảng cáo Spotify bằng DNS thuần được?
Spotify truyền cả API điều khiển, metadata, quảng cáo và trạng thái gói tài khoản (`accountAttributes`) qua cùng cụm domain `spclient.wg.spotify.com` và `*-spclient.spotify.com`. Chặn ở tầng DNS sẽ làm gãy luồng phát hoặc không loại bỏ được ads trong ứng dụng.

`SP-Local-DNS` tách bạch 4 tầng:

```mermaid
flowchart TD
    IOS["iPhone / iPad (Spotify App)"]
    OTHER["App & Web khác"]
    ISP["Wi-Fi / ISP DNS"]

    subgraph LOCAL["Local Server (Node.js)"]
        DNS["1. Selective Split-DNS\nUDP/TCP 53 · DoT 853 · DoH 443"]
        MITM["2. HTTP/2 TLS Proxy (:443)\nStrip alt-svc & cache headers"]
        REWRITE["3. Request URL Rewriter\nplatform=iphone -> ipad"]
        PATCH["4. Protobuf Patcher\nbootstrap & customize"]
        PORTAL["Setup Portal (:8089)\n.mobileconfig + Live Telemetry"]
    end

    UPDOH["Upstream DoH\n1.1.1.1 / 8.8.8.8"]
    SP["Spotify Origin\nspclient & login/AP/CDN"]

    OTHER -->|"Split-DNS Bypass"| ISP
    IOS -->|"SupplementalMatchDomains\n(spotify.com)"| DNS
    DNS -->|"spclient.wg & *-spclient\nA -> LAN IP · AAAA/HTTPS -> NOERROR(0)"| IOS
    DNS -->|"login5 / accounts / ap-* / CDN\nForward IP thật"| UPDOH
    IOS -->|"TCP HTTP/2 (QUIC killed)"| MITM
    MITM -->|"artistview / album-entity-view"| REWRITE
    MITM -->|"bootstrap / customize (no if-none-match)"| PATCH
    PATCH -->|"Resolve IP thật qua 1.1.1.1"| SP
    SP -->|"Protobuf Response"| PATCH
    PATCH -->|"Patch accountAttributes\nads=false, on-demand=true"| IOS
```

### Điểm kỹ thuật quan trọng
- **Selective Hijack (không làm hỏng đăng nhập & stream nhạc)**: Profile `.mobileconfig` khai báo `SupplementalMatchDomains = spotify.com` để bắt được các cụm khu vực (`gew1-spclient.spotify.com`, `guc3-spclient.spotify.com`...), nhưng `dns_server.js` **chỉ hijack `spclient.wg.spotify.com` và `*-spclient.spotify.com`**. Toàn bộ `login5.spotify.com`, `accounts.spotify.com`, `ap-*.spotify.com` và CDN audio được forward ra DNS thật (`1.1.1.1`/`8.8.8.8`).
- **Chứng chỉ hợp chuẩn Apple/RFC 6125**: Apple cấm partial wildcard `*-spclient.spotify.com` trong X.509 SAN. `gen_certs.py` xuất Leaf Cert hiệu lực 365 ngày với SAN `*.spotify.com`, `spclient.wg.spotify.com`, `*.wg.spotify.com` và `dns.splocal.test`.
- **Triệt HTTP/3 (QUIC) & cache `304`**: Trả rỗng `NOERROR(0)` cho bản ghi `AAAA`/`SVCB`/`HTTPS`, strip header `alt-svc` ở response và xóa `if-none-match` / `if-modified-since` trên `bootstrap` và `customize`.
- **Chạy cả LAN lẫn Public IP (Wi-Fi + 4G/5G) & chống Open-Resolver**: Tách `bindIp` (`0.0.0.0`) và `publicIp` (IP quảng bá cho DNS `A`, TLS SAN, `.mobileconfig`). Profile hỗ trợ cả chế độ **Wi-Fi + 4G/5G** (`allowCellular: true`) lẫn **Wi-Fi Only** (`sp-local-dns-doh-wifi-only.mobileconfig`). Client từ IP công khai chỉ được truy vấn domain trong `splitMatchDomains` (`*.spotify.com`) — toàn bộ domain khác trả `REFUSED (RCODE=5)` để tránh bị lạm dụng DNS amplification.
- **Giới hạn server-side**: Patch `accountAttributes` phía client mở chặn quảng cáo, bỏ giới hạn skip/shuffle, bật on-demand và lời bài hát/UI. Chất lượng `Very High` (320kbps) và tải nhạc offline DRM vẫn do server Spotify kiểm tra entitlement thật.

---

## Cấu trúc thư mục

```text
.
├── config.example.json      # Mẫu cấu hình (bindIp=0.0.0.0, publicIp, allowCellular, anti open-resolver)
├── gen_certs.py             # Sinh Root CA, TLS Leaf Cert & 4 file .mobileconfig (Wi-Fi+4G/5G & Wi-Fi Only)
├── dns_server.js            # Smart DNS (UDP/TCP 53, DoT 853, DoH upstream + cache + public REFUSED guard)
├── sp_patcher.js            # Engine chạy vendor spotify-json.js & spotify-proto.js
├── server.js                # HTTP/2 TLS MITM Proxy (:443), DoH (/dns-query), Portal (:8089)
├── portal.js                # Giao diện Control Console + tải profile + live telemetry
├── start.ps1                # Chạy nhanh Windows (LAN mặc định, hoặc -Public / -PublicIp cho Public)
├── install-vps.ps1          # Cài 1-shot trên Windows VPS (Public IP hoặc Tailscale + NSSM service)
├── install-vps.bat          # Wrapper tự nâng quyền Admin cho install-vps.ps1
├── test_e2e.js              # Kiểm thử tự động DNS/DoT/DoH/Protobuf/MITM/Portal
├── spotify.module           # Bản Shadowrocket module đã fix (dùng nếu muốn chạy Shadowrocket)
├── vendor/
│   ├── spotify-json.js      # Pinned app2smile/rules@e2c6f341...
│   └── spotify-proto.js     # Pinned app2smile/rules@e2c6f341...
├── web-extension/           # Chrome / Edge / Brave Extension (Manifest V3) cho open.spotify.com
│   ├── manifest.json
│   ├── rules.json           # DNR chặn /ads, /ad-logic, adeventtracker, doubleclick
│   ├── inject_main.js       # Main-world: lọc fetch/XHR/Dealer WS + auto-mute ad + hotkeys
│   ├── bridge.js            # Sync storage <-> main world & bộ đếm blockedCount
│   ├── cosmetic.css         # Ẩn banner quảng cáo & nút nâng cấp Upsell
│   ├── popup.html / popup.js
│   └── icons/
└── win-desktop/             # Native x64 Shield cho app Spotify Desktop Win32 (Windows)
    ├── native/sp_shield.cpp      # C++20 x64 DLL hook libcef!cef_urlrequest_create
    ├── native/sp_launcher.cpp    # C++20 x64 GUI launcher nạp sp_shield.dll vào Spotify.exe
    ├── build_dll.ps1             # Tự tìm MSVC x64 (vswhere) và biên dịch DLL + launcher
    ├── patch_xpui.py             # Patch Apps/xpui.spa (auto backup .bak, hỗ trợ --restore)
    ├── sp-win-config.ini         # Bật/tắt chặn ads, telemetry, auto-update, debug log
    └── install-win-desktop.ps1   # Cài 1-shot (+ -MigrateFromStore chuyển từ bản Store sang Win32)
```

---

## Cài cho App Spotify Desktop trên Windows (Win32)

> Core `Spotify.dll` trên Windows dùng OpenSSL/BoringSSL với Root CA nhúng riêng (không tin Windows Root CA), nên không dùng chung luồng MITM DNS như iOS. Module `win-desktop/` hoạt động hoàn toàn cục bộ bằng 2 lớp: `sp_launcher.exe` nạp `sp_shield.dll` x64 vào process chính `Spotify.exe` để hook `libcef.dll!cef_urlrequest_create` + patch `Apps\xpui.spa`.

1. Nếu đang cài bản **Microsoft Store (UWP)**, chuyển sang bản **Win32** (`%APPDATA%\Spotify`) và áp dụng patch trong 1 lệnh:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\win-desktop\install-win-desktop.ps1 -MigrateFromStore
   ```
2. Nếu đã cài sẵn bản **Win32** (`%APPDATA%\Spotify`):
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\win-desktop\install-win-desktop.ps1
   ```
3. Gỡ bỏ hoàn toàn và khôi phục `xpui.spa.bak`:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\win-desktop\install-win-desktop.ps1 -Uninstall
   ```

---

## Cài Extension cho trình duyệt (Chrome / Edge / Brave)

1. Mở `chrome://extensions` (hoặc `edge://extensions`) -> bật **Developer mode**.
2. Chọn **Load unpacked** -> trỏ tới thư mục `web-extension/`.
3. Mở `https://open.spotify.com` -> bấm icon **SP Local Web Shield** để bật/tắt từng lớp (chặn ads + Dealer WS, auto-mute/skip fallback, phát nền, ẩn upsell, phím tắt `Alt+L` / `Alt+M`).

---

## Chạy nhanh trên Windows (LAN & Public)

Yêu cầu: **Node.js >= 18** và **Python 3.10+** (`pip install cryptography`).

### 1. Chế độ LAN (chung Wi-Fi)
1. Mở PowerShell quyền **Administrator** tại thư mục dự án:
   ```powershell
   .\start.ps1 -AddFirewall
   ```
2. Trên iPhone (chung Wi-Fi), mở Safari truy cập `http://<LAN_IP>:8089`.
3. Tải **Profile Split-DoH + Root CA** -> `Settings > General > VPN & Device Management` cài profile.
4. Vào `Settings > General > About > Certificate Trust Settings` -> bật **SP-Local-DNS Root CA**.
5. Thoát hẳn app Spotify rồi mở lại (nếu vẫn hiện Free, đăng xuất và đăng nhập lại để ép nhận `bootstrap` mới).

### 2. Chế độ Public IP / VPS (chạy cả Wi-Fi + 4G/5G không cần Tailscale)
- **Chạy trực tiếp trên Windows / VPS:**
  ```powershell
  # Tự động phát hiện Public IPv4 (hoặc truyền tay -PublicIp <IP>)
  .\start.ps1 -Public -AddFirewall
  ```
- **Cài 1-shot thành Windows Service (NSSM) trên VPS:**
  - Chạy `install-vps.bat` -> chọn `[1] Public IP` (hoặc `[2] Tailscale VPN`).
  - Hoặc chạy PowerShell Admin trực tiếp:
    ```powershell
    .\install-vps.ps1 -Public
    # Hoặc chỉ định IP cụ thể:
    .\install-vps.ps1 -PublicIp 203.0.113.10
    ```
- **Mở cổng trên Cloud Security Group / Router NAT:** `TCP 443` (DoH + MITM), `TCP 853` (DoT), `TCP 8089` (Portal), và tùy chọn `UDP/TCP 53`.
- Trên iPhone (Wi-Fi hay 4G/5G đều được): mở Safari truy cập `http://<PUBLIC_IP>:8089` -> tải **Profile Split-DoH + Root CA (Wi-Fi + 4G/5G)** -> cài profile -> bật trust **SP-Local-DNS Root CA**.

## Chạy test tự động

```powershell
python gen_certs.py
$env:BIND_IP="0.0.0.0"; $env:PUBLIC_IP="127.0.0.1"; $env:DNS_PORT="15353"; $env:DOT_PORT="18530"; $env:HTTPS_PORT="18443"; $env:PORTAL_PORT="18089"
node test_e2e.js
```

---

## Ủng hộ dự án (Donate)

Nếu dự án hữu ích với bạn, bạn có thể mời tác giả một ly cà phê qua VietQR / MB Bank:

<p align="center">
  <img src="assets/donate-qr.jpg" alt="VietQR Donate - MB Bank - PHAM VU TUAN ANH" width="280" />
</p>

| Thông tin | Chi tiết |
|---|---|
| **Ngân hàng** | MB Bank (Ngân hàng Quân đội) |
| **Số tài khoản** | `081220061983` |
| **Chủ tài khoản** | `PHAM VU TUAN ANH` |

---

## Giấy phép
Phát hành theo giấy phép **MIT License** — xem chi tiết tại [LICENSE](LICENSE).
