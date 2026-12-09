using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Reflection;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Resolves ClassName.CCONIns.MethodName(args) prompt calls and invokes them.</summary>
    public sealed class CommandRegistry
    {
        #region private API
        /// <summary>Opted-in classes by Name and FullName.</summary>
        readonly Dictionary<string, List<Type>> DOC__Name_Types = new Dictionary<string, List<Type>>(StringComparer.Ordinal);
        /// <summary>Assemblies that reference this package.</summary>
        readonly HashSet<Assembly> USER = new HashSet<Assembly>();
        /// <summary>The opt-in member name.</summary>
        public const string insName = "CCONIns";
        /// <summary>Instance lookup flags.</summary>
        const BindingFlags insFlags = BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.FlattenHierarchy;
        /// <summary>Declared instance methods.</summary>
        const BindingFlags methodFlags = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly;
        /// <summary>The only accepted form.</summary>
        const string formHint = "use ClassName.CCONIns.MethodName(args) -- the class declares a static CCONIns (eg set in Awake)";

        /// <summary>Loadable types of an assembly.</summary>
        static IEnumerable<Type> GetTypesSafe(Assembly assembly)
        {
            try
            {
                return assembly.GetTypes();
            }
            catch (ReflectionTypeLoadException e)
            {
                return e.Types.Where(t => t != null);
            }
        }
        /// <summary>Static CCONIns field or property, or null.</summary>
        static MemberInfo GetInsMember(Type t) => (MemberInfo)t.GetField(insName, insFlags) ?? t.GetProperty(insName, insFlags);
        /// <summary>Plain callable method test.</summary>
        static bool IsPlainMethod(MethodInfo m) => !m.IsSpecialName && !m.ContainsGenericParameters && !m.Name.Contains("<");
        /// <summary>Parsed value to parameter type.</summary>
        static object Convert(object value, Type target, string paramName)
        {
            Type t = Nullable.GetUnderlyingType(target) ?? target;
            if (value == null)
            {
                if (t.IsValueType && t == target) throw new ArgumentException(paramName + " cannot be null");
                return null;
            }
            if (value is CommandParser.EnumWord word)
                return t.IsEnum ? Enum.Parse(t, word.word, true) : t == typeof(string) ? word.word : throw new ArgumentException(paramName + ": '" + word.word + "' is not a " + ValueFormatter.GetTypeName(t));
            if (t == typeof(string)) return value is string s ? s : System.Convert.ToString(value, CultureInfo.InvariantCulture);
            if (t == typeof(char) && value is string c && c.Length == 1) return c[0];
            if (t.IsEnum && value is string name) return Enum.Parse(t, name, true);
            if (t == typeof(object)) return value;
            try
            {
                return System.Convert.ChangeType(value, t, CultureInfo.InvariantCulture);
            }
            catch (Exception)
            {
                throw new ArgumentException(paramName + ": cannot use " + ValueFormatter.GetLeafText(value, 40) + " as " + ValueFormatter.GetTypeName(t));
            }
        }
        /// <summary>Arity fit test.</summary>
        static bool IsArityFit(MethodInfo m, int count) => count <= m.GetParameters().Length && count >= m.GetParameters().Count(p => !p.IsOptional);
        /// <summary>eg: GetSignature("Hx.CCONIns.Add", m) -> "Hx.CCONIns.Add(int a, int b) -> int"</summary>
        static string GetSignature(string callName, MethodInfo m) =>
            callName + "(" + string.Join(", ", m.GetParameters().Select(a => ValueFormatter.GetTypeName(a.ParameterType) + " " + a.Name + (a.IsOptional ? " = " + ValueFormatter.GetLeafText(a.DefaultValue, 20) : ""))) + ")"
            + (m.ReturnType == typeof(void) ? "" : " -> " + ValueFormatter.GetTypeName(m.ReturnType));
        /// <summary>Lookup key of a type.</summary>
        static string GetDottedName(Type t) => (t.FullName ?? t.Name).Replace('+', '.');
        /// <summary>Short call name of a type.</summary>
        static string GetShortTypeName(Type t) => t.DeclaringType == null ? t.Name : GetShortTypeName(t.DeclaringType) + "." + t.Name;

        /// <summary>Instance methods declared in user code along the base chain.</summary>
        IEnumerable<MethodInfo> GetUserMethods(Type type)
        {
            // -> stop at the first base type outside user code: MonoBehaviour, object, a package base class
            for (Type t = type; t != null && USER.Contains(t.Assembly); t = t.BaseType)
                foreach (MethodInfo m in t.GetMethods(methodFlags))
                    if (IsPlainMethod(m)) yield return m;
        }
        /// <summary>One opted-in class for a dotted path, or throws.</summary>
        Type GetCallableType(string path)
        {
            if (!DOC__Name_Types.TryGetValue(path, out var LIST) || LIST.Count == 0)
                throw new MissingMemberException("no class " + path + " with a static CCONIns -- add one (eg static " + path.Split('.').Last() + " CCONIns; set in Awake)");
            if (LIST.Count > 1) throw new AmbiguousMatchException(path + " names " + LIST.Count + " classes: " + string.Join(", ", LIST.Select(GetDottedName)) + " -- use the full name");
            return LIST[0];
        }
        /// <summary>The object in Type.CCONIns, or throws.</summary>
        static object GetIns(Type type, string path)
        {
            MemberInfo member = GetInsMember(type);
            object ins = member is FieldInfo field ? field.GetValue(null) : ((PropertyInfo)member).GetValue(null, null);
            if (ins == null) throw new NullReferenceException(path + ".CCONIns is null -- no instance has set it yet (Awake not run? object not in a loaded scene?)");
            if (ValueFormatter.IsDestroyed(ins)) throw new NullReferenceException(path + ".CCONIns points at a destroyed object");
            if (!type.IsInstanceOfType(ins)) throw new InvalidCastException(path + ".CCONIns holds a " + ValueFormatter.GetTypeName(ins.GetType()));
            return ins;
        }
        /// <summary>One method by name and arity, or throws.</summary>
        MethodInfo GetMethod(Type type, string methodName, string callName, int count)
        {
            MethodInfo[] LIST = GetUserMethods(type).Where(m => m.Name == methodName).ToArray();
            if (LIST.Length == 0) throw new MissingMethodException(callName + " not found -- " + GetShortTypeName(type) + " declares no method " + methodName + " (inherited Unity / .NET methods are not callable)");
            MethodInfo[] FIT = LIST.Where(m => IsArityFit(m, count)).ToArray();
            if (FIT.Length == 0) throw new ArgumentException(callName + " takes " + string.Join(" or ", LIST.Select(m => m.GetParameters().Length.ToString()).Distinct()) + " argument(s), got " + count);
            if (FIT.Length > 1) throw new AmbiguousMatchException(callName + " has " + FIT.Length + " overloads taking " + count + " argument(s); rename one");
            return FIT[0];
        }
        #endregion
        #region Nested Type
        /// <summary>One callable method as listed to the viewer.</summary>
        public sealed class CommandInfo
        {
            /// <summary>What to type.</summary>
            public string name;
            /// <summary>eg: Game.CCONIns.Add(int a, int b) -> int</summary>
            public string signature;
            /// <summary>Help text (unused, kept for the wire format).</summary>
            public string help;
        }
        #endregion
        #region public API
        /// <summary>Finds classes with a static CCONIns in assemblies that reference this package.</summary>
        public void Build(IEnumerable<Assembly> ASSEMBLY)
        {
            DOC__Name_Types.Clear();
            USER.Clear();
            Assembly own = typeof(CommandRegistry).Assembly;
            string ownName = own.GetName().Name;
            // -> only assemblies that reference the package can be game code using it: skips the engine and the BCL quickly
            foreach (Assembly assembly in ASSEMBLY.Where(a => a == own || a.GetReferencedAssemblies().Any(r => r.Name == ownName)))
                USER.Add(assembly);
            foreach (Type type in USER.SelectMany(GetTypesSafe).Where(t => t.IsClass && !t.ContainsGenericParameters && GetInsMember(t) != null))
                foreach (string key in new[] { GetShortTypeName(type), GetDottedName(type) }.Distinct())
                {
                    if (!DOC__Name_Types.TryGetValue(key, out var TYPES)) DOC__Name_Types[key] = TYPES = new List<Type>();
                    if (!TYPES.Contains(type)) TYPES.Add(type);
                }
        }
        /// <summary>Every ClassName.CCONIns.Method form, sorted.</summary>
        public List<CommandInfo> GetCommands() => DOC__Name_Types.Values.SelectMany(t => t).Distinct()
            .SelectMany(type => GetUserMethods(type).Select(m => new CommandInfo { name = GetShortTypeName(type) + "." + insName + "." + m.Name, signature = GetSignature(GetShortTypeName(type) + "." + insName + "." + m.Name, m), help = "" }))
            .OrderBy(c => c.name, StringComparer.Ordinal).ToList();
        /// <summary>Runs ClassName.CCONIns.MethodName(args); throws with a readable message when it cannot.</summary>
        public object Invoke(string callName, List<object> ARG, bool isPlaying, out bool isVoid, out string ranName)
        {
            if (!isPlaying) throw new InvalidOperationException("CCON calls run in Play mode only");
            string[] PART = callName.Split('.');
            if (PART.Length < 3 || PART[PART.Length - 2] != insName) throw new FormatException(callName + ": " + formHint);
            string typePath = string.Join(".", PART.Take(PART.Length - 2));
            Type type = GetCallableType(typePath);
            object target = GetIns(type, typePath);
            MethodInfo method = GetMethod(type, PART[PART.Length - 1], callName, ARG.Count);
            ParameterInfo[] PARAM = method.GetParameters();
            object[] VALUE = PARAM.Select((p, i) => i < ARG.Count ? Convert(ARG[i], p.ParameterType, p.Name) : p.DefaultValue).ToArray();
            isVoid = method.ReturnType == typeof(void);
            ranName = GetDottedName(method.DeclaringType) + "." + insName + "." + method.Name;
            return method.Invoke(target, VALUE);
        }
        /// <summary>Opted-in class count.</summary>
        public int GetCount() => DOC__Name_Types.Values.SelectMany(t => t).Distinct().Count();
        #endregion
    }
}
