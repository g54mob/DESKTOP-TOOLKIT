using System.Collections.Generic;
using System.Linq;
using System.Runtime.CompilerServices;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Handle registry: int ids to logged objects, owned and ring-evicted per entry.</summary>
    public sealed class HandleTable
    {
        #region private API
        /// <summary>Handle to record.</summary>
        readonly Dictionary<int, HandleRecord> DOC__Handle_Record = new Dictionary<int, HandleRecord>();
        /// <summary>Entry to owned handles.</summary>
        readonly Dictionary<int, EntryRecord> DOC__Entry_Record = new Dictionary<int, EntryRecord>();
        /// <summary>Entries oldest first.</summary>
        Queue<int> ENTRY_ORDER = new Queue<int>();
        /// <summary>Live entry ceiling.</summary>
        readonly int entryCap;
        /// <summary>Next handle id.</summary>
        int nextHandle = 1;

        /// <summary>Drops one entry.</summary>
        void ReleaseEntry(int entryId)
        {
            if (!DOC__Entry_Record.TryGetValue(entryId, out var entry)) return;
            foreach (int handle in entry.HANDLE) DOC__Handle_Record.Remove(handle);
            DOC__Entry_Record.Remove(entryId);
        }
        /// <summary>Ring eviction pass.</summary>
        void EvictOverflow()
        {
            while (DOC__Entry_Record.Count > entryCap && ENTRY_ORDER.Count > 0) ReleaseEntry(ENTRY_ORDER.Dequeue());
            // -> explicit releases leave dead ids behind; compact before the queue outgrows the cap
            if (ENTRY_ORDER.Count > entryCap * 2 + 64) ENTRY_ORDER = new Queue<int>(ENTRY_ORDER.Where(DOC__Entry_Record.ContainsKey));
        }
        #endregion
        #region Nested Type
        /// <summary>One registered object.</summary>
        sealed class HandleRecord
        {
            /// <summary>Held object.</summary>
            public object target;
            /// <summary>Owning entry.</summary>
            public int entryId;
        }
        /// <summary>Handles owned by one entry.</summary>
        sealed class EntryRecord
        {
            /// <summary>Owned handles.</summary>
            public readonly HashSet<int> HANDLE = new HashSet<int>();
            /// <summary>Reference dedupe map.</summary>
            public readonly Dictionary<object, int> DOC__Object_Handle = new Dictionary<object, int>(RefComparer.ins);
        }
        /// <summary>Reference-identity comparer.</summary>
        sealed class RefComparer : IEqualityComparer<object>
        {
            /// <summary>Shared instance.</summary>
            public static readonly RefComparer ins = new RefComparer();
            /// <summary>Identity test.</summary>
            bool IEqualityComparer<object>.Equals(object a, object b) => ReferenceEquals(a, b);
            /// <summary>Identity hash.</summary>
            public int GetHashCode(object o) => RuntimeHelpers.GetHashCode(o);
        }
        #endregion
        #region public API
        /// <summary>Creates a table keeping at most entryCap entries alive.</summary>
        public HandleTable(int entryCap) => this.entryCap = entryCap;
        /// <summary>Opens an entry; the oldest entries beyond the cap are released.</summary>
        public void AddEntry(int entryId)
        {
            if (DOC__Entry_Record.ContainsKey(entryId)) return;
            DOC__Entry_Record[entryId] = new EntryRecord();
            ENTRY_ORDER.Enqueue(entryId);
            EvictOverflow();
        }
        /// <summary>Registers target under an entry; a reference object keeps one handle per entry.</summary>
        public int AddHandle(int entryId, object target)
        {
            if (!DOC__Entry_Record.ContainsKey(entryId)) AddEntry(entryId);
            EntryRecord entry = DOC__Entry_Record[entryId];
            // -> value types are boxed snapshots: never shared, so never deduped
            bool isShared = !target.GetType().IsValueType;
            if (isShared && entry.DOC__Object_Handle.TryGetValue(target, out var existing)) return existing;
            int handle = nextHandle++;
            DOC__Handle_Record[handle] = new HandleRecord { target = target, entryId = entryId };
            entry.HANDLE.Add(handle);
            if (isShared) entry.DOC__Object_Handle[target] = handle;
            return handle;
        }
        /// <summary>Looks up a live handle and the entry that owns it.</summary>
        public bool TryGetHandle(int handle, out object target, out int entryId)
        {
            target = null;
            entryId = 0;
            if (!DOC__Handle_Record.TryGetValue(handle, out var record)) return false;
            target = record.target;
            entryId = record.entryId;
            return true;
        }
        /// <summary>Releases single handles.</summary>
        public void RemoveHandles(IEnumerable<int> HANDLE)
        {
            foreach (int handle in HANDLE)
            {
                if (!DOC__Handle_Record.TryGetValue(handle, out var record)) continue;
                DOC__Handle_Record.Remove(handle);
                if (!DOC__Entry_Record.TryGetValue(record.entryId, out var entry)) continue;
                entry.HANDLE.Remove(handle);
                if (!record.target.GetType().IsValueType) entry.DOC__Object_Handle.Remove(record.target);
            }
        }
        /// <summary>Releases whole entries with every handle they own.</summary>
        public void RemoveEntries(IEnumerable<int> ENTRY_ID)
        {
            foreach (int entryId in ENTRY_ID) ReleaseEntry(entryId);
        }
        /// <summary>Releases everything (new session).</summary>
        public void RemoveAll()
        {
            DOC__Handle_Record.Clear();
            DOC__Entry_Record.Clear();
            ENTRY_ORDER.Clear();
        }
        /// <summary>Live handle count.</summary>
        public int GetHandleCount() => DOC__Handle_Record.Count;
        /// <summary>Live entry count.</summary>
        public int GetEntryCount() => DOC__Entry_Record.Count;
        #endregion
        #region snapShot
        /// <summary>Counts as JSON for harness logs.</summary>
        public string GetSnapShotForTest(string header = "when something happened") => new JsonWriter()
            .BeginObject()
            .Name("header").String(header)
            .Name("handles").Number(DOC__Handle_Record.Count)
            .Name("entries").Number(DOC__Entry_Record.Count)
            .Name("oldestEntry").Number(DOC__Entry_Record.Count == 0 ? 0 : DOC__Entry_Record.Keys.Min())
            .EndObject().ToString();
        #endregion
    }
}
