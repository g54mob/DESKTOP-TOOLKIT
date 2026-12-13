using System.Diagnostics;
using System.Runtime.CompilerServices;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Public facade: CCON.Log(anyObject) sends a lazily expandable entry to the viewer.</summary>
    public static class CCON
    {
        #region private API
        /// <summary>Help() cheat sheet.</summary>
        const string helpText =
            "CCON API (using SPACE_UPM.CustomConsole;)  call -- why / where\n" +
            "Log(obj, label)                 live object row, expand reads it NOW -- inspect state anywhere\n" +
            "Warn / Error(obj, label)        same, warning / error level -- flag problems\n" +
            "LogSnapshot(obj, label, depth)  copy taken now -- per-iteration history in loops (pass a depth)\n" +
            "Over(limit, id)                 true past limit passes of this line (or of id), or Stop loops -- if (CCON.Over(1e5)) break;\n" +
            "OverTime(seconds, id)           true once this run lasted past seconds, or Stop loops -- if (CCON.OverTime(5)) break;\n" +
            "ShouldStop()                    true after Stop loops -- manual brake only\n" +
            "ReqStop                         same as ShouldStop(), no parentheses -- while (busy && !CCON.ReqStop)\n" +
            "Disable() / Enable()            all logging + Debug.Log mirror off / on -- silence hot paths, builds\n" +
            "IsEnabled()                     logging on? -- after Disable()\n" +
            "IsConnected()                   viewer open? -- skip expensive logs when nobody watches\n" +
            "SetPort(port)                   other viewer port (default 47321) -- second viewer\n" +
            "\"text\".Tag(\"lime\", RichTag.bold) rich-text tags (color name / #hex, bold, italic, underline, strike) -- CCON.Log, Debug.Log\n" +
            "Help()                          this list\n" +
            "static T CCONIns; Awake() => CCONIns = this;   prompt runs T.CCONIns.Method(args) -- Play mode\n" +
            "Details: API.md in the package";
#if !(UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION)
        /// <summary>Unity main thread (Release).</summary>
        static int releaseMainThreadId = -1;
        /// <summary>Captures the main thread.</summary>
        [UnityEngine.RuntimeInitializeOnLoadMethod(UnityEngine.RuntimeInitializeLoadType.SubsystemRegistration)]
        static void CaptureMainThread() => releaseMainThreadId = System.Threading.Thread.CurrentThread.ManagedThreadId;
        /// <summary>Run key: frame on the main thread, 0 elsewhere.</summary>
        static int GetReleaseFrame() => System.Threading.Thread.CurrentThread.ManagedThreadId == releaseMainThreadId ? UnityEngine.Time.frameCount : 0;
#endif
        #endregion
        #region Public API
        /// <summary>Logs a one-line-per-call API cheat sheet to the viewer.</summary>
        [Conditional("UNITY_EDITOR"), Conditional("UNITY_INCLUDE_INSTRUMENTATION")]
        public static void Help()
        {
#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
            CconRuntime.Submit(LogLevel.log, helpText, "CCON.Help");
#endif
        }
        /// <summary>Loop / recursion guard: true past limit passes of this line (or id), or Stop loops.</summary>
        public static bool Over(double limit, object id = null, [CallerMemberName] string member = "", [CallerFilePath] string file = "", [CallerLineNumber] int line = 0)
        {
#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
            return CconRuntime.IsOver(limit, id, member, file, line);
#else
            // -> Release keeps the guard (no viewer): count only, one console error per run
            if (!SiteBudget.IsOver(file, line, limit, GetReleaseFrame(), out var count, out var isFirstTrip, id)) return false;
            if (isFirstTrip) UnityEngine.Debug.LogError("CCON.Over(" + limit + SiteBudget.GetIdText(id) + ") tripped at " + member + " (" + file + ":" + line + "): passed " + count + " times in one run");
            return true;
#endif
        }
        /// <summary>Time guard: true once this line's (or id's) run lasted past seconds, or Stop loops.</summary>
        public static bool OverTime(double seconds, object id = null, [CallerMemberName] string member = "", [CallerFilePath] string file = "", [CallerLineNumber] int line = 0)
        {
#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
            return CconRuntime.IsOverTime(seconds, id, member, file, line);
#else
            if (!SiteBudget.IsOverTime(file, line, seconds, GetReleaseFrame(), Stopwatch.GetTimestamp(), Stopwatch.Frequency, out var elapsedMs, out var isFirstTrip, id)) return false;
            if (isFirstTrip) UnityEngine.Debug.LogError("CCON.OverTime(" + seconds + " s" + SiteBudget.GetIdText(id) + ") tripped at " + member + " (" + file + ":" + line + "): still running after " + elapsedMs + " ms");
            return true;
#endif
        }
        /// <summary>Short ShouldStop(): eg while (busy &amp;&amp; !CCON.ReqStop) { ... }</summary>
        public static bool ReqStop
        {
            get
            {
#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
                return CconRuntime.IsStopRequestedHere();
#else
                return false;
#endif
            }
        }
        /// <summary>True after the viewer's Stop loops button; check it in long or endless loops.</summary>
        public static bool ShouldStop([CallerMemberName] string member = "", [CallerFilePath] string file = "", [CallerLineNumber] int line = 0)
        {
#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
            // -> the compiler fills in the call site: the viewer reports which loop stopped, at no runtime cost
            return CconRuntime.IsStopRequested(member, file, line);
#else
            return false;
#endif
        }
        /// <summary>Stops all logging and the mirror; the viewer shows a banner.</summary>
        public static void Disable()
        {
#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
            CconRuntime.SetEnabled(false);
#endif
        }
        /// <summary>Resumes logging after Disable().</summary>
        public static void Enable()
        {
#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
            CconRuntime.SetEnabled(true);
#endif
        }
        /// <summary>False between Disable() and Enable() (and in Release builds).</summary>
        public static bool IsEnabled()
        {
#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
            return CconRuntime.IsEnabled();
#else
            return false;
#endif
        }
        /// <summary>Logs a deep copy taken now (depth levels; deeper stays live).</summary>
        [Conditional("UNITY_EDITOR"), Conditional("UNITY_INCLUDE_INSTRUMENTATION")]
        public static void LogSnapshot(object obj, string label = "", int depth = int.MaxValue)
        {
#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
            CconRuntime.SubmitSnapshot(obj, label, depth);
#endif
        }
        /// <summary>Logs any object; classes stay live, structs are snapshots.</summary>
        [Conditional("UNITY_EDITOR"), Conditional("UNITY_INCLUDE_INSTRUMENTATION")]
        public static void Log(object obj, string label = "")
        {
#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
            CconRuntime.Submit(LogLevel.log, obj, label);
#endif
        }
        /// <summary>Logs any object at warning level.</summary>
        [Conditional("UNITY_EDITOR"), Conditional("UNITY_INCLUDE_INSTRUMENTATION")]
        public static void Warn(object obj, string label = "")
        {
#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
            CconRuntime.Submit(LogLevel.warn, obj, label);
#endif
        }
        /// <summary>Logs any object at error level.</summary>
        [Conditional("UNITY_EDITOR"), Conditional("UNITY_INCLUDE_INSTRUMENTATION")]
        public static void Error(object obj, string label = "")
        {
#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
            CconRuntime.Submit(LogLevel.error, obj, label);
#endif
        }
        /// <summary>True while the viewer app is connected.</summary>
        public static bool IsConnected()
        {
#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
            return CconRuntime.IsConnected();
#else
            return false;
#endif
        }
        /// <summary>Points the client at another viewer port and reconnects.</summary>
        [Conditional("UNITY_EDITOR"), Conditional("UNITY_INCLUDE_INSTRUMENTATION")]
        public static void SetPort(int port)
        {
#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
            CconRuntime.SetPort(port);
#endif
        }
        #endregion
    }
}
