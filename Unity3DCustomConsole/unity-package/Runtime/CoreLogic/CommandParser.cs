using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Parses one prompt line: Name(args), Type.Name(args), Type.Ins.Name(args).</summary>
    public static class CommandParser
    {
        #region private API
        /// <summary>Identifier character.</summary>
        static bool IsIdent(char c, bool isFirst) => c == '_' || char.IsLetter(c) || (!isFirst && char.IsDigit(c));
        /// <summary>Whitespace skip.</summary>
        static int Skip(string s, int i)
        {
            while (i < s.Length && char.IsWhiteSpace(s[i])) i += 1;
            return i;
        }
        /// <summary>One argument literal.</summary>
        static object ReadArg(string s, ref int i)
        {
            char c = s[i];
            if (c == '"')
            {
                StringBuilder sb = new StringBuilder();
                for (i += 1; i < s.Length && s[i] != '"'; i += 1)
                {
                    if (s[i] != '\\' || i + 1 >= s.Length)
                    {
                        sb.Append(s[i]);
                        continue;
                    }
                    char e = s[++i];
                    sb.Append(e == 'n' ? '\n' : e == 't' ? '\t' : e);
                }
                if (i >= s.Length) throw new FormatException("unterminated string");
                i += 1;
                return sb.ToString();
            }
            int start = i;
            while (i < s.Length && s[i] != ',' && s[i] != ')' && !char.IsWhiteSpace(s[i])) i += 1;
            string word = s.Substring(start, i - start);
            if (word.Length == 0) throw new FormatException("missing argument at " + start);
            if (word == "true" || word == "false") return word == "true";
            if (word == "null") return null;
            if (double.TryParse(word.TrimEnd('f', 'F'), NumberStyles.Float, CultureInfo.InvariantCulture, out var number)) return number;
            if (IsIdent(word[0], true)) return new EnumWord(word);
            throw new FormatException("cannot read argument '" + word + "'");
        }
        #endregion
        #region Nested Type
        /// <summary>Bare word argument (an enum value name).</summary>
        public sealed class EnumWord
        {
            /// <summary>The word.</summary>
            public readonly string word;
            /// <summary>Wraps a bare word.</summary>
            public EnumWord(string word) => this.word = word;
            /// <summary>The word itself.</summary>
            public override string ToString() => word;
        }
        #endregion
        #region public API
        /// <summary>eg: TryParse("Add(2, 3);") -> name "Add", ARG [2.0, 3.0]</summary>
        public static bool TryParse(string text, out string name, out List<object> ARG, out string error)
        {
            name = null;
            ARG = new List<object>();
            error = null;
            try
            {
                string s = (text ?? "").Trim();
                int i = 0;
                if (s.Length == 0 || !IsIdent(s[0], true)) throw new FormatException("expected a command name, eg CCON_Say_Hello()");
                // -> dotted: Name, Type.Name, Type.Ins.Name, Outer.Inner.Ins.Name
                while (i < s.Length && (IsIdent(s[i], false) || (s[i] == '.' && i + 1 < s.Length && IsIdent(s[i + 1], true)))) i += 1;
                name = s.Substring(0, i);
                i = Skip(s, i);
                if (i < s.Length && s[i] == '(')
                {
                    i = Skip(s, i + 1);
                    while (i < s.Length && s[i] != ')')
                    {
                        ARG.Add(ReadArg(s, ref i));
                        i = Skip(s, i);
                        if (i < s.Length && s[i] == ',') i = Skip(s, i + 1);
                        else if (i < s.Length && s[i] != ')') throw new FormatException("expected ',' or ')' at " + i);
                    }
                    if (i >= s.Length) throw new FormatException("missing ')'");
                    i = Skip(s, i + 1);
                }
                if (i < s.Length && s[i] == ';') i = Skip(s, i + 1);
                if (i != s.Length) throw new FormatException("unexpected text after the call: '" + s.Substring(i) + "'");
                return true;
            }
            catch (FormatException e)
            {
                error = e.Message;
                return false;
            }
        }
        #endregion
    }
}
