using System.Diagnostics;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Public facade: CCON.Log(anyObject) sends a lazily expandable entry to the viewer.</summary>
    public static class CCON
    {
        #region Public API
        /// <summary>Stops all logging at run time (calls return at once); the viewer shows it once.</summary>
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
