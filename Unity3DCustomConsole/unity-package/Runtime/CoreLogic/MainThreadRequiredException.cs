using System;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Thrown off the main thread when a UnityEngine.Object would be touched.</summary>
    public sealed class MainThreadRequiredException : Exception
    {
        /// <summary>Creates the signal (no message needed).</summary>
        public MainThreadRequiredException() : base("needs the Unity main thread") { }
    }
}
