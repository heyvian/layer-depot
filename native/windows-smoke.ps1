[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string] $Executable,
    [string] $Launcher,
    [string] $ProfilePreset,
    [ValidateRange(10, 240)]
    [int] $TimeoutSeconds = 90
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    throw 'The native window smoke test requires Windows.'
}
if (-not [Environment]::UserInteractive) {
    throw 'The native window smoke test requires a Windows runner with an interactive desktop.'
}

if (-not ('LayerDepotNativeSmoke' -as [type])) {
    Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class LayerDepotNativeSmoke
{
    private const uint GW_OWNER = 4;
    private const int GWL_STYLE = -16;
    private const int GWL_EXSTYLE = -20;
    private const uint WS_THICKFRAME = 0x00040000;
    private const uint WS_EX_TOOLWINDOW = 0x00000080;
    private const uint DWMWA_CLOAKED = 14;
    private const uint DESKTOP_READOBJECTS = 0x0001;
    private const uint SMTO_ABORTIFHUNG = 0x0002;
    private const uint SMTO_ERRORONEXIT = 0x0020;

    public sealed class Window
    {
        public IntPtr Handle;
        public uint ProcessId;
        public string Title;
        public string ClassName;
        public int Width;
        public int Height;
        public int VisibleChildren;
        public bool Visible;
        public bool Enabled;
        public bool OnScreen;
        public bool NormalWindow;
        public bool MainFrame;
        public bool BlockingDialog;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Point
    {
        public int X;
        public int Y;
    }

    private delegate bool WindowCallback(IntPtr handle, IntPtr data);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(WindowCallback callback, IntPtr data);

    [DllImport("user32.dll")]
    private static extern bool EnumChildWindows(IntPtr parent, WindowCallback callback, IntPtr data);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool IsWindowEnabled(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr window, out Rect rect);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromPoint(Point point, uint flags);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr window, uint command);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    private static extern int GetWindowLong(IntPtr window, int index);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder value, int length);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr window, StringBuilder value, int length);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam,
        IntPtr lParam, uint flags, uint timeoutMilliseconds, out UIntPtr result);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);

    [DllImport("user32.dll")]
    private static extern bool CloseDesktop(IntPtr desktop);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr window, uint attribute, out int value, int size);

    public static bool HasInputDesktop()
    {
        IntPtr desktop = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
        if (desktop == IntPtr.Zero) return false;
        CloseDesktop(desktop);
        return true;
    }

    public static Window[] WindowsFor(uint[] processes)
    {
        HashSet<uint> included = new HashSet<uint>(processes);
        List<Window> windows = new List<Window>();
        EnumWindows(delegate(IntPtr handle, IntPtr data)
        {
            uint ownerProcess;
            GetWindowThreadProcessId(handle, out ownerProcess);
            if (!included.Contains(ownerProcess)) return true;

            Rect rect;
            if (!GetWindowRect(handle, out rect)) return true;
            StringBuilder title = new StringBuilder(512);
            StringBuilder name = new StringBuilder(256);
            GetWindowText(handle, title, title.Capacity);
            GetClassName(handle, name, name.Capacity);

            Window item = new Window();
            item.Handle = handle;
            item.ProcessId = ownerProcess;
            item.Title = title.ToString();
            item.ClassName = name.ToString();
            item.Width = rect.Right - rect.Left;
            item.Height = rect.Bottom - rect.Top;
            item.Visible = IsWindowVisible(handle) && !IsIconic(handle);
            item.Enabled = IsWindowEnabled(handle);

            int cloaked;
            bool isCloaked = DwmGetWindowAttribute(handle, DWMWA_CLOAKED, out cloaked, sizeof(int)) == 0 && cloaked != 0;
            Point center = new Point { X = rect.Left + item.Width / 2, Y = rect.Top + item.Height / 2 };
            item.OnScreen = item.Visible && !isCloaked && MonitorFromPoint(center, 0) != IntPtr.Zero;
            bool ownerless = GetWindow(handle, GW_OWNER) == IntPtr.Zero;
            uint style = unchecked((uint)GetWindowLong(handle, GWL_STYLE));
            uint extendedStyle = unchecked((uint)GetWindowLong(handle, GWL_EXSTYLE));
            bool auxiliaryTitle = IsAuxiliaryTitle(item.Title);
            bool wxFrame = item.ClassName.StartsWith("wxWindow", StringComparison.Ordinal);
            item.NormalWindow = item.OnScreen && ownerless && !auxiliaryTitle && item.ClassName != "#32770"
                && (extendedStyle & WS_EX_TOOLWINDOW) == 0 && item.Width >= 320 && item.Height >= 240;
            bool plausibleMainFrame = item.NormalWindow && item.Enabled && wxFrame && (style & WS_THICKFRAME) != 0
                && item.Width >= 640 && item.Height >= 400;

            if (plausibleMainFrame)
                item.VisibleChildren = CountVisibleChildren(handle);
            item.MainFrame = plausibleMainFrame && item.VisibleChildren >= 6;
            item.BlockingDialog = item.OnScreen && item.Width >= 150 && item.Height >= 80
                && (item.ClassName == "#32770" || auxiliaryTitle || !ownerless);
            windows.Add(item);
            return true;
        }, IntPtr.Zero);
        return windows.ToArray();
    }

    private static bool IsAuxiliaryTitle(string title)
    {
        return title.IndexOf("splash", StringComparison.OrdinalIgnoreCase) >= 0
            || title.IndexOf("wizard", StringComparison.OrdinalIgnoreCase) >= 0
            || title.IndexOf("configuration", StringComparison.OrdinalIgnoreCase) >= 0
            || title.IndexOf("settings", StringComparison.OrdinalIgnoreCase) >= 0
            || title.IndexOf("preferences", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    private static int CountVisibleChildren(IntPtr window)
    {
        int count = 0;
        EnumChildWindows(window, delegate(IntPtr child, IntPtr data)
        {
            Rect rect;
            if (IsWindowVisible(child) && GetWindowRect(child, out rect)
                && rect.Right - rect.Left >= 8 && rect.Bottom - rect.Top >= 8)
                count++;
            return true;
        }, IntPtr.Zero);
        return count;
    }

    public static bool Responds(IntPtr window)
    {
        UIntPtr result;
        return SendMessageTimeout(window, 0, UIntPtr.Zero, IntPtr.Zero,
            SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT, 400, out result) != IntPtr.Zero;
    }
}
'@
}

