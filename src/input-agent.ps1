$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class EriiInput {
    [DllImport("user32.dll")]
    public static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll")]
    public static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll")]
    public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);

    [DllImport("user32.dll")]
    public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public InputUnion U;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public UIntPtr dwExtraInfo;
    }

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;

    public static void MoveNorm(double nx, double ny) {
        int w = GetSystemMetrics(0);
        int h = GetSystemMetrics(1);
        if (w <= 0) w = 1920;
        if (h <= 0) h = 1080;
        int x = Math.Max(0, Math.Min(w - 1, (int)Math.Round(nx * (w - 1))));
        int y = Math.Max(0, Math.Min(h - 1, (int)Math.Round(ny * (h - 1))));
        SetCursorPos(x, y);
    }

    public static void SendUnicodeText(string text) {
        if (string.IsNullOrEmpty(text)) return;
        foreach (char c in text) {
            if (c == '\r') continue;
            if (c == '\n') {
                keybd_event(0x0D, 0, 0, UIntPtr.Zero);
                keybd_event(0x0D, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                continue;
            }
            INPUT[] inputs = new INPUT[2];
            inputs[0].type = 1; // INPUT_KEYBOARD
            inputs[0].U.ki.wVk = 0;
            inputs[0].U.ki.wScan = (ushort)c;
            inputs[0].U.ki.dwFlags = KEYEVENTF_UNICODE;
            inputs[1].type = 1;
            inputs[1].U.ki.wVk = 0;
            inputs[1].U.ki.wScan = (ushort)c;
            inputs[1].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
        }
    }
}
"@

[Console]::InputEncoding = [System.Text.Encoding]::UTF8
Write-Output "READY"

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if (-not $line) { continue }
    $parts = $line.Split('|', 4)
    $t = $parts[0]
    try {
        switch ($t) {
            'm' { [EriiInput]::MoveNorm([double]$parts[1], [double]$parts[2]) }
            'md' {
                [EriiInput]::MoveNorm([double]$parts[1], [double]$parts[2])
                $b = [int]$parts[3]
                if ($b -eq 2) { [EriiInput]::mouse_event([EriiInput]::MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, [UIntPtr]::Zero) }
                elseif ($b -eq 1) { [EriiInput]::mouse_event([EriiInput]::MOUSEEVENTF_MIDDLEDOWN, 0, 0, 0, [UIntPtr]::Zero) }
                else { [EriiInput]::mouse_event([EriiInput]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero) }
            }
            'mu' {
                [EriiInput]::MoveNorm([double]$parts[1], [double]$parts[2])
                $b = [int]$parts[3]
                if ($b -eq 2) { [EriiInput]::mouse_event([EriiInput]::MOUSEEVENTF_RIGHTUP, 0, 0, 0, [UIntPtr]::Zero) }
                elseif ($b -eq 1) { [EriiInput]::mouse_event([EriiInput]::MOUSEEVENTF_MIDDLEUP, 0, 0, 0, [UIntPtr]::Zero) }
                else { [EriiInput]::mouse_event([EriiInput]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero) }
            }
            'w' { [EriiInput]::mouse_event([EriiInput]::MOUSEEVENTF_WHEEL, 0, 0, [int]$parts[1], [UIntPtr]::Zero) }
            'kd' { [EriiInput]::keybd_event([byte]([int]$parts[1]), 0, 0, [UIntPtr]::Zero) }
            'ku' { [EriiInput]::keybd_event([byte]([int]$parts[1]), 0, [EriiInput]::KEYEVENTF_KEYUP, [UIntPtr]::Zero) }
            'txt' {
                $bytes = [System.Convert]::FromBase64String($parts[1])
                $text = [System.Text.Encoding]::UTF8.GetString($bytes)
                [EriiInput]::SendUnicodeText($text)
            }
        }
    } catch {}
}
