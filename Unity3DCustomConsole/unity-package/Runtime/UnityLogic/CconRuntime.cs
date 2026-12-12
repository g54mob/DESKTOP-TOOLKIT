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
        /// <summary>Main-thread ticks (frame stamp).</summary>
        static volatile int frameStamp;
        /// <summary>Unity main thread id.</summary>
        static int mainThreadId = -1;
        /// <summary>Play state, read on the main thread.</summary>
        static volatile bool isPlayingNow;
        /// <summary>Forced flag key (survives reloads).</summary>
        const string forcedKey = "SPACE_UPM.CustomConsole.forcedRunInBackground";
        /// <summary>Saved value key (survives reloads).</summary>
        const string savedKey = "SPACE_UPM.CustomConsole.savedRunInBackground";
        /// <summary>Object entries kept alive.</summary>
        const int entryCap = 2000;
        /// <summary>Log calls per second.</summary>
        const int floodLimitPerSecond = 2000;
        /// <summary>Runaway-loop log budget.</summary>
        static readonly FloodGuard flood = new FloodGuard(floodLimitPerSecond);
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
            mainThreadId = Thread.CurrentThread.ManagedThreadId;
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
            session.BuildLogLine(LogLevel.error, dropped + " entries were dropped (send queue full, or the viewer was offline)", "CCON", "", Thread.CurrentThread.ManagedThreadId, GetNowMs());
        /// <summary>Stop rows label.</summary>
        const string stopLabel = "CCON.Stop";
        /// <summary>First sighting at a call site: where, how deep, full stack.</summary>
        static string BuildStopLine(string site)
        {
            StackTrace trace = new StackTrace(1, true);
            // -> recursion depth = frames of the checking method on the stack (1 = not recursive)
            int depth = StackFormatter.GetRecursionDepth(trace, packageNamespace);
            string where = depth > 1 ? ", recursion depth " + depth : "";
            return session.BuildLogLine(LogLevel.log, "Stopped by CCON.ShouldStop() at " + site + where, stopLabel, StackFormatter.GetText(trace, packageNamespace, trimPrefix, maxStackFrames), Thread.CurrentThread.ManagedThreadId, GetNowMs());
        }
        /// <summary>Over / OverTime trip row.</summary>
        static string BuildGuardLine(string guard, string site, string what)
        {
            StackTrace trace = new StackTrace(1, true);
            int depth = StackFormatter.GetRecursionDepth(trace, packageNamespace);
            string where = depth > 1 ? ", recursion depth " + depth : "";
            return session.BuildLogLine(LogLevel.error, guard + " tripped at " + site + ": " + what + where + " -- the result after this point is partial", "CCON.Over", StackFormatter.GetText(trace, packageNamespace, trimPrefix, maxStackFrames), Thread.CurrentThread.ManagedThreadId, GetNowMs());
        }
        /// <summary>Run key: frame on the main thread, 0 elsewhere.</summary>
        static int GetFrame() => Thread.CurrentThread.ManagedThreadId == mainThreadId ? frameStamp : 0;
        /// <summary>Site text, eg GetPath (Day06.cs:57).</summary>
        static string GetSite(string member, string file, int line) => member + " (" + Path.GetFileName(file) + ":" + line + ")";
        /// <summary>Flood notice line.</summary>
        static string BuildFloodNotice(int skipped) =>
            session.BuildLogLine(LogLevel.error, "CCON flood guard: skipped " + skipped + " log calls (limit " + flood.GetLimit() + " per second) -- a loop is logging too fast; guard it (ITER / CCON.ShouldStop())", "CCON", "", Thread.CurrentThread.ManagedThreadId, GetNowMs());
        /// <summary>Budget check; reports skips of finished windows.</summary>
        static bool TryPassFlood()
        {
            // -> before the stack trace: a skipped call costs one lock, so a runaway loop stays cheap
            bool isPassed = flood.TryPass(Environment.TickCount, out var skipped);
            if (skipped > 0) transport.Send(BuildFloodNotice(skipped));
            return isPassed;
        }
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
            if (isDisabled || session == null || !session.IsMirrorOn() || !TryPassFlood()) return;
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
            if (isDisabled || session == null || !TryPassFlood()) return;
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
            if (isDisabled || session == null || !TryPassFlood()) return;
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
            // -> one tick per Editor update / player frame: a loop that freezes Unity never sees it change
            frameStamp += 1;
            if (transport == null) return;
            // -> the socket thread builds hello lines: it reads this cache, never the Unity API
            isPlayingNow = Application.isPlaying;
            RefreshRunInBackground();
            string stopSummary = session.ExpireStopRequest(Environment.TickCount);
            if (stopSummary != null) transport.Send(session.BuildLogLine(LogLevel.log, stopSummary, stopLabel, "", Thread.CurrentThread.ManagedThreadId, GetNowMs()));
            // -> a flood that stopped mid-second still gets its notice
            int skipped = flood.TakeSkipped(Environment.TickCount);
            if (skipped > 0) transport.Send(BuildFloodNotice(skipped));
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
        /// <summary>Over() guard: Stop loops, or this line's (or id's) run passed limit.</summary>
        public static bool IsOver(double limit, object id, string member, string file, int line)
        {
            if (IsStopRequested(member, file, line)) return true;
            if (!SiteBudget.IsOver(file, line, limit, GetFrame(), out var count, out var isFirstTrip, id)) return false;
            // -> one error row per run: the guard tripped, so the result after it is partial
            if (isFirstTrip && session != null && !isDisabled) transport.Send(BuildGuardLine("CCON.Over(" + limit + SiteBudget.GetIdText(id) + ")", GetSite(member, file, line), "passed " + count + " times in one run"));
            return true;
        }
        /// <summary>OverTime() guard: Stop loops, or this line's (or id's) run lasted past seconds.</summary>
        public static bool IsOverTime(double seconds, object id, string member, string file, int line)
        {
            if (IsStopRequested(member, file, line)) return true;
            if (!SiteBudget.IsOverTime(file, line, seconds, GetFrame(), Stopwatch.GetTimestamp(), Stopwatch.Frequency, out var elapsedMs, out var isFirstTrip, id)) return false;
            if (isFirstTrip && session != null && !isDisabled) transport.Send(BuildGuardLine("CCON.OverTime(" + seconds + " s" + SiteBudget.GetIdText(id) + ")", GetSite(member, file, line), "still running after " + elapsedMs + " ms in one run"));
            return true;
        }
        /// <summary>True after the viewer's Stop loops button.</summary>
        public static bool IsStopRequested(string member, string file, int line)
        {
            // -> the per-iteration cost while no stop is pending: one volatile read, no allocation
            if (session == null || !session.IsStopPending()) return false;
            return IsStopRequestedAt(member + " (" + Path.GetFileName(file) + ":" + line + ")");
        }
        /// <summary>CCON.ReqStop: same as IsStopRequested, call site read from the stack.</summary>
        public static bool IsStopRequestedHere()
        {
            if (session == null || !session.IsStopPending()) return false;
            // -> a property gets no caller info: find the first frame outside the package (only while a stop is pending)
            foreach (StackFrame frame in new StackTrace(1, true).GetFrames() ?? new StackFrame[0])
            {
                var method = frame.GetMethod();
                if (method == null || (method.DeclaringType != null && method.DeclaringType.Namespace == packageNamespace)) continue;
                string file = frame.GetFileName();
                // -> coroutine / iterator bodies run as "<STIMULATE>d__2.MoveNext": show "STIMULATE"
                string name = method.Name;
                string owner = method.DeclaringType != null ? method.DeclaringType.Name : "";
                if (name == "MoveNext" && owner.StartsWith("<") && owner.IndexOf('>') > 1) name = owner.Substring(1, owner.IndexOf('>') - 1).TrimStart('<');
                return IsStopRequestedAt(name + (string.IsNullOrEmpty(file) ? "" : " (" + Path.GetFileName(file) + ":" + frame.GetFileLineNumber() + ")"));
            }
            return IsStopRequestedAt("?");
        }
        /// <summary>Counts the site; first sighting logs a CCON.Stop row.</summary>
        static bool IsStopRequestedAt(string site)
        {
            if (!session.IsStopRequested(site, out var isFirstAtSite)) return false;
            if (isFirstAtSite) transport.Send(BuildStopLine(site));
            return true;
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
