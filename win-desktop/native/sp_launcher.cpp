// SP-Local-DNS Windows Desktop Launcher (x64 sp_launcher.exe)
// Starts untouched Win32 Spotify.exe suspended, loads sp_shield.dll via full path
// before wWinMain (unaffected by SetDefaultDllDirectories or AcGenral shims),
// and resumes Spotify cleanly with zero console window.

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <cstring>
#include <string>

namespace {

std::wstring get_self_dir() {
    wchar_t buf[MAX_PATH] = {};
    DWORD n = GetModuleFileNameW(nullptr, buf, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return L"";
    std::wstring path(buf, n);
    size_t slash = path.find_last_of(L"\\/");
    return (slash == std::wstring::npos) ? L"" : path.substr(0, slash);
}

bool inject_dll_into_process(HANDLE h_proc, const std::wstring& dll_path) {
    const size_t bytes = (dll_path.size() + 1) * sizeof(wchar_t);
    void* remote_buf = VirtualAllocEx(h_proc, nullptr, bytes, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    if (!remote_buf) return false;

    bool ok = false;
    SIZE_T written = 0;
    if (WriteProcessMemory(h_proc, remote_buf, dll_path.c_str(), bytes, &written) && written == bytes) {
        HMODULE h_k32 = GetModuleHandleW(L"kernel32.dll");
        auto load_lib = h_k32 ? reinterpret_cast<LPTHREAD_START_ROUTINE>(GetProcAddress(h_k32, "LoadLibraryW")) : nullptr;
        if (load_lib) {
            HANDLE h_thread = CreateRemoteThread(h_proc, nullptr, 0, load_lib, remote_buf, 0, nullptr);
            if (h_thread) {
                DWORD wait_res = WaitForSingleObject(h_thread, 8000);
                DWORD exit_code = 0;
                if (wait_res == WAIT_OBJECT_0 && GetExitCodeThread(h_thread, &exit_code) && exit_code != 0) {
                    ok = true;
                }
                CloseHandle(h_thread);
            }
        }
    }

    VirtualFreeEx(h_proc, remote_buf, 0, MEM_RELEASE);
    return ok;
}

} // namespace

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR cmd_line, int show_cmd) {
    std::wstring dir = get_self_dir();
    if (dir.empty()) return 1;

    std::wstring spotify_exe = dir + L"\\Spotify.exe";
    std::wstring shield_dll = dir + L"\\sp_shield.dll";

    std::wstring full_cmd = L"\"" + spotify_exe + L"\"";
    if (cmd_line && cmd_line[0] != L'\0') {
        full_cmd += L" ";
        full_cmd += cmd_line;
    }

    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = static_cast<WORD>(show_cmd);

    PROCESS_INFORMATION pi{};
    if (!CreateProcessW(
            spotify_exe.c_str(),
            full_cmd.data(),
            nullptr,
            nullptr,
            FALSE,
            CREATE_SUSPENDED,
            nullptr,
            dir.c_str(),
            &si,
            &pi)) {
        return 2;
    }

    if (GetFileAttributesW(shield_dll.c_str()) != INVALID_FILE_ATTRIBUTES) {
        inject_dll_into_process(pi.hProcess, shield_dll);
    }

    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return 0;
}
