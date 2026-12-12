using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Pass / time budget per call site (or id); a new frame starts a new run.</summary>
    public static class SiteBudget
    {
        #region private API
        /// <summary>One call site's run.</summary>
        sealed class Run
        {
            /// <summary>Frame of this run.</summary>
            public int frame;
            /// <summary>Run start time.</summary>
            public long startTicks;
            /// <summary>Passes this run.</summary>
            public int count;
            /// <summary>Already reported.</summary>
            public bool isTripped;
        }
        /// <summary>File + line key, or an id.</summary>
        struct Site
        {
            /// <summary>Caller file (interned literal).</summary>
            public string file;
            /// <summary>Caller line.</summary>
            public int line;
            /// <summary>Shared-budget id, or null.</summary>
            public object id;
        }
        /// <summary>Reference file + line equality.</summary>
        sealed class SiteComparer : IEqualityComparer<Site>
        {
            /// <summary>Same site, or equal ids.</summary>
            public bool Equals(Site a, Site b) => a.id != null || b.id != null
                ? Equals(a.id, b.id)
                : a.line == b.line && (ReferenceEquals(a.file, b.file) || a.file == b.file);
            // -> caller paths are compile-time literals (one interned instance): hash the reference, not the text;
            //    ids compare by VALUE (1 == 1, "a" == "a" however built; 1 != "1" != 1L)
            /// <summary>Cheap hash.</summary>
            public int GetHashCode(Site s) => s.id != null ? s.id.GetHashCode() : RuntimeHelpers.GetHashCode(s.file) * 31 + s.line;
        }
        /// <summary>Pass runs per thread, no locks.</summary>
        [ThreadStatic]
        static Dictionary<Site, Run> DOC__Site_PassRun;
        /// <summary>Time runs per thread, no locks.</summary>
        [ThreadStatic]
        static Dictionary<Site, Run> DOC__Site_TimeRun;

        /// <summary>This site's run, restarted when the frame changed.</summary>
        static Run GetRun(ref Dictionary<Site, Run> DOC__Site_Run, string file, int line, object id, int frame, long nowTicks)
        {
            if (DOC__Site_Run == null) DOC__Site_Run = new Dictionary<Site, Run>(new SiteComparer());
            // -> an id replaces file + line as the key: every call with that id shares one budget
            Site site = id != null ? new Site { id = id } : new Site { file = file ?? "", line = line };
            if (!DOC__Site_Run.TryGetValue(site, out var run)) DOC__Site_Run[site] = run = new Run { frame = frame, startTicks = nowTicks };
            // -> a loop that freezes Unity runs inside ONE frame; the next click / call comes in a later frame
            if (run.frame != frame)
            {
                run.frame = frame;
                run.startTicks = nowTicks;
                run.count = 0;
                run.isTripped = false;
            }
            return run;
        }
        /// <summary>Trip bookkeeping: true, first trip flagged once.</summary>
        static bool Trip(Run run, out bool isFirstTrip)
        {
            isFirstTrip = !run.isTripped;
            run.isTripped = true;
            return true;
        }
        #endregion
        #region public API
        /// <summary>eg: GetIdText("bfs") -> ", \"bfs\"", GetIdText(7) -> ", 7", null -> ""</summary>
        public static string GetIdText(object id) => id == null ? "" : id is string text ? ", \"" + text + "\"" : ", " + id;
        /// <summary>True when this site (or id) passed more than limit times in this frame's run.</summary>
        public static bool IsOver(string file, int line, double limit, int frame, out int count, out bool isFirstTrip, object id = null)
        {
            Run run = GetRun(ref DOC__Site_PassRun, file, line, id, frame, 0);
            if (run.count < int.MaxValue) run.count += 1;
            count = run.count;
            isFirstTrip = false;
            return run.count > limit && Trip(run, out isFirstTrip);
        }
        /// <summary>True when this site's (or id's) run has lasted more than seconds.</summary>
        public static bool IsOverTime(string file, int line, double seconds, int frame, long nowTicks, long ticksPerSecond, out long elapsedMs, out bool isFirstTrip, object id = null)
        {
            Run run = GetRun(ref DOC__Site_TimeRun, file, line, id, frame, nowTicks);
            long elapsedTicks = nowTicks - run.startTicks;
            elapsedMs = elapsedTicks * 1000 / ticksPerSecond;
            isFirstTrip = false;
            return elapsedTicks > seconds * ticksPerSecond && Trip(run, out isFirstTrip);
        }
        #endregion
    }
}
