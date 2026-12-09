namespace SPACE_UPM.CustomConsole
{
    /// <summary>Severity of one console entry.</summary>
    public enum LogLevel
    {
        /// <summary>Plain log.</summary>
        log,
        /// <summary>Warning.</summary>
        warn,
        /// <summary>Error or exception.</summary>
        error,
    }

    /// <summary>How one expanded row was produced.</summary>
    public enum ItemKind
    {
        /// <summary>Field read on expand.</summary>
        field,
        /// <summary>Property run only on invoke.</summary>
        getter,
        /// <summary>List or array element.</summary>
        index,
        /// <summary>Dictionary entry.</summary>
        key,
        /// <summary>Index range bucket.</summary>
        chunk,
        /// <summary>Static members group.</summary>
        statics,
    }
}
