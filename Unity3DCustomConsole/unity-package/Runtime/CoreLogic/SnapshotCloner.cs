using System;
using System.Collections;
using System.Collections.Generic;
using System.Reflection;
using System.Runtime.CompilerServices;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Deep copy of a value as it is now, to a depth; each object once, cycles kept.</summary>
    public sealed class SnapshotCloner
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
        /// <summary>Originals to their copies.</summary>
        readonly Dictionary<object, object> DOC__Original_Copy = new Dictionary<object, object>(new RefComparer());
        /// <summary>Copyable-type cache.</summary>
        static readonly Dictionary<Type, bool> DOC__Type_IsCopyable = new Dictionary<Type, bool>();
        /// <summary>Cache lock.</summary>
        static readonly object gate = new object();
        /// <summary>Shallow copy (object.MemberwiseClone).</summary>
        static readonly MethodInfo memberwiseClone = typeof(object).GetMethod("MemberwiseClone", BindingFlags.Instance | BindingFlags.NonPublic);
        /// <summary>Levels to copy.</summary>
        readonly int maxDepth;
        /// <summary>Object budget.</summary>
        readonly int maxObjects;
        /// <summary>Budget hit.</summary>
        bool isCut;

        /// <summary>False for types a copy would break (native handles, finalizers, reflection).</summary>
        static bool BuildIsCopyable(Type t)
        {
            if (ValueFormatter.IsUnityObject(t) || typeof(Delegate).IsAssignableFrom(t) || typeof(MemberInfo).IsAssignableFrom(t) || typeof(Assembly).IsAssignableFrom(t)) return false;
            if (t.IsPointer || t == typeof(IntPtr) || t == typeof(UIntPtr) || typeof(System.Threading.WaitHandle).IsAssignableFrom(t)) return false;
            // -> a copied object with a finalizer would release the ORIGINAL's native resource when collected
            MethodInfo finalizer = t.GetMethod("Finalize", BindingFlags.Instance | BindingFlags.NonPublic);
            return finalizer == null || finalizer.DeclaringType == typeof(object);
        }
        /// <summary>Copyable test, cached.</summary>
        static bool IsCopyable(Type t)
        {
            lock (gate)
            {
                if (!DOC__Type_IsCopyable.TryGetValue(t, out var isCopyable)) DOC__Type_IsCopyable[t] = isCopyable = BuildIsCopyable(t);
                return isCopyable;
            }
        }
        /// <summary>New empty instance through a parameterless constructor, or null.</summary>
        static object TryCreate(Type t)
        {
            try
            {
                return t.GetConstructor(Type.EmptyTypes) != null ? Activator.CreateInstance(t) : null;
            }
            catch (Exception)
            {
                return null;
            }
        }
        /// <summary>One value at a level (root = 1).</summary>
        object Copy(object v, int level)
        {
            if (v == null || ValueFormatter.IsLeaf(v)) return v;
            Type t = v.GetType();
            // -> beyond the depth, or not safely copyable: the live reference (structs were already copied by boxing)
            if (level > maxDepth || !IsCopyable(t)) return v;
            if (!t.IsValueType && DOC__Original_Copy.TryGetValue(v, out var done)) return done;
            if (DOC__Original_Copy.Count >= maxObjects)
            {
                isCut = true;
                return v;
            }
            switch (v)
            {
                case Array array: return CopyArray(array, level);
                case IDictionary dictionary when TryCreate(t) is IDictionary fresh:
                    Remember(v, fresh);
                    foreach (DictionaryEntry entry in dictionary) fresh[Copy(entry.Key, level + 1)] = Copy(entry.Value, level + 1);
                    return fresh;
                case IList list when !list.IsFixedSize && TryCreate(t) is IList fresh:
                    Remember(v, fresh);
                    foreach (object item in list) fresh.Add(Copy(item, level + 1));
                    return fresh;
            }
            object copy = memberwiseClone.Invoke(v, null);
            Remember(v, copy);
            // -> other collections keep items in private arrays: those arrays are the same visible level
            bool isStorage = v is IEnumerable;
            foreach (var slot in TypeMemberCache.GetMembers(t).FIELD)
            {
                object child;
                try
                {
                    child = slot.field.GetValue(v);
                }
                catch (Exception)
                {
                    continue;
                }
                if (child == null || ValueFormatter.IsLeaf(child)) continue;
                slot.field.SetValue(copy, Copy(child, isStorage && child is Array ? level : level + 1));
            }
            return copy;
        }
        /// <summary>Array copy, any rank.</summary>
        object CopyArray(Array array, int level)
        {
            int[] LENGTH = new int[array.Rank];
            int[] LOWER = new int[array.Rank];
            for (int d = 0; d < array.Rank; d += 1)
            {
                LENGTH[d] = array.GetLength(d);
                LOWER[d] = array.GetLowerBound(d);
            }
            Array fresh = Array.CreateInstance(array.GetType().GetElementType(), LENGTH, LOWER);
            Remember(array, fresh);
            int[] INDEX = new int[array.Rank];
            for (int i = 0; i < array.Length; i += 1)
            {
                int rest = i;
                for (int d = array.Rank - 1; d >= 0; d -= 1)
                {
                    INDEX[d] = LOWER[d] + rest % LENGTH[d];
                    rest /= LENGTH[d];
                }
                fresh.SetValue(Copy(array.GetValue(INDEX), level + 1), INDEX);
            }
            return fresh;
        }
        /// <summary>Records a copy (reference types only).</summary>
        void Remember(object original, object copy)
        {
            if (!original.GetType().IsValueType) DOC__Original_Copy[original] = copy;
        }
        /// <summary>Cloner for one snapshot.</summary>
        SnapshotCloner(int maxDepth, int maxObjects)
        {
            this.maxDepth = Math.Max(1, maxDepth);
            this.maxObjects = Math.Max(1, maxObjects);
        }
        #endregion
        #region public API
        /// <summary>Copy of value down to depth levels (deeper stays live); note describes it.</summary>
        public static object GetSnapshot(object value, int depth, int maxObjects, out string note)
        {
            SnapshotCloner c = new SnapshotCloner(depth, maxObjects);
            object copy = c.Copy(value, 1);
            int count = c.DOC__Original_Copy.Count;
            note = c.isCut ? "snapshot cut at " + count + " objects" : "snapshot" + (depth < int.MaxValue ? " depth " + depth : "") + ", " + count + " objects";
            return copy;
        }
        #endregion
    }
}
