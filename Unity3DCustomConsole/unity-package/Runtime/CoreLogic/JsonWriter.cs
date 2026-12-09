using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Minimal ASCII-only JSON writer for protocol lines and copy text.</summary>
    public sealed class JsonWriter
    {
        #region private API
        /// <summary>Output buffer.</summary>
        readonly StringBuilder sb = new StringBuilder(256);
        /// <summary>First-element flag per container.</summary>
        readonly List<bool> CONTAINER_FIRST = new List<bool>();
        /// <summary>Indent output.</summary>
        readonly bool isPretty;
        /// <summary>Deepest indent level.</summary>
        readonly int maxIndentDepth;
        /// <summary>Name just written.</summary>
        bool hasPendingName;
        /// <summary>Hex digits.</summary>
        const string hexDigits = "0123456789abcdef";

        /// <summary>Comma and indent gate.</summary>
        void WriteSeparator()
        {
            if (hasPendingName)
            {
                hasPendingName = false;
                return;
            }
            int depth = CONTAINER_FIRST.Count;
            if (depth == 0) return;
            if (!CONTAINER_FIRST[depth - 1]) sb.Append(',');
            CONTAINER_FIRST[depth - 1] = false;
            if (isPretty) WriteIndent(depth);
        }
        /// <summary>Newline plus indent.</summary>
        void WriteIndent(int depth) => sb.Append('\n').Append(' ', Math.Min(depth, maxIndentDepth) * 2);
        /// <summary>Container open.</summary>
        JsonWriter Open(char c)
        {
            WriteSeparator();
            sb.Append(c);
            CONTAINER_FIRST.Add(true);
            return this;
        }
        /// <summary>Container close.</summary>
        JsonWriter Close(char c)
        {
            int last = CONTAINER_FIRST.Count - 1;
            bool wasEmpty = CONTAINER_FIRST[last];
            CONTAINER_FIRST.RemoveAt(last);
            if (isPretty && !wasEmpty) WriteIndent(last);
            sb.Append(c);
            return this;
        }
        #endregion
        #region Public API
        /// <summary>Creates a writer; pretty adds newlines and two-space indent (capped at maxIndentDepth).</summary>
        public JsonWriter(bool isPretty = false, int maxIndentDepth = int.MaxValue)
        {
            this.isPretty = isPretty;
            this.maxIndentDepth = maxIndentDepth;
        }
        /// <summary>Starts an object.</summary>
        public JsonWriter BeginObject() => Open('{');
        /// <summary>Ends an object.</summary>
        public JsonWriter EndObject() => Close('}');
        /// <summary>Starts an array.</summary>
        public JsonWriter BeginArray() => Open('[');
        /// <summary>Ends an array.</summary>
        public JsonWriter EndArray() => Close(']');
        /// <summary>Writes a member name; the next value belongs to it.</summary>
        public JsonWriter Name(string name)
        {
            WriteSeparator();
            AppendQuoted(sb, name);
            sb.Append(isPretty ? ": " : ":");
            hasPendingName = true;
            return this;
        }
        /// <summary>Writes a string value, or null.</summary>
        public JsonWriter String(string value)
        {
            if (value == null) return Null();
            WriteSeparator();
            AppendQuoted(sb, value);
            return this;
        }
        /// <summary>Writes an integer value.</summary>
        public JsonWriter Number(long value)
        {
            WriteSeparator();
            sb.Append(value.ToString(CultureInfo.InvariantCulture));
            return this;
        }
        /// <summary>Writes a finite double; NaN and infinities become strings.</summary>
        public JsonWriter Number(double value)
        {
            if (double.IsNaN(value) || double.IsInfinity(value)) return String(value.ToString(CultureInfo.InvariantCulture));
            WriteSeparator();
            sb.Append(value.ToString("R", CultureInfo.InvariantCulture));
            return this;
        }
        /// <summary>Writes true or false.</summary>
        public JsonWriter Bool(bool value)
        {
            WriteSeparator();
            sb.Append(value ? "true" : "false");
            return this;
        }
        /// <summary>Writes null.</summary>
        public JsonWriter Null()
        {
            WriteSeparator();
            sb.Append("null");
            return this;
        }
        /// <summary>Characters written so far.</summary>
        public int GetLength() => sb.Length;
        /// <summary>The JSON text.</summary>
        public override string ToString() => sb.ToString();
        /// <summary>eg: AppendQuoted(sb, "a\"b") appends "a\"b" with quotes, ASCII only.</summary>
        public static void AppendQuoted(StringBuilder sb, string s)
        {
            sb.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    default:
                        if (c >= ' ' && c <= '~') sb.Append(c);
                        else sb.Append("\\u").Append(hexDigits[(c >> 12) & 15]).Append(hexDigits[(c >> 8) & 15]).Append(hexDigits[(c >> 4) & 15]).Append(hexDigits[c & 15]);
                        break;
                }
            }
            sb.Append('"');
        }
        #endregion
    }
}
