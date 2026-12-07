# SP-Local-DNS — Spotify Ad-Block Suite (iOS · Windows Desktop · Web)

Bộ công cụ mã nguồn mở tự host / chạy cục bộ giúp loại bỏ quảng cáo & mở khóa trải nghiệm Spotify trên **3 nền tảng độc lập** — **không cần Shadowrocket hay VPN trả phí**.

---

## Chọn phiên bản phù hợp với thiết bị của bạn

| Thiết bị / Nền tảng | Dùng thư mục nào | Cần chạy server? | Cài đặt nhanh |
|---|---|---|---|
| **1. Web Browser** (`open.spotify.com` trên Chrome / Edge / Brave) | `web-extension/` | **Không** | [Xem hướng dẫn Web](#1-bản-web-browser-chrome--edge--brave) |
| **2. Windows Desktop App** (App Spotify cài trên Windows) | `win-desktop/` | **Không** | [Xem hướng dẫn Windows Desktop](#2-bản-windows-desktop-app-spotify-win32) |
| **3. iOS / iPadOS** (App Spotify trên iPhone / iPad — Wi-Fi & 4G/5G) | Server gốc (`start.ps1` / `install-vps.bat`) | **Có** (PC LAN hoặc VPS Public / Tailscale) | [Xem hướng dẫn iOS](#3-bản-ios--ipados-lan--public-vps--tailscale) |

### Mở menu chọn nhanh trên Windows (`setup.bat`)
Tải repo về máy (hoặc `git clone https://github.com/phamtuan812/sp-local-dns.git`), sau đó **nháy đúp [`setup.bat`](setup.bat)** để chọn trực tiếp `[1] Web`, `[2] Windows Desktop`, `[3] iOS LAN`, hoặc `[4] iOS Public / VPS`.

---

## 1. Bản Web Browser (Chrome / Edge / Brave)

> Phù hợp nhất nếu bạn nghe Spotify trên trình duyệt (`https://open.spotify.com`). Không cần chạy server, không cần cài chứng chỉ CA, không cần cài Node/Python.

1. Mở `chrome://extensions` (hoặc `edge://extensions` / `brave://extensions`).
2. Bật **Developer mode** (góc trên bên phải).
3. Bấm **Load unpacked** -> trỏ tới thư mục `web-extension/`.
4. Mở `https://open.spotify.com` -> bấm icon **SP Local Web Shield** để bật/tắt từng lớp:
   - Chặn ads mạng (DNR + `fetch`/`XHR` + Dealer WebSocket).
   - Auto-mute / skip fallback nếu có audio ad lọt qua.
   - Giữ phát nền, ẩn banner/nút Upsell Premium, phím tắt `Alt+L` / `Alt+M`.

---

## 2. Bản Windows Desktop App (Spotify Win32)

> Phù hợp nếu bạn dùng **app Spotify cài trên Windows**. **1-click tự cài hết — KHÔNG cần cài Visual Studio, Python hay Git trên máy mới.**  
> *Lưu ý kỹ thuật:* Core `Spotify.dll` trên Windows dùng OpenSSL/BoringSSL với Root CA nhúng riêng (không tin Windows Root CA), nên không dùng chung luồng MITM DNS như iOS. Module `win-desktop/` chạy độc lập hoàn toàn bằng 2 lớp: `sp_launcher.exe` nạp `sp_shield.dll` x64 vào process chính `Spotify.exe` để hook `libcef.dll!cef_urlrequest_create` (chặn `/ads/`, `/ad-logic/`, `/capping-api/`, `/gabo-receiver-service/`, `/desktop-update/`) + patch `Apps\xpui.spa` (ẩn nút Upgrade, HPTO, billboard, ad slots và khóa trạng thái client-side Premium).

### Cách cài 1-click trên BẤT KỲ máy Windows 10/11 nào (không cần tải repo)
- **Cách 1 — Dán 1 dòng vào PowerShell** (tự gỡ bản Store nếu có -> cài Win32 -> tải sẵn `sp_shield.dll` + `sp_launcher.exe` từ GitHub Release -> patch `xpui.spa` -> sửa shortcut -> mở Spotify):
  ```powershell
  irm https://raw.githubusercontent.com/phamtuan812/sp-local-dns/main/win-desktop/install-win-desktop.ps1 | iex
  ```
- **Cách 2 — Tải đúng 1 file [`install-spotify-windows.bat`](https://github.com/phamtuan812/sp-local-dns/releases/latest/download/install-spotify-windows.bat)** rồi nháy đúp chạy.

### Sử dụng, xem log & gỡ cài đặt
- **Dùng hằng ngày:** chỉ cần bấm mở thẳng icon **Spotify** trên Desktop / Start Menu (không cần chạy server `SP-Local-DNS`).
- **Xem log chặn realtime (tùy chọn):** đổi `debug=1` trong `%APPDATA%\Spotify\sp-win-config.ini`, mở lại Spotify rồi chạy:
  ```powershell
  Get-Content "$env:APPDATA\Spotify\sp-win-shield.log" -Wait -Tail 30
  ```
- **Gỡ cài đặt hoàn toàn & khôi phục gốc (`xpui.spa.bak` + shortcut):**
  ```powershell
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/phamtuan812/sp-local-dns/main/win-desktop/install-win-desktop.ps1))) -Uninstall
  ```
- *(Tùy chọn cho dev muốn tự biên dịch lại DLL từ C++ source: cần Visual Studio 2022 Build Tools C++ x64 rồi chạy `.\win-desktop\install-win-desktop.ps1 -Rebuild`.)*

---

## 3. Bản iOS / iPadOS (LAN & Public VPS / Tailscale)

> Hệ thống **Split-DNS (DoH/DoT/UDP)** + **HTTP/2 TLS Proxy** tự host **cả LAN lẫn Public VPS (Wi-Fi + 4G/5G)** cho app Spotify trên iPhone/iPad, cài đặt 1 lần qua file cấu hình Apple `.mobileconfig`.

### Yêu cầu trên máy chạy Server
- **Node.js >= 18** (không cần `npm install`, 100% thư viện chuẩn Node.js).
- **Python 3.10+** với gói `cryptography` (`pip install cryptography`).

### Cách A: Chạy trên PC Windows trong mạng LAN (chung Wi-Fi)
1. Mở PowerShell quyền **Administrator** tại thư mục dự án:
   ```powershell
   .\start.ps1 -AddFirewall
   ```
2. Trên iPhone (chung Wi-Fi), mở **Safari** truy cập `http://<LAN_IP>:8089`.
3. Tải **Profile Split-DoH + Root CA** -> `Settings > General > VPN & Device Management` cài profile.
4. Vào `Settings > General > About > Certificate Trust Settings` -> bật **SP-Local-DNS Root CA**.
5. Vuốt tắt hẳn app Spotify rồi mở lại (nếu vẫn hiện Free, đăng xuất rồi đăng nhập lại để ép nhận `bootstrap` mới).

### Cách B: Chạy Public IP / VPS (chạy cả Wi-Fi + 4G/5G, không cần Tailscale)
- **Chạy trực tiếp trên Windows / VPS:**
  ```powershell
  # Tự động phát hiện Public IPv4 (hoặc truyền tay -PublicIp <IP>)
  .\start.ps1 -Public -AddFirewall
  ```
- **Cài 1-shot thành Windows Service (NSSM) chạy 24/7 trên VPS:**
  - Nháy đúp `install-vps.bat` -> chọn `[1] Public IP` (hoặc `[2] Tailscale VPN`).
  - Hoặc chạy PowerShell Admin trực tiếp:
    ```powershell
    .\install-vps.ps1 -Public
    # Hoặc chỉ định IP cụ thể:
    .\install-vps.ps1 -PublicIp 203.0.113.10
    ```
- **Mở cổng trên Cloud Security Group / Router NAT:** `TCP 443` (DoH + MITM), `TCP 853` (DoT), `TCP 8089` (Portal), và tùy chọn `UDP/TCP 53`.
- Trên iPhone (Wi-Fi hay 4G/5G đều dùng được): mở **Safari** truy cập `http://<PUBLIC_IP>:8089` -> tải **Profile Split-DoH + Root CA (Wi-Fi + 4G/5G)** -> cài profile -> bật trust **SP-Local-DNS Root CA**.

---

## Kiến trúc hệ thống (Bản iOS Split-DNS + MITM)

### Tại sao không chặn quảng cáo Spotify bằng DNS thuần được?
Spotify truyền cả API điều khiển, metadata, quảng cáo và trạng thái gói tài khoản (`accountAttributes`) qua cùng cụm domain `spclient.wg.spotify.com` và `*-spclient.spotify.com`. Chặn ở tầng DNS sẽ làm gãy luồng phát hoặc không loại bỏ được ads trong ứng dụng.

`SP-Local-DNS` tách bạch 4 tầng:

```mermaid
flowchart TD
    IOS["iPhone / iPad (Spotify App)"]
    OTHER["App & Web khác"]
    ISP["Wi-Fi / ISP DNS"]

    subgraph LOCAL["Local / VPS Server (Node.js)"]
        DNS["1. Selective Split-DNS\nUDP/TCP 53 · DoT 853 · DoH 443"]
        MITM["2. HTTP/2 TLS Proxy (:443)\nStrip alt-svc & cache headers"]
        REWRITE["3. Request URL Rewriter\nplatform=iphone -> ipad"]
        PATCH["4. Protobuf Patcher\nnebula / remote-config / bootstrap"]
        PORTAL["Setup Portal (:8089)\n.mobileconfig + Live Telemetry"]
    end

    UPDOH["Upstream DoH\n1.1.1.1 / 8.8.8.8"]
    SP["Spotify Origin\nspclient & login/AP/CDN"]

    OTHER -->|"Split-DNS Bypass"| ISP
    IOS -->|"SupplementalMatchDomains\n(spotify.com)"| DNS
    DNS -->|"spclient.wg & *-spclient\nA -> Server IP · AAAA/HTTPS -> NOERROR(0)"| IOS
    DNS -->|"login5 / accounts / ap-* / CDN\nForward IP thật"| UPDOH
    IOS -->|"TCP HTTP/2 (QUIC killed)"| MITM
    MITM -->|"artistview / album-entity-view"| REWRITE
    MITM -->|"nebula / remote-config / bootstrap (no if-none-match)"| PATCH
    PATCH -->|"Resolve IP thật qua 1.1.1.1"| SP
    SP -->|"Protobuf Response"| PATCH
    PATCH -->|"Patch accountAttributes\nads=false, on-demand=true"| IOS
```

### Điểm kỹ thuật quan trọng
- **Selective Hijack (không làm hỏng đăng nhập & stream nhạc)**: Profile `.mobileconfig` khai báo `SupplementalMatchDomains = spotify.com` để bắt được các cụm khu vực (`gew1-spclient.spotify.com`, `guc3-spclient.spotify.com`...), nhưng `dns_server.js` **chỉ hijack `spclient.wg.spotify.com` và `*-spclient.spotify.com`**. Toàn bộ `login5.spotify.com`, `accounts.spotify.com`, `ap-*.spotify.com` và CDN audio được forward ra DNS thật (`1.1.1.1`/`8.8.8.8`).
- **Chứng chỉ hợp chuẩn Apple/RFC 6125**: Apple cấm partial wildcard `*-spclient.spotify.com` trong X.509 SAN. `gen_certs.py` xuất Leaf Cert hiệu lực 365 ngày với SAN `*.spotify.com`, `spclient.wg.spotify.com`, `*.wg.spotify.com` và `dns.splocal.test`.
- **Triệt HTTP/3 (QUIC) & cache `304`**: Trả rỗng `NOERROR(0)` cho bản ghi `AAAA`/`SVCB`/`HTTPS`, strip header `alt-svc` ở response và xóa `if-none-match` / `if-modified-since` trên `nebula`, `remote-config`, `bootstrap` và `customize`.
- **Chạy cả LAN lẫn Public IP (Wi-Fi + 4G/5G) & chống Open-Resolver**: Tách `bindIp` (`0.0.0.0`) và `publicIp` (IP quảng bá cho DNS `A`, TLS SAN, `.mobileconfig`). Client từ IP công khai chỉ được truy vấn domain trong `splitMatchDomains` (`*.spotify.com`) — toàn bộ domain khác trả `REFUSED (RCODE=5)` để tránh bị lạm dụng DNS amplification.
- **Giới hạn server-side**: Patch `accountAttributes` phía client mở chặn quảng cáo, bỏ giới hạn skip/shuffle, bật on-demand và lời bài hát/UI. Chất lượng `Very High` (320kbps) và tải nhạc offline DRM vẫn do server Spotify kiểm tra entitlement thật.

---

## Cấu trúc thư mục

```text
.
├── install-spotify-windows.bat # 1-click cài cho Spotify Windows (tự chạy trên mọi máy, không cần VS/Python)
├── setup.bat                   # Menu chọn nhanh phiên bản (Web / Windows Desktop / iOS LAN / iOS VPS)
├── config.example.json      # Mẫu cấu hình server iOS (bindIp=0.0.0.0, publicIp, allowCellular)
├── gen_certs.py             # Sinh Root CA, TLS Leaf Cert & 4 file .mobileconfig (Wi-Fi+4G/5G & Wi-Fi Only)
├── dns_server.js            # Smart DNS (UDP/TCP 53, DoT 853, DoH upstream + cache + public REFUSED guard)
├── sp_patcher.js            # Engine chạy vendor spotify-json.js & spotify-proto.js + Spotify 9.2 Nebula
├── server.js                # HTTP/2 TLS MITM Proxy (:443), DoH (/dns-query), Portal (:8089)
├── portal.js                # Giao diện Control Console + tải profile + live telemetry
├── start.ps1                # Chạy nhanh server iOS (LAN mặc định, hoặc -Public / -PublicIp)
├── install-vps.ps1          # Cài 1-shot server iOS trên Windows VPS (Public IP hoặc Tailscale + NSSM)
├── install-vps.bat          # Wrapper tự nâng quyền Admin cho install-vps.ps1
├── test_e2e.js              # Kiểm thử tự động DNS/DoT/DoH/Protobuf/MITM/Portal
├── spotify.module           # Bản Shadowrocket module đã fix (dùng nếu muốn chạy Shadowrocket)
├── vendor/
│   ├── spotify-json.js      # Pinned app2smile/rules@e2c6f341...
│   └── spotify-proto.js     # Pinned app2smile/rules@e2c6f341...
├── web-extension/           # [Bản Web] Chrome / Edge / Brave Extension (Manifest V3)
│   ├── manifest.json
│   ├── rules.json           # DNR chặn /ads, /ad-logic, adeventtracker, doubleclick
│   ├── inject_main.js       # Main-world: lọc fetch/XHR/Dealer WS + auto-mute ad + hotkeys
│   ├── bridge.js            # Sync storage <-> main world & bộ đếm blockedCount
│   ├── cosmetic.css         # Ẩn banner quảng cáo & nút nâng cấp Upsell
│   ├── popup.html / popup.js
│   └── icons/
└── win-desktop/             # [Bản Windows Desktop] Native x64 Shield cho app Spotify Win32
    ├── native/sp_shield.cpp   # C++20 x64 DLL hook libcef!cef_urlrequest_create
    ├── native/sp_launcher.cpp # C++20 x64 GUI launcher nạp sp_shield.dll vào Spotify.exe
    ├── build_dll.ps1          # Tự tìm MSVC x64 (vswhere) và biên dịch DLL + launcher
    ├── patch_xpui.py          # Patch Apps/xpui.spa (auto backup .bak, hỗ trợ --restore)
    ├── sp-win-config.ini      # Bật/tắt chặn ads, telemetry, auto-update, debug log
    └── install-win-desktop.ps1# Cài 1-shot (+ -MigrateFromStore chuyển từ bản Store sang Win32)
```

---

## Chạy test tự động (Server iOS)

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
