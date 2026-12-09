/**
 * bridge.js
 * Spawns and manages a single persistent Windows C# worker (via PowerShell)
 * that speaks:
 *   1. Sony MDR v2 Bluetooth RFCOMM (ws2_32.dll AF_BTH socket to UUID
 *      956C7B26-D49A-4BA8-B03F-B17D393CB6E2) for real-time ANC / Ambient / Off,
 *      20-step Ambient level + Voice Focus, 6-band hardware EQ + Clear Bass,
 *      exact 1% battery + firmware readout, and instant earcup button NTFY sync.
 *   2. Real-Time Android-Style Sony Voice DSP Pre-Amp Bridge:
 *      Captures 16 kHz mono float audio from Headset (WH-CH720N Hands-Free AG Audio)
 *      whenever any app records from Virtual Mic, applies a 100 Hz high-pass filter,
 *      +4.5 dB speech presence shelf, smooth noise gate, +22 dB digital pre-amp +
 *      soft tanh limiter, upsamples 3x to 48,000 Hz 2-channel Stereo s16le, and
 *      feeds the kernel Virtual Mic (\\.\AudioRelayVirtualMicDeviceLink).
 *      The instant recording stops, it immediately releases the HFP Capture COM
 *      handle so the headphones return to HD Stereo without lingering in HFP mode.
 *   3. Windows 10 CoreAudio COM (IMMDeviceEnumerator, IPolicyConfig,
 *      IAudioSessionManager2, IAudioEndpointVolume) + BluetoothApis.dll reconnect.
 *
 * When stopped or when the parent process exits, the worker cleanly closes all
 * handles and restores default playback & capture back to normal.
 */

const { spawn } = require('child_process');
const EventEmitter = require('events');

