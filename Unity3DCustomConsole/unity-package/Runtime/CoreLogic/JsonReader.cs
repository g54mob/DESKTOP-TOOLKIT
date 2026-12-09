using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Minimal JSON parser for inbound protocol requests.</summary>
    public sealed class JsonReader
    {
        #region private API
        /// <summary>Source text.</summary>
        readonly string text;
        /// <summary>Read cursor.</summary>
        int pos;
        /// <summary>Current nesting.</summary>
        int depth;
        /// <summary>Nesting ceiling.</summary>
        const int maxDepth = 32;

        /// <summary>Parser over text.</summary>
        JsonReader(string text) => this.text = text;
        /// <summary>Whitespace skip.</summary>
        void SkipWhitespace()
        {
            while (pos < text.Length && (text[pos] == ' ' || text[pos] == '\t' || text[pos] == '\n' || text[pos] == '\r')) pos += 1;
        }
        /// <summary>Positioned parse error.</summary>
        FormatException Fail(string what) => new FormatException(what + " at " + pos);
        /// <summary>Any value.</summary>
        object ReadValue()
        {
            SkipWhitespace();
            if (pos >= text.Length) throw Fail("unexpected end");
            char c = text[pos];
            switch (c)
            {
                case '{': return ReadObject();
                case '[': return ReadArray();
                case '"': return ReadString();
                case 't': return ReadLiteral("true", true);
                case 'f': return ReadLiteral("false", false);
                case 'n': return ReadLiteral("null", null);
                default:
                    if (c == '-' || (c >= '0' && c <= '9')) return ReadNumber();
                    throw Fail("unexpected '" + c + "'");
            }
        }
        /// <summary>Literal word.</summary>
        object ReadLiteral(string word, object value)
        {
            if (string.CompareOrdinal(text, pos, word, 0, word.Length) != 0) throw Fail("bad literal");
            pos += word.Length;
            return value;
        }
        /// <summary>Number token.</summary>
        object ReadNumber()
        {
            int start = pos;
            while (pos < text.Length && "+-0123456789.eE".IndexOf(text[pos]) >= 0) pos += 1;
            return double.TryParse(text.Substring(start, pos - start), NumberStyles.Float, CultureInfo.InvariantCulture, out var number)
                ? (object)number : throw Fail("bad number");
        }
        /// <summary>Quoted string.</summary>
        string ReadString()
        {
            pos += 1;
            StringBuilder sb = new StringBuilder();
            while (true)
            {
                if (pos >= text.Length) throw Fail("unterminated string");
                char c = text[pos++];
                if (c == '"') return sb.ToString();
                if (c != '\\')
                {
                    sb.Append(c);
                    continue;
                }
                if (pos >= text.Length) throw Fail("bad escape");
                char e = text[pos++];
                switch (e)
                {
                    case '"': sb.Append('"'); break;
                    case '\\': sb.Append('\\'); break;
                    case '/': sb.Append('/'); break;
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'u':
                        if (pos + 4 > text.Length || !int.TryParse(text.Substring(pos, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out var code)) throw Fail("bad unicode escape");
                        sb.Append((char)code);
                        pos += 4;
                        break;
                    default: throw Fail("bad escape");
                }
            }
        }
        /// <summary>Object literal.</summary>
        Dictionary<string, object> ReadObject()
        {
            if (++depth > maxDepth) throw Fail("too deep");
            pos += 1;
            Dictionary<string, object> DOC__Name_Value = new Dictionary<string, object>();
            SkipWhitespace();
            if (pos < text.Length && text[pos] == '}')
            {
                pos += 1;
                depth -= 1;
                return DOC__Name_Value;
            }
            while (true)
            {
                SkipWhitespace();
                if (pos >= text.Length || text[pos] != '"') throw Fail("expected name");
                string name = ReadString();
                SkipWhitespace();
                if (pos >= text.Length || text[pos] != ':') throw Fail("expected ':'");
                pos += 1;
                DOC__Name_Value[name] = ReadValue();
                SkipWhitespace();
                if (pos >= text.Length) throw Fail("unterminated object");
                char c = text[pos++];
                if (c == '}') break;
                if (c != ',') throw Fail("expected ','");
            }
            depth -= 1;
            return DOC__Name_Value;
        }
        /// <summary>Array literal.</summary>
        List<object> ReadArray()
        {
            if (++depth > maxDepth) throw Fail("too deep");
            pos += 1;
            List<object> VALUE = new List<object>();
            SkipWhitespace();
            if (pos < text.Length && text[pos] == ']')
            {
                pos += 1;
                depth -= 1;
                return VALUE;
            }
            while (true)
            {
                VALUE.Add(ReadValue());
                SkipWhitespace();
                if (pos >= text.Length) throw Fail("unterminated array");
                char c = text[pos++];
                if (c == ']') break;
                if (c != ',') throw Fail("expected ','");
            }
            depth -= 1;
            return VALUE;
        }
        #endregion
        #region Public API
        /// <summary>Parses one JSON value; throws FormatException on bad input.</summary>
        public static object Parse(string text)
        {
            JsonReader reader = new JsonReader(text);
            object value = reader.ReadValue();
            reader.SkipWhitespace();
            return reader.pos == text.Length ? value : throw reader.Fail("trailing characters");
        }
        /// <summary>Parses text that must be a JSON object.</summary>
        public static bool TryParseObject(string text, out Dictionary<string, object> map, out string error)
        {
            map = null;
            error = null;
            try
            {
                map = Parse(text) as Dictionary<string, object>;
                if (map == null) error = "not an object";
            }
            catch (FormatException e)
            {
                error = e.Message;
            }
            return map != null;
        }
        /// <summary>Reads an integral number member within int range.</summary>
        public static bool TryGetInt(Dictionary<string, object> map, string key, out int value)
        {
            value = 0;
            if (!map.TryGetValue(key, out var raw) || !(raw is double d)) return false;
            if (d != Math.Floor(d) || d < int.MinValue || d > int.MaxValue) return false;
            value = (int)d;
            return true;
        }
        /// <summary>Reads a string member, or null.</summary>
        public static string GetString(Dictionary<string, object> map, string key) => map.TryGetValue(key, out var raw) ? raw as string : null;
        /// <summary>Reads an array of integers, skipping non-integers, capped at max.</summary>
        public static List<int> GetIntList(Dictionary<string, object> map, string key, int max)
        {
            List<int> VALUE = new List<int>();
            if (!map.TryGetValue(key, out var raw) || !(raw is List<object> RAW)) return VALUE;
            foreach (object item in RAW)
            {
                if (VALUE.Count >= max) break;
                if (item is double d && d == Math.Floor(d) && d >= int.MinValue && d <= int.MaxValue) VALUE.Add((int)d);
            }
            return VALUE;
        }
        #endregion
    }
}
