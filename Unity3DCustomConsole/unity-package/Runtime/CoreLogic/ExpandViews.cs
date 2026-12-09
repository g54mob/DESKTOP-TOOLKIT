using System;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Index window over a source; expands to elements or nested buckets.</summary>
    public sealed class ChunkView
    {
        /// <summary>Element source.</summary>
        public readonly IIndexSource source;
        /// <summary>First index.</summary>
        public readonly int start;
        /// <summary>Element count.</summary>
        public readonly int count;
        /// <summary>Preview text, empty for plain buckets.</summary>
        public readonly string title;
        /// <summary>Window [start, start + count) over source.</summary>
        public ChunkView(IIndexSource source, int start, int count, string title)
        {
            this.source = source;
            this.start = start;
            this.count = count;
            this.title = title;
        }
    }

    /// <summary>Static members of one type, shown under [static].</summary>
    public sealed class StaticsView
    {
        /// <summary>Owning type.</summary>
        public readonly Type type;
        /// <summary>Statics of type.</summary>
        public StaticsView(Type type) => this.type = type;
    }

    /// <summary>One dictionary pair whose key is not a simple value.</summary>
    public sealed class PairView
    {
        /// <summary>Pair key.</summary>
        public readonly object key;
        /// <summary>Pair value.</summary>
        public readonly object value;
        /// <summary>Holds one pair.</summary>
        public PairView(object key, object value)
        {
            this.key = key;
            this.value = value;
        }
    }
}
