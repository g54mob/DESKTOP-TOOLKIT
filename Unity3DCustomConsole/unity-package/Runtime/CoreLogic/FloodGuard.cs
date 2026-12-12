namespace SPACE_UPM.CustomConsole
{
    /// <summary>Per-second log budget; counts the calls it skips.</summary>
    public sealed class FloodGuard
    {
        #region private API
        /// <summary>Calls allowed per window.</summary>
        readonly int limitPerSecond;
        /// <summary>State lock.</summary>
        readonly object gate = new object();
        /// <summary>Window start (TickCount).</summary>
        int windowStart;
        /// <summary>Window has started.</summary>
        bool isStarted;
        /// <summary>Calls passed this window.</summary>
        int passedCount;
        /// <summary>Calls skipped, not yet reported.</summary>
        int skippedCount;

        /// <summary>Takes the skipped count.</summary>
        int TakeSkippedLocked()
        {
            int skipped = skippedCount;
            skippedCount = 0;
            return skipped;
        }
        #endregion
        #region public API
        /// <summary>Guard allowing limitPerSecond calls per second.</summary>
        public FloodGuard(int limitPerSecond) => this.limitPerSecond = limitPerSecond;
        /// <summary>eg: GetLimit() -> 2000</summary>
        public int GetLimit() => limitPerSecond;
        /// <summary>True while this second's budget lasts; skippedBefore = calls skipped in finished windows.</summary>
        public bool TryPass(int nowMs, out int skippedBefore)
        {
            lock (gate)
            {
                skippedBefore = 0;
                // -> unchecked: TickCount wraps every 49 days; the difference stays right
                if (!isStarted || unchecked(nowMs - windowStart) >= 1000)
                {
                    isStarted = true;
                    windowStart = nowMs;
                    passedCount = 0;
                    skippedBefore = TakeSkippedLocked();
                }
                if (passedCount < limitPerSecond)
                {
                    passedCount += 1;
                    return true;
                }
                skippedCount += 1;
                return false;
            }
        }
        /// <summary>Skipped calls once their window is over (0 otherwise); resets the count.</summary>
        public int TakeSkipped(int nowMs)
        {
            lock (gate)
            {
                return isStarted && skippedCount > 0 && unchecked(nowMs - windowStart) >= 1000 ? TakeSkippedLocked() : 0;
            }
        }
        #endregion
    }
}
