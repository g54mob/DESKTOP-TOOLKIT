#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
using System.Linq;

using UnityEngine;
using UnityEngine.LowLevel;
using UnityEngine.PlayerLoop;
#if UNITY_EDITOR
using UnityEditor;
#endif

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Main-thread tick for CconRuntime.Pump: editor update in the Editor, player loop in builds.</summary>
    static class CconPump
    {
        #region private API
        /// <summary>Player tick.</summary>
        static void HandlePlayerLoop()
        {
            // -> the Editor pumps from EditorApplication.update in both modes (see BuildEditorUpdate)
            if (Application.isPlaying && !Application.isEditor) CconRuntime.Pump();
        }
        /// <summary>Player loop insert.</summary>
        [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.AfterAssembliesLoaded)]
        static void BuildPlayerLoopSystem()
        {
            PlayerLoopSystem root = PlayerLoop.GetCurrentPlayerLoop();
            for (int i = 0; i < root.subSystemList.Length; i += 1)
            {
                if (root.subSystemList[i].type != typeof(Update)) continue;
                PlayerLoopSystem update = root.subSystemList[i];
                // -> domain reload off keeps the old loop: insert once
                if (update.subSystemList.Any(s => s.type == typeof(CconPump))) return;
                update.subSystemList = update.subSystemList
                    .Concat(new[] { new PlayerLoopSystem { type = typeof(CconPump), updateDelegate = HandlePlayerLoop } }).ToArray();
                root.subSystemList[i] = update;
                PlayerLoop.SetPlayerLoop(root);
                return;
            }
        }
#if UNITY_EDITOR
        /// <summary>Editor tick.</summary>
        static void HandleEditorUpdate() => CconRuntime.Pump();
        /// <summary>Editor update hook.</summary>
        [InitializeOnLoadMethod]
        static void BuildEditorUpdate()
        {
            // -> Edit AND Play mode: the player-loop insert runs only on Play entry, so after a domain reload
            //    during Play (Recompile And Continue Playing) only this hook is re-installed; it also keeps
            //    answering while Play is paused
            // purpose: answer viewer requests on the Editor main thread
            EditorApplication.update -= HandleEditorUpdate;
            // purpose: answer viewer requests on the Editor main thread
            EditorApplication.update += HandleEditorUpdate;
        }
#endif
        #endregion
    }
}
#endif
