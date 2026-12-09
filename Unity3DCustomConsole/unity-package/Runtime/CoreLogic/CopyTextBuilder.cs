using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Bounded-depth JSON dump of a value for the copy command (fields only, never getters).</summary>
    public static class CopyTextBuilder
    {
        #region private API
        /// <summary>One value, recursive.</summary>
        static void Write(JsonWriter w, object value, int depth, int maxDepth, int maxItems, List<object> ANCESTOR)
        {
            if (value == null)
            {
                w.Null();
                return;
            }
            if (ValueFormatter.IsDestroyed(value))
            {
                w.String("null (destroyed)");
                return;
            }
            if (ValueFormatter.IsLeaf(value))
            {
                WriteLeaf(w, value);
                return;
            }
            Type t = value.GetType();
            if (!t.IsValueType && ANCESTOR.Any(a => ReferenceEquals(a, value)))
            {
                w.String("[Circular " + ValueFormatter.GetTypeName(t) + "]");
                return;
            }
            if (depth >= maxDepth)
            {
                w.String(ValueFormatter.GetPreview(value, 120));
                return;
            }
            ANCESTOR.Add(value);
            switch (value)
            {
                case IDictionary dictionary: WriteDictionary(w, dictionary, depth, maxDepth, maxItems, ANCESTOR); break;
                case Array array when array.Rank > 1: w.String(ValueFormatter.GetPreview(array, 120)); break;
                case IList list: WriteList(w, list, depth, maxDepth, maxItems, ANCESTOR); break;
                default: WriteFields(w, value, t, depth, maxDepth, maxItems, ANCESTOR); break;
            }
            ANCESTOR.RemoveAt(ANCESTOR.Count - 1);
        }
        /// <summary>Typed leaf.</summary>
        static void WriteLeaf(JsonWriter w, object value)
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
                case IConvertible number when value.GetType().IsPrimitive: w.Number(Convert.ToInt64(number)); break;
                default: w.String(ValueFormatter.GetLeafText(value, 400)); break;
            }
        }
        /// <summary>Dictionary as object.</summary>
        static void WriteDictionary(JsonWriter w, IDictionary dictionary, int depth, int maxDepth, int maxItems, List<object> ANCESTOR)
        {
            w.BeginObject();
            int written = 0;
            foreach (DictionaryEntry entry in dictionary)
            {
                if (written++ == maxItems)
                {
                    w.Name("...").String("+" + (dictionary.Count - maxItems) + " more");
                    break;
                }
                w.Name(ValueFormatter.IsLeaf(entry.Key) ? Convert.ToString(entry.Key, System.Globalization.CultureInfo.InvariantCulture) : ValueFormatter.GetShortPreview(entry.Key));
                Write(w, entry.Value, depth + 1, maxDepth, maxItems, ANCESTOR);
            }
            w.EndObject();
        }
        /// <summary>List as array.</summary>
        static void WriteList(JsonWriter w, IList list, int depth, int maxDepth, int maxItems, List<object> ANCESTOR)
        {
            w.BeginArray();
            int count = list.Count;
            for (int i = 0; i < Math.Min(count, maxItems); i += 1) Write(w, list[i], depth + 1, maxDepth, maxItems, ANCESTOR);
            if (count > maxItems) w.String("... +" + (count - maxItems) + " more");
            w.EndArray();
        }
        /// <summary>Fields as object.</summary>
        static void WriteFields(JsonWriter w, object value, Type t, int depth, int maxDepth, int maxItems, List<object> ANCESTOR)
        {
            w.BeginObject();
            foreach (var slot in TypeMemberCache.GetMembers(t).FIELD.Take(maxItems))
            {
                w.Name(slot.name);
                object child;
                try
                {
                    child = slot.field.GetValue(value);
                }
                catch (Exception e)
                {
                    w.String("<" + e.GetType().Name + ">");
                    continue;
                }
                Write(w, child, depth + 1, maxDepth, maxItems, ANCESTOR);
            }
            w.EndObject();
        }
        #endregion
        #region public API
        /// <summary>Pretty JSON of value down to maxDepth, lists capped at maxItems.</summary>
        public static string GetText(object value, int maxDepth, int maxItems)
        {
            JsonWriter w = new JsonWriter(isPretty: true);
            Write(w, value, 0, maxDepth, maxItems, new List<object>());
            return w.ToString();
        }
        #endregion
    }
}
