using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Lazy one-level expander: fields on expand, getters only on invoke.</summary>
    public static class ObjectExpander
    {
        #region private API
        /// <summary>Items per bucket level.</summary>
        const int bucketBase = 100;
        /// <summary>Enumerate ceiling.</summary>
        const int enumerateCap = 10000;
        /// <summary>Getter placeholder text.</summary>
        const string getterPreview = "(...)";

        /// <summary>Value row.</summary>
        static Item BuildValueItem(string name, ItemKind kind, object value, Type declared, int previewMax) => new Item
        {
            name = name,
            kind = kind,
            type = ValueFormatter.GetTypeName(value != null ? value.GetType() : declared),
            preview = ValueFormatter.GetPreview(value, previewMax),
            value = value,
        };
        /// <summary>Failed read row.</summary>
        static Item BuildErrorItem(string name, ItemKind kind, Type declared, Exception e)
        {
            Exception inner = e is TargetInvocationException tie && tie.InnerException != null ? tie.InnerException : e;
            string error = inner.GetType().Name + ": " + inner.Message;
            return new Item { name = name, kind = kind, type = ValueFormatter.GetTypeName(declared), preview = error, error = error };
        }
        /// <summary>Unrun getter row.</summary>
        static Item BuildGetterItem(string name, Type type) => new Item { name = name, kind = ItemKind.getter, type = ValueFormatter.GetTypeName(type), preview = getterPreview };
        /// <summary>Guarded member read.</summary>
        static Item ReadMember(TypeMemberCache.MemberSlot slot, object target, int previewMax)
        {
            Type declared = slot.field != null ? slot.field.FieldType : slot.property.PropertyType;
            try
            {
                object value = slot.field != null ? slot.field.GetValue(target) : slot.property.GetValue(target, null);
                return BuildValueItem(slot.name, slot.field != null ? ItemKind.field : ItemKind.getter, value, declared, previewMax);
            }
            catch (Exception e) when (!(e is MainThreadRequiredException))
            {
                return BuildErrorItem(slot.name, slot.field != null ? ItemKind.field : ItemKind.getter, declared, e);
            }
        }
        /// <summary>Elements or buckets of a window.</summary>
        static List<Item> GetChunkItems(ChunkView view, int previewMax)
        {
            List<Item> ITEM = new List<Item>();
            int n = view.count;
            if (n <= bucketBase)
            {
                for (int i = view.start; i < view.start + n; i += 1)
                {
                    string label = view.source.GetLabel(i);
                    try
                    {
                        ITEM.Add(BuildValueItem(label, view.source.GetKind(), view.source.GetAt(i), typeof(object), previewMax));
                    }
                    catch (Exception e) when (!(e is MainThreadRequiredException))
                    {
                        ITEM.Add(BuildErrorItem(label, view.source.GetKind(), typeof(object), e));
                    }
                }
                return ITEM;
            }
            // -> smallest power-of-100 bucket that keeps one level at <= 100 rows: 1e6 -> 100 x 10000
            long size = bucketBase;
            while ((n + size - 1) / size > bucketBase) size *= bucketBase;
            for (long offset = 0; offset < n; offset += size)
            {
                int start = view.start + (int)offset;
                int count = (int)Math.Min(size, n - offset);
                ITEM.Add(new Item { name = "[" + start + " ... " + (start + count - 1) + "]", kind = ItemKind.chunk, type = "", preview = "", value = new ChunkView(view.source, start, count, null) });
            }
            return ITEM;
        }
        /// <summary>Dictionary pairs snapshot.</summary>
        static ChunkView BuildDictionaryView(IDictionary dictionary)
        {
            List<object> VALUE = new List<object>();
            List<string> LABEL = new List<string>();
            int index = 0;
            foreach (DictionaryEntry entry in dictionary)
            {
                // -> simple keys name the row; object keys get a {key, value} pair row
                bool isSimpleKey = ValueFormatter.IsLeaf(entry.Key);
                VALUE.Add(isSimpleKey ? entry.Value : new PairView(entry.Key, entry.Value));
                LABEL.Add(isSimpleKey ? ValueFormatter.GetLeafText(entry.Key, 120) : "[" + index + "]");
                index += 1;
            }
            return new ChunkView(new SnapshotSource(VALUE.ToArray(), LABEL.ToArray(), ItemKind.key), 0, VALUE.Count, null);
        }
        /// <summary>Fields, getters, enumerate, statics.</summary>
        static List<Item> GetObjectItems(object target, int previewMax)
        {
            Type type = target.GetType();
            var members = TypeMemberCache.GetMembers(type);
            List<Item> ITEM = members.FIELD.Select(slot => ReadMember(slot, target, previewMax)).ToList();
            ITEM.AddRange(members.GETTER.Select(slot => BuildGetterItem(slot.name, slot.property.PropertyType)));
            if (target is IEnumerable) ITEM.Add(BuildGetterItem(enumerateMember, typeof(IEnumerable)));
            if (members.HasStatics()) ITEM.Add(new Item { name = "[static]", kind = ItemKind.statics, type = ValueFormatter.GetTypeName(type), preview = "", value = new StaticsView(type) });
            return ITEM;
        }
        /// <summary>Static fields read, static getters listed.</summary>
        static List<Item> GetStaticItems(Type type, int previewMax)
        {
            var members = TypeMemberCache.GetMembers(type);
            List<Item> ITEM = members.STATIC_FIELD.Select(slot => ReadMember(slot, null, previewMax)).ToList();
            ITEM.AddRange(members.STATIC_GETTER.Select(slot => BuildGetterItem(slot.name, slot.property.PropertyType)));
            return ITEM;
        }
        /// <summary>Capped enumeration result.</summary>
        static Item Enumerate(IEnumerable source, int previewMax)
        {
            List<object> VALUE = new List<object>();
            bool isTruncated = false;
            IEnumerator iterator = null;
            try
            {
                iterator = source.GetEnumerator();
                while (iterator.MoveNext())
                {
                    if (VALUE.Count == enumerateCap)
                    {
                        isTruncated = true;
                        break;
                    }
                    VALUE.Add(iterator.Current);
                }
            }
            catch (Exception e) when (!(e is MainThreadRequiredException))
            {
                return BuildErrorItem(enumerateMember, ItemKind.getter, typeof(IEnumerable), e);
            }
            finally
            {
                (iterator as IDisposable)?.Dispose();
            }
            string title = "enumerated " + VALUE.Count + (isTruncated ? "+ (capped)" : "");
            ChunkView view = new ChunkView(new SnapshotSource(VALUE.ToArray(), null, ItemKind.index), 0, VALUE.Count, title);
            return new Item { name = enumerateMember, kind = ItemKind.getter, type = "enumerated", preview = title, value = view, isTruncated = isTruncated };
        }
        #endregion
        #region Nested Type
        /// <summary>One display row produced by an expansion.</summary>
        public sealed class Item
        {
            /// <summary>Row name.</summary>
            public string name;
            /// <summary>Row kind.</summary>
            public ItemKind kind;
            /// <summary>Friendly type name.</summary>
            public string type;
            /// <summary>Display text.</summary>
            public string preview;
            /// <summary>Child object, when read.</summary>
            public object value;
            /// <summary>Read failure text.</summary>
            public string error;
            /// <summary>Enumeration hit the cap.</summary>
            public bool isTruncated;
        }
        #endregion
        #region public API
        /// <summary>Pseudo member that enumerates an IEnumerable on invoke.</summary>
        public const string enumerateMember = "[enumerate]";
        /// <summary>Rows for one expansion level of target.</summary>
        public static List<Item> GetItems(object target, int previewMax)
        {
            switch (target)
            {
                case ChunkView view: return GetChunkItems(view, previewMax);
                case StaticsView statics: return GetStaticItems(statics.type, previewMax);
                case PairView pair:
                    return new List<Item>
                    {
                        BuildValueItem("key", ItemKind.field, pair.key, typeof(object), previewMax),
                        BuildValueItem("value", ItemKind.field, pair.value, typeof(object), previewMax),
                    };
                case IDictionary dictionary: return GetChunkItems(BuildDictionaryView(dictionary), previewMax);
                case Array array when array.Rank > 1:
                    ArraySource source = new ArraySource(array, new int[0]);
                    return GetChunkItems(new ChunkView(source, 0, source.GetLength(), null), previewMax);
                case IList list: return GetChunkItems(new ChunkView(new ListSource(list), 0, list.Count, null), previewMax);
                default: return ValueFormatter.IsDestroyed(target) ? new List<Item>() : GetObjectItems(target, previewMax);
            }
        }
        /// <summary>Runs one getter (or [enumerate]) and returns its row.</summary>
        public static Item Invoke(object target, string member, int previewMax)
        {
            if (member == enumerateMember)
                return target is IEnumerable source && !(target is string)
                    ? Enumerate(source, previewMax)
                    : new Item { name = member, kind = ItemKind.getter, type = "", preview = "not enumerable", error = "not enumerable" };
            bool isStatic = target is StaticsView;
            Type type = target is StaticsView statics ? statics.type : target.GetType();
            var members = TypeMemberCache.GetMembers(type);
            var slot = (isStatic ? members.STATIC_GETTER : members.GETTER).FirstOrDefault(s => s.name == member);
            return slot != null
                ? ReadMember(slot, isStatic ? null : target, previewMax)
                : new Item { name = member, kind = ItemKind.getter, type = "", preview = "no getter named " + member, error = "no getter named " + member };
        }
        /// <summary>True when expanding value would show at least one row.</summary>
        public static bool HasChildren(object value)
        {
            if (ValueFormatter.IsLeaf(value) || ValueFormatter.IsDestroyed(value)) return false;
            switch (value)
            {
                case ChunkView view: return view.count > 0;
                case StaticsView _: return true;
                case PairView _: return true;
                case Array array: return array.Length > 0;
                case IDictionary dictionary: return dictionary.Count > 0;
                case IList list: return list.Count > 0;
                default: return value is IEnumerable || TypeMemberCache.GetMembers(value.GetType()).HasAny();
            }
        }
        #endregion
    }
}
