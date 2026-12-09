using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Per-type reflected member lists, built once per type.</summary>
    public static class TypeMemberCache
    {
        #region private API
        /// <summary>Type to members.</summary>
        static readonly Dictionary<Type, TypeMembers> DOC__Type_Members = new Dictionary<Type, TypeMembers>();
        /// <summary>Cache lock.</summary>
        static readonly object gate = new object();
        /// <summary>Declared instance fields.</summary>
        const BindingFlags declaredInstance = BindingFlags.DeclaredOnly | BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
        /// <summary>Declared static fields.</summary>
        const BindingFlags declaredStatic = BindingFlags.DeclaredOnly | BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic;
        /// <summary>Auto-property field suffix.</summary>
        const string backingSuffix = ">k__BackingField";

        /// <summary>Auto-property name, or null.</summary>
        static string GetBackedName(string fieldName) =>
            fieldName.StartsWith("<", StringComparison.Ordinal) && fieldName.EndsWith(backingSuffix, StringComparison.Ordinal)
                ? fieldName.Substring(1, fieldName.Length - 1 - backingSuffix.Length) : null;
        /// <summary>eg: GetDisplayName("&lt;i&gt;5__2") -> "i", "&lt;&gt;1__state" -> "state"</summary>
        static string GetDisplayName(string fieldName)
        {
            if (!fieldName.StartsWith("<", StringComparison.Ordinal)) return fieldName;
            int close = fieldName.IndexOf('>');
            int sep = fieldName.IndexOf("__", StringComparison.Ordinal);
            if (close < 0 || sep < close) return fieldName;
            string local = fieldName.Substring(1, close - 1);
            return local.Length > 0 ? local : fieldName.Substring(sep + 2);
        }
        /// <summary>Iterator bookkeeping field.</summary>
        static bool IsIteratorNoise(string fieldName) => fieldName.EndsWith("__initialThreadId", StringComparison.Ordinal);
        /// <summary>Obsolete marker test.</summary>
        static bool IsObsolete(MemberInfo member) => member.IsDefined(typeof(ObsoleteAttribute), true);
        /// <summary>Plain readable getter.</summary>
        static bool IsPlainGetter(PropertyInfo p) => p.CanRead && p.GetGetMethod() != null && p.GetIndexParameters().Length == 0 && !IsObsolete(p);
        /// <summary>Unique row name.</summary>
        static string GetUniqueName(HashSet<string> USED, string name, Type owner)
        {
            string unique = USED.Contains(name) ? name + " (" + ValueFormatter.GetTypeName(owner) + ")" : name;
            USED.Add(unique);
            return unique;
        }
        /// <summary>Reflects one type.</summary>
        static TypeMembers Build(Type type)
        {
            TypeMembers members = new TypeMembers();
            HashSet<string> USED = new HashSet<string>();
            HashSet<string> BACKED = new HashSet<string>();
            // -> walk derived to base so private fields of every base class show up too
            for (Type t = type; t != null && t != typeof(object) && t != typeof(ValueType); t = t.BaseType)
            {
                foreach (FieldInfo f in t.GetFields(declaredInstance).Where(f => !f.FieldType.IsPointer && !IsIteratorNoise(f.Name)))
                {
                    string backed = GetBackedName(f.Name);
                    if (backed != null) BACKED.Add(backed);
                    // -> compiler-generated iterator / closure fields read as their source names
                    members.FIELD.Add(new MemberSlot { name = GetUniqueName(USED, backed ?? GetDisplayName(f.Name), t), field = f });
                }
            }
            members.GETTER.AddRange(type.GetProperties(BindingFlags.Instance | BindingFlags.Public)
                .Where(p => IsPlainGetter(p) && !BACKED.Contains(p.Name))
                .GroupBy(p => p.Name)
                .Select(g => g.OrderByDescending(p => GetDepth(p.DeclaringType)).First())
                .Select(p => new MemberSlot { name = p.Name, property = p }));
            if (type.IsEnum) return members;
            HashSet<string> STATIC_BACKED = new HashSet<string>();
            foreach (FieldInfo f in type.GetFields(declaredStatic).Where(f => !f.FieldType.IsPointer))
            {
                string backed = GetBackedName(f.Name);
                if (backed == null && f.Name.IndexOf('<') >= 0) continue;
                if (backed != null) STATIC_BACKED.Add(backed);
                members.STATIC_FIELD.Add(new MemberSlot { name = backed ?? f.Name, field = f, isStatic = true });
            }
            members.STATIC_GETTER.AddRange(type.GetProperties(BindingFlags.DeclaredOnly | BindingFlags.Static | BindingFlags.Public)
                .Where(p => IsPlainGetter(p) && !STATIC_BACKED.Contains(p.Name))
                .Select(p => new MemberSlot { name = p.Name, property = p, isStatic = true }));
            return members;
        }
        /// <summary>Inheritance depth.</summary>
        static int GetDepth(Type t)
        {
            int depth = 0;
            for (; t != null; t = t.BaseType) depth += 1;
            return depth;
        }
        #endregion
        #region Nested Type
        /// <summary>One readable member.</summary>
        public sealed class MemberSlot
        {
            /// <summary>Display name.</summary>
            public string name;
            /// <summary>Field, when a field.</summary>
            public FieldInfo field;
            /// <summary>Property, when a getter.</summary>
            public PropertyInfo property;
            /// <summary>Static member flag.</summary>
            public bool isStatic;
        }
        /// <summary>Readable members of one type.</summary>
        public sealed class TypeMembers
        {
            /// <summary>Instance fields, base classes included.</summary>
            public readonly List<MemberSlot> FIELD = new List<MemberSlot>();
            /// <summary>Public instance getters.</summary>
            public readonly List<MemberSlot> GETTER = new List<MemberSlot>();
            /// <summary>Declared static fields.</summary>
            public readonly List<MemberSlot> STATIC_FIELD = new List<MemberSlot>();
            /// <summary>Declared public static getters.</summary>
            public readonly List<MemberSlot> STATIC_GETTER = new List<MemberSlot>();
            /// <summary>Any static member.</summary>
            public bool HasStatics() => STATIC_FIELD.Count + STATIC_GETTER.Count > 0;
            /// <summary>Any member at all.</summary>
            public bool HasAny() => FIELD.Count + GETTER.Count > 0 || HasStatics();
        }
        #endregion
        #region public API
        /// <summary>Cached members of type (thread-safe).</summary>
        public static TypeMembers GetMembers(Type type)
        {
            lock (gate)
            {
                if (DOC__Type_Members.TryGetValue(type, out var cached)) return cached;
                TypeMembers members = Build(type);
                DOC__Type_Members[type] = members;
                return members;
            }
        }
        #endregion
    }
}
