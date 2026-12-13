using System;
using System.Collections.Generic;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>string.Tag(): wraps text in Unity rich-text tags for CCON and Debug.Log.</summary>
    public static class RichText
    {
        #region private API
        /// <summary>Unity named colors.</summary>
        static readonly HashSet<string> COLOR_NAME = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "aqua", "black", "blue", "brown", "cyan", "darkblue", "fuchsia", "green", "grey", "gray", "lightblue", "lime",
            "magenta", "maroon", "navy", "olive", "orange", "purple", "red", "silver", "teal", "white", "yellow",
        };

        /// <summary>#rgb / #rgba / #rrggbb / #rrggbbaa.</summary>
        static bool IsHexColor(string color)
        {
            if (color.Length != 4 && color.Length != 5 && color.Length != 7 && color.Length != 9 || color[0] != '#') return false;
            for (int i = 1; i < color.Length; i += 1)
                if (!Uri.IsHexDigit(color[i])) return false;
            return true;
        }
        /// <summary>One style or color around text.</summary>
        static string Wrap(string text, RichTag tag)
        {
            switch (tag)
            {
                case RichTag.bold: return "<b>" + text + "</b>";
                case RichTag.italic: return "<i>" + text + "</i>";
                case RichTag.underline: return "<u>" + text + "</u>";
                case RichTag.strikethrough: return "<s>" + text + "</s>";
                default: return "<color=" + tag + ">" + text + "</color>";
            }
        }
        #endregion
        #region public API
        /// <summary>eg: "hp".Tag(RichTag.bold, RichTag.lime) -> "&lt;color=lime&gt;&lt;b&gt;hp&lt;/b&gt;&lt;/color&gt;"</summary>
        public static string Tag(this string text, params RichTag[] TAG)
        {
            string result = text ?? "";
            // -> each tag wraps the previous result: the last tag is the outermost
            if (TAG != null)
                foreach (RichTag tag in TAG) result = Wrap(result, tag);
            return result;
        }
        /// <summary>eg: "hp".Tag("lime") or "hp".Tag("#a0b12c", RichTag.bold); unknown colors are skipped.</summary>
        public static string Tag(this string text, string color, params RichTag[] TAG)
        {
            string result = (text ?? "").Tag(TAG);
            string value = (color ?? "").Trim();
            // -> an invalid color would show as a raw tag: leave it out instead
            if (COLOR_NAME.Contains(value)) return "<color=" + value.ToLowerInvariant() + ">" + result + "</color>";
            return IsHexColor(value) ? "<color=" + value + ">" + result + "</color>" : result;
        }
        #endregion
    }
}
