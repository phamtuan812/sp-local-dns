// SP-Local-DNS Windows Desktop Native Shield (x64 sp_shield.dll)
// Loaded into main Win32 Spotify.exe via sp_launcher.exe before wWinMain.
// Hooks libcef.dll!cef_urlrequest_create with an x64 inline trampoline to block
// ad, upsell, telemetry, and desktop-update requests natively.

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cwctype>
#include <string>
#include <vector>

#pragma comment(lib, "advapi32.lib")

namespace {

// Minimal CEF3 C API definitions (verified against libcef.dll 156.x x64)
struct cef_base_ref_counted_t {
    size_t size;
    void(CALLBACK* add_ref)(cef_base_ref_counted_t* self);
    int(CALLBACK* release)(cef_base_ref_counted_t* self);
    int(CALLBACK* has_one_ref)(cef_base_ref_counted_t* self);
    int(CALLBACK* has_at_least_one_ref)(cef_base_ref_counted_t* self);
};

struct cef_string_utf16_t {
    wchar_t* str;
    size_t length;
    void (*dtor)(wchar_t* str);
};

struct cef_request_t {
    cef_base_ref_counted_t base;
    int(CALLBACK* is_read_only)(cef_request_t* self);
    cef_string_utf16_t*(CALLBACK* get_url)(cef_request_t* self);
    void(CALLBACK* set_url)(cef_request_t* self, const cef_string_utf16_t* url);
    cef_string_utf16_t*(CALLBACK* get_method)(cef_request_t* self);
};

using fn_cef_urlrequest_create_t = void*(CALLBACK*)(cef_request_t* request, void* client, void* request_context);
using fn_cef_string_userfree_utf16_free_t = void(CALLBACK*)(cef_string_utf16_t* str);

struct ShieldConfig {
    bool block_ads = true;
    bool block_telemetry = true;
    bool block_updates = true;
    bool debug = false;
    std::vector<std::string> extra_patterns;
    std::wstring log_path;
};

HMODULE g_self_module = nullptr;
HANDLE g_init_thread = nullptr;
std::atomic<bool> g_shutdown{false};
ShieldConfig g_cfg;
CRITICAL_SECTION g_log_cs;
bool g_log_cs_ready = false;

fn_cef_urlrequest_create_t g_orig_urlrequest_create = nullptr;
fn_cef_string_userfree_utf16_free_t g_cef_string_free = nullptr;
void* g_trampoline_mem = nullptr;

std::wstring get_module_dir(HMODULE mod) {
    wchar_t buf[MAX_PATH] = {};
    DWORD n = GetModuleFileNameW(mod, buf, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return L"";
    std::wstring path(buf, n);
    size_t slash = path.find_last_of(L"\\/");
    return (slash == std::wstring::npos) ? L"" : path.substr(0, slash);
}

void write_log(const char* tag, const std::string& msg) {
    if (!g_cfg.debug || g_cfg.log_path.empty() || !g_log_cs_ready) return;
    EnterCriticalSection(&g_log_cs);
    FILE* fp = nullptr;
    if (_wfopen_s(&fp, g_cfg.log_path.c_str(), L"a") == 0 && fp != nullptr) {
        SYSTEMTIME st{};
        GetLocalTime(&st);
        std::fprintf(
            fp,
            "%02u:%02u:%02u.%03u [%s] %s\n",
            st.wHour,
            st.wMinute,
            st.wSecond,
            st.wMilliseconds,
            tag,
            msg.c_str()
        );
        std::fclose(fp);
    }
    LeaveCriticalSection(&g_log_cs);
}

std::string to_lower_ascii(std::string s) {
    for (char& ch : s) {
        ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
    }
    return s;
}

void load_config(HMODULE mod) {
    std::wstring dir = get_module_dir(mod);
    if (dir.empty()) return;

    g_cfg.log_path = dir + L"\\sp-win-shield.log";
    std::wstring ini = dir + L"\\sp-win-config.ini";

    g_cfg.block_ads = GetPrivateProfileIntW(L"shield", L"block_ads", 1, ini.c_str()) != 0;
    g_cfg.block_telemetry = GetPrivateProfileIntW(L"shield", L"block_telemetry", 1, ini.c_str()) != 0;
    g_cfg.block_updates = GetPrivateProfileIntW(L"shield", L"block_updates", 1, ini.c_str()) != 0;
    g_cfg.debug = GetPrivateProfileIntW(L"shield", L"debug", 0, ini.c_str()) != 0;

    wchar_t extra_buf[2048] = {};
    DWORD len = GetPrivateProfileStringW(L"shield", L"extra_block", L"", extra_buf, 2048, ini.c_str());
    if (len > 0) {
        std::string utf8;
        int needed = WideCharToMultiByte(CP_UTF8, 0, extra_buf, static_cast<int>(len), nullptr, 0, nullptr, nullptr);
        if (needed > 0) {
            utf8.resize(static_cast<size_t>(needed));
            WideCharToMultiByte(CP_UTF8, 0, extra_buf, static_cast<int>(len), utf8.data(), needed, nullptr, nullptr);
        }
        size_t pos = 0;
        while (pos < utf8.size()) {
            size_t comma = utf8.find(',', pos);
            std::string tok = (comma == std::string::npos) ? utf8.substr(pos) : utf8.substr(pos, comma - pos);
            while (!tok.empty() && std::isspace(static_cast<unsigned char>(tok.front()))) tok.erase(tok.begin());
            while (!tok.empty() && std::isspace(static_cast<unsigned char>(tok.back()))) tok.pop_back();
            if (!tok.empty()) g_cfg.extra_patterns.push_back(to_lower_ascii(tok));
            if (comma == std::string::npos) break;
            pos = comma + 1;
        }
    }
}

bool should_block_url(const std::string& lower_url) {
    if (lower_url.empty()) return false;

    if (g_cfg.block_ads) {
        static const char* kAdPatterns[] = {
            "/ads/",
            "/ad-logic/",
            "/ad-on-app-open",
            "/ad-manager/",
            "/capping-api/",
            "/ondemand-selector/",
            "/dac/view/",
            "/sponsoredplaylist",
            "/premium-marketing/",
            "/trials-facade/",
            "/pendragon/",
            "/megaphone/",
            "ads-fa.spotify.com",
            "adeventtracker.spotify.com",
            "doubleclick.net",
            "googlesyndication.com",
            "pagead2.",
            "imasdk.googleapis.com",
            "ads.pubmatic.com",
            "sp://ads/",
        };
        for (const char* pat : kAdPatterns) {
            if (lower_url.find(pat) != std::string::npos) return true;
        }
        if (lower_url.find("/esperanto/") != std::string::npos &&
            (lower_url.find("ad") != std::string::npos || lower_url.find("slot") != std::string::npos)) {
            return true;
        }
    }

    if (g_cfg.block_telemetry) {
        static const char* kTelemetryPatterns[] = {
            "/gabo-receiver-service/",
            "/log2/",
            "pixel.spotify.com",
            "pixel-static.spotify.com",
            "crashdump.spotify.com",
            "sentry.io",
        };
        for (const char* pat : kTelemetryPatterns) {
            if (lower_url.find(pat) != std::string::npos) return true;
        }
    }

    if (g_cfg.block_updates) {
        static const char* kUpdatePatterns[] = {
            "/desktop-update/",
            "upgrade.scdn.co",
            "upgrade.spotify.com",
        };
        for (const char* pat : kUpdatePatterns) {
            if (lower_url.find(pat) != std::string::npos) return true;
        }
    }

    for (const auto& custom : g_cfg.extra_patterns) {
        if (lower_url.find(custom) != std::string::npos) return true;
    }

    return false;
}

size_t read_cef_url_utf8_seh(cef_request_t* req, char* out_buf, size_t cap) {
    if (!req || !out_buf || cap == 0) return 0;
    size_t written = 0;
    __try {
        if (req->base.size < offsetof(cef_request_t, get_url) + sizeof(void*)) return 0;
        if (!req->get_url) return 0;
        cef_string_utf16_t* u = req->get_url(req);
        if (!u) return 0;
        if (u->str && u->length > 0 && u->length < 16384) {
            int n = WideCharToMultiByte(
                CP_UTF8, 0, u->str, static_cast<int>(u->length), out_buf, static_cast<int>(cap - 1), nullptr, nullptr
            );
            if (n > 0) {
                out_buf[n] = '\0';
                written = static_cast<size_t>(n);
            }
        }
        if (g_cef_string_free) {
            g_cef_string_free(u);
        }
    } __except (EXCEPTION_EXECUTE_HANDLER) {
        return 0;
    }
    return written;
}

bool extract_request_url(cef_request_t* req, std::string& out_lower_url) {
    char buf[4096];
    size_t n = read_cef_url_utf8_seh(req, buf, sizeof(buf));
    if (n == 0) return false;
    out_lower_url = to_lower_ascii(std::string(buf, n));
    return true;
}

void* CALLBACK hook_cef_urlrequest_create(cef_request_t* req, void* client, void* ctx) {
    std::string url;
    if (extract_request_url(req, url) && should_block_url(url)) {
        write_log("BLOCK", url);
        return nullptr;
    }
    if (!url.empty()) {
        write_log("ALLOW", url);
    }
    return g_orig_urlrequest_create(req, client, ctx);
}

// Conservative x64 prologue instruction length decoder (returns 0 if RIP-relative or unknown)
size_t decode_safe_x64_prologue_len(const uint8_t* p, size_t max_bytes) {
    size_t i = 0;
    if (max_bytes == 0) return 0;

    if (max_bytes >= 4 && p[0] == 0xF3 && p[1] == 0x0F && p[2] == 0x1E && p[3] == 0xFA) {
        return 4;
    }

    uint8_t rex = 0;
    if ((p[i] & 0xF0) == 0x40) {
        rex = p[i++];
        if (i >= max_bytes) return 0;
    }

    uint8_t op = p[i++];

    if ((op >= 0x50 && op <= 0x5F) || op == 0x90) {
        return i;
    }

    if (op == 0x89 || op == 0x8B || op == 0x8D || op == 0x31 || op == 0x33 ||
        op == 0x85 || op == 0x83 || op == 0x81) {
        if (i >= max_bytes) return 0;
        uint8_t modrm = p[i++];
        uint8_t mod = (modrm >> 6) & 3;
        uint8_t rm = modrm & 7;

        if (mod == 0 && rm == 5) return 0;

        if (mod != 3 && rm == 4) {
            if (i >= max_bytes) return 0;
            uint8_t sib = p[i++];
            if (mod == 0 && (sib & 7) == 5) {
                i += 4;
            }
        }
        if (mod == 1) i += 1;
        else if (mod == 2) i += 4;

        if (op == 0x83) i += 1;
        else if (op == 0x81) i += 4;

        return (i <= max_bytes) ? i : 0;
    }

    if (op >= 0xB8 && op <= 0xBF) {
        size_t imm_sz = (rex & 0x08) ? 8 : 4;
        return (i + imm_sz <= max_bytes) ? (i + imm_sz) : 0;
    }

    return 0;
}

bool install_inline_hook_x64(void* target_addr, void* hook_addr, void** out_trampoline) {
    constexpr size_t kJmpSize = 14;
    const auto* code = static_cast<const uint8_t*>(target_addr);

    size_t stolen = 0;
    while (stolen < kJmpSize) {
        size_t insn_len = decode_safe_x64_prologue_len(code + stolen, 32 - stolen);
        if (insn_len == 0) {
            return false;
        }
        stolen += insn_len;
        if (stolen > 32) return false;
    }

    void* tramp = VirtualAlloc(nullptr, 64, MEM_COMMIT | MEM_RESERVE, PAGE_EXECUTE_READWRITE);
    if (!tramp) return false;

    auto* t = static_cast<uint8_t*>(tramp);
    std::memcpy(t, code, stolen);
    t[stolen + 0] = 0xFF;
    t[stolen + 1] = 0x25;
    t[stolen + 2] = 0x00;
    t[stolen + 3] = 0x00;
    t[stolen + 4] = 0x00;
    t[stolen + 5] = 0x00;
    uint64_t ret_addr = reinterpret_cast<uint64_t>(code + stolen);
    std::memcpy(t + stolen + 6, &ret_addr, sizeof(ret_addr));

    DWORD old_tramp_prot = 0;
    VirtualProtect(tramp, 64, PAGE_EXECUTE_READ, &old_tramp_prot);
    FlushInstructionCache(GetCurrentProcess(), tramp, 64);

    DWORD old_prot = 0;
    if (!VirtualProtect(target_addr, stolen, PAGE_EXECUTE_READWRITE, &old_prot)) {
        VirtualFree(tramp, 0, MEM_RELEASE);
        return false;
    }

    uint8_t patch[32];
    std::memset(patch, 0x90, stolen);
    patch[0] = 0xFF;
    patch[1] = 0x25;
    patch[2] = 0x00;
    patch[3] = 0x00;
    patch[4] = 0x00;
    patch[5] = 0x00;
    uint64_t dst = reinterpret_cast<uint64_t>(hook_addr);
    std::memcpy(patch + 6, &dst, sizeof(dst));
    std::memcpy(target_addr, patch, stolen);

    DWORD tmp_prot = 0;
    VirtualProtect(target_addr, stolen, old_prot, &tmp_prot);
    FlushInstructionCache(GetCurrentProcess(), target_addr, stolen);

    g_trampoline_mem = tramp;
    *out_trampoline = tramp;
    return true;
}

void sync_entry_points_registry() {
    std::wstring dir = get_module_dir(g_self_module);
    if (dir.empty()) return;
    std::wstring launcher = dir + L"\\sp_launcher.exe";
    if (GetFileAttributesW(launcher.c_str()) == INVALID_FILE_ATTRIBUTES) return;

    // 1. Keep HKCU spotify: URI handler pointed at sp_launcher.exe (overrides HKLM without Admin)
    HKEY h_uri = nullptr;
    if (RegCreateKeyExW(
            HKEY_CURRENT_USER,
            L"Software\\Classes\\spotify\\shell\\open\\command",
            0, nullptr, 0, KEY_SET_VALUE, nullptr, &h_uri, nullptr) == ERROR_SUCCESS) {
        std::wstring cmd = L"\"" + launcher + L"\" --protocol-uri=\"%1\"";
        RegSetValueExW(
            h_uri, nullptr, 0, REG_SZ,
            reinterpret_cast<const BYTE*>(cmd.c_str()),
            static_cast<DWORD>((cmd.size() + 1) * sizeof(wchar_t))
        );
        RegCloseKey(h_uri);
    }

    // 2. If Spotify registered itself in HKCU Run, point it at sp_launcher.exe
    HKEY h_run = nullptr;
    if (RegOpenKeyExW(
            HKEY_CURRENT_USER,
            L"Software\\Microsoft\\Windows\\CurrentVersion\\Run",
            0, KEY_QUERY_VALUE | KEY_SET_VALUE, &h_run) == ERROR_SUCCESS) {
        wchar_t cur[1024] = {};
        DWORD sz = sizeof(cur);
        DWORD type = 0;
        if (RegQueryValueExW(h_run, L"Spotify", nullptr, &type, reinterpret_cast<BYTE*>(cur), &sz) == ERROR_SUCCESS &&
            type == REG_SZ) {
            std::wstring cur_str(cur);
            if (cur_str.find(L"sp_launcher.exe") == std::wstring::npos) {
                std::wstring new_val = L"\"" + launcher + L"\" --autostart --minimized";
                RegSetValueExW(
                    h_run, L"Spotify", 0, REG_SZ,
                    reinterpret_cast<const BYTE*>(new_val.c_str()),
                    static_cast<DWORD>((new_val.size() + 1) * sizeof(wchar_t))
                );
                write_log("OK", "Re-synced HKCU Run\\Spotify -> sp_launcher.exe");
            }
        }
        RegCloseKey(h_run);
    }
}

DWORD WINAPI init_hook_thread(LPVOID) {
    load_config(g_self_module);
    write_log("INIT", "SP-Local-DNS Windows Shield (sp_shield.dll) attached to main Spotify.exe");

    HMODULE h_cef = nullptr;
    for (int i = 0; i < 1200 && !g_shutdown.load(); ++i) {
        h_cef = GetModuleHandleW(L"libcef.dll");
        if (h_cef) break;
        Sleep(25);
    }
    if (!h_cef || g_shutdown.load()) {
        write_log("WARN", "libcef.dll did not load within timeout");
        return 0;
    }

    auto target = reinterpret_cast<void*>(GetProcAddress(h_cef, "cef_urlrequest_create"));
    g_cef_string_free = reinterpret_cast<fn_cef_string_userfree_utf16_free_t>(
        GetProcAddress(h_cef, "cef_string_userfree_utf16_free")
    );
    if (!target) {
        write_log("ERR", "cef_urlrequest_create export not found in libcef.dll");
        return 0;
    }

    void* trampoline = nullptr;
    if (install_inline_hook_x64(target, reinterpret_cast<void*>(&hook_cef_urlrequest_create), &trampoline)) {
        g_orig_urlrequest_create = reinterpret_cast<fn_cef_urlrequest_create_t>(trampoline);
        write_log("OK", "Installed x64 inline hook on libcef.dll!cef_urlrequest_create");
    } else {
        write_log("ERR", "Prologue decode failed for libcef.dll!cef_urlrequest_create; hook skipped safely");
    }

    // Re-sync URI & Startup registry after Spotify finishes its own startup writes
    for (int i = 0; i < 40 && !g_shutdown.load(); ++i) {
        Sleep(100);
    }
    if (!g_shutdown.load()) {
        sync_entry_points_registry();
    }
    return 0;
}

} // namespace

BOOL WINAPI DllMain(HINSTANCE hinst, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) {
        g_self_module = hinst;
        DisableThreadLibraryCalls(hinst);
        InitializeCriticalSection(&g_log_cs);
        g_log_cs_ready = true;
        g_init_thread = CreateThread(nullptr, 0, init_hook_thread, nullptr, 0, nullptr);
    } else if (reason == DLL_PROCESS_DETACH) {
        g_shutdown.store(true);
        if (g_init_thread) {
            CloseHandle(g_init_thread);
            g_init_thread = nullptr;
        }
        if (g_log_cs_ready) {
            DeleteCriticalSection(&g_log_cs);
            g_log_cs_ready = false;
        }
    }
    return TRUE;
}