const CSHARP_SOURCE = `
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
public class MMDeviceEnumeratorComObject { }

[ComImport, Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9")]
public class PolicyConfigClientComObject { }

[Guid("F8679F50-850A-41CF-9C72-430F290290C8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IPolicyConfig {
    int GetMixFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, out IntPtr ppFormat);
    int GetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bDefault, out IntPtr ppFormat);
    int ResetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName);
    int SetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr pEndpointFormat, IntPtr MixFormat);
    int GetProcessingPeriod([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bDefault, out long pmftDefaultPeriod, out long pmftMinimumPeriod);
    int SetProcessingPeriod([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, ref long pmftPeriod);
    int GetShareMode([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, out IntPtr pMode);
    int SetShareMode([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr mode);
    int GetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bFxStore, IntPtr key, out IntPtr pv);
    int SetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bFxStore, IntPtr key, IntPtr pv);
    int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int role);
    int SetEndpointVisibility([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bVisible);
}

[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IMMDeviceCollection ppDevices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
    int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string pwstrId, out IMMDevice ppDevice);
}

[Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceCollection {
    int GetCount(out uint pcDevices);
    int Item(uint nDevice, out IMMDevice ppDevice);
}

[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDevice {
    int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
    int OpenPropertyStore(int stgmAccess, out IPropertyStore ppProperties);
    int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
    int GetState(out int pdwState);
}

[Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IPropertyStore {
    int GetCount(out uint cProps);
    int GetAt(uint iProp, out PROPERTYKEY pkey);
    int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
}

[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioEndpointVolume {
    int RegisterControlChangeNotify(IntPtr pNotify);
    int UnregisterControlChangeNotify(IntPtr pNotify);
    int GetChannelCount(out uint pnChannelCount);
    int SetMasterVolumeLevel(float fLevelDB, ref Guid pguidEventContext);
    int SetMasterVolumeLevelScalar(float fLevel, ref Guid pguidEventContext);
    int GetMasterVolumeLevel(out float pfLevelDB);
    int GetMasterVolumeLevelScalar(out float pfLevel);
    int SetChannelVolumeLevel(uint nChannel, float fLevelDB, ref Guid pguidEventContext);
    int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, ref Guid pguidEventContext);
    int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
    int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid pguidEventContext);
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
}

[Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioClient {
    int Initialize(int ShareMode, uint StreamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, IntPtr AudioSessionGuid);
    int GetBufferSize(out uint pNumBufferFrames);
    int GetStreamLatency(out long phnsLatency);
    int GetCurrentPadding(out uint pNumPaddingFrames);
    int IsFormatSupported(int ShareMode, IntPtr pFormat, out IntPtr ppClosestMatch);
    int GetMixFormat(out IntPtr ppDeviceFormat);
    int GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);
    int Start();
    int Stop();
    int Reset();
    int SetEventHandle(IntPtr eventHandle);
    int GetService(ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
}

[Guid("726778CD-F60A-4eda-82DE-E47610CD78AA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioClient2 {
    int Initialize(int ShareMode, uint StreamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, IntPtr AudioSessionGuid);
    int GetBufferSize(out uint pNumBufferFrames);
    int GetStreamLatency(out long phnsLatency);
    int GetCurrentPadding(out uint pNumPaddingFrames);
    int IsFormatSupported(int ShareMode, IntPtr pFormat, out IntPtr ppClosestMatch);
    int GetMixFormat(out IntPtr ppDeviceFormat);
    int GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);
    int Start();
    int Stop();
    int Reset();
    int SetEventHandle(IntPtr eventHandle);
    int GetService(ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
    int IsOffloadCapable(int Category, out int pbOffloadCapable);
    int SetClientProperties(ref AudioClientProperties pProperties);
}

[StructLayout(LayoutKind.Sequential)]
public struct AudioClientProperties {
    public uint cbSize;
    public int bIsOffload;
    public int eCategory;
    public int Options;
}

public class Biquad {
    public float b0, b1, b2, a1, a2;
    public float x1, x2, y1, y2;

    public static Biquad Make(string type, double freq, double sr, double Q, double gainDb) {
        double w0 = 2.0 * Math.PI * freq / sr;
        double cosw0 = Math.Cos(w0);
        double sinw0 = Math.Sin(w0);
        double alpha = sinw0 / (2.0 * Q);
        double A = Math.Pow(10.0, gainDb / 40.0);
        double b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
        if (type == "lp") {
            b0 = (1.0 - cosw0) * 0.5;
            b1 = 1.0 - cosw0;
            b2 = (1.0 - cosw0) * 0.5;
            a0 = 1.0 + alpha;
            a1 = -2.0 * cosw0;
            a2 = 1.0 - alpha;
        } else if (type == "hp") {
            b0 = (1.0 + cosw0) * 0.5;
            b1 = -(1.0 + cosw0);
            b2 = (1.0 + cosw0) * 0.5;
            a0 = 1.0 + alpha;
            a1 = -2.0 * cosw0;
            a2 = 1.0 - alpha;
        } else if (type == "peak") {
            b0 = 1.0 + alpha * A;
            b1 = -2.0 * cosw0;
            b2 = 1.0 - alpha * A;
            a0 = 1.0 + alpha / A;
            a1 = -2.0 * cosw0;
            a2 = 1.0 - alpha / A;
        } else if (type == "bp") {
            b0 = alpha;
            b1 = 0.0;
            b2 = -alpha;
            a0 = 1.0 + alpha;
            a1 = -2.0 * cosw0;
            a2 = 1.0 - alpha;
        }
        Biquad f = new Biquad();
        f.b0 = (float)(b0 / a0);
        f.b1 = (float)(b1 / a0);
        f.b2 = (float)(b2 / a0);
        f.a1 = (float)(a1 / a0);
        f.a2 = (float)(a2 / a0);
        return f;
    }

    public float Step(float x) {
        float y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1;
        x1 = x;
        y2 = y1;
        y1 = y;
        return y;
    }
}

[Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioCaptureClient {
    int GetBuffer(out IntPtr ppData, out uint pNumFramesToRead, out uint pdwFlags, out ulong pu64DevicePosition, out ulong pu64QPCPosition);
    int ReleaseBuffer(uint NumFramesRead);
    int GetNextPacketSize(out uint pNumFramesInNextPacket);
}

[Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioSessionManager2 {
    int GetAudioSessionControl(IntPtr AudioSessionGuid, uint StreamFlags, out IntPtr SessionControl);
    int GetSimpleAudioVolume(IntPtr AudioSessionGuid, uint StreamFlags, out IntPtr AudioVolume);
    int GetSessionEnumerator(out IAudioSessionEnumerator SessionEnum);
}

[Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioSessionEnumerator {
    int GetCount(out int SessionCount);
    int GetSession(int SessionCount, out IAudioSessionControl Session);
}

[Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioSessionControl {
    int GetState(out int pRetVal);
    int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
}

[Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioSessionControl2 {
    int GetState(out int pRetVal);
    int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
    int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string Value, IntPtr EventContext);
    int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
    int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string Value, IntPtr EventContext);
    int GetGroupingParam(out Guid pRetVal);
    int SetGroupingParam(ref Guid Override, IntPtr EventContext);
    int RegisterAudioSessionNotification(IntPtr NewNotifications);
    int UnregisterAudioSessionNotification(IntPtr NewNotifications);
    int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
    int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
    int GetProcessId(out uint pRetVal);
    int IsSystemSoundsSession();
    int SetDuckingPreference(int optOut);
}

[StructLayout(LayoutKind.Sequential, Pack = 4)]
public struct PROPERTYKEY { public Guid fmtid; public uint pid; }

[StructLayout(LayoutKind.Sequential)]
public struct PROPVARIANT { public ushort vt, r1, r2, r3; public IntPtr p1, p2; }

[StructLayout(LayoutKind.Sequential, Pack = 1)]
public struct WAVEFORMATEX {
    public ushort wFormatTag;
    public ushort nChannels;
    public uint nSamplesPerSec;
    public uint nAvgBytesPerSec;
    public ushort nBlockAlign;
    public ushort wBitsPerSample;
    public ushort cbSize;
}

public static class SonyDaemon {
    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    public struct SOCKADDR_BTH {
        public ushort addressFamily;
        public ulong btAddr;
        public Guid serviceClassId;
        public uint port;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct WSADATA {
        public ushort wVersion;
        public ushort wHighVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 257)] public string szDescription;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 129)] public string szSystemStatus;
        public ushort iMaxSockets;
        public ushort iMaxUdpDg;
        public IntPtr lpVendorInfo;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct BLUETOOTH_DEVICE_INFO {
        public uint dwSize;
        public ulong Address;
        public uint ulClassofDevice;
        public int fConnected;
        public int fRemembered;
        public int fAuthenticated;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)] public byte[] stLastSeen;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)] public byte[] stLastUsed;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 248)] public string szName;
    }

    [DllImport("ws2_32.dll")] public static extern int WSAStartup(ushort v, out WSADATA d);
    [DllImport("ws2_32.dll")] public static extern IntPtr socket(int af, int type, int proto);
    [DllImport("ws2_32.dll")] public static extern int connect(IntPtr s, ref SOCKADDR_BTH name, int namelen);
    [DllImport("ws2_32.dll")] public static extern int send(IntPtr s, byte[] buf, int len, int flags);
    [DllImport("ws2_32.dll")] public static extern int recv(IntPtr s, byte[] buf, int len, int flags);
    [DllImport("ws2_32.dll")] public static extern int setsockopt(IntPtr s, int level, int optname, ref int optval, int optlen);
    [DllImport("ws2_32.dll")] public static extern int closesocket(IntPtr s);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool DeviceIoControl(IntPtr hDevice, uint dwIoControlCode, byte[] lpInBuffer, uint nInBufferSize, byte[] lpOutBuffer, uint nOutBufferSize, out uint lpBytesReturned, IntPtr lpOverlapped);
    [DllImport("kernel32.dll")]
    public static extern bool CloseHandle(IntPtr hObject);

    [DllImport("BluetoothApis.dll", SetLastError = true)]
    public static extern int BluetoothGetDeviceInfo(IntPtr hRadio, ref BLUETOOTH_DEVICE_INFO pbtdi);
    [DllImport("BluetoothApis.dll", SetLastError = true)]
    public static extern int BluetoothSetServiceState(IntPtr hRadio, ref BLUETOOTH_DEVICE_INFO pbtdi, ref Guid pGuidService, uint dwServiceFlags);

    [DllImport("winmm.dll")]
    public static extern uint timeBeginPeriod(uint uPeriod);
    [DllImport("winmm.dll")]
    public static extern uint timeEndPeriod(uint uPeriod);

    public static volatile bool Running = true;
    public static volatile bool RfcommEnabled = true;
    public static ulong TargetBtAddr = 0xE498E0172F5EUL;
    public static int SelfPid = Process.GetCurrentProcess().Id;

    // Routing & DSP configuration
    public static volatile string RoutingMode = "smart-auto"; // "smart-auto" | "hd-lock" | "force-call" | "manual"
    public static volatile string PreferredExtMicId = "";
    public static volatile bool AutoBoostCallMic = true;
    public static volatile int MicBoostDb = 22; // +22 dB reference target for WebRTC-style Speech AGC
    public static volatile bool DspFeedRequested = false;
    public static volatile bool DspStreamOpen = false;
    public static volatile int MicPeakPct = 0;

    // Tracked Sony MDR hardware state
    public static readonly object StateLock = new object();
    public static bool SonyConnected = false;
    public static string SonyModel = "WH-CH720N";
    public static string SonyFirmware = "--";
    public static string SonyMac = "E4:98:E0:17:2F:5E";
    public static int SonyBattery = -1;
    public static bool SonyCharging = false;
    public static string AncMode = "off"; // "off" | "anc" | "ambient"
    public static int AmbientLevel = 20;
    public static bool VoiceFocus = false;
    public static int EqPreset = 0xA0;
    public static int[] EqBands = new int[] { 10, 10, 10, 10, 10, 10 };
    public static bool DseeEnabled = true;

    // Tracked CoreAudio state
    public static string StereoRenderId = "";
    public static string StereoRenderName = "";
    public static string HfpRenderId = "";
    public static string HfpRenderName = "";
    public static string HfpCaptureId = "";
    public static string HfpCaptureName = "";
    public static string VirtualMicId = "";
    public static string VirtualMicName = "";
    public static string DefaultRenderConsoleId = "";
    public static string DefaultRenderConsoleName = "";
    public static string DefaultRenderCommId = "";
    public static string DefaultRenderCommName = "";
    public static string DefaultCaptureConsoleId = "";
    public static string DefaultCaptureConsoleName = "";
    public static string DefaultCaptureCommId = "";
    public static string DefaultCaptureCommName = "";
    public static int StereoVol = 0;
    public static bool StereoMute = false;
    public static int HfpOutVol = 0;
    public static bool HfpOutMute = false;
    public static int HfpMicVol = 0;
    public static bool HfpMicMute = false;
    public static List<string> StereoActiveApps = new List<string>();
    public static List<string> HfpOutActiveApps = new List<string>();
    public static List<string> HfpMicActiveApps = new List<string>();
    public static List<string> ExternalMicEntries = new List<string>(); // "id|name"
    public static string ActiveRouteBanner = "Initializing...";
    public static string LastEventNote = "Ready";

    public static bool AutoSwitchedToHfp = false;
    public static bool ForceCallSwitched = false;
    public static int CallHangoverTicks = 0;

    public static ConcurrentQueue<byte[]> SonyTxQueue = new ConcurrentQueue<byte[]>();
    public static ConcurrentQueue<string> AudioCmdQueue = new ConcurrentQueue<string>();
    public static ManualResetEvent WakeAudio = new ManualResetEvent(false);

    public static long NowMs() {
        return DateTime.UtcNow.Ticks / 10000L;
    }

    public static string EscJson(string s) {
        if (s == null) return "";
        return s.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"").Replace("\\r", "").Replace("\\n", " ");
    }

    public static string ListToJson(List<string> items) {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < items.Count; i++) {
            if (i > 0) sb.Append(",");
            sb.Append("\\"").Append(EscJson(items[i])).Append("\\"");
        }
        sb.Append("]");
        return sb.ToString();
    }

    public static string ExtMicsToJson(List<string> entries) {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < entries.Count; i++) {
            if (i > 0) sb.Append(",");
            string[] parts = entries[i].Split(new char[] { '|' }, 2);
            string id = parts.Length > 0 ? parts[0] : "";
            string nm = parts.Length > 1 ? parts[1] : "";
            sb.Append("{\\"id\\":\\"").Append(EscJson(id)).Append("\\",\\"name\\":\\"").Append(EscJson(nm)).Append("\\"}");
        }
        sb.Append("]");
        return sb.ToString();
    }

    public static string LastEmittedJson = "";

    public static void EmitState(bool force) {
        string json;
        lock (StateLock) {
            StringBuilder sb = new StringBuilder(1024);
            sb.Append("{");
            sb.Append("\\"type\\":\\"state\\",");
            sb.Append("\\"sonyConnected\\":").Append(SonyConnected ? "true" : "false").Append(",");
            sb.Append("\\"rfcommEnabled\\":").Append(RfcommEnabled ? "true" : "false").Append(",");
            sb.Append("\\"model\\":\\"").Append(EscJson(SonyModel)).Append("\\",");
            sb.Append("\\"firmware\\":\\"").Append(EscJson(SonyFirmware)).Append("\\",");
            sb.Append("\\"mac\\":\\"").Append(EscJson(SonyMac)).Append("\\",");
            sb.Append("\\"battery\\":").Append(SonyBattery).Append(",");
            sb.Append("\\"charging\\":").Append(SonyCharging ? "true" : "false").Append(",");
            sb.Append("\\"ancMode\\":\\"").Append(EscJson(AncMode)).Append("\\",");
            sb.Append("\\"ambientLevel\\":").Append(AmbientLevel).Append(",");
            sb.Append("\\"voiceFocus\\":").Append(VoiceFocus ? "true" : "false").Append(",");
            sb.Append("\\"eqPreset\\":").Append(EqPreset).Append(",");
            sb.Append("\\"eqBands\\":[").Append(string.Join(",", EqBands)).Append("],");
            sb.Append("\\"dsee\\":").Append(DseeEnabled ? "true" : "false").Append(",");
            sb.Append("\\"routingMode\\":\\"").Append(EscJson(RoutingMode)).Append("\\",");
            sb.Append("\\"preferredExtMicId\\":\\"").Append(EscJson(PreferredExtMicId)).Append("\\",");
            sb.Append("\\"micBoostDb\\":").Append(MicBoostDb).Append(",");
            sb.Append("\\"micPeakPct\\":").Append(MicPeakPct).Append(",");
            sb.Append("\\"dspActive\\":").Append(DspStreamOpen ? "true" : "false").Append(",");
            sb.Append("\\"stereoRenderId\\":\\"").Append(EscJson(StereoRenderId)).Append("\\",");
            sb.Append("\\"stereoRenderName\\":\\"").Append(EscJson(StereoRenderName)).Append("\\",");
            sb.Append("\\"hfpRenderId\\":\\"").Append(EscJson(HfpRenderId)).Append("\\",");
            sb.Append("\\"hfpRenderName\\":\\"").Append(EscJson(HfpRenderName)).Append("\\",");
            sb.Append("\\"hfpCaptureId\\":\\"").Append(EscJson(HfpCaptureId)).Append("\\",");
            sb.Append("\\"hfpCaptureName\\":\\"").Append(EscJson(HfpCaptureName)).Append("\\",");
            sb.Append("\\"defaultRenderConsoleId\\":\\"").Append(EscJson(DefaultRenderConsoleId)).Append("\\",");
            sb.Append("\\"defaultRenderConsoleName\\":\\"").Append(EscJson(DefaultRenderConsoleName)).Append("\\",");
            sb.Append("\\"defaultRenderCommId\\":\\"").Append(EscJson(DefaultRenderCommId)).Append("\\",");
            sb.Append("\\"defaultRenderCommName\\":\\"").Append(EscJson(DefaultRenderCommName)).Append("\\",");
            sb.Append("\\"defaultCaptureConsoleId\\":\\"").Append(EscJson(DefaultCaptureConsoleId)).Append("\\",");
            sb.Append("\\"defaultCaptureConsoleName\\":\\"").Append(EscJson(DefaultCaptureConsoleName)).Append("\\",");
            sb.Append("\\"defaultCaptureCommId\\":\\"").Append(EscJson(DefaultCaptureCommId)).Append("\\",");
            sb.Append("\\"defaultCaptureCommName\\":\\"").Append(EscJson(DefaultCaptureCommName)).Append("\\",");
            sb.Append("\\"stereoVol\\":").Append(StereoVol).Append(",");
            sb.Append("\\"stereoMute\\":").Append(StereoMute ? "true" : "false").Append(",");
            sb.Append("\\"hfpOutVol\\":").Append(HfpOutVol).Append(",");
            sb.Append("\\"hfpOutMute\\":").Append(HfpOutMute ? "true" : "false").Append(",");
            sb.Append("\\"hfpMicVol\\":").Append(HfpMicVol).Append(",");
            sb.Append("\\"hfpMicMute\\":").Append(HfpMicMute ? "true" : "false").Append(",");
            sb.Append("\\"stereoActiveApps\\":").Append(ListToJson(StereoActiveApps)).Append(",");
            sb.Append("\\"hfpOutActiveApps\\":").Append(ListToJson(HfpOutActiveApps)).Append(",");
            sb.Append("\\"hfpMicActiveApps\\":").Append(ListToJson(HfpMicActiveApps)).Append(",");
            sb.Append("\\"externalMics\\":").Append(ExtMicsToJson(ExternalMicEntries)).Append(",");
            sb.Append("\\"activeRouteBanner\\":\\"").Append(EscJson(ActiveRouteBanner)).Append("\\",");
            sb.Append("\\"lastEventNote\\":\\"").Append(EscJson(LastEventNote)).Append("\\"");
            sb.Append("}");
            json = sb.ToString();
        }
        if (force || json != LastEmittedJson) {
            LastEmittedJson = json;
            Console.Out.WriteLine(json);
            Console.Out.Flush();
        }
    }

    // -- Bluetooth Reconnect Helper (BluetoothApis.dll) -----------------------
    public static void ReconnectBluetoothAudio() {
        try {
            BLUETOOTH_DEVICE_INFO bdi = new BLUETOOTH_DEVICE_INFO();
            bdi.dwSize = (uint)Marshal.SizeOf(bdi);
            bdi.Address = TargetBtAddr;
            BluetoothGetDeviceInfo(IntPtr.Zero, ref bdi);
            Guid hfp = new Guid("0000111E-0000-1000-8000-00805F9B34FB");
            Guid a2dp = new Guid("0000110B-0000-1000-8000-00805F9B34FB");
            BluetoothSetServiceState(IntPtr.Zero, ref bdi, ref a2dp, 0);
            BluetoothSetServiceState(IntPtr.Zero, ref bdi, ref hfp, 0);
            Thread.Sleep(350);
            BluetoothSetServiceState(IntPtr.Zero, ref bdi, ref a2dp, 1);
            BluetoothSetServiceState(IntPtr.Zero, ref bdi, ref hfp, 1);
            lock (StateLock) {
                LastEventNote = "Reconnected WH-CH720N Stereo (A2DP) & Hands-Free (HFP) to PC";
            }
            EmitState(true);
        } catch { }
    }

    // -- Real-Time Android-Style Sony Mic DSP Pre-Amp Bridge ------------------
    public static void SonyDspBridgeThread() {
        var enm = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
        byte[] out8 = new byte[8];

        while (Running) {
            if (!DspFeedRequested) {
                if (MicPeakPct != 0 || DspStreamOpen) {
                    MicPeakPct = 0;
                    DspStreamOpen = false;
                    EmitState(false);
                }
                Thread.Sleep(50);
                continue;
            }

            string sonyMicId;
            lock (StateLock) {
                sonyMicId = HfpCaptureId;
            }
            if (string.IsNullOrEmpty(sonyMicId)) {
                Thread.Sleep(150);
                continue;
            }

            IntPtr hVmic = CreateFileW("\\\\\\\\.\\\\AudioRelayVirtualMicDeviceLink", 0xC0000000u, 3u, IntPtr.Zero, 3u, 0u, IntPtr.Zero);
            if (hVmic == new IntPtr(-1)) {
                Thread.Sleep(300);
                continue;
            }

            IMMDevice sonyDev = null;
            IAudioClient ac = null;
            IAudioCaptureClient cap = null;

            try {
                uint bytesRet;
                byte[] initCap = BitConverter.GetBytes(192000);
                DeviceIoControl(hVmic, 0x00223070u, initCap, 4, initCap, 4, out bytesRet, IntPtr.Zero);

                if (enm.GetDevice(sonyMicId, out sonyDev) != 0 || sonyDev == null) {
                    CloseHandle(hVmic);
                    Thread.Sleep(200);
                    continue;
                }

                Guid iidClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
                object oClient;
                if (sonyDev.Activate(ref iidClient, 23, IntPtr.Zero, out oClient) == 0 && oClient != null) {
                    ac = (IAudioClient)oClient;
                } else {
                    Marshal.FinalReleaseComObject(sonyDev);
                    CloseHandle(hVmic);
                    Thread.Sleep(200);
                    continue;
                }

                IntPtr pFmt;
                ac.GetMixFormat(out pFmt);
                if (ac.Initialize(0, 0, 400000, 0, pFmt, IntPtr.Zero) != 0) {
                    Marshal.FinalReleaseComObject(ac);
                    Marshal.FinalReleaseComObject(sonyDev);
                    CloseHandle(hVmic);
                    Thread.Sleep(200);
                    continue;
                }

                Guid iidCap = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
                object oCap;
                ac.GetService(ref iidCap, out oCap);
                cap = (IAudioCaptureClient)oCap;

                SetVolOrMute(enm, sonyMicId, 100, false);

                ac.Start();
                timeBeginPeriod(1);
                DspStreamOpen = true;
                EmitState(false);

                // 6th-order Butterworth Anti-Imaging LP at 6400 Hz (48 kHz SR)
                Biquad ai1 = Biquad.Make("lp", 6400.0, 48000.0, 0.5176, 0.0);
                Biquad ai2 = Biquad.Make("lp", 6400.0, 48000.0, 0.7071, 0.0);
                Biquad ai3 = Biquad.Make("lp", 6400.0, 48000.0, 1.9318, 0.0);

                // 100% Phase-Coherent Serial EQ (zero parallel bandpass phase-cancellation notches!)
                Biquad hp120 = Biquad.Make("hp", 120.0, 48000.0, 0.7071, 0.0);
                Biquad cutMud = Biquad.Make("peak", 330.0, 48000.0, 1.0, -3.5);
                Biquad boostMid = Biquad.Make("peak", 2100.0, 48000.0, 0.75, 3.0);
                Biquad deHissLp1 = Biquad.Make("lp", 3400.0, 48000.0, 0.7071, 0.0);
                Biquad deHissLp2 = Biquad.Make("lp", 3400.0, 48000.0, 0.7071, 0.0);

                float rawEnv = 0.0001f;
                float noiseFloor = 0.00009f;
                float agcGain = 12.0f;
                float gateGain = 0.05f;
                float limGain = 1.0f;
                int holdSamples = 0;
                float prev0 = 0.0f, prev1 = 0.0f, prev2 = 0.0f;
                bool prefillSent = false;
                int lastUsedBytes = 11520;
                long lastPeakEmit = NowMs();

                while (Running && DspFeedRequested) {
                    Thread.Sleep(4);
                    uint pkt;
                    if (cap.GetNextPacketSize(out pkt) != 0) break;

                    float userScale = (float)Math.Pow(10.0, (MicBoostDb - 22) / 20.0);
                    float maxWindowSample = 0.0f;

                    while (pkt > 0) {
                        IntPtr pData;
                        uint nFrames, flags;
                        ulong devPos, qpcPos;
                        if (cap.GetBuffer(out pData, out nFrames, out flags, out devPos, out qpcPos) != 0) break;

                        if (nFrames > 0) {
                            float[] inFloats = new float[nFrames];
                            bool isSilentFlag = (flags & 2) != 0 || pData == IntPtr.Zero;
                            if (isSilentFlag) {
                                Array.Clear(inFloats, 0, (int)nFrames);
                            } else {
                                Marshal.Copy(pData, inFloats, 0, (int)nFrames);
                            }
                            cap.ReleaseBuffer(nFrames);

                            if (!prefillSent && !isSilentFlag) {
                                byte[] prefill = new byte[11520];
                                DeviceIoControl(hVmic, 0x00223074u, prefill, (uint)prefill.Length, out8, 8, out bytesRet, IntPtr.Zero);
                                prefillSent = true;
                            }
                            if (!prefillSent) {
                                if (cap.GetNextPacketSize(out pkt) != 0) break;
                                continue;
                            }

                            List<byte> outPcmList = new List<byte>((int)nFrames * 12 + 32);

                            for (int i = 0; i < nFrames; i++) {
                                float c = inFloats[i];
                                if (float.IsNaN(c) || float.IsInfinity(c)) c = 0.0f;

                                int subSteps = (lastUsedBytes < 5760 && (i & 31) == 0) ? 4 : 3;

                                float c0 = -0.5f * prev0 + 1.5f * prev1 - 1.5f * prev2 + 0.5f * c;
                                float c1 = prev0 - 2.5f * prev1 + 2.0f * prev2 - 0.5f * c;
                                float c2 = -0.5f * prev0 + 0.5f * prev2;
                                float c3 = prev1;

                                for (int k = 1; k <= subSteps; k++) {
                                    float t = (float)k / (float)subSteps;
                                    float s = ((c0 * t + c1) * t + c2) * t + c3;

                                    // 1. 6th-order Butterworth Anti-Imaging LP (6400 Hz) + De-Mud HP/Peak
                                    s = ai3.Step(ai2.Step(ai1.Step(s)));
                                    s = cutMud.Step(hp120.Step(s));

                                    // 2. Measure broadband voice envelope BEFORE treble boost
                                    float absRaw = Math.Abs(s);
                                    if (absRaw > rawEnv) rawEnv = 0.985f * rawEnv + 0.015f * absRaw;
                                    else rawEnv = 0.9993f * rawEnv + 0.0007f * absRaw;

                                    if (rawEnv < noiseFloor) noiseFloor = 0.990f * noiseFloor + 0.010f * rawEnv;
                                    else noiseFloor = Math.Min(0.00014f, noiseFloor + 0.00000001f);

                                    // 3. VAD with 180ms hang-time (8640 samples at 48kHz) so quiet syllables & word endings NEVER drop!
                                    bool vadTrig = rawEnv > noiseFloor * 1.9f;
                                    if (vadTrig) holdSamples = 8640;
                                    else if (holdSamples > 0) holdSamples--;
                                    bool speechActive = vadTrig || holdSamples > 0;

                                    // 4. Mid presence + dynamic de-hisser (rolls off >3.4kHz codec hiss when boosting quiet speech)
                                    float bright = boostMid.Step(s);
                                    float warm = deHissLp2.Step(deHissLp1.Step(bright));
                                    float brightMix = Math.Min(1.0f, Math.Max(0.08f, (rawEnv - 0.0006f) / 0.005f));
                                    float shaped = warm * (1.0f - brightMix) + bright * brightMix;

                                    // 5. Gate: 100% open (1.0) during speech + 180ms hang-time; 0.05 in true silence
                                    float tgtGate = speechActive ? 1.0f : 0.05f;
                                    if (tgtGate > gateGain) gateGain = 0.980f * gateGain + 0.020f * tgtGate;
                                    else gateGain = 0.9995f * gateGain + 0.0005f * tgtGate;

                                    // 6. Speech-Locked WebRTC-style AGC: capped at 26x so background floor stays quiet
                                    if (vadTrig && rawEnv > 0.00028f) {
                                        float tgtAgc = Math.Min(26.0f * userScale, Math.Max(4.0f * userScale, (0.085f * userScale) / (rawEnv + 0.00020f)));
                                        if (tgtAgc < agcGain) agcGain = 0.980f * agcGain + 0.020f * tgtAgc;
                                        else agcGain = 0.9993f * agcGain + 0.0007f * tgtAgc;
                                    }

                                    float outVal = shaped * gateGain * agcGain;

                                    // 7. Zero-Latency Instant-Attack Peak Limiter at 0.55 + Soft Knee (zero flat-top clipping!)
                                    float absOut = Math.Abs(outVal);
                                    float targetLim = absOut > 0.55f ? (0.55f / absOut) : 1.0f;
                                    if (targetLim < limGain) limGain = targetLim;
                                    else limGain = 0.9992f * limGain + 0.0008f * targetLim;
                                    outVal *= limGain;

                                    absOut = Math.Abs(outVal);
                                    if (absOut > 0.48f) {
                                        float sign = outVal < 0.0f ? -1.0f : 1.0f;
                                        outVal = sign * (0.48f + 0.14f * (float)Math.Tanh((absOut - 0.48f) / 0.14f));
                                        absOut = Math.Abs(outVal);
                                    }
                                    if (absOut > maxWindowSample) maxWindowSample = absOut;

                                    short pcm = (short)Math.Max(-32700, Math.Min(32700, (int)(outVal * 32700.0f)));
                                    outPcmList.Add((byte)(pcm & 0xFF));
                                    outPcmList.Add((byte)((pcm >> 8) & 0xFF));
                                    outPcmList.Add((byte)(pcm & 0xFF));
                                    outPcmList.Add((byte)((pcm >> 8) & 0xFF));
                                }

                                prev0 = prev1;
                                prev1 = prev2;
                                prev2 = c;
                            }

                            byte[] outPcm = outPcmList.ToArray();
                            DeviceIoControl(hVmic, 0x00223074u, outPcm, (uint)outPcm.Length, out8, 8, out bytesRet, IntPtr.Zero);
                            lastUsedBytes = BitConverter.ToInt32(out8, 4);
                        } else {
                            cap.ReleaseBuffer(0);
                        }

                        if (cap.GetNextPacketSize(out pkt) != 0) break;
                    }

                    int newPeak = Math.Min(100, (int)Math.Round(maxWindowSample * 105.0f));
                    long now = NowMs();
                    if (Math.Abs(newPeak - MicPeakPct) >= 4 && now - lastPeakEmit >= 120) {
                        MicPeakPct = newPeak;
                        lastPeakEmit = now;
                        EmitState(false);
                    }
                }
            } catch {
            } finally {
                timeEndPeriod(1);
                DspStreamOpen = false;
                MicPeakPct = 0;
                // Reset the kernel Virtual Mic ring buffer to empty so no leftover tail plays on the next recording!
                try {
                    uint br;
                    byte[] resetCap = BitConverter.GetBytes(192000);
                    DeviceIoControl(hVmic, 0x00223070u, resetCap, 4, resetCap, 4, out br, IntPtr.Zero);
                } catch { }
                if (ac != null) {
                    try { ac.Stop(); } catch { }
                }
                if (cap != null) {
                    try { Marshal.FinalReleaseComObject(cap); } catch { }
                }
                if (ac != null) {
                    try { Marshal.FinalReleaseComObject(ac); } catch { }
                }
                if (sonyDev != null) {
                    try { Marshal.FinalReleaseComObject(sonyDev); } catch { }
                }
                CloseHandle(hVmic);
                EmitState(false);
            }
        }
    }

    // -- Sony MDR v2 Protocol Helpers -----------------------------------------
    public static byte[] PackFrame(byte dataType, byte seq, byte[] payload) {
        List<byte> body = new List<byte>(payload.Length + 7);
        body.Add(dataType);
        body.Add(seq);
        int len = payload.Length;
        body.Add((byte)((len >> 24) & 0xFF));
        body.Add((byte)((len >> 16) & 0xFF));
        body.Add((byte)((len >> 8) & 0xFF));
        body.Add((byte)(len & 0xFF));
        body.AddRange(payload);
        byte sum = 0;
        for (int i = 0; i < body.Count; i++) sum = (byte)(sum + body[i]);
        body.Add(sum);

        List<byte> frame = new List<byte>(body.Count + 6);
        frame.Add(0x3E);
        for (int i = 0; i < body.Count; i++) {
            byte b = body[i];
            if (b == 0x3C || b == 0x3D || b == 0x3E) {
                frame.Add(0x3D);
                frame.Add((byte)(b & ~0x10));
            } else {
                frame.Add(b);
            }
        }
        frame.Add(0x3C);
        return frame.ToArray();
    }

    public static List<byte[]> ExtractFrames(List<byte> rxBuf) {
        List<byte[]> result = new List<byte[]>();
        while (true) {
            int start = rxBuf.IndexOf(0x3E);
            if (start < 0) {
                rxBuf.Clear();
                break;
            }
            if (start > 0) rxBuf.RemoveRange(0, start);
            int end = rxBuf.IndexOf(0x3C, 1);
            if (end < 0) break;

            List<byte> unescaped = new List<byte>(end);
            bool esc = false;
            for (int i = 1; i < end; i++) {
                byte b = rxBuf[i];
                if (b == 0x3D) { esc = true; continue; }
                if (esc) { b = (byte)(b | 0x10); esc = false; }
                unescaped.Add(b);
            }
            rxBuf.RemoveRange(0, end + 1);
            if (unescaped.Count >= 7) {
                result.Add(unescaped.ToArray());
            }
        }
        return result;
    }

    public static void HandleSonyPayload(byte[] pl) {
        if (pl == null || pl.Length < 2) return;
        byte cmd = pl[0];
        bool changed = false;
        lock (StateLock) {
            if (cmd == 0x05 && pl.Length >= 4) {
                byte sub = pl[1];
                int slen = pl[2];
                if (3 + slen <= pl.Length) {
                    string s = Encoding.ASCII.GetString(pl, 3, slen);
                    if (sub == 0x01 && !string.IsNullOrWhiteSpace(s)) { SonyModel = s; changed = true; }
                    else if (sub == 0x02 && !string.IsNullOrWhiteSpace(s)) { SonyFirmware = s; changed = true; }
                }
            } else if (cmd == 0x03 && pl.Length >= 5) {
                int slen = pl[3];
                if (4 + slen <= pl.Length) {
                    string s = Encoding.ASCII.GetString(pl, 4, slen);
                    if (!string.IsNullOrWhiteSpace(s)) { SonyMac = s; changed = true; }
                }
            } else if ((cmd == 0x23 || cmd == 0x25) && pl.Length >= 4) {
                if (pl[1] == 0x00) {
                    int lvl = Math.Max(0, Math.Min(100, (int)pl[2]));
                    bool chg = pl[3] != 0;
                    if (SonyBattery != lvl || SonyCharging != chg) {
                        SonyBattery = lvl;
                        SonyCharging = chg;
                        changed = true;
                    }
                }
            } else if ((cmd == 0x67 || cmd == 0x69) && pl.Length >= 7 && pl[1] == 0x17) {
                bool effectOn = pl[3] == 0x01;
                bool isAmbient = pl[4] == 0x01;
                string newMode = !effectOn ? "off" : (isAmbient ? "ambient" : "anc");
                bool newVoice = pl[5] == 0x01;
                int newLevel = Math.Max(1, Math.Min(20, (int)pl[6]));
                if (AncMode != newMode || VoiceFocus != newVoice || AmbientLevel != newLevel) {
                    AncMode = newMode;
                    VoiceFocus = newVoice;
                    AmbientLevel = newLevel;
                    if (cmd == 0x69) {
                        LastEventNote = "Headphone ANC mode -> " + newMode.ToUpper();
                    }
                    changed = true;
                }
            } else if ((cmd == 0x57 || cmd == 0x59) && pl.Length >= 10 && pl[1] == 0x00) {
                int preset = pl[2];
                int nbands = pl[3];
                if (nbands == 6 && pl.Length >= 10) {
                    EqPreset = preset;
                    for (int i = 0; i < 6; i++) {
                        EqBands[i] = Math.Max(0, Math.Min(20, (int)pl[4 + i]));
                    }
                    changed = true;
                }
            } else if (cmd == 0x79 && pl.Length >= 3) {
                DseeEnabled = pl[2] != 0;
                changed = true;
            }
        }
        if (changed) EmitState(false);
    }

    public static void QueueInitialSonyQueries() {
        byte[] discard;
        while (SonyTxQueue.TryDequeue(out discard)) { }
        SonyTxQueue.Enqueue(new byte[] { 0x00, 0x00 });
        SonyTxQueue.Enqueue(new byte[] { 0x04, 0x01 });
        SonyTxQueue.Enqueue(new byte[] { 0x04, 0x02 });
        SonyTxQueue.Enqueue(new byte[] { 0x02, 0x00 });
        SonyTxQueue.Enqueue(new byte[] { 0x22, 0x00 });
        SonyTxQueue.Enqueue(new byte[] { 0x66, 0x17 });
        SonyTxQueue.Enqueue(new byte[] { 0x56, 0x00 });
        SonyTxQueue.Enqueue(new byte[] { 0x78, 0x00 });
    }

    public static void SonyRfcommThread() {
        WSADATA wsa;
        WSAStartup(0x0202, out wsa);
        Guid sonyUuid = new Guid("956C7B26-D49A-4BA8-B03F-B17D393CB6E2");

        while (Running) {
            if (!RfcommEnabled) {
                lock (StateLock) {
                    if (SonyConnected) { SonyConnected = false; EmitState(false); }
                }
                Thread.Sleep(400);
                continue;
            }

            if (DspStreamOpen && SonyTxQueue.IsEmpty) {
                Thread.Sleep(300);
                continue;
            }

            IntPtr sock = socket(32, 1, 3);
            if (sock == new IntPtr(-1)) {
                Thread.Sleep(1500);
                continue;
            }

            int rcvTimeout = 120;
            setsockopt(sock, 0xFFFF, 0x1006, ref rcvTimeout, 4);

            SOCKADDR_BTH sa = new SOCKADDR_BTH {
                addressFamily = 32,
                btAddr = TargetBtAddr,
                serviceClassId = sonyUuid,
                port = 0
            };

            if (connect(sock, ref sa, Marshal.SizeOf(sa)) != 0) {
                closesocket(sock);
                lock (StateLock) {
                    if (SonyConnected) { SonyConnected = false; EmitState(false); }
                }
                Thread.Sleep(2000);
                continue;
            }

            lock (StateLock) {
                SonyConnected = true;
                LastEventNote = "Connected to WH-CH720N over Bluetooth MDR v2";
            }
            EmitState(false);

            byte txSeq = 0;
            bool waitingAck = false;
            long ackDeadline = 0;
            long nextBatteryPoll = NowMs() + 20000;
            List<byte> rxAccum = new List<byte>(1024);
            byte[] rxBuf = new byte[512];

            QueueInitialSonyQueries();

            bool linkAlive = true;
            while (Running && RfcommEnabled && linkAlive) {
                if (DspStreamOpen && SonyTxQueue.IsEmpty) {
                    linkAlive = false;
                    break;
                }

                long now = NowMs();
                if (waitingAck && now > ackDeadline) {
                    waitingAck = false;
                }

                byte[] nextCmd;
                if (!waitingAck && SonyTxQueue.TryDequeue(out nextCmd)) {
                    byte[] frame = PackFrame(0x0C, txSeq, nextCmd);
                    int snt = send(sock, frame, frame.Length, 0);
                    if (snt <= 0) {
                        linkAlive = false;
                        break;
                    }
                    waitingAck = true;
                    ackDeadline = NowMs() + 1200;
                } else if (!waitingAck && now >= nextBatteryPoll) {
                    nextBatteryPoll = now + 20000;
                    SonyTxQueue.Enqueue(new byte[] { 0x22, 0x00 });
                }

                int n = recv(sock, rxBuf, rxBuf.Length, 0);
                if (n == 0) {
                    linkAlive = false;
                    break;
                }
                if (n > 0) {
                    for (int i = 0; i < n; i++) rxAccum.Add(rxBuf[i]);
                    List<byte[]> frames = ExtractFrames(rxAccum);
                    foreach (byte[] f in frames) {
                        byte dtype = f[0];
                        byte seq = f[1];
                        int plen = (f[2] << 24) | (f[3] << 16) | (f[4] << 8) | f[5];
                        if (plen < 0 || 6 + plen > f.Length) continue;
                        if (dtype == 0x01) {
                            txSeq = seq;
                            waitingAck = false;
                        } else if (dtype == 0x0C || dtype == 0x0E) {
                            byte[] ack = PackFrame(0x01, (byte)(1 - seq), new byte[0]);
                            send(sock, ack, ack.Length, 0);
                            byte[] pl = new byte[plen];
                            Array.Copy(f, 6, pl, 0, plen);
                            HandleSonyPayload(pl);
                        }
                    }
                }
            }

            closesocket(sock);
            lock (StateLock) {
                SonyConnected = false;
            }
            EmitState(false);
            Thread.Sleep(500);
        }
    }

    // -- CoreAudio Smart Router & Session Inspector ---------------------------
    public static string GetEndpointName(IMMDevice dev) {
        if (dev == null) return "";
        try {
            IPropertyStore store;
            if (dev.OpenPropertyStore(0, out store) != 0 || store == null) return "";
            PROPERTYKEY pk = new PROPERTYKEY { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14 };
            PROPVARIANT pv;
            store.GetValue(ref pk, out pv);
            if (pv.vt == 31 && pv.p1 != IntPtr.Zero) {
                return Marshal.PtrToStringUni(pv.p1) ?? "";
            }
        } catch { }
        return "";
    }

    public static void ReadVolAndMute(IMMDeviceEnumerator enm, string devId, out int volPct, out bool muted) {
        volPct = 0;
        muted = false;
        if (string.IsNullOrEmpty(devId)) return;
        try {
            IMMDevice dev;
            if (enm.GetDevice(devId, out dev) == 0 && dev != null) {
                Guid iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
                object obj;
                if (dev.Activate(ref iid, 23, IntPtr.Zero, out obj) == 0 && obj != null) {
                    var epv = (IAudioEndpointVolume)obj;
                    float lvl;
                    bool m;
                    epv.GetMasterVolumeLevelScalar(out lvl);
                    epv.GetMute(out m);
                    volPct = (int)Math.Round(lvl * 100.0f);
                    muted = m;
                }
            }
        } catch { }
    }

    public static void SetVolOrMute(IMMDeviceEnumerator enm, string devId, int? volPct, bool? mute) {
        if (string.IsNullOrEmpty(devId)) return;
        try {
            IMMDevice dev;
            if (enm.GetDevice(devId, out dev) == 0 && dev != null) {
                Guid iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
                object obj;
                if (dev.Activate(ref iid, 23, IntPtr.Zero, out obj) == 0 && obj != null) {
                    var epv = (IAudioEndpointVolume)obj;
                    Guid ctx = Guid.Empty;
                    if (volPct.HasValue) {
                        float scalar = Math.Max(0.0f, Math.Min(1.0f, volPct.Value / 100.0f));
                        epv.SetMasterVolumeLevelScalar(scalar, ref ctx);
                    }
                    if (mute.HasValue) {
                        epv.SetMute(mute.Value, ref ctx);
                    }
                }
            }
        } catch { }
    }

    public static List<string> GetActiveApps(IMMDeviceEnumerator enm, string devId, bool ignoreSelf) {
        List<string> apps = new List<string>();
        if (string.IsNullOrEmpty(devId)) return apps;
        try {
            IMMDevice dev;
            if (enm.GetDevice(devId, out dev) != 0 || dev == null) return apps;
            Guid iidMgr2 = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
            object mgrObj;
            if (dev.Activate(ref iidMgr2, 23, IntPtr.Zero, out mgrObj) != 0 || mgrObj == null) return apps;
            var mgr = (IAudioSessionManager2)mgrObj;
            IAudioSessionEnumerator se;
            if (mgr.GetSessionEnumerator(out se) != 0 || se == null) return apps;
            int count;
            se.GetCount(out count);
            for (int i = 0; i < count; i++) {
                IAudioSessionControl ctrl;
                if (se.GetSession(i, out ctrl) == 0 && ctrl != null) {
                    int st;
                    ctrl.GetState(out st);
                    if (st == 1) {
                        var ctrl2 = ctrl as IAudioSessionControl2;
                        uint pid = 0;
                        if (ctrl2 != null) ctrl2.GetProcessId(out pid);
                        if (ignoreSelf && (int)pid == SelfPid) continue;
                        string name = "";
                        if (pid > 0) {
                            try { name = Process.GetProcessById((int)pid).ProcessName; } catch { }
                        }
                        if (string.IsNullOrEmpty(name)) {
                            string dn;
                            ctrl.GetDisplayName(out dn);
                            name = !string.IsNullOrEmpty(dn) ? dn : ("PID:" + pid);
                        }
                        if (!string.IsNullOrEmpty(name) && !apps.Contains(name)) {
                            apps.Add(name);
                        }
                    }
                }
            }
        } catch { }
        return apps;
    }

    public static void SetDefaultAllRoles(IPolicyConfig pc, string devId) {
        if (pc == null || string.IsNullOrEmpty(devId)) return;
        try {
            pc.SetDefaultEndpoint(devId, 0);
            pc.SetDefaultEndpoint(devId, 1);
            pc.SetDefaultEndpoint(devId, 2);
        } catch { }
    }

    public static void SetDefaultMediaRoles(IPolicyConfig pc, string devId) {
        if (pc == null || string.IsNullOrEmpty(devId)) return;
        try {
            pc.SetDefaultEndpoint(devId, 0);
            pc.SetDefaultEndpoint(devId, 1);
        } catch { }
    }

    public static void AudioRouterThread() {
        var enm = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
        var pc = (IPolicyConfig)(new PolicyConfigClientComObject());

        while (Running) {
            try {
                string cmdLine;
                while (AudioCmdQueue.TryDequeue(out cmdLine)) {
                    string[] parts = cmdLine.Split(new char[] { '|' }, 3);
                    string verb = parts[0];
                    if (verb == "vol-stereo" && parts.Length >= 2) {
                        SetVolOrMute(enm, StereoRenderId, int.Parse(parts[1]), null);
                    } else if (verb == "mute-stereo" && parts.Length >= 2) {
                        SetVolOrMute(enm, StereoRenderId, null, parts[1] == "1");
                    } else if (verb == "vol-hfp-out" && parts.Length >= 2) {
                        SetVolOrMute(enm, HfpRenderId, int.Parse(parts[1]), null);
                    } else if (verb == "mute-hfp-out" && parts.Length >= 2) {
                        SetVolOrMute(enm, HfpRenderId, null, parts[1] == "1");
                    } else if (verb == "vol-hfp-mic" && parts.Length >= 2) {
                        SetVolOrMute(enm, HfpCaptureId, int.Parse(parts[1]), null);
                    } else if (verb == "mute-hfp-mic" && parts.Length >= 2) {
                        SetVolOrMute(enm, HfpCaptureId, null, parts[1] == "1");
                    } else if (verb == "mic-boost-db" && parts.Length >= 2) {
                        MicBoostDb = Math.Max(0, Math.Min(30, int.Parse(parts[1])));
                        lock (StateLock) { LastEventNote = "Set Sony Mic DSP Pre-Amp Boost to +" + MicBoostDb + " dB"; }
                    } else if (verb == "bt-reconnect") {
                        ReconnectBluetoothAudio();
                    } else if (verb == "quick-stereo") {
                        if (!string.IsNullOrEmpty(StereoRenderId)) {
                            SetDefaultAllRoles(pc, StereoRenderId);
                            lock (StateLock) { LastEventNote = "Switched Windows playback to WH-CH720N HD Stereo"; }
                        }
                    } else if (verb == "quick-handsfree") {
                        if (!string.IsNullOrEmpty(HfpRenderId)) {
                            SetDefaultAllRoles(pc, HfpRenderId);
                        }
                        string capTarget = !string.IsNullOrEmpty(VirtualMicId) ? VirtualMicId : HfpCaptureId;
                        if (!string.IsNullOrEmpty(capTarget)) {
                            SetDefaultAllRoles(pc, capTarget);
                        }
                        lock (StateLock) { LastEventNote = "Switched Windows playback + boosted mic to WH-CH720N"; }
                    }
                }

                // 1. Discover active Render endpoints
                string stereoId = "", stereoName = "";
                string hfpOutId = "", hfpOutName = "";
                IMMDeviceCollection renderCol;
                if (enm.EnumAudioEndpoints(0, 1, out renderCol) == 0 && renderCol != null) {
                    uint rc; renderCol.GetCount(out rc);
                    for (uint i = 0; i < rc; i++) {
                        IMMDevice d; renderCol.Item(i, out d);
                        string id; d.GetId(out id);
                        string nm = GetEndpointName(d);
                        if (nm.IndexOf("WH-CH720N", StringComparison.OrdinalIgnoreCase) >= 0) {
                            if (nm.IndexOf("Hands-Free", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                nm.IndexOf("Headset", StringComparison.OrdinalIgnoreCase) >= 0) {
                                hfpOutId = id; hfpOutName = nm;
                            } else {
                                stereoId = id; stereoName = nm;
                            }
                        }
                    }
                }

                // 2. Discover active Capture endpoints
                string hfpInId = "", hfpInName = "";
                string vmicId = "", vmicName = "";
                List<string> extMics = new List<string>();
                IMMDeviceCollection capCol;
                if (enm.EnumAudioEndpoints(1, 1, out capCol) == 0 && capCol != null) {
                    uint cc; capCol.GetCount(out cc);
                    for (uint i = 0; i < cc; i++) {
                        IMMDevice d; capCol.Item(i, out d);
                        string id; d.GetId(out id);
                        string nm = GetEndpointName(d);
                        if (nm.IndexOf("WH-CH720N", StringComparison.OrdinalIgnoreCase) >= 0) {
                            hfpInId = id; hfpInName = nm;
                        } else if (nm.IndexOf("AudioRelay", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                   nm.IndexOf("Virtual Mic", StringComparison.OrdinalIgnoreCase) >= 0) {
                            vmicId = id; vmicName = nm;
                            extMics.Add(id + "|" + nm);
                        } else {
                            extMics.Add(id + "|" + nm);
                        }
                    }
                }

                // If Stereo (A2DP) is connected on Windows but Hands-Free (HFP) is disconnected ("Unknown"),
                // automatically enable the Bluetooth HFP service on WH-CH720N so the mic is always ready!
                if (!string.IsNullOrEmpty(stereoId) && string.IsNullOrEmpty(hfpInId)) {
                    try {
                        BLUETOOTH_DEVICE_INFO bdi = new BLUETOOTH_DEVICE_INFO();
                        bdi.dwSize = (uint)Marshal.SizeOf(bdi);
                        bdi.Address = TargetBtAddr;
                        BluetoothGetDeviceInfo(IntPtr.Zero, ref bdi);
                        Guid hfpGuid = new Guid("0000111E-0000-1000-8000-00805F9B34FB");
                        BluetoothSetServiceState(IntPtr.Zero, ref bdi, ref hfpGuid, 1);
                    } catch { }
                }

                // 3. Read current Defaults
                string defR0Id = "", defR0Name = "", defR2Id = "", defR2Name = "";
                string defC0Id = "", defC0Name = "", defC2Id = "", defC2Name = "";
                IMMDevice tmp;
                if (enm.GetDefaultAudioEndpoint(0, 0, out tmp) == 0 && tmp != null) { tmp.GetId(out defR0Id); defR0Name = GetEndpointName(tmp); }
                if (enm.GetDefaultAudioEndpoint(0, 2, out tmp) == 0 && tmp != null) { tmp.GetId(out defR2Id); defR2Name = GetEndpointName(tmp); }
                if (enm.GetDefaultAudioEndpoint(1, 0, out tmp) == 0 && tmp != null) { tmp.GetId(out defC0Id); defC0Name = GetEndpointName(tmp); }
                if (enm.GetDefaultAudioEndpoint(1, 2, out tmp) == 0 && tmp != null) { tmp.GetId(out defC2Id); defC2Name = GetEndpointName(tmp); }

                // 4. Active sessions on Stereo Out, HFP Out, HFP Mic (ignoring our own DSP reader), and Virtual Mic
                List<string> stereoApps = GetActiveApps(enm, stereoId, true);
                List<string> hfpOutApps = GetActiveApps(enm, hfpOutId, true);
                List<string> directHfpMicApps = GetActiveApps(enm, hfpInId, true);
                List<string> vmicApps = GetActiveApps(enm, vmicId, true);

                List<string> allSonyMicClients = new List<string>();
                foreach (string a in vmicApps) if (!allSonyMicClients.Contains(a)) allSonyMicClients.Add(a);
                foreach (string a in directHfpMicApps) if (!allSonyMicClients.Contains(a)) allSonyMicClients.Add(a);

                bool soundRecNow = false;
                List<string> twoWayCallApps = new List<string>();
                foreach (string appName in allSonyMicClients) {
                    if (appName.IndexOf("SoundRec", StringComparison.OrdinalIgnoreCase) >= 0 ||
                        appName.IndexOf("VoiceRecorder", StringComparison.OrdinalIgnoreCase) >= 0) {
                        soundRecNow = true;
                    } else {
                        twoWayCallApps.Add(appName);
                    }
                }

                // 5. Apply Routing Policy
                string mode = RoutingMode;
                string banner = "";

                if (mode == "smart-auto") {
                    if (ForceCallSwitched && !string.IsNullOrEmpty(stereoId)) {
                        SetDefaultMediaRoles(pc, stereoId);
                        ForceCallSwitched = false;
                    }
                    // Route Default Mic to the +22dB DSP-boosted Virtual Mic (48kHz Stereo) when both HFP Mic and Virtual Mic are available.
                    string desiredMicId = (!string.IsNullOrEmpty(vmicId) && !string.IsNullOrEmpty(hfpInId)) ? vmicId : hfpInId;
                    string desiredMicName = (!string.IsNullOrEmpty(vmicId) && !string.IsNullOrEmpty(hfpInId)) ? vmicName : hfpInName;
                    if (!string.IsNullOrEmpty(desiredMicId) && (defC0Id != desiredMicId || defC2Id != desiredMicId)) {
                        SetDefaultAllRoles(pc, desiredMicId);
                        defC0Id = desiredMicId; defC0Name = desiredMicName;
                        defC2Id = desiredMicId; defC2Name = desiredMicName;
                        SetVolOrMute(enm, desiredMicId, 100, false);
                    }

                    // Turn on the real-time Sony HFP -> +22dB DSP -> Virtual Mic bridge whenever any app records!
                    DspFeedRequested = (allSonyMicClients.Count > 0) && !string.IsNullOrEmpty(hfpInId) && !string.IsNullOrEmpty(vmicId);

                    if (twoWayCallApps.Count > 0 && !string.IsNullOrEmpty(hfpOutId)) {
                        CallHangoverTicks = 3; // ~0.75s debounce
                        if (defR0Id != hfpOutId || defR2Id != hfpOutId) {
                            SetDefaultAllRoles(pc, hfpOutId);
                            defR0Id = hfpOutId; defR0Name = hfpOutName;
                            defR2Id = hfpOutId; defR2Name = hfpOutName;
                            AutoSwitchedToHfp = true;
                            lock (StateLock) {
                                LastEventNote = "Call active (" + string.Join(", ", twoWayCallApps) + ") -> Routed PC audio + +" + MicBoostDb + "dB Sony Mic";
                            }
                        }
                        banner = "CALL ACTIVE (" + string.Join(", ", twoWayCallApps) + ") -- +" + MicBoostDb + "dB Sony DSP Mic + Hands-Free Audio";
                    } else {
                        if (CallHangoverTicks > 0) CallHangoverTicks--;
                        if (CallHangoverTicks == 0 && !string.IsNullOrEmpty(stereoId)) {
                            if (AutoSwitchedToHfp || defR0Id == hfpOutId) {
                                SetDefaultMediaRoles(pc, stereoId);
                                if (!string.IsNullOrEmpty(hfpOutId)) {
                                    pc.SetDefaultEndpoint(hfpOutId, 2);
                                }
                                defR0Id = stereoId; defR0Name = stereoName;
                                AutoSwitchedToHfp = false;
                                lock (StateLock) {
                                    LastEventNote = "Call ended -> Restored WH-CH720N HD Stereo for Playback";
                                }
                            }
                        }
                        if (soundRecNow) {
                            banner = "RECORDING VOICE (+" + MicBoostDb + "dB 48kHz Stereo DSP Active) -- Stop to Play in HD Stereo";
                        } else {
                            banner = !string.IsNullOrEmpty(stereoId)
                                ? ("HD STEREO ACTIVE -- +" + MicBoostDb + "dB Sony Voice DSP Ready for Calls & Recorder")
                                : "Sony WH-CH720N Disconnected -- Click [RECONNECT BT] above";
                        }
                    }
                } else if (mode == "hd-lock") {
                    DspFeedRequested = false;
                    AutoSwitchedToHfp = false;
                    ForceCallSwitched = false;
                    if (!string.IsNullOrEmpty(stereoId) && (defR0Id != stereoId || defR2Id != stereoId)) {
                        SetDefaultAllRoles(pc, stereoId);
                        defR0Id = stereoId; defR0Name = stereoName;
                        defR2Id = stereoId; defR2Name = stereoName;
                        lock (StateLock) {
                            LastEventNote = "Locked all Windows playback roles to WH-CH720N HD Stereo";
                        }
                    }
                    string targetMicId = PreferredExtMicId;
                    string targetMicName = "";
                    bool foundTarget = false;
                    foreach (string entry in extMics) {
                        string[] p = entry.Split(new char[] { '|' }, 2);
                        if (p[0] == targetMicId) { foundTarget = true; targetMicName = p[1]; break; }
                    }
                    if (!foundTarget && extMics.Count > 0) {
                        string chosen = extMics[0];
                        foreach (string entry in extMics) {
                            if (entry.IndexOf("Plantronics", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                entry.IndexOf("USB", StringComparison.OrdinalIgnoreCase) >= 0) {
                                chosen = entry;
                                break;
                            }
                        }
                        string[] p = chosen.Split(new char[] { '|' }, 2);
                        targetMicId = p[0];
                        targetMicName = p[1];
                        PreferredExtMicId = targetMicId;
                    }
                    if (!string.IsNullOrEmpty(targetMicId) && (defC0Id == hfpInId || defC2Id == hfpInId || defC0Id != targetMicId)) {
                        SetDefaultAllRoles(pc, targetMicId);
                        defC0Id = targetMicId; defC0Name = targetMicName;
                        defC2Id = targetMicId; defC2Name = targetMicName;
                        lock (StateLock) {
                            LastEventNote = "Routed Default Mic to " + targetMicName + " (OBS/Broadcast HD Safe)";
                        }
                    }
                    banner = "HD STEREO LOCKED -- Mic on " + (!string.IsNullOrEmpty(defC0Name) ? defC0Name : "External") + " (OBS/Broadcast Safe)";
                } else if (mode == "force-call") {
                    if (!string.IsNullOrEmpty(hfpOutId) && (defR0Id != hfpOutId || defR2Id != hfpOutId)) {
                        SetDefaultAllRoles(pc, hfpOutId);
                        defR0Id = hfpOutId; defR0Name = hfpOutName;
                        defR2Id = hfpOutId; defR2Name = hfpOutName;
                        ForceCallSwitched = true;
                    }
                    string desiredMicId = !string.IsNullOrEmpty(vmicId) ? vmicId : hfpInId;
                    string desiredMicName = !string.IsNullOrEmpty(vmicId) ? vmicName : hfpInName;
                    if (!string.IsNullOrEmpty(desiredMicId) && (defC0Id != desiredMicId || defC2Id != desiredMicId)) {
                        SetDefaultAllRoles(pc, desiredMicId);
                        defC0Id = desiredMicId; defC0Name = desiredMicName;
                        defC2Id = desiredMicId; defC2Name = desiredMicName;
                    }
                    DspFeedRequested = !string.IsNullOrEmpty(hfpInId) && !string.IsNullOrEmpty(vmicId);
                    banner = "FORCED CALL MODE -- All PC Audio & +" + MicBoostDb + "dB Sony DSP Mic Active";
                } else {
                    DspFeedRequested = false;
                    if (ForceCallSwitched && !string.IsNullOrEmpty(stereoId)) {
                        SetDefaultMediaRoles(pc, stereoId);
                        ForceCallSwitched = false;
                    }
                    banner = "MANUAL MODE -- Automatic endpoint switching paused";
                }

                // 6. Read volumes & mute flags
                int sVol, hOutVol, hMicVol;
                bool sMute, hOutMute, hMicMute;
                ReadVolAndMute(enm, stereoId, out sVol, out sMute);
                ReadVolAndMute(enm, hfpOutId, out hOutVol, out hOutMute);
                ReadVolAndMute(enm, hfpInId, out hMicVol, out hMicMute);

                lock (StateLock) {
                    StereoRenderId = stereoId; StereoRenderName = stereoName;
                    HfpRenderId = hfpOutId; HfpRenderName = hfpOutName;
                    HfpCaptureId = hfpInId; HfpCaptureName = hfpInName;
                    VirtualMicId = vmicId; VirtualMicName = vmicName;
                    DefaultRenderConsoleId = defR0Id; DefaultRenderConsoleName = defR0Name;
                    DefaultRenderCommId = defR2Id; DefaultRenderCommName = defR2Name;
                    DefaultCaptureConsoleId = defC0Id; DefaultCaptureConsoleName = defC0Name;
                    DefaultCaptureCommId = defC2Id; DefaultCaptureCommName = defC2Name;
                    StereoVol = sVol; StereoMute = sMute;
                    HfpOutVol = hOutVol; HfpOutMute = hOutMute;
                    HfpMicVol = hMicVol; HfpMicMute = hMicMute;
                    StereoActiveApps = stereoApps;
                    HfpOutActiveApps = hfpOutApps;
                    HfpMicActiveApps = allSonyMicClients;
                    ExternalMicEntries = extMics;
                    ActiveRouteBanner = banner;
                }
                EmitState(false);
            } catch { }

            WakeAudio.WaitOne(250);
            WakeAudio.Reset();
        }

        // Clean exit restore: restore Stereo playback and native HFP Capture when app closes
        DspFeedRequested = false;
        try {
            if (!string.IsNullOrEmpty(StereoRenderId)) {
                SetDefaultMediaRoles(pc, StereoRenderId);
            }
            if (!string.IsNullOrEmpty(HfpCaptureId)) {
                SetDefaultAllRoles(pc, HfpCaptureId);
            }
        } catch { }
    }

    public static void HandleCommand(string line) {
        if (string.IsNullOrWhiteSpace(line)) return;
        string[] parts = line.Trim().Split(new char[] { '|' });
        string cmd = parts[0];

        if (cmd == "shutdown") {
            Running = false;
            DspFeedRequested = false;
            WakeAudio.Set();
            return;
        }
        if (cmd == "set-anc" && parts.Length >= 4) {
            string mode = parts[1];
            int level = Math.Max(1, Math.Min(20, int.Parse(parts[2])));
            bool voice = parts[3] == "1";
            byte on = (byte)(mode != "off" ? 1 : 0);
            byte amb = (byte)(mode == "ambient" ? 1 : 0);
            byte vf = (byte)(voice ? 1 : 0);
            lock (StateLock) {
                AncMode = mode;
                AmbientLevel = level;
                VoiceFocus = voice;
                LastEventNote = "Sent ANC mode -> " + mode.ToUpper() + (mode == "ambient" ? (" (Lv " + level + ")") : "");
            }
            SonyTxQueue.Enqueue(new byte[] { 0x68, 0x17, 0x01, on, amb, vf, (byte)level });
            EmitState(false);
        } else if (cmd == "set-eq" && parts.Length >= 8) {
            int preset = int.Parse(parts[1]);
            byte[] payload = new byte[10];
            payload[0] = 0x58;
            payload[1] = 0x00;
            payload[2] = (byte)preset;
            payload[3] = 0x06;
            lock (StateLock) {
                EqPreset = preset;
                for (int i = 0; i < 6; i++) {
                    int b = Math.Max(0, Math.Min(20, int.Parse(parts[2 + i])));
                    EqBands[i] = b;
                    payload[4 + i] = (byte)b;
                }
                LastEventNote = "Applied 6-Band Hardware EQ to WH-CH720N";
            }
            SonyTxQueue.Enqueue(payload);
            EmitState(false);
        } else if (cmd == "refresh-sony") {
            QueueInitialSonyQueries();
        } else if (cmd == "set-rfcomm" && parts.Length >= 2) {
            RfcommEnabled = parts[1] == "1";
            lock (StateLock) {
                LastEventNote = RfcommEnabled ? "Resumed Bluetooth MDR control link" : "Released Bluetooth MDR link (Phone App Free)";
            }
            EmitState(false);
        } else if (cmd == "set-routing" && parts.Length >= 2) {
            RoutingMode = parts[1];
            if (parts.Length >= 3 && !string.IsNullOrEmpty(parts[2])) {
                PreferredExtMicId = parts[2];
            }
            lock (StateLock) {
                LastEventNote = "Routing mode -> " + RoutingMode.ToUpper();
            }
            WakeAudio.Set();
        } else if (cmd == "set-ext-mic" && parts.Length >= 2) {
            PreferredExtMicId = parts[1];
            lock (StateLock) {
                LastEventNote = "Selected external mic for HD Lock mode";
            }
            WakeAudio.Set();
        } else if (cmd == "audio-cmd" && parts.Length >= 2) {
            AudioCmdQueue.Enqueue(line.Substring("audio-cmd|".Length));
            WakeAudio.Set();
        }
    }

    public static void RunLoop() {
        Thread btThread = new Thread(SonyRfcommThread);
        btThread.IsBackground = true;
        btThread.Start();

        Thread dspThread = new Thread(SonyDspBridgeThread);
        dspThread.IsBackground = true;
        dspThread.SetApartmentState(ApartmentState.MTA);
        dspThread.Start();

        Thread audioThread = new Thread(AudioRouterThread);
        audioThread.IsBackground = true;
        audioThread.SetApartmentState(ApartmentState.MTA);
        audioThread.Start();

        while (Running) {
            string line = Console.In.ReadLine();
            if (line == null) {
                Running = false;
                DspFeedRequested = false;
                WakeAudio.Set();
                break;
            }
            HandleCommand(line);
        }

        dspThread.Join(800);
        audioThread.Join(1200);
    }
}
`;