if (-not [LayerDepotNativeSmoke]::HasInputDesktop()) {
    throw 'No Windows input desktop is accessible. Run the native smoke job in an interactive Windows session.'
}

$program = (Resolve-Path -LiteralPath $Executable).Path
$launcherPath = if ($Launcher) { (Resolve-Path -LiteralPath $Launcher).Path } else { $null }
$appDirectory = [IO.Path]::GetDirectoryName($program)
$machinePreset = if ($ProfilePreset) { (Resolve-Path -LiteralPath $ProfilePreset).Path }
    else { Join-Path $appDirectory 'resources/profiles/Prusa/machine/Prusa MINI 0.4 nozzle.json' }
if (-not (Test-Path -LiteralPath $machinePreset -PathType Leaf)) {
    throw 'The raw Prusa MINI profile is unavailable. Pass -ProfilePreset when the installed profiles are cached.'
}

$machine = Get-Content -Raw -LiteralPath $machinePreset | ConvertFrom-Json
$filament = @($machine.default_filament_profile)[0]
$smokeDirectory = Join-Path ([IO.Path]::GetTempPath()) ('layer-depot-native-smoke-' + [Guid]::NewGuid().ToString('N'))
$profile = Join-Path $smokeDirectory 'profile'
$stdout = Join-Path $smokeDirectory 'stdout.txt'
$stderr = Join-Path $smokeDirectory 'stderr.txt'
$process = $null
$bootstrap = $null
$windows = @()

