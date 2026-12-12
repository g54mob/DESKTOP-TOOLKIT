using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.CompilerServices;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Pass counter per call site; a pause starts a new run.</summary>
    public static class SiteBudget
    {
        #region private API
        /// <summary>One call site's run.</summary>
        sealed class Run
        {
            /// <summary>Last pass time.</summary>
            public long lastTicks;
            /// <summary>Passes this run.</summary>
            public int count;
            /// <summary>Already reported.</summary>
            public bool isTripped;
        }
        /// <summary>File + line key.</summary>
        struct Site
        {
            /// <summary>Caller file (interned literal).</summary>
            public string file;
            /// <summary>Caller line.</summary>
            public int line;
        }
        /// <summary>Reference file + line equality.</summary>
        sealed class SiteComparer : IEqualityComparer<Site>
        {
            /// <summary>Same site.</summary>
            public bool Equals(Site a, Site b) => a.line == b.line && (ReferenceEquals(a.file, b.file) || a.file == b.file);
            // -> caller paths are compile-time literals (one interned instance): hash the reference, not the text
            /// <summary>Cheap hash.</summary>
            public int GetHashCode(Site s) => RuntimeHelpers.GetHashCode(s.file) * 31 + s.line;
        }
        /// <summary>Runs per thread, no locks.</summary>
        [ThreadStatic]
        static Dictionary<Site, Run> DOC__Site_Run;
        /// <summary>Pause that starts a new run.</summary>
        static readonly long gapTicks = Stopwatch.Frequency / 10;
        #endregion
        #region public API
        /// <summary>True when this site passed more than limit times in its current run.</summary>
        public static bool IsOver(string file, int line, double limit, long nowTicks, out int count, out bool isFirstTrip)
        {
            if (DOC__Site_Run == null) DOC__Site_Run = new Dictionary<Site, Run>(new SiteComparer());
            Site site = new Site { file = file ?? "", line = line };
            if (!DOC__Site_Run.TryGetValue(site, out var run)) DOC__Site_Run[site] = run = new Run { lastTicks = nowTicks };
            // -> 100 ms without a pass = the loop finished; the next pass is a fresh run (next click, next frame's call)
            if (nowTicks - run.lastTicks > gapTicks)
            {
                run.count = 0;
                run.isTripped = false;
            }
            run.lastTicks = nowTicks;
            if (run.count < int.MaxValue) run.count += 1;
            count = run.count;
            isFirstTrip = false;
            if (run.count <= limit) return false;
            isFirstTrip = !run.isTripped;
            run.isTripped = true;
            return true;
        }
        #endregion
    }
}
