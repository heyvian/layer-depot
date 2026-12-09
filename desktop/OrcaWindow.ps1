param(
    [Parameter(Mandatory = $true)][string] $ParentHwnd,
    [Parameter(Mandatory = $true)][string] $OrcaPath,
    [Parameter(Mandatory = $true)][string] $DataDir
)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Send-Event([hashtable] $Event) {
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $Event -Compress))
    [Console]::Out.Flush()
}

$source = @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class LayerformOrcaWindow
{
    private const int GWL_STYLE = -16;
    private const int GWL_EXSTYLE = -20;
    private const uint WS_CHILD = 0x40000000;
    private const uint WS_CLIPSIBLINGS = 0x04000000;
    private const uint WS_CLIPCHILDREN = 0x02000000;
    private const uint WS_POPUP = 0x80000000;
    private const uint WS_FRAME = 0x00CF0000;
    private const uint WS_RESIZE = 0x00040000;
    private const uint WS_EX_APPWINDOW = 0x00040000;
    private const uint WS_EX_TOOLWINDOW = 0x00000080;
    private const uint WS_EX_CONTROLPARENT = 0x00010000;
    private const uint WS_EX_NOPARENTNOTIFY = 0x00000004;
    private const uint GW_OWNER = 4;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint SWP_FRAMECHANGED = 0x0020;
    private const uint SWP_SHOWWINDOW = 0x0040;
    private const uint SWP_ASYNCWINDOWPOS = 0x4000;
    private const uint SWP_NOOWNERZORDER = 0x0200;
    private const int SW_HIDE = 0;
    private const int SW_SHOWNA = 8;
    private const uint WM_CLOSE = 0x0010;
    private const uint PM_REMOVE = 1;

    private static readonly ConcurrentQueue<string> Commands = new ConcurrentQueue<string>();
    private static readonly HashSet<IntPtr> HiddenDialogs = new HashSet<IntPtr>();
    private static volatile bool endOfInput;
    private static IntPtr focusBeforeHide;

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr Hwnd;
        public uint Message;
        public UIntPtr WParam;
        public IntPtr LParam;
        public uint Time;
        public int X;
        public int Y;
        public uint Private;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct GUITHREADINFO
    {
        public uint Size;
        public uint Flags;
        public IntPtr Active;
        public IntPtr Focus;
        public IntPtr Capture;
        public IntPtr MenuOwner;
        public IntPtr MoveSize;
        public IntPtr CaretWindow;
        public RECT Caret;
    }

    private delegate bool WindowCallback(IntPtr window, IntPtr data);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(WindowCallback callback, IntPtr data);

    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool IsChild(IntPtr parent, IntPtr child);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool IsWindowEnabled(IntPtr window);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr window, uint command);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr window, out RECT rectangle);

    [DllImport("user32.dll")]
    private static extern bool GetClientRect(IntPtr window, out RECT rectangle);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr window, StringBuilder title, int length);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder name, int length);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW", SetLastError = true)]
    private static extern int GetWindowLong(IntPtr window, int index);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongW", SetLastError = true)]
    private static extern int SetWindowLong(IntPtr window, int index, int value);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetParent(IntPtr child, IntPtr parent);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateWindowEx(
        uint exStyle, string className, string title, uint style, int x, int y,
        int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr parameter);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(
        IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);

    [DllImport("user32.dll")]
    private static extern bool ShowWindowAsync(IntPtr window, int command);

    [DllImport("user32.dll")]
    private static extern bool DestroyWindow(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool PeekMessage(
        out MSG message, IntPtr window, uint minimum, uint maximum, uint remove);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG message);

    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessage(ref MSG message);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindowDpiAwarenessContext(IntPtr window);

    [DllImport("user32.dll")]
    private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    [DllImport("user32.dll")]
    private static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr window);

    [DllImport("user32.dll")]
    private static extern IntPtr SetFocus(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint first, uint second, bool attach);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("kernel32.dll", EntryPoint = "SetLastError")]
    private static extern void ClearLastError(uint error);

    public static bool EndOfInput { get { return endOfInput; } }

    public static void StartInput()
    {
        Thread reader = new Thread(delegate()
        {
            try
            {
                string command;
                while ((command = Console.In.ReadLine()) != null) Commands.Enqueue(command);
            }
            catch (System.IO.IOException) { }
            finally { endOfInput = true; }
        });
        reader.IsBackground = true;
        reader.Start();
    }

    public static string TakeCommand()
    {
        string command;
        return Commands.TryDequeue(out command) ? command : null;
    }

    public static void PumpMessages()
    {
        MSG message;
        for (int count = 0; count < 256 && PeekMessage(out message, IntPtr.Zero, 0, 0, PM_REMOVE); count++)
        {
            TranslateMessage(ref message);
            DispatchMessage(ref message);
        }
    }

    public static IntPtr FindMainWindow(uint process)
    {
        IntPtr selected = IntPtr.Zero;
        long bestScore = 0;
        EnumWindows(delegate(IntPtr window, IntPtr data)
        {
            uint windowProcess;
            GetWindowThreadProcessId(window, out windowProcess);
            if (windowProcess != process || GetWindow(window, GW_OWNER) != IntPtr.Zero) return true;
            uint style = unchecked((uint)GetWindowLong(window, GWL_STYLE));
            uint exStyle = unchecked((uint)GetWindowLong(window, GWL_EXSTYLE));
            if ((style & WS_RESIZE) == 0 || (exStyle & WS_EX_TOOLWINDOW) != 0) return true;
            RECT bounds;
            if (!GetWindowRect(window, out bounds)) return true;
            int width = bounds.Right - bounds.Left;
            int height = bounds.Bottom - bounds.Top;
            if (width < 480 || height < 280) return true;
            StringBuilder title = new StringBuilder(256);
            GetWindowText(window, title, title.Capacity);
            StringBuilder className = new StringBuilder(256);
            GetClassName(window, className, className.Capacity);
            if (title.ToString().IndexOf("OrcaSlicer", StringComparison.OrdinalIgnoreCase) < 0
                && !className.ToString().StartsWith("wxWindow", StringComparison.Ordinal)) return true;
            long score = (long)width * height;
            if (IsWindowVisible(window)) score += 100000000;
            if (score > bestScore)
            {
                selected = window;
                bestScore = score;
            }
            return true;
        }, IntPtr.Zero);
        return selected;
    }

    public static void UseWindowDpi(IntPtr window)
    {
        IntPtr context = GetWindowDpiAwarenessContext(window);
        if (context != IntPtr.Zero) SetThreadDpiAwarenessContext(context);
    }

    public static IntPtr CreateHost(IntPtr parent)
    {
        IntPtr host = CreateWindowEx(WS_EX_CONTROLPARENT | WS_EX_NOPARENTNOTIFY,
            "STATIC", "", WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
            0, 0, 1, 1, parent, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        if (host == IntPtr.Zero) ThrowWindowsError("Could not create the OrcaSlicer pane.");
        return host;
    }

    private static void ChangeStyle(IntPtr child, int index, uint style)
    {
        ClearLastError(0);
        int previousStyle = SetWindowLong(child, index, unchecked((int)style));
        int error = Marshal.GetLastWin32Error();
        if (previousStyle == 0 && error != 0) throw new Win32Exception(error, "Could not update the OrcaSlicer frame.");
    }

    public static void Attach(IntPtr child, IntPtr host)
    {
        uint style = unchecked((uint)GetWindowLong(child, GWL_STYLE));
        uint exStyle = unchecked((uint)GetWindowLong(child, GWL_EXSTYLE));
        ShowWindowAsync(child, SW_HIDE);
        ChangeStyle(child, GWL_STYLE, (style & ~(WS_POPUP | WS_FRAME)) | WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN);
        ChangeStyle(child, GWL_EXSTYLE, exStyle & ~WS_EX_APPWINDOW);
        ClearLastError(0);
        IntPtr previous = SetParent(child, host);
        int error = Marshal.GetLastWin32Error();
        if (previous == IntPtr.Zero && error != 0)
        {
            ChangeStyle(child, GWL_STYLE, style);
            ChangeStyle(child, GWL_EXSTYLE, exStyle);
            throw new Win32Exception(error, "Windows could not put OrcaSlicer inside Layer Depot.");
        }
        if (!IsChild(host, child)) throw new InvalidOperationException("OrcaSlicer did not become a child window.");
        SetWindowPos(child, IntPtr.Zero, 0, 0, 0, 0,
            SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_ASYNCWINDOWPOS);
    }

    public static bool Place(IntPtr parent, IntPtr host, IntPtr child, int x, int y, int width, int height)
    {
        RECT client;
        if (IsIconic(parent) || !GetClientRect(parent, out client)) return false;
        int left = Math.Max(0, x);
        int top = Math.Max(0, y);
        int right = (int)Math.Min(client.Right, (long)x + width);
        int bottom = (int)Math.Min(client.Bottom, (long)y + height);
        if (right <= left || bottom <= top) return false;
        width = right - left;
        height = bottom - top;
        if (!SetWindowPos(child, IntPtr.Zero, 0, 0, width, height,
            SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS | SWP_SHOWWINDOW))
            ThrowWindowsError("Windows could not place the OrcaSlicer workspace.");
        if (!SetWindowPos(host, IntPtr.Zero, left, top, width, height,
            SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_NOOWNERZORDER))
            ThrowWindowsError("Windows could not show the OrcaSlicer pane.");
        return true;
    }

    public static bool IsPaneVisible(IntPtr parent, IntPtr host, IntPtr child)
    {
        if (IsIconic(parent) || !IsWindowVisible(parent) || !IsWindowVisible(host)
            || !IsWindowVisible(child) || !IsChild(host, child)) return false;
        RECT pane;
        RECT workspace;
        if (!GetWindowRect(host, out pane) || !GetWindowRect(child, out workspace)) return false;
        // The child position is asynchronous. Wait for Orca's thread to finish sizing
        // before using the pane as evidence that the workspace has opened.
        return pane.Right - pane.Left >= 64 && pane.Bottom - pane.Top >= 64
            && Math.Abs(pane.Left - workspace.Left) <= 2 && Math.Abs(pane.Top - workspace.Top) <= 2
            && Math.Abs(pane.Right - workspace.Right) <= 2 && Math.Abs(pane.Bottom - workspace.Bottom) <= 2;
    }

    public static void SetPaneVisibility(IntPtr host, IntPtr child, uint process, bool visible)
    {
        if (!visible)
        {
            uint ignored;
            uint thread = GetWindowThreadProcessId(child, out ignored);
            GUITHREADINFO info = new GUITHREADINFO();
            info.Size = (uint)Marshal.SizeOf(typeof(GUITHREADINFO));
            if (GetGUIThreadInfo(thread, ref info) && IsChild(child, info.Focus)) focusBeforeHide = info.Focus;
            ShowWindowAsync(host, SW_HIDE);
            EnumWindows(delegate(IntPtr window, IntPtr data)
            {
                uint windowProcess;
                GetWindowThreadProcessId(window, out windowProcess);
                if (windowProcess == process && window != child && IsWindowVisible(window))
                {
                    HiddenDialogs.Add(window);
                    ShowWindowAsync(window, SW_HIDE);
                }
                return true;
            }, IntPtr.Zero);
        }
        else
        {
            foreach (IntPtr dialog in HiddenDialogs)
                if (IsWindow(dialog)) ShowWindowAsync(dialog, SW_SHOWNA);
            HiddenDialogs.Clear();
        }
    }

    public static void Focus(IntPtr parent, IntPtr child)
    {
        if (!IsWindowVisible(child) || !IsWindowEnabled(child)) return;
        IntPtr foreground = GetForegroundWindow();
        if (foreground != parent && !IsChild(parent, foreground)) return;
        uint ignored;
        uint thread = GetWindowThreadProcessId(child, out ignored);
        uint current = GetCurrentThreadId();
        bool attached = thread != current && AttachThreadInput(current, thread, true);
        try
        {
            SetForegroundWindow(parent);
            SetFocus(IsChild(child, focusBeforeHide) ? focusBeforeHide : child);
        }
        finally
        {
            if (attached) AttachThreadInput(current, thread, false);
        }
    }

    public static void Close(IntPtr child)
    {
        if (IsWindow(child)) PostMessage(child, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
    }

    public static bool HasOpenDialog(IntPtr child, uint process)
    {
        if (!IsWindowEnabled(child)) return true;
        bool found = false;
        EnumWindows(delegate(IntPtr window, IntPtr data)
        {
            uint windowProcess;
            GetWindowThreadProcessId(window, out windowProcess);
            if (windowProcess != process || window == child || !IsWindowVisible(window)
                || GetWindow(window, GW_OWNER) == IntPtr.Zero) return true;
            found = true;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    public static void RemoveHost(IntPtr host)
    {
        if (IsWindow(host)) DestroyWindow(host);
    }

    private static void ThrowWindowsError(string message)
    {
        throw new Win32Exception(Marshal.GetLastWin32Error(), message);
    }
}
'@

$orca = $null
$hostWindow = [IntPtr]::Zero
$child = [IntPtr]::Zero
$closeStarted = $false
$failure = $false
try {
    Add-Type -TypeDefinition $source -Language CSharp -WarningAction SilentlyContinue
    $parent = [IntPtr]::new([Int64]::Parse($ParentHwnd, [Globalization.CultureInfo]::InvariantCulture))
    if (-not [LayerformOrcaWindow]::IsWindow($parent)) {
        throw 'The Layer Depot window is unavailable.'
    }
    [LayerformOrcaWindow]::UseWindowDpi($parent)
    [LayerformOrcaWindow]::StartInput()
    $exe = [System.IO.Path]::GetFullPath($OrcaPath)
    $data = [System.IO.Path]::GetFullPath($DataDir).TrimEnd([char[]] @('\', '/'))
    if ($data.Contains('"')) { throw 'The OrcaSlicer settings path is invalid.' }
    [void] [System.IO.Directory]::CreateDirectory($data)

    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = $exe
    $startInfo.Arguments = '--datadir "' + $data + '"'
    $startInfo.WorkingDirectory = [System.IO.Path]::GetDirectoryName($exe)
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $orca = [System.Diagnostics.Process]::Start($startInfo)
    $orcaId = [uint32] $orca.Id
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    $candidate = [IntPtr]::Zero
    $candidateSince = [DateTime]::UtcNow
    $viewport = @(0, 0, 0, 0)
    $show = $false
    $visible = $false
    $reportedVisible = $false
    $focus = $false
    $update = $false
    $gracefulStarted = $null
    $closeDialogSeen = $false
    $closeDialogEnded = $null

    while (-not $orca.HasExited -and [LayerformOrcaWindow]::IsWindow($parent)) {
        [LayerformOrcaWindow]::PumpMessages()
        for ($index = 0; $index -lt 64; $index++) {
            $line = [LayerformOrcaWindow]::TakeCommand()
            if ($null -eq $line) { break }
            try { $command = ConvertFrom-Json -InputObject $line } catch { continue }
            switch ($command.type) {
                'bounds' {
                    $viewport = @([int] $command.x, [int] $command.y, [int] $command.width, [int] $command.height)
                    $update = $true
                }
                'show' { $show = $true; $update = $true }
                'hide' { $show = $false; $update = $true }
                'focus' { $focus = $true }
                'request-close' {
                    if ($child -eq [IntPtr]::Zero) { $closeStarted = $true }
                    elseif ($null -eq $gracefulStarted) {
                        $gracefulStarted = [DateTime]::UtcNow
                        $closeDialogSeen = $false
                        $closeDialogEnded = $null
                        [LayerformOrcaWindow]::Close($child)
                    }
                }
                'exit' { $closeStarted = $true }
            }
        }
        if ($closeStarted -or [LayerformOrcaWindow]::EndOfInput) { break }

        if ($child -eq [IntPtr]::Zero) {
            $window = [LayerformOrcaWindow]::FindMainWindow($orcaId)
            $now = [DateTime]::UtcNow
            if ($window -ne $candidate) {
                $candidate = $window
                $candidateSince = $now
            }
            if ($candidate -ne [IntPtr]::Zero -and ($now - $candidateSince).TotalMilliseconds -ge 120) {
                $hostWindow = [LayerformOrcaWindow]::CreateHost($parent)
                [LayerformOrcaWindow]::Attach($candidate, $hostWindow)
                $child = $candidate
                $update = $true
                Send-Event @{ type = 'ready'; hwnd = $child.ToInt64().ToString(); pid = $orcaId }
            } elseif ($now -gt $deadline) {
                throw 'OrcaSlicer did not open its main window within 60 seconds.'
            }
        } elseif (-not [LayerformOrcaWindow]::IsWindow($child)) {
            break
        }

        if ($child -ne [IntPtr]::Zero -and $update) {
            $placed = $show -and [LayerformOrcaWindow]::Place($parent, $hostWindow, $child,
                $viewport[0], $viewport[1], $viewport[2], $viewport[3])
            if ($visible -ne $placed -or -not $placed) {
                [LayerformOrcaWindow]::SetPaneVisibility($hostWindow, $child, $orcaId, $placed)
            }
            $visible = $placed
            $update = $false
        }
        $paneVisible = $visible -and [LayerformOrcaWindow]::IsPaneVisible($parent, $hostWindow, $child)
        if ($paneVisible -and -not $reportedVisible) {
            Send-Event @{ type = 'visible'; hwnd = $child.ToInt64().ToString(); pid = $orcaId }
        }
        $reportedVisible = $paneVisible
        if ($paneVisible -and $focus) {
            [LayerformOrcaWindow]::Focus($parent, $child)
            $focus = $false
        }
        if ($null -ne $gracefulStarted) {
            $now = [DateTime]::UtcNow
            if ([LayerformOrcaWindow]::HasOpenDialog($child, $orcaId)) {
                $closeDialogSeen = $true
                $closeDialogEnded = $null
            } elseif ($closeDialogSeen -and $null -eq $closeDialogEnded) {
                $closeDialogEnded = $now
            }
            $dialogResolved = $null -ne $closeDialogEnded -and ($now - $closeDialogEnded).TotalMilliseconds -ge 1000
            $closeTimedOut = -not $closeDialogSeen -and ($now - $gracefulStarted).TotalSeconds -gt 12
            if ($dialogResolved -or $closeTimedOut) {
                $gracefulStarted = $null
                Send-Event @{ type = 'close-canceled' }
            }
        }
        Start-Sleep -Milliseconds 24
    }

    if ($orca.HasExited -and $child -eq [IntPtr]::Zero -and -not $closeStarted -and -not [LayerformOrcaWindow]::EndOfInput) {
        throw "OrcaSlicer closed during startup (exit code $($orca.ExitCode))."
    }
} catch {
    $failure = $true
    Send-Event @{ type = 'error'; message = $_.Exception.GetBaseException().Message }
} finally {
    if ($null -ne $orca) {
        if (-not $orca.HasExited) {
            [LayerformOrcaWindow]::Close($child)
            $until = [DateTime]::UtcNow.AddSeconds(3)
            while (-not $orca.HasExited -and [DateTime]::UtcNow -lt $until) {
                [LayerformOrcaWindow]::PumpMessages()
                Start-Sleep -Milliseconds 24
            }
            if (-not $orca.HasExited) {
                try { $orca.Kill() } catch [InvalidOperationException] { }
                [void] $orca.WaitForExit(1000)
            }
        }
        $orca.Dispose()
    }
    if ($hostWindow -ne [IntPtr]::Zero) {
        [LayerformOrcaWindow]::RemoveHost($hostWindow)
    }
    Send-Event @{ type = 'closed' }
}
if ($failure) { exit 1 }