function Get-SmokeDescendants([uint32] $RootId) {
    # Use a single process snapshot per sample. Only descendants of this launch enter the smoke checks.
    $snapshot = Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, Name
    $seen = [Collections.Generic.HashSet[uint32]]::new()
    [void] $seen.Add($RootId)
    do {
        $previousCount = $seen.Count
        foreach ($entry in $snapshot) {
            if ($seen.Contains($entry.ParentProcessId) -and $seen.Add($entry.ProcessId)) { $entry }
        }
    } while ($seen.Count -gt $previousCount)
}

function Find-SmokeChild([int] $ParentId) {
    $children = Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId = $ParentId"
    foreach ($child in $children) {
        if (![string]::Equals($child.ExecutablePath, $program, [StringComparison]::OrdinalIgnoreCase) -or
            !$child.CommandLine -or $child.CommandLine.IndexOf($profile, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
            continue
        }
        $instance = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
        if ($null -ne $instance) { return $instance }
    }
    return $null
}

function Stop-SmokeProcess([Diagnostics.Process] $Instance) {
    try {
        if (-not $Instance.HasExited) {
            [void] $Instance.CloseMainWindow()
            if (-not $Instance.WaitForExit(5000)) {
                $Instance.Kill()
                [void] $Instance.WaitForExit(5000)
            }
        }
    } catch {
        Write-Warning "Could not stop the native smoke-test process: $($_.Exception.Message)"
    } finally {
        $Instance.Dispose()
    }
}

try {
    [void] [IO.Directory]::CreateDirectory($profile)
    # Use generated settings and a packaged MINI preset so first-run setup is not the window under test.
    $settings = @{
        app = @{
            version = '2.5.3.0'
            user_mode = 'simple'
            language = 'en_US'
            single_instance = $false
            show_hints = $false
            show_splash_screen = $false
            stealth_mode = $true
            sync_user_preset = $false
            sync_system_preset = $false
            remember_print_action = $true
            last_print_action = 'stream_to_printer'
        }
        firstguide = @{ finish = $true }
        models = @(@{ vendor = 'Prusa'; model = $machine.printer_model; nozzle_diameter = $machine.printer_variant })
        filaments = @($filament)
        presets = @{ machine = $machine.name }
        orca_presets = @(@{
            machine = $machine.name
            process = $machine.default_print_profile
            filament = $filament
        })
    }
    $utf8 = [Text.UTF8Encoding]::new($false)
    [IO.File]::WriteAllText((Join-Path $profile 'OrcaSlicer.conf'), ($settings | ConvertTo-Json -Depth 6), $utf8)

    $arguments = @{
        ArgumentList = '--datadir "{0}"' -f $profile
        WindowStyle = 'Normal'
        PassThru = $true
        RedirectStandardOutput = $stdout
        RedirectStandardError = $stderr
    }
    if ($launcherPath) {
        $bootstrap = Start-Process -FilePath $launcherPath -WorkingDirectory ([IO.Path]::GetDirectoryName($launcherPath)) @arguments
    } else {
        $process = Start-Process -FilePath $program -WorkingDirectory $appDirectory @arguments
    }
    $rootId = if ($null -ne $bootstrap) { $bootstrap.Id } else { $process.Id }
    $orcaImageNames = @([IO.Path]::GetFileName($program), 'orca-slicer.exe', 'OrcaSlicer.exe')
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $candidate = [IntPtr]::Zero
    $candidateSince = 0.0

    while ($watch.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
        $descendants = @(Get-SmokeDescendants $rootId)
        if ($null -eq $process) {
            if ($bootstrap.HasExited -and $bootstrap.ExitCode -ne 0) {
                throw ('Layer Depot.exe exited before launching the expected native executable. Exit code 0x{0:X8}.' -f $bootstrap.ExitCode)
            }
            $process = Find-SmokeChild $rootId
            if ($null -ne $process) {
                Write-Output "Layer Depot.exe launched the expected versioned app (PID $($process.Id))."
            }
        }

        $processIds = @($rootId) + @($descendants | ForEach-Object { $_.ProcessId })
        if ($null -ne $process) { $processIds += $process.Id }
        $windows = [LayerDepotNativeSmoke]::WindowsFor([uint32[]] $processIds)
        $additionalOrca = $descendants | Where-Object {
            $_.Name -in $orcaImageNames -and ($null -eq $process -or $_.ProcessId -ne $process.Id)
        } | Select-Object -First 1
        if ($null -ne $additionalOrca) {
            throw "The native startup launched an additional Orca process $($additionalOrca.Name) (PID $($additionalOrca.ProcessId))."
        }
        $normal = @($windows | Where-Object { $_.NormalWindow })
        $otherWindow = $normal | Where-Object { $null -eq $process -or $_.ProcessId -ne $process.Id } | Select-Object -First 1
        if ($null -ne $otherWindow) {
            throw "The native startup opened a separate app window '$($otherWindow.Title)' (PID $($otherWindow.ProcessId))."
        }
        if ($normal.Count -gt 1) {
            throw "The versioned Layer Depot process opened $($normal.Count) normal app windows."
        }
        if ($null -eq $process) {
            Start-Sleep -Milliseconds 300
            continue
        }
        if ($process.HasExited) {
            throw ('The native app exited before opening its main window. Exit code 0x{0:X8}.' -f $process.ExitCode)
        }

        $active = $normal | Where-Object { $_.MainFrame -and $_.Title -like '*Layer Depot*' }
        $blocked = $windows | Where-Object { $_.BlockingDialog } | Select-Object -First 1
        if ($null -eq $active -or $null -ne $blocked -or -not [LayerDepotNativeSmoke]::Responds($active.Handle)) {
            $candidate = [IntPtr]::Zero
        } elseif ($candidate -ne $active.Handle) {
            $candidate = $active.Handle
            $candidateSince = $watch.Elapsed.TotalSeconds
        } elseif ($watch.Elapsed.TotalSeconds - $candidateSince -ge 2.0) {
            Write-Output ('Verified exactly one normal app window, the responsive native Layer Depot frame "{0}" ({1} x {2}, {3} visible controls, PID {4}).' -f
                $active.Title, $active.Width, $active.Height, $active.VisibleChildren, $process.Id)
            return
        }
        Start-Sleep -Milliseconds 175
    }
    if ($null -eq $process) {
        throw "Layer Depot.exe did not launch the expected versioned app with the isolated profile within $TimeoutSeconds seconds."
    }
    throw "The native app did not show a single usable Layer Depot main window within $TimeoutSeconds seconds."
} catch {
    foreach ($window in ($windows | Where-Object { $_.Visible } | Select-Object -First 12)) {
        Write-Warning ('Observed window "{0}" ({1}, {2} x {3}, enabled={4}, on-screen={5}, visible controls={6}, dialog={7}, PID={8}, normal={9}).' -f
            $window.Title, $window.ClassName, $window.Width, $window.Height, $window.Enabled,
            $window.OnScreen, $window.VisibleChildren, $window.BlockingDialog, $window.ProcessId, $window.NormalWindow)
    }
    foreach ($log in @($stdout, $stderr)) {
        if (Test-Path -LiteralPath $log -PathType Leaf) { Get-Content -LiteralPath $log -Tail 12 | Write-Warning }
    }
    $profileLog = Get-ChildItem -LiteralPath (Join-Path $profile 'log') -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($null -ne $profileLog) {
        Get-Content -LiteralPath $profileLog.FullName -Tail 12 -ErrorAction SilentlyContinue | Write-Warning
    }
    throw
} finally {
    if ($null -ne $bootstrap) {
        $bootPid = $bootstrap.Id
        Stop-SmokeProcess $bootstrap
        if ($null -eq $process) {
            try { $process = Find-SmokeChild $bootPid }
            catch { Write-Warning "Could not inspect the bootstrap's smoke-test child: $($_.Exception.Message)" }
        }
    }
    if ($null -ne $process) { Stop-SmokeProcess $process }
    if (Test-Path -LiteralPath $smokeDirectory) {
        Remove-Item -LiteralPath $smokeDirectory -Recurse -Force -ErrorAction SilentlyContinue
    }
}
