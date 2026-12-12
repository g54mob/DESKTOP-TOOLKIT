using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Engine-free protocol core: builds outbound lines, answers app requests.</summary>
    public sealed class ConsoleSession
    {
        #region private API
        /// <summary>Debug.Log mirror wanted.</summary>
        volatile bool isMirrorOn = true;
        /// <summary>Stop loops pressed.</summary>
        volatile bool isStopRequested;
        /// <summary>A loop saw the stop.</summary>
        volatile bool isStopSeen;
        /// <summary>Stop request time (TickCount).</summary>
        int stopRequestedAt;
        /// <summary>Call sites that saw the stop.</summary>
        readonly Dictionary<string, int> DOC__StopSite_Count = new Dictionary<string, int>();
        /// <summary>Stop sites lock.</summary>
        readonly object stopGate = new object();
        /// <summary>Unseen stop lifetime.</summary>
        const int stopUnseenMs = 2000;
        /// <summary>Handle table lock.</summary>
        readonly object gate = new object();
        /// <summary>Logged objects.</summary>
        readonly HandleTable handleTable;
        /// <summary>Current session id.</summary>
        string sessionId;
        /// <summary>Last entry id.</summary>
        int lastEntryId;
        /// <summary>Ping seam (Unity side).</summary>
        Func<object, string> pingHandler;
        /// <summary>Line byte ceiling.</summary>
        const int lineCap = 1024 * 1024;
        /// <summary>Root preview chars.</summary>
        const int rootPreviewMax = 2000;
        /// <summary>Item preview chars.</summary>
        const int itemPreviewMax = 10000;
        /// <summary>Oversize fallback chars.</summary>
        const int fallbackPreviewMax = 200;
        /// <summary>Label chars.</summary>
        const int labelMax = 200;
        /// <summary>Stack chars.</summary>
        const int stackMax = 8000;
        /// <summary>Items per reply.</summary>
        const int replyItemCap = 1000;

        /// <summary>Envelope start.</summary>
        static JsonWriter BeginLine(string op) => new JsonWriter().BeginObject().Name("v").Number(1).Name("op").String(op);
        /// <summary>Cut text.</summary>
        static string Clip(string s, int max) => s == null ? "" : s.Length <= max ? s : s.Substring(0, max) + "...";
        /// <summary>Obj descriptor; registers non-leaf values.</summary>
        void WriteObj(JsonWriter w, object value, int entryId, string preview)
        {
            bool hasChildren = ObjectExpander.HasChildren(value);
            w.BeginObject();
            w.Name("handle");
            if (hasChildren) w.Number(handleTable.AddHandle(entryId, value));
            else w.Null();
            w.Name("type").String(value == null ? "null" : ValueFormatter.GetTypeName(value.GetType()));
            w.Name("preview").String(preview);
            w.Name("hasChildren").Bool(hasChildren);
            if (!(value is ChunkView) && ValueFormatter.TryGetCount(value, out var count)) w.Name("count").Number(count);
            if (value is ChunkView view) w.Name("count").Number(view.count);
            if (value != null && ValueFormatter.IsUnityObject(value.GetType())) w.Name("unity").Bool(true);
            w.EndObject();
        }
        /// <summary>One item row.</summary>
        void WriteItem(JsonWriter w, ObjectExpander.Item item, int entryId, int previewMax)
        {
            string preview = Clip(item.preview, previewMax + 32);
            w.BeginObject();
            w.Name("name").String(item.name);
            w.Name("kind").String(item.kind.ToString());
            w.Name("type").String(item.type ?? "");
            w.Name("preview").String(preview);
            w.Name("child");
            if (item.value != null && ObjectExpander.HasChildren(item.value)) WriteObj(w, item.value, entryId, preview);
            else w.Null();
            if (item.error != null) w.Name("error").String(Clip(item.error, 2000));
            if (item.isTruncated) w.Name("truncated").Bool(true);
            w.EndObject();
        }
        /// <summary>props reply text.</summary>
        string BuildProps(int reqId, int handle, List<ObjectExpander.Item> ITEM, int start, int total, int entryId, int previewMax, string error)
        {
            JsonWriter w = BeginLine("props").Name("reqId").Number(reqId).Name("handle").Number(handle)
                .Name("start").Number(start).Name("total").Number(total);
            if (error != null) w.Name("error").String(error);
            w.Name("items").BeginArray();
            foreach (var item in ITEM) WriteItem(w, item, entryId, previewMax);
            return w.EndArray().EndObject().ToString();
        }
        /// <summary>props reply, shrunk under the line cap.</summary>
        string BuildPropsWithinCap(int reqId, int handle, Func<int, List<ObjectExpander.Item>> getItems, int start, int count, int entryId)
        {
            foreach (int previewMax in new[] { itemPreviewMax, fallbackPreviewMax })
            {
                List<ObjectExpander.Item> ALL = getItems(previewMax);
                int from = Math.Min(Math.Max(0, start), ALL.Count);
                List<ObjectExpander.Item> PAGE = ALL.Skip(from).Take(Math.Min(count, replyItemCap)).ToList();
                string line = BuildProps(reqId, handle, PAGE, from, ALL.Count, entryId, previewMax, null);
                if (line.Length <= lineCap) return line;
            }
            return BuildProps(reqId, handle, new List<ObjectExpander.Item>(), 0, 0, entryId, 0, "reply larger than 1 MB");
        }
        /// <summary>getProps request.</summary>
        string HandleGetProps(Dictionary<string, object> msg, int reqId)
        {
            if (!JsonReader.TryGetInt(msg, "handle", out var handle)) return null;
            int start = JsonReader.TryGetInt(msg, "start", out var s) ? s : 0;
            int count = JsonReader.TryGetInt(msg, "count", out var c) && c > 0 ? c : replyItemCap;
            if (!handleTable.TryGetHandle(handle, out var target, out var entryId))
                return BuildProps(reqId, handle, new List<ObjectExpander.Item>(), 0, 0, 0, 0, "handle " + handle + " was released");
            return BuildPropsWithinCap(reqId, handle, previewMax => ObjectExpander.GetItems(target, previewMax), start, count, entryId);
        }
        /// <summary>invoke request.</summary>
        string HandleInvoke(Dictionary<string, object> msg, int reqId)
        {
            string member = JsonReader.GetString(msg, "member");
            if (!JsonReader.TryGetInt(msg, "handle", out var handle) || member == null) return null;
            if (!handleTable.TryGetHandle(handle, out var target, out var entryId))
                return BuildProps(reqId, handle, new List<ObjectExpander.Item>(), 0, 0, 0, 0, "handle " + handle + " was released");
            return BuildPropsWithinCap(reqId, handle, previewMax => new List<ObjectExpander.Item> { ObjectExpander.Invoke(target, member, previewMax) }, 0, 1, entryId);
        }
        /// <summary>ping request.</summary>
        string HandlePing(Dictionary<string, object> msg, int reqId)
        {
            if (!JsonReader.TryGetInt(msg, "handle", out var handle)) return null;
            bool isLive = handleTable.TryGetHandle(handle, out var target, out _);
            string message = !isLive ? "handle released" : pingHandler == null ? "no editor" : pingHandler(target);
            bool isOk = isLive && pingHandler != null && message.StartsWith("selected", StringComparison.Ordinal);
            return BeginLine("ack").Name("reqId").Number(reqId).Name("handle").Number(handle).Name("ok").Bool(isOk).Name("message").String(message).EndObject().ToString();
        }
        /// <summary>copy request.</summary>
        string HandleCopy(Dictionary<string, object> msg, int reqId)
        {
            if (!JsonReader.TryGetInt(msg, "handle", out var handle)) return null;
            int depth = JsonReader.TryGetInt(msg, "depth", out var d) ? Math.Max(1, Math.Min(d, 6)) : 3;
            string text = handleTable.TryGetHandle(handle, out var target, out _) ? CopyTextBuilder.GetText(target, depth, 100) : "handle released";
            if (text.Length > lineCap / 2) text = text.Substring(0, lineCap / 2) + "\n... (copy truncated)";
            return BeginLine("copied").Name("reqId").Number(reqId).Name("handle").Number(handle).Name("text").String(text).EndObject().ToString();
        }
        /// <summary>Line sink for streamed replies.</summary>
        Action<string> sender;
        /// <summary>Running full copies by reqId.</summary>
        readonly Dictionary<int, bool[]> DOC__ReqId_Cancel = new Dictionary<int, bool[]>();
        /// <summary>Full-copy size cap (chars).</summary>
        const long fullCopyMaxChars = 32L * 1024 * 1024;
        /// <summary>Chars per copyChunk line.</summary>
        const int chunkChars = 128 * 1024;
        /// <summary>Worker stack bytes.</summary>
        const int copyStackBytes = 256 * 1024 * 1024;

        /// <summary>copyFull request: starts a worker, replies by streaming.</summary>
        string HandleCopyFull(Dictionary<string, object> msg, int reqId)
        {
            if (!JsonReader.TryGetInt(msg, "handle", out var handle)) return null;
            Action<string> send = sender;
            if (send == null) return null;
            if (!handleTable.TryGetHandle(handle, out var target, out _)) return BuildCopyChunk(reqId, 0, "", true, "handle released", 0, 0);
            bool[] FLAG = new bool[1];
            lock (DOC__ReqId_Cancel) DOC__ReqId_Cancel[reqId] = FLAG;
            // -> its own thread with a big stack: deep chains recurse, and the socket reader must stay free for copyCancel
            Thread worker = new Thread(() => RunFullCopy(target, reqId, FLAG, send), copyStackBytes) { IsBackground = true, Name = "CCON full copy " + reqId };
            worker.Start();
            return null;
        }
        /// <summary>Full copy worker.</summary>
        void RunFullCopy(object target, int reqId, bool[] FLAG, Action<string> send)
        {
            // -> never touch the Unity API here: Unity objects become "[Type]" stand-ins
            ValueFormatter.SetOffMainThread(true);
            System.Diagnostics.Stopwatch watch = System.Diagnostics.Stopwatch.StartNew();
            long lastMs = -1000;
            try
            {
                string text = FullCopyBuilder.GetText(target, fullCopyMaxChars, () => FLAG[0], (phase, done, total) =>
                {
                    if (watch.ElapsedMilliseconds - lastMs < 100) return;
                    lastMs = watch.ElapsedMilliseconds;
                    send(BuildCopyProgress(reqId, phase, done, total));
                }, out var note, out var objects);
                int chunks = Math.Max(1, (text.Length + chunkChars - 1) / chunkChars);
                for (int i = 0; i < chunks; i += 1)
                {
                    if (FLAG[0])
                    {
                        send(BuildCopyChunk(reqId, i, "", true, "cancelled", objects, text.Length));
                        return;
                    }
                    int start = i * chunkChars;
                    send(BuildCopyChunk(reqId, i, text.Substring(start, Math.Min(chunkChars, text.Length - start)), i == chunks - 1, note, objects, text.Length));
                }
            }
            catch (Exception e)
            {
                send(BuildCopyChunk(reqId, 0, "", true, "failed: " + e.GetType().Name + ": " + e.Message, 0, 0));
            }
            finally
            {
                ValueFormatter.SetOffMainThread(false);
                lock (DOC__ReqId_Cancel) DOC__ReqId_Cancel.Remove(reqId);
            }
        }
        /// <summary>copyProgress line.</summary>
        static string BuildCopyProgress(int reqId, string phase, int done, int total) =>
            BeginLine("copyProgress").Name("reqId").Number(reqId).Name("phase").String(phase).Name("done").Number(done).Name("total").Number(total).EndObject().ToString();
        /// <summary>copyChunk line.</summary>
        static string BuildCopyChunk(int reqId, int seq, string text, bool isLast, string note, int objects, int chars) =>
            BeginLine("copyChunk").Name("reqId").Number(reqId).Name("seq").Number(seq).Name("text").String(text).Name("last").Bool(isLast)
                .Name("note").String(note).Name("objects").Number(objects).Name("chars").Number(chars).EndObject().ToString();
        /// <summary>copyCancel request.</summary>
        string HandleCopyCancel(int reqId)
        {
            lock (DOC__ReqId_Cancel)
                if (DOC__ReqId_Cancel.TryGetValue(reqId, out var FLAG)) FLAG[0] = true;
            return null;
        }
        /// <summary>stats request.</summary>
        string BuildStats(int reqId) => BeginLine("stats").Name("reqId").Number(reqId).Name("session").String(sessionId)
            .Name("handles").Number(handleTable.GetHandleCount()).Name("entries").Number(handleTable.GetEntryCount())
            .Name("managedBytes").Number(GC.GetTotalMemory(false)).EndObject().ToString();
        /// <summary>Prompt commands, built lazily.</summary>
        CommandRegistry commandRegistry;
        /// <summary>Play-mode seam (Unity side).</summary>
        Func<bool> playModeProbe = () => true;

        /// <summary>Registry on first use.</summary>
        CommandRegistry GetRegistry()
        {
            if (commandRegistry != null) return commandRegistry;
            commandRegistry = new CommandRegistry();
            commandRegistry.Build(AppDomain.CurrentDomain.GetAssemblies());
            return commandRegistry;
        }
        /// <summary>commandList reply.</summary>
        string BuildCommandList(int reqId)
        {
            JsonWriter w = BeginLine("commandList").Name("reqId").Number(reqId).Name("items").BeginArray();
            foreach (var c in GetRegistry().GetCommands().Take(500))
                w.BeginObject().Name("name").String(c.name).Name("signature").String(Clip(c.signature, 400)).Name("help").String(Clip(c.help, 400)).EndObject();
            return w.EndArray().EndObject().ToString();
        }
        /// <summary>called reply.</summary>
        static string BuildCalled(int reqId, bool isOk, string message) =>
            BeginLine("called").Name("reqId").Number(reqId).Name("ok").Bool(isOk).Name("message").String(Clip(message, 400)).EndObject().ToString();
        /// <summary>Runs one prompt line; result as a log line, then the called reply.</summary>
        string HandleCall(string text, int reqId)
        {
            if (text == null || text.Length > 2000) return BuildCalled(reqId, false, "command text missing or longer than 2000 chars");
            if (!CommandParser.TryParse(text, out var name, out var ARG, out var error)) return BuildCalled(reqId, false, error);
            string label = "> " + Clip(text.Trim(), labelMax - 2);
            double now = (DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            int thread = Thread.CurrentThread.ManagedThreadId;
            try
            {
                object result = GetRegistry().Invoke(name, ARG, playModeProbe(), out var isVoid, out var ranName);
                // -> two protocol lines in one reply: the result row (expandable like any log), then the status
                string row = BuildLogLine(LogLevel.log, isVoid ? (object)"(void)" : result, label, "", thread, now);
                return row + "\n" + BuildCalled(reqId, true, "ran " + ranName);
            }
            catch (Exception e)
            {
                // -> the command itself threw: keep its stack; a usage error (unknown name, bad args) has none worth showing
                bool isUserThrow = e is System.Reflection.TargetInvocationException tie && tie.InnerException != null;
                Exception inner = isUserThrow ? e.InnerException : e;
                string message = inner.GetType().Name + ": " + inner.Message;
                return BuildLogLine(LogLevel.error, message, label, isUserThrow ? inner.StackTrace ?? "" : "", thread, now) + "\n" + BuildCalled(reqId, false, message);
            }
        }
        #endregion
        #region Public API
        /// <summary>Installs the sink for streamed replies (full copy chunks).</summary>
        public void SetSender(Action<string> send) => sender = send;
        /// <summary>Installs the Play-mode test for prompt calls (Unity side).</summary>
        public void SetPlayModeProbe(Func<bool> probe) => playModeProbe = probe;
        /// <summary>Forgets discovered commands (new domain or recompile).</summary>
        public void SetCommandsDirty() => commandRegistry = null;
        /// <summary>Creates a session keeping entryCap object entries alive.</summary>
        public ConsoleSession(int entryCap) : this(entryCap, Guid.NewGuid().ToString("N")) { }
        /// <summary>Creates a session with a fixed id (deterministic tests).</summary>
        public ConsoleSession(int entryCap, string sessionId)
        {
            handleTable = new HandleTable(entryCap);
            this.sessionId = sessionId;
        }
        /// <summary>Current session id.</summary>
        public string GetSessionId() => sessionId;
        /// <summary>Starts a new session: every handle is released.</summary>
        public void SetNewSession(string newSessionId)
        {
            lock (gate)
            {
                handleTable.RemoveAll();
                sessionId = newSessionId ?? Guid.NewGuid().ToString("N");
            }
        }
        /// <summary>Installs the Editor ping callback (returns "selected ..." on success).</summary>
        public void SetPingHandler(Func<object, string> handler) => pingHandler = handler;
        /// <summary>hello line for a fresh connection or session.</summary>
        public string BuildHelloLine(string project, string unityVersion, string platform, bool isEditor, int processId = 0, bool? isPlaying = null, bool isDisabled = false)
        {
            JsonWriter w = BeginLine("hello").Name("session").String(sessionId).Name("project").String(Clip(project, 400)).Name("unityVersion").String(Clip(unityVersion, 64))
                .Name("platform").String(Clip(platform, 64)).Name("isEditor").Bool(isEditor);
            // -> the process id lets the viewer keep two processes of one project apart
            if (processId > 0) w.Name("pid").Number(processId);
            // -> drives the viewer's Play / Stop buttons; every Play start and stop sends a fresh hello
            if (isPlaying.HasValue) w.Name("isPlaying").Bool(isPlaying.Value);
            // -> CCON.Disable(): the viewer shows a sticky banner, no log row (warnings are usually filtered)
            if (isDisabled) w.Name("disabled").Bool(true);
            return w.EndObject().ToString();
        }
        /// <summary>log line for value; non-leaf values get a handle (any thread).</summary>
        public string BuildLogLine(LogLevel level, object value, string label, string stack, int threadId, double timeMs, string snapshotNote = null)
        {
            int entryId = Interlocked.Increment(ref lastEntryId);
            string preview = ValueFormatter.GetPreview(value, rootPreviewMax);
            lock (gate)
            {
                JsonWriter w = BeginLine("log").Name("session").String(sessionId).Name("entryId").Number(entryId)
                    .Name("time").Number(timeMs).Name("level").String(level.ToString()).Name("label").String(Clip(label, labelMax))
                    .Name("stack").String(Clip(stack, stackMax)).Name("thread").Number(threadId);
                if (value is string text) w.Name("text").String(Clip(text, itemPreviewMax));
                // -> marks a LogSnapshot row: its objects are copies taken at log time, not live references
                if (snapshotNote != null) w.Name("snap").String(Clip(snapshotNote, 120));
                w.Name("root");
                WriteObj(w, value, entryId, preview);
                return w.EndObject().ToString();
            }
        }
        /// <summary>Cheap pre-check: a stop is pending.</summary>
        public bool IsStopPending() => isStopRequested;
        /// <summary>True after the viewer's Stop loops; counts the call site that saw it.</summary>
        public bool IsStopRequested(string site, out bool isFirstAtSite)
        {
            isFirstAtSite = false;
            if (!isStopRequested) return false;
            isStopSeen = true;
            lock (stopGate)
            {
                DOC__StopSite_Count.TryGetValue(site, out var count);
                DOC__StopSite_Count[site] = count + 1;
                isFirstAtSite = count == 0;
            }
            return true;
        }
        /// <summary>Ends a stop once seen (or unseen too long); returns its summary, else null.</summary>
        public string ExpireStopRequest(int nowMs)
        {
            if (!isStopRequested || (!isStopSeen && unchecked(nowMs - stopRequestedAt) <= stopUnseenMs)) return null;
            isStopRequested = false;
            isStopSeen = false;
            lock (stopGate)
            {
                // -> counts tell nested loops and recursion apart: an inner loop x1, a recursive method x845
                string summary = DOC__StopSite_Count.Count == 0
                    ? "Stop loops: nothing checked CCON.ShouldStop() within " + stopUnseenMs / 1000 + " s -- no loop was stopped"
                    : "Stop loops ended -- CCON.ShouldStop() was seen at " + string.Join(", ", DOC__StopSite_Count.Select(pair => pair.Key + " x" + pair.Value));
                DOC__StopSite_Count.Clear();
                return summary;
            }
        }
        /// <summary>False after the viewer unticks its Debug.Log mirror box.</summary>
        public bool IsMirrorOn() => isMirrorOn;
        /// <summary>Answers one app request line; null when no reply is due.</summary>
        public string HandleRequestLine(string line)
        {
            if (line == null || line.Length > lineCap || !JsonReader.TryParseObject(line, out var msg, out _)) return null;
            if (!JsonReader.TryGetInt(msg, "v", out var version) || version != 1) return null;
            int reqId = JsonReader.TryGetInt(msg, "reqId", out var r) ? r : 0;
            lock (gate)
            {
                switch (JsonReader.GetString(msg, "op"))
                {
                    case "getProps": return HandleGetProps(msg, reqId);
                    case "invoke": return HandleInvoke(msg, reqId);
                    case "ping": return HandlePing(msg, reqId);
                    case "copy": return HandleCopy(msg, reqId);
                    case "copyFull": return HandleCopyFull(msg, reqId);
                    case "copyCancel": return HandleCopyCancel(reqId);
                    case "stats": return BuildStats(reqId);
                    case "commands": return BuildCommandList(reqId);
                    case "call": return HandleCall(JsonReader.GetString(msg, "text"), reqId);
                    case "stop":
                        // -> answered on the socket thread: works while the main thread is stuck in the loop it stops
                        lock (stopGate) DOC__StopSite_Count.Clear();
                        stopRequestedAt = Environment.TickCount;
                        isStopSeen = false;
                        isStopRequested = true;
                        return null;
                    case "mirror":
                        // -> the viewer's checkbox; sent with every hello, so a domain reload (flag back to true) is re-synced
                        if (msg.TryGetValue("enabled", out var enabled) && enabled is bool isOn) isMirrorOn = isOn;
                        return null;
                    case "release":
                        handleTable.RemoveHandles(JsonReader.GetIntList(msg, "handles", 100000));
                        handleTable.RemoveEntries(JsonReader.GetIntList(msg, "entries", 100000));
                        return null;
                    default: return null;
                }
            }
        }
        /// <summary>Answers on a worker thread when no Unity object is involved; null = needs main thread, "" = no reply.</summary>
        public string TryHandleOffMainThread(string line)
        {
            if (line == null || line.Length > lineCap || !JsonReader.TryParseObject(line, out var msg, out _)) return "";
            string op = JsonReader.GetString(msg, "op");
            // -> getters, prompt commands and ping run user / Editor code: those always go to the main thread
            if (op != "getProps" && op != "copy" && op != "copyFull" && op != "copyCancel" && op != "stats" && op != "release" && op != "mirror" && op != "stop") return null;
            ValueFormatter.SetOffMainThread(true);
            try
            {
                return HandleRequestLine(line) ?? "";
            }
            catch (Exception)
            {
                // -> a UnityEngine.Object was met, or a collection changed under us: let the main thread answer
                return null;
            }
            finally
            {
                ValueFormatter.SetOffMainThread(false);
            }
        }
        /// <summary>Live handle count.</summary>
        public int GetHandleCount()
        {
            lock (gate) return handleTable.GetHandleCount();
        }
        /// <summary>Live entry count.</summary>
        public int GetEntryCount()
        {
            lock (gate) return handleTable.GetEntryCount();
        }
        #endregion
    }
}
