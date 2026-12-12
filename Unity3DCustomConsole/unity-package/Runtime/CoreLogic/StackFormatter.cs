using System;
using System.Diagnostics;
using System.Linq;
using System.Reflection;
using System.Text;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Formats a managed stack trace the way the Unity console prints it.</summary>
    public static class StackFormatter
    {
        #region private API
        /// <summary>One frame line.</summary>
        static string GetFrameLine(StackFrame frame, string trimPrefix)
        {
            MethodBase method = frame.GetMethod();
            string owner = method.DeclaringType != null ? method.DeclaringType.FullName.Replace('+', '/') : "?";
            string args = string.Join(", ", method.GetParameters().Select(p => ValueFormatter.GetTypeName(p.ParameterType)));
            string line = owner + ":" + method.Name + " (" + args + ")";
            string file = frame.GetFileName();
            if (string.IsNullOrEmpty(file)) return line;
            file = file.Replace('\\', '/');
            if (!string.IsNullOrEmpty(trimPrefix) && file.StartsWith(trimPrefix, StringComparison.OrdinalIgnoreCase)) file = file.Substring(trimPrefix.Length);
            return line + " (at " + file + ":" + frame.GetFileLineNumber() + ")";
        }
        #endregion
        #region public API
        /// <summary>Frames of the first non-skipNamespace method on the stack (1 = not recursive).</summary>
        public static int GetRecursionDepth(StackTrace trace, string skipNamespace)
        {
            MethodBase caller = null;
            int depth = 0;
            foreach (StackFrame frame in trace.GetFrames() ?? new StackFrame[0])
            {
                MethodBase method = frame.GetMethod();
                if (method == null || (method.DeclaringType != null && method.DeclaringType.Namespace == skipNamespace)) continue;
                if (caller == null) caller = method;
                if (method == caller) depth += 1;
            }
            return depth;
        }
        /// <summary>Unity-style stack text, frames of skipNamespace dropped.</summary>
        public static string GetText(StackTrace trace, string skipNamespace, string trimPrefix, int maxFrames)
        {
            StringBuilder sb = new StringBuilder();
            int written = 0;
            foreach (StackFrame frame in trace.GetFrames() ?? new StackFrame[0])
            {
                MethodBase method = frame.GetMethod();
                if (method == null) continue;
                string ns = method.DeclaringType != null ? method.DeclaringType.Namespace : null;
                if (ns != null && ns.StartsWith(skipNamespace, StringComparison.Ordinal)) continue;
                if (written++ == maxFrames) break;
                sb.Append(GetFrameLine(frame, trimPrefix)).Append('\n');
            }
            return sb.ToString();
        }
        #endregion
    }
}
