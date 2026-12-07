// SP-Local-DNS Windows Desktop Native Shield (x64 version.dll proxy)
// Targets Win32 Spotify (%APPDATA%\Spotify\Spotify.exe).
// Forwards all 17 Windows version.dll exports to System32\version.dll and
// hooks libcef.dll!cef_urlrequest_create to block ad/upsell/telemetry/update URLs.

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

// Pure PE export forwarders to the real Windows System32\version.dll
#pragma comment(linker, "/export:GetFileVersionInfoA=C:\\Windows\\System32\\version.GetFileVersionInfoA,@1")
#pragma comment(linker, "/export:GetFileVersionInfoByHandle=C:\\Windows\\System32\\version.GetFileVersionInfoByHandle,@2")
#pragma comment(linker, "/export:GetFileVersionInfoExA=C:\\Windows\\System32\\version.GetFileVersionInfoExA,@3")
#pragma comment(linker, "/export:GetFileVersionInfoExW=C:\\Windows\\System32\\version.GetFileVersionInfoExW,@4")
#pragma comment(linker, "/export:GetFileVersionInfoSizeA=C:\\Windows\\System32\\version.GetFileVersionInfoSizeA,@5")
#pragma comment(linker, "/export:GetFileVersionInfoSizeExA=C:\\Windows\\System32\\version.GetFileVersionInfoSizeExA,@6")
#pragma comment(linker, "/export:GetFileVersionInfoSizeExW=C:\\Windows\\System32\\version.GetFileVersionInfoSizeExW,@7")
#pragma comment(linker, "/export:GetFileVersionInfoSizeW=C:\\Windows\\System32\\version.GetFileVersionInfoSizeW,@8")
#pragma comment(linker, "/export:GetFileVersionInfoW=C:\\Windows\\System32\\version.GetFileVersionInfoW,@9")
#pragma comment(linker, "/export:VerFindFileA=C:\\Windows\\System32\\version.VerFindFileA,@10")
#pragma comment(linker, "/export:VerFindFileW=C:\\Windows\\System32\\version.VerFindFileW,@11")
#pragma comment(linker, "/export:VerInstallFileA=C:\\Windows\\System32\\version.VerInstallFileA,@12")
#pragma comment(linker, "/export:VerInstallFileW=C:\\Windows\\System32\\version.VerInstallFileW,@13")
#pragma comment(linker, "/export:VerLanguageNameA=C:\\Windows\\System32\\version.VerLanguageNameA,@14")
#pragma comment(linker, "/export:VerLanguageNameW=C:\\Windows\\System32\\version.VerLanguageNameW,@15")
#pragma comment(linker, "/export:VerQueryValueA=C:\\Windows\\System32\\version.VerQueryValueA,@16")
#pragma comment(linker, "/export:VerQueryValueW=C:\\Windows\\System32\\version.VerQueryValueW,@17")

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
            "/dac/view/",
            "/sponsoredplaylist",
            "/premium-marketing/",
            "/trials-facade/",
            "/pendragon/",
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

    // Optional ENDBR64 (F3 0F 1E FA)
    if (max_bytes >= 4 && p[0] == 0xF3 && p[1] == 0x0F && p[2] == 0x1E && p[3] == 0xFA) {
        return 4;
    }

    uint8_t rex = 0;
    if ((p[i] & 0xF0) == 0x40) {
        rex = p[i++];
        if (i >= max_bytes) return 0;
    }

    uint8_t op = p[i++];

    // PUSH r64 (50..57) or POP r64 (58..5F) or NOP (90)
    if ((op >= 0x50 && op <= 0x5F) || op == 0x90) {
        return i;
    }

    // ModRM-based register/stack instructions common in x64 prologues:
    // 89 (mov r/m, r), 8B (mov r, r/m), 8D (lea), 31/33 (xor), 85 (test), 83 (grp1 imm8), 81 (grp1 imm32)
    if (op == 0x89 || op == 0x8B || op == 0x8D || op == 0x31 || op == 0x33 ||
        op == 0x85 || op == 0x83 || op == 0x81) {
        if (i >= max_bytes) return 0;
        uint8_t modrm = p[i++];
        uint8_t mod = (modrm >> 6) & 3;
        uint8_t rm = modrm & 7;

        // Fail closed on RIP-relative addressing (mod==0 && rm==5)
        if (mod == 0 && rm == 5) return 0;

        if (mod != 3 && rm == 4) {
            // SIB byte follows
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

    // MOV r64, imm32 (C7 /0) or MOV r32, imm32 (B8..BF without REX.W)
    if (op >= 0xB8 && op <= 0xBF) {
        size_t imm_sz = (rex & 0x08) ? 8 : 4;
        return (i + imm_sz <= max_bytes) ? (i + imm_sz) : 0;
    }

    return 0;
}

bool install_inline_hook_x64(void* target_addr, void* hook_addr, void** out_trampoline) {
    constexpr size_t kJmpSize = 14; // FF 25 00 00 00 00 <u64>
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
    // Append absolute indirect jump back to target_addr + stolen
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

bool is_main_spotify_process() {
    wchar_t exe_path[MAX_PATH] = {};
    DWORD n = GetModuleFileNameW(nullptr, exe_path, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return false;
    std::wstring exe(exe_path, n);
    std::transform(exe.begin(), exe.end(), exe.begin(), [](wchar_t c) { return static_cast<wchar_t>(std::towlower(c)); });
    if (exe.find(L"spotify.exe") == std::wstring::npos) return false;

    const wchar_t* cmd = GetCommandLineW();
    if (cmd && std::wcsstr(cmd, L"--type=") != nullptr) {
        return false;
    }
    return true;
}

DWORD WINAPI init_hook_thread(LPVOID) {
    load_config(g_self_module);
    write_log("INIT", "SP-Local-DNS Windows Shield loaded in main Spotify.exe process");

    HMODULE h_cef = nullptr;
    for (int i = 0; i < 300 && !g_shutdown.load(); ++i) {
        h_cef = GetModuleHandleW(L"libcef.dll");
        if (h_cef) break;
        Sleep(100);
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
    return 0;
}

} // namespace

BOOL WINAPI DllMain(HINSTANCE hinst, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) {
        g_self_module = hinst;
        DisableThreadLibraryCalls(hinst);
        if (is_main_spotify_process()) {
            InitializeCriticalSection(&g_log_cs);
            g_log_cs_ready = true;
            g_init_thread = CreateThread(nullptr, 0, init_hook_thread, nullptr, 0, nullptr);
        }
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
