using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Text;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Short display strings and friendly C# type names for any value.</summary>
    public static class ValueFormatter
    {
        #region private API
        /// <summary>C# keyword aliases.</summary>
        static readonly Dictionary<Type, string> DOC__Type_Alias = new Dictionary<Type, string>
        {
            { typeof(int), "int" }, { typeof(uint), "uint" }, { typeof(long), "long" }, { typeof(ulong), "ulong" },
            { typeof(short), "short" }, { typeof(ushort), "ushort" }, { typeof(byte), "byte" }, { typeof(sbyte), "sbyte" },
            { typeof(float), "float" }, { typeof(double), "double" }, { typeof(decimal), "decimal" }, { typeof(bool), "bool" },
            { typeof(char), "char" }, { typeof(string), "string" }, { typeof(object), "object" }, { typeof(void), "void" },
        };
        /// <summary>Friendly name cache.</summary>
        static readonly Dictionary<Type, string> DOC__Type_Name = new Dictionary<Type, string>();
        /// <summary>ToString override cache.</summary>
        static readonly Dictionary<Type, bool> DOC__Type_HasToString = new Dictionary<Type, bool>();
        /// <summary>Unity object cache.</summary>
        static readonly Dictionary<Type, bool> DOC__Type_IsUnity = new Dictionary<Type, bool>();
        /// <summary>Anonymous type cache.</summary>
        static readonly Dictionary<Type, bool> DOC__Type_IsAnonymous = new Dictionary<Type, bool>();
        /// <summary>Cache lock.</summary>
        static readonly object gate = new object();
        /// <summary>Destroyed-object seam.</summary>
        static Func<object, bool> destroyedProbe;
        /// <summary>Current thread is off-main.</summary>
        [ThreadStatic]
        static bool isOffMainThread;
        /// <summary>Shallow field count.</summary>
        const int shallowFieldCount = 4;
        /// <summary>Anonymous member count.</summary>
        const int anonymousFieldCount = 8;
        /// <summary>Nested preview budget.</summary>
        const int shortPreviewMax = 32;
        /// <summary>Unity base type name.</summary>
        const string unityObjectName = "UnityEngine.Object";

        /// <summary>Builds a friendly name.</summary>
        static string BuildTypeName(Type t)
        {
            if (DOC__Type_Alias.TryGetValue(t, out var alias)) return alias;
            if (t.IsArray) return GetTypeName(t.GetElementType()) + "[" + new string(',', t.GetArrayRank() - 1) + "]";
            if (t.IsPointer) return GetTypeName(t.GetElementType()) + "*";
            if (IsAnonymous(t)) return "anonymous";
            // -> compiler-generated: "<Infinite>d__10" -> "Infinite() iterator", "<>c__DisplayClass3_0" -> "closure"
            if (t.Name.StartsWith("<", StringComparison.Ordinal))
            {
                int close = t.Name.IndexOf('>');
                string source = close > 1 ? t.Name.Substring(1, close - 1) : "";
                if (close > 0 && t.Name.IndexOf(">d__", StringComparison.Ordinal) == close) return source + "() iterator";
                if (t.Name.Contains("DisplayClass")) return "closure";
            }
            if (!t.IsGenericType) return t.Name;
            Type[] ARG = t.GetGenericArguments();
            if (t.GetGenericTypeDefinition() == typeof(Nullable<>)) return GetTypeName(ARG[0]) + "?";
            if (t.FullName != null && t.FullName.StartsWith("System.ValueTuple`", StringComparison.Ordinal)) return "(" + string.Join(", ", ARG.Select(GetTypeName)) + ")";
            string name = t.Name;
            int tick = name.IndexOf('`');
            return (tick >= 0 ? name.Substring(0, tick) : name) + "<" + string.Join(", ", ARG.Select(GetTypeName)) + ">";
        }
        /// <summary>Cached bool per type.</summary>
        static bool GetCachedFlag(Dictionary<Type, bool> DOC__Type_Flag, Type t, Func<Type, bool> build)
        {
            lock (gate)
            {
                if (DOC__Type_Flag.TryGetValue(t, out var flag)) return flag;
                flag = build(t);
                DOC__Type_Flag[t] = flag;
                return flag;
            }
        }
        /// <summary>Declares its own ToString.</summary>
        static bool BuildHasToString(Type t)
        {
            // -> the compiler's anonymous ToString prints "System.Collections.Generic.List`1[...]": no counts
            if (IsAnonymous(t)) return false;
            var method = t.GetMethod("ToString", Type.EmptyTypes);
            return method != null && method.DeclaringType != typeof(object) && method.DeclaringType != typeof(ValueType);
        }
        /// <summary>Compiler-generated new { } type.</summary>
        static bool BuildIsAnonymous(Type t) => t.Name.StartsWith("<>", StringComparison.Ordinal) && t.Name.Contains("Anon") && t.IsDefined(typeof(CompilerGeneratedAttribute), false);
        /// <summary>Anonymous type test, cached.</summary>
        static bool IsAnonymous(Type t) => GetCachedFlag(DOC__Type_IsAnonymous, t, BuildIsAnonymous);
        /// <summary>Derives from UnityEngine.Object.</summary>
        static bool BuildIsUnity(Type t)
        {
            for (; t != null; t = t.BaseType)
                if (t.FullName == unityObjectName) return true;
            return false;
        }
        /// <summary>Text cut with tail note.</summary>
        static string Truncate(string s, int max) => s.Length <= max ? s : s.Substring(0, Math.Max(0, max)) + "... (+" + (s.Length - max) + " chars)";
        /// <summary>Quoted escaped string.</summary>
        static string Quote(string s, char quote, int max)
        {
            StringBuilder sb = new StringBuilder(Math.Min(s.Length, max) + 2);
            sb.Append(quote);
            int limit = Math.Min(s.Length, max);
            for (int i = 0; i < limit; i += 1)
            {
                char c = s[i];
                switch (c)
                {
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    case '\\': sb.Append("\\\\"); break;
                    default:
                        if (c == quote) sb.Append('\\').Append(c);
                        else if (c < ' ') sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append(quote);
            if (s.Length > max) sb.Append("... (+").Append(s.Length - max).Append(" chars)");
            return sb.ToString();
        }
        /// <summary>Enum display text.</summary>
        static string GetEnumText(Enum value)
        {
            string typeName = GetTypeName(value.GetType());
            string raw = value.ToString();
            if (raw.Length > 0 && (char.IsDigit(raw[0]) || raw[0] == '-')) return typeName + "(" + raw + ")";
            return string.Join(" | ", raw.Split(new[] { ", " }, StringSplitOptions.None).Select(part => typeName + "." + part));
        }
        /// <summary>Tuple-like preview.</summary>
        static string GetTuplePreview(object value, Type t)
        {
            var FIELD = TypeMemberCache.GetMembers(t).FIELD;
            string inner = string.Join(", ", FIELD.Select(slot => GetShortPreview(ReadField(slot, value))));
            return "(" + inner + ")";
        }
        /// <summary>Guarded field read.</summary>
        static object ReadField(TypeMemberCache.MemberSlot slot, object target)
        {
            try
            {
                return slot.field.GetValue(target);
            }
            catch (Exception e)
            {
                return "<" + e.GetType().Name + ">";
            }
        }
        /// <summary>Tuple or pair type.</summary>
        static bool IsTupleLike(Type t)
        {
            if (!t.IsGenericType || t.FullName == null) return false;
            return t.FullName.StartsWith("System.ValueTuple`", StringComparison.Ordinal)
                || t.FullName.StartsWith("System.Tuple`", StringComparison.Ordinal)
                || t.FullName.StartsWith("System.Collections.Generic.KeyValuePair`", StringComparison.Ordinal);
        }
        /// <summary>Array shape preview.</summary>
        static string GetArrayPreview(Array array)
        {
            Type element = array.GetType().GetElementType();
            string lengths = string.Join(",", Enumerable.Range(0, array.Rank).Select(d => array.GetLength(d).ToString(CultureInfo.InvariantCulture)));
            string elementName = GetTypeName(element);
            // -> jagged: put the outer length first, int[][] of 3 reads int[3][]
            int bracket = elementName.IndexOf('[');
            return bracket < 0 ? elementName + "[" + lengths + "]" : elementName.Substring(0, bracket) + "[" + lengths + "]" + elementName.Substring(bracket);
        }
        #endregion
        #region public API
        /// <summary>Installs the destroyed-object test (Unity side).</summary>
        public static void SetDestroyedProbe(Func<object, bool> probe) => destroyedProbe = probe;
        /// <summary>eg: GetTypeName(typeof(List&lt;int[]&gt;)) -> "List&lt;int[]&gt;"</summary>
        public static string GetTypeName(Type t)
        {
            if (t == null) return "null";
            lock (gate)
            {
                if (DOC__Type_Name.TryGetValue(t, out var cached)) return cached;
            }
            string name = BuildTypeName(t);
            lock (gate)
            {
                DOC__Type_Name[t] = name;
            }
            return name;
        }
        /// <summary>Marks this thread as a worker: any UnityEngine.Object then throws MainThreadRequiredException.</summary>
        public static void SetOffMainThread(bool isOff) => isOffMainThread = isOff;
        /// <summary>True for a destroyed UnityEngine.Object.</summary>
        public static bool IsDestroyed(object value)
        {
            if (value == null || !IsUnityObject(value.GetType())) return false;
            // -> even == null on a UnityEngine.Object calls native code: hand the request to the main thread
            if (isOffMainThread) throw new MainThreadRequiredException();
            return destroyedProbe != null && destroyedProbe(value);
        }
        /// <summary>True when type derives from UnityEngine.Object.</summary>
        public static bool IsUnityObject(Type t) => GetCachedFlag(DOC__Type_IsUnity, t, BuildIsUnity);
        /// <summary>True for values that never expand (primitives, strings, enums, delegates).</summary>
        public static bool IsLeaf(object value) =>
            value == null || value is string || value is Enum || value is Delegate || value is Type
            || value.GetType().IsPrimitive || value is decimal || value is DateTime || value is TimeSpan || value is Guid
            || value is System.Reflection.Pointer;
        /// <summary>Element count for collections.</summary>
        public static bool TryGetCount(object value, out int count)
        {
            count = 0;
            if (value is Array array)
            {
                count = array.Length;
                return true;
            }
            if (!(value is ICollection collection)) return false;
            try
            {
                count = collection.Count;
                return true;
            }
            catch (Exception)
            {
                return false;
            }
        }
        /// <summary>Display text of a leaf value (strings quoted, max chars kept).</summary>
        public static string GetLeafText(object value, int max)
        {
            switch (value)
            {
                case null: return "null";
                case string s: return Quote(s, '"', max);
                case char c: return Quote(c.ToString(), '\'', 4);
                case bool b: return b ? "true" : "false";
                case float f: return f.ToString("R", CultureInfo.InvariantCulture);
                case double d: return d.ToString("R", CultureInfo.InvariantCulture);
                case Enum e: return GetEnumText(e);
                case Type t: return "typeof(" + GetTypeName(t) + ")";
                case DateTime dt: return dt.ToString("o", CultureInfo.InvariantCulture);
                case TimeSpan ts: return ts.ToString("c", CultureInfo.InvariantCulture);
                case IntPtr p: return "0x" + p.ToInt64().ToString("x", CultureInfo.InvariantCulture);
                case Delegate del: return GetTypeName(del.GetType()) + " -> " + (del.Method != null ? del.Method.Name : "?") + (del.GetInvocationList().Length > 1 ? " (+" + (del.GetInvocationList().Length - 1) + ")" : "");
                case IFormattable formattable: return formattable.ToString(null, CultureInfo.InvariantCulture);
                default: return Truncate(value.ToString(), max);
            }
        }
        /// <summary>One-line preview: overridden ToString, collection shape or first fields.</summary>
        public static string GetPreview(object value, int max)
        {
            if (value == null) return "null";
            if (IsDestroyed(value)) return "null (destroyed)";
            if (IsLeaf(value)) return GetLeafText(value, max);
            switch (value)
            {
                case ChunkView chunk: return chunk.title ?? "";
                case StaticsView statics: return "static members of " + GetTypeName(statics.type);
                case PairView pair: return "{" + GetShortPreview(pair.key) + " => " + GetShortPreview(pair.value) + "}";
                case Array array: return GetArrayPreview(array);
            }
            Type t = value.GetType();
            if (IsTupleLike(t)) return Truncate(GetTuplePreview(value, t), Math.Min(max, 400));
            if (value is ICollection && TryGetCount(value, out var count)) return GetTypeName(t) + "(" + count + ")";
            if (GetCachedFlag(DOC__Type_HasToString, t, BuildHasToString))
            {
                try
                {
                    string text = value.ToString();
                    if (text != null) return Truncate(text, Math.Min(max, 400));
                }
                catch (Exception)
                {
                    // -> a throwing or main-thread-only ToString falls back to the field preview below
                }
            }
            var FIELD = TypeMemberCache.GetMembers(t).FIELD;
            if (FIELD.Count == 0) return GetTypeName(t);
            // -> new { RED, BLUE } reads like its source: every member with its count, no type name
            if (IsAnonymous(t)) return Truncate("{" + string.Join(", ", FIELD.Take(anonymousFieldCount).Select(slot => slot.name + ": " + GetShortPreview(ReadField(slot, value)))) + (FIELD.Count > anonymousFieldCount ? ", ..." : "") + "}", Math.Min(max, 400));
            string fields = string.Join(", ", FIELD.Take(shallowFieldCount).Select(slot => slot.name + ": " + GetShortPreview(ReadField(slot, value))));
            return Truncate(GetTypeName(t) + " {" + fields + (FIELD.Count > shallowFieldCount ? ", ..." : "") + "}", Math.Min(max, 400));
        }
        /// <summary>Nested preview: leaves inline, objects by type name.</summary>
        public static string GetShortPreview(object value)
        {
            if (value == null) return "null";
            if (IsDestroyed(value)) return "null (destroyed)";
            if (IsLeaf(value)) return GetLeafText(value, shortPreviewMax);
            if (value is Array array) return GetArrayPreview(array);
            if (value is ICollection && TryGetCount(value, out var count)) return GetTypeName(value.GetType()) + "(" + count + ")";
            Type t = value.GetType();
            // -> a struct's own ToString (v2, Vector3) is cheap and says more than its type name
            if (t.IsValueType && !IsTupleLike(t) && GetCachedFlag(DOC__Type_HasToString, t, BuildHasToString))
            {
                try
                {
                    string text = value.ToString();
                    if (text != null) return Truncate(text, shortPreviewMax);
                }
                catch (Exception)
                {
                    // -> fall back to the type name
                }
            }
            return GetTypeName(t);
        }
        #endregion
    }
}
