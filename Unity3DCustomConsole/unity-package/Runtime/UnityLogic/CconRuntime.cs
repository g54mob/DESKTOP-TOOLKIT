#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
using System;
using System.Diagnostics;
using System.IO;
using System.Threading;

using UnityEngine;
#if UNITY_EDITOR
using UnityEditor;
#endif

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Owns this domain's session and transport; forwards Unity logs, answers requests.</summary>
    public static class CconRuntime
    {
        #region private API
        /// <summary>Protocol core.</summary>
        static ConsoleSession session;
        /// <summary>TCP client.</summary>
        static CconTransport transport;
        /// <summary>Project folder, forward slashes.</summary>
        static string projectPath;
        /// <summary>Stack path trim.</summary>
        static string trimPrefix;
        /// <summary>Viewer port.</summary>
        static int port = defaultPort;
        /// <summary>We forced runInBackground on.</summary>
        static bool hasForcedRunInBackground;
        /// <summary>runInBackground before connect.</summary>
        static bool savedRunInBackground;
        /// <summary>Logging switched off at run time.</summary>
        static volatile bool isDisabled;
        /// <summary>This process id.</summary>
        static int processId;
        /// <summary>Play state, read on the main thread.</summary>
        static volatile bool isPlayingNow;
        /// <summary>Forced flag key (survives reloads).</summary>
        const string forcedKey = "SPACE_UPM.CustomConsole.forcedRunInBackground";
        /// <summary>Saved value key (survives reloads).</summary>
        const string savedKey = "SPACE_UPM.CustomConsole.savedRunInBackground";
        /// <summary>Object entries kept alive.</summary>
        const int entryCap = 2000;
        /// <summary>Default viewer port.</summary>
        const int defaultPort = 47321;
        /// <summary>Stack frames per entry.</summary>
        const int maxStackFrames = 32;
        /// <summary>Requests per tick.</summary>
        const int requestsPerTick = 64;
        /// <summary>Main-thread budget ms.</summary>
        const double tickBudgetMs = 8.0;
        /// <summary>Own frames to skip.</summary>
        const string packageNamespace = "SPACE_UPM.CustomConsole";
        /// <summary>Port override variable.</summary>
        const string portVariable = "CCON_PORT";
        /// <summary>Unix epoch.</summary>
        static readonly DateTime epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        /// <summary>Lazy start (main thread).</summary>
        static void EnsureStarted()
        {
            if (session != null) return;
            projectPath = Directory.GetParent(Application.dataPath).FullName.Replace('\\', '/');
            trimPrefix = projectPath + "/";
            port = int.TryParse(Environment.GetEnvironmentVariable(portVariable), out var fromEnv) && fromEnv > 0 && fromEnv < 65536 ? fromEnv : port;
            processId = GetProcessId();
            isPlayingNow = Application.isPlaying;
#if UNITY_EDITOR
            // -> a domain reload during Play (Recompile And Continue Playing) resets statics, not Player Settings
            hasForcedRunInBackground = SessionState.GetBool(forcedKey, false);
            savedRunInBackground = SessionState.GetBool(savedKey, false);
#endif
            session = new ConsoleSession(entryCap);
            // -> prompt calls (ClassName.CCONIns.Method()) run in Play mode only
            session.SetPlayModeProbe(() => Application.isPlaying);
            session.SetPingHandler(GetPingResult);
            session.SetSender(SendLine);
            ValueFormatter.SetDestroyedProbe(IsDestroyed);
            transport = new CconTransport(BuildHello, BuildDroppedNotice, session.TryHandleOffMainThread);
            transport.Start(port);
            // purpose: mirror every Unity console line (any thread) into the viewer
            Application.logMessageReceivedThreaded += HandleUnityLog;
#if UNITY_EDITOR
            // -> never Application.quitting here: the Editor raises it on every Play stop
            // purpose: close the socket when the Editor shuts down
            EditorApplication.quitting += Stop;
            // purpose: close the socket before the domain unloads
            AssemblyReloadEvents.beforeAssemblyReload += Stop;
            // purpose: leaving Play mode destroys every Play object -> new session
            EditorApplication.playModeStateChanged += HandlePlayModeChanged;
#else
            // purpose: close the socket before the player exits
            Application.quitting += Stop;
#endif
        }
        /// <summary>Socket teardown.</summary>
        static void Stop()
        {
            if (transport != null) transport.Stop();
        }
        /// <summary>New session id.</summary>
        static void RenewSession()
        {
            session.SetNewSession(null);
            transport.Send(BuildHello());
        }
        /// <summary>hello line.</summary>
        static string BuildHello()
        {
            // -> carries the disabled flag, so a viewer launched (or restarted) later still shows the banner
            return session.BuildHelloLine(projectPath, Application.unityVersion, Application.platform.ToString(), Application.isEditor, processId, isPlayingNow, isDisabled);
        }
        /// <summary>Queues one line (any thread).</summary>
        static void SendLine(string line)
        {
            if (transport != null) transport.Send(line);
        }
        /// <summary>Current process id, or 0.</summary>
        static int GetProcessId()
        {
            try
            {
                return Process.GetCurrentProcess().Id;
            }
            catch (Exception)
            {
                return 0;
            }
        }
        /// <summary>Records the forced runInBackground state.</summary>
        static void SetForcedRunInBackground(bool isForced)
        {
            hasForcedRunInBackground = isForced;
#if UNITY_EDITOR
            SessionState.SetBool(forcedKey, isForced);
            SessionState.SetBool(savedKey, savedRunInBackground);
#endif
        }
        /// <summary>Offline drop notice.</summary>
        static string BuildDroppedNotice(int dropped) =>
            session.BuildLogLine(LogLevel.warn, dropped + " entries were dropped while the viewer was offline", "CCON", "", Thread.CurrentThread.ManagedThreadId, GetNowMs());
        /// <summary>Unix ms now.</summary>
        static double GetNowMs() => (DateTime.UtcNow - epoch).TotalMilliseconds;
        /// <summary>Destroyed Unity object.</summary>
        static bool IsDestroyed(object value)
        {
            try
            {
                // -> Unity's overloaded == (static type UnityEngine.Object) sees destroyed natives
                return value is UnityEngine.Object unityObject && unityObject == null;
            }
            catch (Exception)
            {
                return false;
            }
        }
        /// <summary>Editor select and ping.</summary>
        static string GetPingResult(object value)
        {
#if UNITY_EDITOR
            if (value is UnityEngine.Object unityObject && unityObject != null)
            {
                Selection.activeObject = unityObject;
                EditorGUIUtility.PingObject(unityObject);
                return "selected " + unityObject.name;
            }
            return value is UnityEngine.Object ? "object destroyed" : "not a UnityEngine.Object";
#else
            return "ping needs the Editor";
#endif
        }
        /// <summary>Unity log mirror.</summary>
        static void HandleUnityLog(string condition, string stackTrace, LogType type)
        {
            // -> CCON.Disable() wins; while enabled, the viewer's mirror checkbox still decides
            if (isDisabled || session == null || !session.IsMirrorOn()) return;
            LogLevel level = type == LogType.Log ? LogLevel.log : type == LogType.Warning ? LogLevel.warn : LogLevel.error;
            string label = type == LogType.Log ? "Debug.Log" : type == LogType.Warning ? "Debug.LogWarning" : type == LogType.Assert ? "Debug.Assert"
                : type == LogType.Exception ? "Debug.LogException" : "Debug.LogError";
            transport.Send(session.BuildLogLine(level, condition, label, stackTrace, Thread.CurrentThread.ManagedThreadId, GetNowMs()));
        }
        /// <summary>runInBackground follow.</summary>
        static void RefreshRunInBackground()
        {
            // -> in the Editor this setter writes Player Settings: touch it only while playing
            if (!Application.isPlaying) return;
            bool isConnected = transport.IsConnected();
            // -> re-asserted every tick, not once: Play entry or a CLI override can switch it back off,
            //    and then an unfocused Editor freezes Play and no request is answered (seen live)
            if (isConnected && !Application.runInBackground)
            {
                if (!hasForcedRunInBackground) savedRunInBackground = false;
                SetForcedRunInBackground(true);
                Application.runInBackground = true;
            }
            else if (!isConnected && hasForcedRunInBackground)
            {
                SetForcedRunInBackground(false);
                Application.runInBackground = savedRunInBackground;
            }
        }
#if UNITY_EDITOR
        /// <summary>Editor domain start.</summary>
        [InitializeOnLoadMethod]
        static void HandleEditorLoad()
        {
            // -> Unity's asset import workers (-batchMode helpers) load editor scripts too; connected, they
            //    claimed the Editor's tab with their own session and the real Editor's logs went stale
            if (AssetDatabase.IsAssetImportWorkerProcess()) return;
            EnsureStarted();
        }
        /// <summary>Play mode transitions.</summary>
        static void HandlePlayModeChanged(PlayModeStateChange change)
        {
            if (change == PlayModeStateChange.ExitingPlayMode && hasForcedRunInBackground)
            {
                // -> hand Player Settings back exactly as they were before Play
                Application.runInBackground = savedRunInBackground;
                SetForcedRunInBackground(false);
            }
            if (change != PlayModeStateChange.EnteredEditMode) return;
            isPlayingNow = false;
            RenewSession();
        }
#endif
        /// <summary>Play start or player boot.</summary>
        [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.SubsystemRegistration)]
        static void HandlePlayStart()
        {
            // -> with domain reload off the edit-mode session survives into Play: renew it
            bool wasRunning = session != null;
            EnsureStarted();
            isPlayingNow = true;
            if (wasRunning) RenewSession();
        }
        #endregion
        #region Public API
        /// <summary>Builds and queues one entry (any thread); never throws into game code.</summary>
        public static void Submit(LogLevel level, object value, string label)
        {
            if (isDisabled || session == null) return;
            try
            {
                // -> own frames are dropped by namespace, not by count: the JIT may inline CCON.Log
                string stack = StackFormatter.GetText(new StackTrace(1, true), packageNamespace, trimPrefix, maxStackFrames);
                transport.Send(session.BuildLogLine(level, value, label, stack, Thread.CurrentThread.ManagedThreadId, GetNowMs()));
            }
            catch (Exception e)
            {
                transport.Send(session.BuildLogLine(LogLevel.error, "CCON could not log a " + (value == null ? "null" : value.GetType().Name) + ": " + e.Message, label, "", Thread.CurrentThread.ManagedThreadId, GetNowMs()));
            }
        }
        /// <summary>Object budget per snapshot.</summary>
        const int snapshotMaxObjects = 100000;
        /// <summary>Copies obj now (calling thread) and logs the copy; never throws into game code.</summary>
        public static void SubmitSnapshot(object obj, string label, int depth)
        {
            if (isDisabled || session == null) return;
            try
            {
                // -> must run here, synchronously: copying later would not be "this instant"
                object copy = SnapshotCloner.GetSnapshot(obj, depth, snapshotMaxObjects, out var note);
                string stack = StackFormatter.GetText(new StackTrace(1, true), packageNamespace, trimPrefix, maxStackFrames);
                transport.Send(session.BuildLogLine(LogLevel.log, copy, label, stack, Thread.CurrentThread.ManagedThreadId, GetNowMs(), note));
            }
            catch (Exception e)
            {
                transport.Send(session.BuildLogLine(LogLevel.error, "CCON could not snapshot a " + (obj == null ? "null" : obj.GetType().Name) + ": " + e.Message, label, "", Thread.CurrentThread.ManagedThreadId, GetNowMs()));
            }
        }
        /// <summary>Answers queued viewer requests within a small main-thread budget.</summary>
        public static void Pump()
        {
            if (transport == null) return;
            // -> the socket thread builds hello lines: it reads this cache, never the Unity API
            isPlayingNow = Application.isPlaying;
            RefreshRunInBackground();
            Stopwatch watch = Stopwatch.StartNew();
            for (int handled = 0; handled < requestsPerTick && watch.Elapsed.TotalMilliseconds < tickBudgetMs; handled += 1)
            {
                if (!transport.TryDequeueInbound(out var line)) break;
                try
                {
                    string reply = session.HandleRequestLine(line);
                    if (reply != null) transport.Send(reply);
                }
                catch (Exception e)
                {
                    UnityEngine.Debug.LogWarning("[CCON] request failed: " + e.Message);
                }
            }
        }
        /// <summary>Turns every log call into an immediate return; the viewer shows a banner.</summary>
        public static void SetEnabled(bool isEnabled)
        {
            if (isDisabled == !isEnabled) return;
            isDisabled = !isEnabled;
            if (session == null) return;
            // -> one hello per switch, never a message per call: that would cost what Disable saves
            transport.Send(BuildHello());
        }
        /// <summary>False after Disable() until Enable().</summary>
        public static bool IsEnabled() => !isDisabled;
        /// <summary>True while the viewer is connected.</summary>
        public static bool IsConnected() => transport != null && transport.IsConnected();
        /// <summary>Reconnects on another port.</summary>
        public static void SetPort(int newPort)
        {
            port = newPort;
            if (transport == null) return;
            transport.Stop();
            transport = new CconTransport(BuildHello, BuildDroppedNotice, session.TryHandleOffMainThread);
            transport.Start(port);
        }
        #endregion
    }
}
#endif
