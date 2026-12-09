using System;
using System.Collections;
using System.Linq;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Index-addressable element source behind a chunk view.</summary>
    public interface IIndexSource
    {
        /// <summary>Element at index (may throw when the source changed).</summary>
        object GetAt(int index);
        /// <summary>Row name for index.</summary>
        string GetLabel(int index);
        /// <summary>Row kind for elements.</summary>
        ItemKind GetKind();
    }

    /// <summary>Live IList elements.</summary>
    public sealed class ListSource : IIndexSource
    {
        /// <summary>Wrapped list.</summary>
        readonly IList list;
        /// <summary>Wraps a live list.</summary>
        public ListSource(IList list) => this.list = list;
        /// <summary>Live element read.</summary>
        public object GetAt(int index) => list[index];
        /// <summary>eg: GetLabel(3) -> "[3]"</summary>
        public string GetLabel(int index) => "[" + index + "]";
        /// <summary>Always index.</summary>
        public ItemKind GetKind() => ItemKind.index;
    }

    /// <summary>One dimension of a multi-dimensional array, leading indices fixed.</summary>
    public sealed class ArraySource : IIndexSource
    {
        /// <summary>Wrapped array.</summary>
        readonly Array array;
        /// <summary>Fixed leading indices.</summary>
        readonly int[] PREFIX;
        /// <summary>Wraps array at the dimension after PREFIX.</summary>
        public ArraySource(Array array, int[] PREFIX)
        {
            this.array = array;
            this.PREFIX = PREFIX;
        }
        /// <summary>Length of the open dimension.</summary>
        public int GetLength() => array.GetLength(PREFIX.Length);
        /// <summary>Cell value, or a view of the next dimension.</summary>
        public object GetAt(int index)
        {
            int[] INDEX = PREFIX.Concat(new[] { index }).ToArray();
            if (INDEX.Length == array.Rank) return array.GetValue(INDEX);
            ArraySource next = new ArraySource(array, INDEX);
            return new ChunkView(next, 0, next.GetLength(), next.GetTitle());
        }
        /// <summary>eg: GetLabel(2) -> "[2]"</summary>
        public string GetLabel(int index) => "[" + index + "]";
        /// <summary>Always index.</summary>
        public ItemKind GetKind() => ItemKind.index;
        /// <summary>eg: int[3,4] at prefix [1] -> "int[4]"</summary>
        public string GetTitle() => ValueFormatter.GetTypeName(array.GetType().GetElementType())
            + "[" + string.Join(",", Enumerable.Range(PREFIX.Length, array.Rank - PREFIX.Length).Select(d => array.GetLength(d).ToString())) + "]";
    }

    /// <summary>Frozen element copy (dictionary pairs, enumerated values).</summary>
    public sealed class SnapshotSource : IIndexSource
    {
        /// <summary>Copied elements.</summary>
        readonly object[] VALUE;
        /// <summary>Optional row names.</summary>
        readonly string[] LABEL;
        /// <summary>Row kind.</summary>
        readonly ItemKind kind;
        /// <summary>Freezes values; LABEL may be null for [i] names.</summary>
        public SnapshotSource(object[] VALUE, string[] LABEL, ItemKind kind)
        {
            this.VALUE = VALUE;
            this.LABEL = LABEL;
            this.kind = kind;
        }
        /// <summary>Copied element.</summary>
        public object GetAt(int index) => VALUE[index];
        /// <summary>Stored label or [i].</summary>
        public string GetLabel(int index) => LABEL != null ? LABEL[index] : "[" + index + "]";
        /// <summary>Stored kind.</summary>
        public ItemKind GetKind() => kind;
        /// <summary>Element count.</summary>
        public int GetCount() => VALUE.Length;
    }
}
