#!/usr/bin/env node
// power.js -- sleep / hibernate / shutdown / restart / close-all for Windows 10.
//
//   node power.js <action...> [options]      (node power.js --help for details)
//
// Actions run left to right, so `close-all shutdown` closes every app
// gracefully and THEN powers off. The chain stops at the first action that
// fails, so a document left with an unsaved-changes prompt is never lost to a
// shutdown that was queued behind it.
//
// Dependency-free: everything goes through binaries that ship with Windows
// (shutdown.exe, taskkill.exe, Windows PowerShell 5.1 + user32 via Add-Type).
// Nothing user-supplied is ever spliced into a command line or a script: the
// PowerShell scripts are constants and their inputs travel in env vars that
// were validated as integers first.
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SYS32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const POWERSHELL = path.join(SYS32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const SHUTDOWN = path.join(SYS32, 'shutdown.exe');
const TASKKILL = path.join(SYS32, 'taskkill.exe');

// ANSI helpers (graceful no-color fallback for non-TTY / NO_COLOR)
const IS_TTY = Boolean(process.stdout.isTTY);
const NO_COLOR = !IS_TTY || process.env.NO_COLOR != null;
const C = NO_COLOR
    ? Object.fromEntries(['reset', 'bold', 'dim', 'green', 'cyan', 'yellow', 'red'].map(k => [k, '']))
    : { reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m', green: '\x1b[32m', cyan: '\x1b[36m', yellow: '\x1b[33m', red: '\x1b[31m' };

const USAGE = `
${C.bold}power.js${C.reset} -- Windows power actions from the command line

${C.bold}Usage${C.reset}
  node power.js <action...> [options]

${C.bold}Actions${C.reset} (run in the order given; "--sleep" style works too)
  close-all    Ask every open application window to close (like clicking X).
               Apps with unsaved work get to show their "Save?" prompt.
  sleep        Suspend to RAM.
  hibernate    Suspend to disk (hibernation must be enabled).
  shutdown     Power off.
  restart      Reboot.

  At most one of sleep/hibernate/shutdown/restart, and it must come last.

${C.bold}Options${C.reset}
  --delay <s>     Count down <s> seconds before starting (Ctrl+C aborts).
  --wait <s>      close-all: how long apps get to close (default 10).
  --exclude a,b   close-all: process names to leave open (e.g. code,spotify).
  -f, --force     close-all: kill apps still open after --wait.
                  shutdown/restart: do not let apps block it (loses unsaved work).
  --log <file>    Markdown log written before every sleep/hibernate/shutdown/
                  restart (default: power-log.md next to power.js).
  -n, --dry-run   Show what would happen; change nothing.
  -h, --help      This text.

${C.bold}Examples${C.reset}
  node power.js sleep
  node power.js shutdown --delay 60
  node power.js close-all --dry-run
  node power.js close-all --exclude code,spotify
  node power.js close-all shutdown          # stops if an app is still asking to save
  node power.js close-all restart --force   # kills stragglers, then reboots

${C.bold}Notes${C.reset}
  close-all never touches the taskbar/desktop, the terminal running this script,
  tray-only apps, or windows on other virtual desktops. Windows of apps running
  as administrator can only be closed when this script is elevated too.
  If the log cannot be written, the power action is NOT performed.

${C.bold}Exit codes${C.reset}
  0 done   1 bad usage / error   2 an action did not complete   130 aborted
`;

class UsageError extends Error {}

const POWER_ACTIONS = new Set(['sleep', 'hibernate', 'shutdown', 'restart']);
const ACTION_ALIASES = {
    'close-all': 'close-all', closeall: 'close-all', 'close-apps': 'close-all',
    sleep: 'sleep', suspend: 'sleep',
    hibernate: 'hibernate',
    shutdown: 'shutdown', poweroff: 'shutdown',
    restart: 'restart', reboot: 'restart',
};

// Never closed by close-all: the Windows shell itself. Explorer is NOT listed
// by process -- File Explorer windows are fair game -- only its shell windows
// are, by class.
const SHELL_PROCESSES = new Set([
    'shellexperiencehost', 'startmenuexperiencehost', 'searchapp', 'searchui',
    'searchhost', 'textinputhost', 'lockapp', 'dwm', 'sihost', 'ctfmon',
]);
const SHELL_CLASSES = new Set(['Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd']);
const CONSOLE_HOSTS = new Set(['conhost', 'openconsole']);

const normName = s => String(s).trim().toLowerCase().replace(/\.exe$/, '');
const sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = (...a) => console.log(...a);
const warn = msg => console.error(`${C.yellow}${msg}${C.reset}`);

function seconds(flag, raw) {
    if (!/^\d+$/.test(raw) || Number(raw) > 86400) throw new UsageError(`${flag} expects whole seconds (0-86400), got "${raw}"`);
    return Number(raw);
}

function parseArgs(argv) {
    const opts = {
        actions: [], delay: 0, wait: 10, force: false, dryRun: false, help: false, exclude: [],
        logFile: path.join(__dirname, 'power-log.md'),
    };
    for (let i = 0; i < argv.length; i++) {
        const eq = argv[i].startsWith('--') ? argv[i].indexOf('=') : -1;
        const flag = eq > 0 ? argv[i].slice(0, eq) : argv[i];
        const inline = eq > 0 ? argv[i].slice(eq + 1) : undefined;
        const value = () => {
            const v = inline !== undefined ? inline : argv[++i];
            if (v === undefined) throw new UsageError(`${flag} needs a value`);
            return v;
        };
        switch (flag) {
            case '-h': case '--help': case '/?': opts.help = true; break;
            case '-f': case '--force': opts.force = true; break;
            case '-n': case '--dry-run': opts.dryRun = true; break;
            case '--delay': opts.delay = seconds(flag, value()); break;
            case '--wait': opts.wait = seconds(flag, value()); break;
            case '--exclude': opts.exclude.push(...value().split(',').map(normName).filter(Boolean)); break;
            case '--log': opts.logFile = path.resolve(value()); break;
            default: {
                const action = ACTION_ALIASES[flag.replace(/^--?/, '').toLowerCase()];
                if (!action) throw new UsageError(`unknown ${flag.startsWith('-') ? 'option' : 'action'} "${flag}"`);
                if (!opts.actions.includes(action)) opts.actions.push(action);
            }
        }
    }
    const power = opts.actions.filter(a => POWER_ACTIONS.has(a));
    if (power.length > 1) throw new UsageError(`pick one of ${power.join(' / ')}`);
    if (power.length && opts.actions[opts.actions.length - 1] !== power[0]) throw new UsageError(`${power[0]} must be the last action`);
    return opts;
}

// -- PowerShell bridge ------------------------------------------------------

// Window enumeration and WM_CLOSE go through user32. Add-Type compiles this
// with the .NET Framework C# 5 compiler, so keep it to C# 5 syntax.
const CSHARP = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public class PcWindow {
    public long Hwnd { get; set; }
    public int Pid { get; set; }
    public string Process { get; set; }
    public string Class { get; set; }
    public string Title { get; set; }
}

public static class PcWin {
    delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder sb, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder sb, int max);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", SetLastError = true)] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);

    const uint GW_OWNER = 4;
    const int GWL_EXSTYLE = -20, WS_EX_TOOLWINDOW = 0x80, WS_EX_APPWINDOW = 0x40000, DWMWA_CLOAKED = 14;
    const uint WM_CLOSE = 0x0010;

    // The Alt+Tab set: visible, not cloaked (suspended UWP frames, other
    // virtual desktops), titled, and either unowned and not a tool window or
    // explicitly flagged as an app window.
    public static List<PcWindow> List() {
        List<PcWindow> found = new List<PcWindow>();
        Dictionary<uint, string> names = new Dictionary<uint, string>();
        EnumWindows(delegate (IntPtr h, IntPtr l) {
            if (!IsWindowVisible(h)) return true;
            int ex = GetWindowLong(h, GWL_EXSTYLE);
            bool owned = GetWindow(h, GW_OWNER) != IntPtr.Zero;
            if ((ex & WS_EX_APPWINDOW) == 0 && (owned || (ex & WS_EX_TOOLWINDOW) != 0)) return true;
            int cloaked;
            if (DwmGetWindowAttribute(h, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0) return true;
            StringBuilder title = new StringBuilder(512);
            GetWindowText(h, title, title.Capacity);
            if (title.Length == 0) return true;
            StringBuilder cls = new StringBuilder(256);
            GetClassName(h, cls, cls.Capacity);
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            string name;
            if (!names.TryGetValue(pid, out name)) {
                try { name = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch { name = ""; }
                names[pid] = name;
            }
            found.Add(new PcWindow { Hwnd = h.ToInt64(), Pid = (int)pid, Process = name, Class = cls.ToString(), Title = title.ToString() });
            return true;
        }, IntPtr.Zero);
        return found;
    }

    public static bool Close(long hwnd) { return PostMessage(new IntPtr(hwnd), WM_CLOSE, IntPtr.Zero, IntPtr.Zero); }

    // A window hidden instead of destroyed (close-to-tray) counts as closed.
    public static bool Open(long hwnd) { IntPtr h = new IntPtr(hwnd); return IsWindow(h) && IsWindowVisible(h); }
}
`;

const PS_PRELUDE = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
].join('\n') + '\n';

const PS_WIN32 = "Add-Type -TypeDefinition @'\n" + CSHARP + "\n'@\n";

const JSON_MARK = '@@JSON@@';

const LIST_SCRIPT = PS_PRELUDE + PS_WIN32 + `
$procs = @(Get-CimInstance Win32_Process | ForEach-Object {
    [pscustomobject]@{ Pid = [int]$_.ProcessId; Parent = [int]$_.ParentProcessId; Name = [string]$_.Name }
})
$out = [pscustomobject]@{ Windows = @([PcWin]::List()); Procs = $procs }
'${JSON_MARK}' + (ConvertTo-Json -InputObject $out -Compress -Depth 4)
`;

// Posts WM_CLOSE to every handle in PC_HWNDS, then polls until they are all
// gone or PC_WAIT seconds pass. Handles that refused the post are reported
// separately (UIPI: an elevated window ignores a non-elevated sender).
const CLOSE_SCRIPT = PS_PRELUDE + PS_WIN32 + `
$handles = @($env:PC_HWNDS -split ',' | Where-Object { $_ } | ForEach-Object { [long]$_ })
$deadline = (Get-Date).AddSeconds([int]$env:PC_WAIT)
$refused = @($handles | Where-Object { -not [PcWin]::Close($_) })
while ($true) {
    $open = @($handles | Where-Object { [PcWin]::Open($_) })
    if ($open.Count -eq 0 -or (Get-Date) -ge $deadline) { break }
    Start-Sleep -Milliseconds 250
}
'${JSON_MARK}' + (ConvertTo-Json -InputObject ([pscustomobject]@{ Refused = $refused; Open = $open }) -Compress)
`;

const suspendScript = mode => PS_PRELUDE + `
Add-Type -AssemblyName System.Windows.Forms
if (-not [System.Windows.Forms.Application]::SetSuspendState('${mode}', $false, $false)) { throw 'Windows refused ${mode}' }
`;

function runPowerShell(script, { env = {}, timeoutSec = 120 } = {}) {
    const r = spawnSync(POWERSHELL,
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true, timeout: timeoutSec * 1000, maxBuffer: 32 * 1024 * 1024 });
    if (r.error) throw new Error(`could not run PowerShell: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`PowerShell failed: ${(r.stderr || r.stdout || '').trim().split(/\r?\n/)[0]}`);
    return r.stdout;
}

function powerShellJson(script, options) {
    const line = runPowerShell(script, options).split(/\r?\n/).find(l => l.includes(JSON_MARK));
    if (!line) throw new Error('PowerShell returned no result');
    return JSON.parse(line.slice(line.indexOf(JSON_MARK) + JSON_MARK.length));
}

// -- close-all ---------------------------------------------------------------

// The processes hosting THIS script (node, cmd/powershell, Windows Terminal,
// VS Code, ...) plus their console hosts -- closing those would kill us
// mid-run. explorer.exe is skipped: it is the parent of anything launched by
// double-click, and its File Explorer windows should still close.
function hostPids(procs) {
    const byPid = new Map(procs.map(p => [p.Pid, p]));
    const keep = new Set();
    const seen = new Set();
    for (let p = byPid.get(process.pid); p && !seen.has(p.Pid); p = byPid.get(p.Parent)) {
        seen.add(p.Pid);
        if (normName(p.Name) !== 'explorer') keep.add(p.Pid);
    }
    for (const p of procs) if (keep.has(p.Parent) && CONSOLE_HOSTS.has(normName(p.Name))) keep.add(p.Pid);
    return keep;
}

function printWindows(windows) {
    const width = Math.max(7, ...windows.map(w => w.Process.length));
    for (const w of windows) {
        const title = w.Title.length > 70 ? w.Title.slice(0, 69) + '\u2026' : w.Title;
        log(`  ${C.dim}${String(w.Pid).padStart(6)}${C.reset}  ${C.cyan}${w.Process.padEnd(width)}${C.reset}  ${title}`);
    }
}

function killProcess(pid) {
    const r = spawnSync(TASKKILL, ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
    return r.status === 0 ? null : ((r.stderr || r.stdout || '').trim().split(/\r?\n/)[0] || `exit ${r.status}`);
}

async function closeAll(opts, state) {
    const { Windows, Procs } = powerShellJson(LIST_SCRIPT);
    const hosts = hostPids(Procs);
    const skip = new Set([...SHELL_PROCESSES, ...opts.exclude]);
    const targets = Windows.filter(w => w.Process && !hosts.has(w.Pid) && !skip.has(normName(w.Process)) && !SHELL_CLASSES.has(w.Class));

    if (!targets.length) {
        log(`${C.green}close-all:${C.reset} no application windows open`);
        state.closed = 'none open';
        return true;
    }
    const appCount = new Set(targets.map(w => w.Pid)).size;
    log(`${C.bold}close-all:${C.reset} ${targets.length} window(s) in ${appCount} app(s)`);
    printWindows(targets);
    if (opts.dryRun) {
        log(`${C.dim}(dry run -- nothing closed)${C.reset}`);
        state.closed = `would close ${targets.length}`;
        return true;
    }

    log(`${C.dim}asked them to close; waiting up to ${opts.wait}s...${C.reset}`);
    const result = powerShellJson(CLOSE_SCRIPT, {
        env: { PC_HWNDS: targets.map(w => w.Hwnd).join(','), PC_WAIT: String(opts.wait) },
        timeoutSec: opts.wait + 120,
    });
    const refused = new Set(result.Refused);
    const open = targets.filter(w => result.Open.includes(w.Hwnd));
    log(`${C.green}closed ${targets.length - open.length} of ${targets.length} window(s)${C.reset}`);
    state.closed = `${targets.length - open.length}/${targets.length} windows`;
    if (!open.length) return true;

    const blocked = open.filter(w => refused.has(w.Hwnd));
    if (blocked.length) warn(`${blocked.length} window(s) ignored the request -- likely running as administrator; run this elevated to close them`);

    if (!opts.force) {
        warn(`still open (unsaved work or a prompt waiting?):`);
        printWindows(open);
        warn('re-run with --force to kill them');
        return false;
    }
    const killed = [];
    for (const pid of new Set(open.map(w => w.Pid))) {
        const name = open.find(w => w.Pid === pid).Process;
        const err = killProcess(pid);
        if (err) warn(`  could not kill ${name} (${pid}): ${err}`);
        else {
            killed.push(name);
            log(`  ${C.red}killed${C.reset} ${name} (${pid})`);
        }
    }
    if (killed.length) state.closed += `, killed ${killed.join(', ')}`;
    return killed.length === new Set(open.map(w => w.Pid)).size;
}

// -- power log ---------------------------------------------------------------

const LOG_HEADER = [
    '# Power log',
    '',
    'Written by power.js just before each sleep / hibernate / shutdown / restart,',
    'so the last row is the moment the machine went down. Times are local.',
    '',
    '| When | Action | Forced | Requested | Closed first | Machine |',
    '|---|---|---|---|---|---|',
    '',
].join('\n');

function timestamp(d = new Date()) {
    const p = n => String(n).padStart(2, '0');
    const off = -d.getTimezoneOffset();
    const zone = `${off < 0 ? '-' : '+'}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${zone}`;
}

const mdCell = s => String(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

// Appends one row and fsyncs before returning, so a sleep that ends in a power
// cut cannot take the entry with it. A failed write blocks the action: the log
// is the reason to go through this script instead of the Start menu.
function logPowerEvent(action, opts, state) {
    const requested = opts.actions.join(' ') + (opts.delay ? ` (after ${opts.delay}s delay)` : '');
    const cells = [timestamp(), `**${action}**`, opts.force ? 'yes' : 'no', requested, state.closed, os.hostname()];
    const row = `| ${cells.map(mdCell).join(' | ')} |\n`;
    if (opts.dryRun) {
        log(`${C.dim}(dry run) would log to ${opts.logFile}:\n  ${row.trim()}${C.reset}`);
        return true;
    }
    let fd;
    try {
        fs.mkdirSync(path.dirname(opts.logFile), { recursive: true });
        fd = fs.openSync(opts.logFile, 'a');
        fs.writeSync(fd, (fs.fstatSync(fd).size === 0 ? LOG_HEADER : '') + row);
        fs.fsyncSync(fd);
    } catch (err) {
        warn(`could not write ${opts.logFile}: ${err.message} -- not going to ${action}`);
        return false;
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
    log(`${C.dim}logged to ${opts.logFile}${C.reset}`);
    return true;
}

// -- power actions -----------------------------------------------------------

function suspend(mode, label) {
    return (opts, state) => {
        log(`${C.bold}${label}${C.reset}`);
        if (!logPowerEvent(label, opts, state)) return false;
        if (opts.dryRun) {
            log(`${C.dim}(dry run) SetSuspendState('${mode}')${C.reset}`);
            return true;
        }
        try {
            runPowerShell(suspendScript(mode));
        } catch (err) {
            warn(`${label} failed: ${err.message}`);
            if (mode === 'Hibernate') warn('hibernation may be disabled -- enable it (as admin) with: powercfg /hibernate on');
            return false;
        }
        return true;
    };
}

function shutdownExe(flag, label) {
    return (opts, state) => {
        const args = [flag, '/t', '0', ...(opts.force ? ['/f'] : [])];
        log(`${C.bold}${label}${C.reset}${opts.force ? ' (forced)' : ''}`);
        if (!logPowerEvent(label, opts, state)) return false;
        if (opts.dryRun) {
            log(`${C.dim}(dry run) shutdown.exe ${args.join(' ')}${C.reset}`);
            return true;
        }
        const r = spawnSync(SHUTDOWN, args, { encoding: 'utf8', windowsHide: true });
        if (r.status === 0) return true;
        warn(`${label} failed: ${(r.stderr || r.stdout || (r.error && r.error.message) || `exit ${r.status}`).trim()}`);
        return false;
    };
}

const RUN = {
    'close-all': closeAll,
    sleep: suspend('Suspend', 'sleep'),
    hibernate: suspend('Hibernate', 'hibernate'),
    shutdown: shutdownExe('/s', 'shutdown'),
    restart: shutdownExe('/r', 'restart'),
};

async function countdown(sec, what) {
    if (!IS_TTY) {
        log(`${what} in ${sec}s`);
        return sleepMs(sec * 1000);
    }
    for (let s = sec; s > 0; s--) {
        process.stdout.write(`\r${C.yellow}${what} in ${s}s${C.reset} -- Ctrl+C to abort   `);
        await sleepMs(1000);
    }
    process.stdout.write('\r' + ' '.repeat(what.length + 40) + '\r');
}

async function main() {
    let opts;
    try {
        opts = parseArgs(process.argv.slice(2));
    } catch (err) {
        if (!(err instanceof UsageError)) throw err;
        console.error(`${C.red}error:${C.reset} ${err.message}  (see --help)`);
        return 1;
    }
    if (opts.help || !opts.actions.length) {
        log(USAGE);
        return opts.help ? 0 : 1;
    }
    if (process.platform !== 'win32') {
        console.error(`${C.red}error:${C.reset} power.js only runs on Windows (this is ${process.platform})`);
        return 1;
    }
    process.on('SIGINT', () => {
        log(`\n${C.yellow}aborted${C.reset}`);
        process.exit(130);
    });

    if (opts.delay && !opts.dryRun) await countdown(opts.delay, opts.actions.join(' + '));
    const state = { closed: '-' };
    for (const action of opts.actions) {
        if (!(await RUN[action](opts, state))) {
            const rest = opts.actions.slice(opts.actions.indexOf(action) + 1);
            if (rest.length) warn(`stopping -- not continuing to ${rest.join(', ')}`);
            return 2;
        }
    }
    return 0;
}

main().then(code => { process.exitCode = code; }, err => {
    console.error(`${C.red}error:${C.reset} ${err.message}`);
    process.exitCode = 1;
});