function buildBootstrapEncodedCommand() {
  const psScript = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$b64 = [Console]::In.ReadLine()
if (-not $b64) { exit 0 }
$cs = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))
Add-Type -TypeDefinition $cs -Language CSharp
[SonyDaemon]::RunLoop()
`;
  return Buffer.from(psScript, 'utf16le').toString('base64');
}

class HeadphoneBridge extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.buf = '';
    this.stopped = false;
  }

  start() {
    if (this.proc) return;
    this.stopped = false;
    const encoded = buildBootstrapEncodedCommand();
    this.proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );
    const b64Cs = Buffer.from(CSHARP_SOURCE, 'utf8').toString('base64');
    this.proc.stdin.write(b64Cs + '\n');

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line || line[0] !== '{') continue;
        try {
          const msg = JSON.parse(line);
          if (msg && msg.type === 'state') {
            this.emit('state', msg);
          }
        } catch (_) {
          // ignore malformed line
        }
      }
    });

    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (errText) => {
      if (!errText) return;
      const trimmed = errText.trim();
      if (!trimmed || trimmed.startsWith('#< CLIXML') || trimmed.includes('Preparing modules for first use')) {
        return;
      }
      console.error('[HeadphoneBridge]', trimmed);
    });

    this.proc.on('exit', () => {
      this.proc = null;
      if (!this.stopped) {
        setTimeout(() => {
          if (!this.stopped) this.start();
        }, 1500);
      }
    });
  }

  sendRaw(line) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return;
    try {
      this.proc.stdin.write(line + '\n');
    } catch (_) {}
  }

  setAncMode(mode, ambientLevel, voiceFocus) {
    const cleanMode = ['off', 'anc', 'ambient'].includes(mode) ? mode : 'off';
    const lvl = Math.max(1, Math.min(20, Number(ambientLevel) || 20));
    const vf = voiceFocus ? '1' : '0';
    this.sendRaw(`set-anc|${cleanMode}|${lvl}|${vf}`);
  }

  setEq(preset, bands) {
    const p = Number.isFinite(Number(preset)) ? Number(preset) : 0xa0;
    const b = Array.isArray(bands) && bands.length === 6
      ? bands.map((v) => Math.max(0, Math.min(20, Math.round(Number(v) || 10))))
      : [10, 10, 10, 10, 10, 10];
    this.sendRaw(`set-eq|${p}|${b.join('|')}`);
  }

  refreshSony() {
    this.sendRaw('refresh-sony');
  }

  setRfcommEnabled(enabled) {
    this.sendRaw(`set-rfcomm|${enabled ? '1' : '0'}`);
  }

  setRoutingMode(mode, preferredExtMicId) {
    const valid = ['smart-auto', 'hd-lock', 'force-call', 'manual'];
    const m = valid.includes(mode) ? mode : 'smart-auto';
    this.sendRaw(`set-routing|${m}|${preferredExtMicId || ''}`);
  }

  setPreferredExtMic(micId) {
    this.sendRaw(`set-ext-mic|${micId || ''}`);
  }

  sendAudioCommand(subCmd) {
    this.sendRaw(`audio-cmd|${subCmd}`);
  }

  stop() {
    this.stopped = true;
    if (!this.proc) return;
    try {
      this.sendRaw('shutdown');
      this.proc.stdin.end();
    } catch (_) {}
  }
}

module.exports = { HeadphoneBridge };
