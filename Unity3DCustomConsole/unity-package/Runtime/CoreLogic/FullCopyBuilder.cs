using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.CompilerServices;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Full-depth JSON of a value: every object once, repeats as {"$ref": n}; fields only.</summary>
    public sealed class FullCopyBuilder
    {
        #region private API
        /// <summary>Reference identity.</summary>
        sealed class RefComparer : IEqualityComparer<object>
        {
            /// <summary>Same object.</summary>
            public new bool Equals(object a, object b) => ReferenceEquals(a, b);
            /// <summary>Identity hash.</summary>
            public int GetHashCode(object o) => RuntimeHelpers.GetHashCode(o);
        }
        /// <summary>Stop signal (cap or cancel).</summary>
        sealed class StopException : Exception
        {
            /// <summary>Why it stopped.</summary>
            public StopException(string why) : base(why) { }
        }
        /// <summary>Objects reached in pass 1.</summary>
        readonly HashSet<object> SCANNED = new HashSet<object>(new RefComparer());
        /// <summary>Objects reached more than once.</summary>
        readonly HashSet<object> SHARED = new HashSet<object>(new RefComparer());
        /// <summary>Written objects to their $id.</summary>
        readonly Dictionary<object, int> DOC__Object_Id = new Dictionary<object, int>(new RefComparer());
        /// <summary>Output.</summary>
        // -> indent stops growing at 32 levels: a 10,000-deep chain is otherwise quadratic in size
        readonly JsonWriter w = new JsonWriter(isPretty: true, maxIndentDepth: 32);
        /// <summary>Character cap.</summary>
        readonly long maxChars;
        /// <summary>Cancel probe.</summary>
        readonly Func<bool> isCancelled;
        /// <summary>Progress sink (phase, done, total).</summary>
        readonly Action<string, int, int> progress;
        /// <summary>Distinct objects (pass 1).</summary>
        int objectTotal;
        /// <summary>Objects written (pass 2).</summary>
        int objectDone;
        /// <summary>Values written (pass 2).</summary>
        int writeCount;
        /// <summary>Generic enumerable cap.</summary>
        const int enumerateCap = 100000;
        /// <summary>Nesting guard.</summary>
        const int depthGuard = 20000;
        /// <summary>Progress cadence.</summary>
        const int progressEvery = 2000;

        /// <summary>Unity object test (managed check only).</summary>
        static bool IsUnity(object v) => ValueFormatter.IsUnityObject(v.GetType());
        /// <summary>Has identity worth tracking.</summary>
        static bool IsTracked(object v) => !v.GetType().IsValueType && !ValueFormatter.IsLeaf(v) && !IsUnity(v);
        /// <summary>Unity object stand-in (no native call).</summary>
        static string GetUnityText(object v) => "[" + v.GetType().FullName + "]";
        /// <summary>Children of one container.</summary>
        static IEnumerable<object> GetChildren(object v)
        {
            switch (v)
            {
                case IDictionary dictionary:
                    foreach (DictionaryEntry entry in dictionary)
                    {
                        yield return entry.Key;
                        yield return entry.Value;
                    }
                    yield break;
                case Array array:
                    foreach (object item in array) yield return item;
                    yield break;
                case IList list:
                    for (int i = 0; i < list.Count; i += 1) yield return list[i];
                    yield break;
                case ICollection collection:
                    foreach (object item in collection) yield return item;
                    yield break;
            }
            foreach (var slot in TypeMemberCache.GetMembers(v.GetType()).FIELD)
            {
                object child = null;
                try
                {
                    child = slot.field.GetValue(v);
                }
                catch (Exception)
                {
                    // -> unreadable field: written as an error in pass 2
                }
                yield return child;
            }
        }
        /// <summary>Cancel and cap check.</summary>
        void CheckStop()
        {
            if (isCancelled()) throw new StopException("cancelled");
            if (w.GetLength() > maxChars) throw new StopException("truncated at " + (maxChars >= 1024 * 1024 ? (maxChars / (1024 * 1024)) + "M" : maxChars.ToString()) + " characters");
        }
        /// <summary>Pass 1: which objects are reached twice.</summary>
        void Scan(object root)
        {
            Stack<object> STACK = new Stack<object>();
            STACK.Push(root);
            while (STACK.Count > 0)
            {
                object v = STACK.Pop();
                if (v == null || ValueFormatter.IsLeaf(v) || IsUnity(v)) continue;
                if (IsTracked(v))
                {
                    if (!SCANNED.Add(v))
                    {
                        SHARED.Add(v);
                        continue;
                    }
                    if (SCANNED.Count % progressEvery == 0)
                    {
                        if (isCancelled()) throw new StopException("cancelled");
                        progress("scan", SCANNED.Count, 0);
                    }
                }
                // -> a plain IEnumerable (maybe an infinite generator) is not walked in the scan
                if (!(v is IEnumerable) || v is ICollection)
                    foreach (object child in GetChildren(v)) STACK.Push(child);
            }
            objectTotal = SCANNED.Count;
        }
        /// <summary>Pass 2: one value.</summary>
        void Write(object v, int depth)
        {
            // -> cap and cancel are checked every 256 values, so neither overshoots by much
            if ((++writeCount & 255) == 0) CheckStop();
            if (v == null)
            {
                w.Null();
                return;
            }
            if (ValueFormatter.IsLeaf(v))
            {
                WriteLeaf(v);
                return;
            }
            if (IsUnity(v))
            {
                w.String(GetUnityText(v));
                return;
            }
            if (depth > depthGuard)
            {
                w.String("[nesting deeper than " + depthGuard + "]");
                return;
            }
            bool isTracked = IsTracked(v);
            if (isTracked && DOC__Object_Id.TryGetValue(v, out var seenId))
            {
                w.BeginObject().Name("$ref").Number(seenId).EndObject();
                return;
            }
            int id = 0;
            if (isTracked)
            {
                id = DOC__Object_Id.Count + 1;
                DOC__Object_Id[v] = id;
                objectDone += 1;
                if (objectDone % progressEvery == 0) progress("write", objectDone, objectTotal);
            }
            // -> objects only a generator yields were never scanned: give them an id in case they repeat
            bool hasId = isTracked && (SHARED.Contains(v) || !SCANNED.Contains(v));
            switch (v)
            {
                case IDictionary dictionary:
                    w.BeginObject();
                    if (hasId) w.Name("$id").Number(id);
                    foreach (DictionaryEntry entry in dictionary)
                    {
                        w.Name(GetKeyText(entry.Key));
                        Write(entry.Value, depth + 1);
                    }
                    w.EndObject();
                    return;
                case Array array when array.Rank > 1:
                    WriteWrapped(hasId, id, () => WriteRank(array, 0, new int[array.Rank], depth));
                    return;
                case IList list:
                    WriteWrapped(hasId, id, () =>
                    {
                        for (int i = 0; i < list.Count; i += 1) Write(list[i], depth + 1);
                    });
                    return;
                case ICollection collection:
                    WriteWrapped(hasId, id, () =>
                    {
                        foreach (object item in collection) Write(item, depth + 1);
                    });
                    return;
                case IEnumerable sequence:
                    WriteWrapped(hasId, id, () => WriteSequence(sequence, depth));
                    return;
            }
            w.BeginObject();
            if (hasId) w.Name("$id").Number(id);
            foreach (var slot in TypeMemberCache.GetMembers(v.GetType()).FIELD)
            {
                w.Name(slot.name);
                object child;
                try
                {
                    child = slot.field.GetValue(v);
                }
                catch (Exception e)
                {
                    w.String("<" + e.GetType().Name + ">");
                    continue;
                }
                Write(child, depth + 1);
            }
            w.EndObject();
        }
        /// <summary>Array, or {"$id", "$values"} when shared.</summary>
        void WriteWrapped(bool hasId, int id, Action body)
        {
            if (hasId) w.BeginObject().Name("$id").Number(id).Name("$values");
            w.BeginArray();
            body();
            w.EndArray();
            if (hasId) w.EndObject();
        }
        /// <summary>Other enumerable, capped (generators can be infinite).</summary>
        void WriteSequence(IEnumerable sequence, int depth)
        {
            int n = 0;
            IEnumerator e = sequence.GetEnumerator();
            try
            {
                while (e.MoveNext())
                {
                    if (n++ == enumerateCap)
                    {
                        w.String("... capped at " + enumerateCap + " (an IEnumerable can be endless)");
                        break;
                    }
                    Write(e.Current, depth + 1);
                }
            }
            finally
            {
                (e as IDisposable)?.Dispose();
            }
        }
        /// <summary>Multi-dimensional array as nested arrays.</summary>
        void WriteRank(Array array, int dim, int[] INDEX, int depth)
        {
            for (int i = array.GetLowerBound(dim); i <= array.GetUpperBound(dim); i += 1)
            {
                INDEX[dim] = i;
                if (dim == array.Rank - 1) Write(array.GetValue(INDEX), depth + 1);
                else
                {
                    w.BeginArray();
                    WriteRank(array, dim + 1, INDEX, depth + 1);
                    w.EndArray();
                }
            }
        }
        /// <summary>Dictionary key as a JSON name.</summary>
        static string GetKeyText(object key)
        {
            if (key == null) return "null";
            if (IsUnity(key)) return GetUnityText(key);
            return ValueFormatter.IsLeaf(key) ? System.Convert.ToString(key, System.Globalization.CultureInfo.InvariantCulture) : ValueFormatter.GetShortPreview(key);
        }
        /// <summary>Typed leaf.</summary>
        void WriteLeaf(object value)
        {
            switch (value)
            {
                case bool b: w.Bool(b); break;
                case string s: w.String(s); break;
                case float f: w.Number(f); break;
                case double d: w.Number(d); break;
                case decimal m: w.Number((double)m); break;
                case Enum e: w.String(e.ToString()); break;
                case char c: w.String(c.ToString()); break;
                case ulong u: w.String(u.ToString()); break;
                case IConvertible number when value.GetType().IsPrimitive: w.Number(System.Convert.ToInt64(number)); break;
                default: w.String(ValueFormatter.GetLeafText(value, 400)); break;
            }
        }
        /// <summary>Builder for one run.</summary>
        FullCopyBuilder(long maxChars, Func<bool> isCancelled, Action<string, int, int> progress)
        {
            this.maxChars = maxChars;
            this.isCancelled = isCancelled;
            this.progress = progress;
        }
        #endregion
        #region public API
        /// <summary>Full JSON of value; note says "complete", "cancelled" or "truncated at ...".</summary>
        public static string GetText(object value, long maxChars, Func<bool> isCancelled, Action<string, int, int> progress, out string note, out int objectCount)
        {
            FullCopyBuilder b = new FullCopyBuilder(maxChars, isCancelled ?? (() => false), progress ?? ((p, d, t) => { }));
            note = "complete";
            try
            {
                b.Scan(value);
                b.progress("write", 0, b.objectTotal);
                b.Write(value, 0);
            }
            catch (StopException e)
            {
                note = e.Message;
            }
            objectCount = b.objectDone;
            string text = b.w.ToString();
            return note == "complete" ? text : text + "\n... (" + note + ")";
        }
        #endregion
    }
}
