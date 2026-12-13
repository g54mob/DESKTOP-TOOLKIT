using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;

using SPACE_UPM.CustomConsole;

/// <summary>Terminal harness: CoreLogic characteristic checks plus one recorded protocol transcript.</summary>
public static class Program
{
    #region private API
    /// <summary>Recorded transcript names.</summary>
    static readonly string[] TRANSCRIPT = { "transcript" };
    /// <summary>Passed checks.</summary>
    static int passCount;
    /// <summary>Failed checks.</summary>
    static int failCount;

    /// <summary>Usage line.</summary>
    static int Usage()
    {
        Console.WriteLine("usage: dotnet run -- test");
        return 1;
    }
    /// <summary>One assertion.</summary>
    static void Check(string name, bool isOk, string detail = "")
    {
        if (isOk) passCount += 1;
        else failCount += 1;
        Console.WriteLine((isOk ? "  OK   " : "  FAIL ") + name + (detail.Length > 0 ? "  -- " + detail : ""));
    }
    /// <summary>Throw becomes FAIL.</summary>
    static void Guard(Action test)
    {
        try
        {
            test();
        }
        catch (Exception e)
        {
            Check(test.Method.Name + " ran to the end", false, e.GetType().Name + ": " + e.Message);
        }
    }
    /// <summary>Parsed reply.</summary>
    static Dictionary<string, object> Ask(ConsoleSession s, string json) => (Dictionary<string, object>)JsonReader.Parse(s.HandleRequestLine(json));
    /// <summary>getProps reply.</summary>
    static Dictionary<string, object> GetProps(ConsoleSession s, int handle) => Ask(s, "{\"v\":1,\"op\":\"getProps\",\"reqId\":1,\"handle\":" + handle + "}");
    /// <summary>invoke reply.</summary>
    static Dictionary<string, object> Invoke(ConsoleSession s, int handle, string member) =>
        Ask(s, "{\"v\":1,\"op\":\"invoke\",\"reqId\":2,\"handle\":" + handle + ",\"member\":\"" + member + "\"}");
    /// <summary>Reply items.</summary>
    static List<Dictionary<string, object>> Items(Dictionary<string, object> reply) => ((List<object>)reply["items"]).Cast<Dictionary<string, object>>().ToList();
    /// <summary>Item by name.</summary>
    static Dictionary<string, object> Item(Dictionary<string, object> reply, string name) =>
        Items(reply).FirstOrDefault(i => (string)i["name"] == name) ?? throw new KeyNotFoundException("no item " + name);
    /// <summary>Child handle of item.</summary>
    static int ChildHandle(Dictionary<string, object> item) => (int)(double)((Dictionary<string, object>)item["child"])["handle"];
    /// <summary>Root object of a log line.</summary>
    static Dictionary<string, object> Root(string logLine) => (Dictionary<string, object>)((Dictionary<string, object>)JsonReader.Parse(logLine))["root"];
    /// <summary>Root handle of a log line.</summary>
    static int RootHandle(string logLine) => (int)(double)Root(logLine)["handle"];
    /// <summary>Log helper.</summary>
    static string LogValue(ConsoleSession s, object value) => s.BuildLogLine(LogLevel.log, value, "t", "", 1, 0);

    /// <summary>JSON writer escapes.</summary>
    static void Json_EscapesControlCharsAndQuotes()
    {
        string raw = "q\"b\\s\n\r\t\u0001\u001f\u007f\u00e9\u2028end";
        string json = new JsonWriter().BeginObject().Name("k").String(raw).EndObject().ToString();
        Check("Json_AllAscii", json.All(c => c >= ' ' && c <= '~'), json);
        Check("Json_EscapesQuoteAndBackslash", json.Contains("q\\\"b\\\\s"), json);
        Check("Json_EscapesControlChars", json.Contains("\\n\\r\\t\\u0001\\u001f\\u007f"), json);
        Check("Json_EscapesNonAscii", json.Contains("\\u00e9\\u2028"), json);
        object back = ((Dictionary<string, object>)JsonReader.Parse(json))["k"];
        Check("Json_RoundTrip", (string)back == raw);
        string pretty = new JsonWriter(isPretty: true).BeginObject().Name("a").BeginArray().Number(1).Number(2.5).EndArray().Name("b").BeginObject().EndObject().EndObject().ToString();
        Check("Json_PrettyParses", JsonReader.Parse(pretty) is Dictionary<string, object>, pretty.Replace("\n", "|"));
    }
    /// <summary>JSON reader rejects junk.</summary>
    static void Json_ReaderRejectsMalformed()
    {
        string[] BAD = { "{", "[1,]", "{\"a\" 1}", "{\"a\":tru}", "\"open", "1 2", new string('[', 40) + new string(']', 40) };
        foreach (string bad in BAD)
        {
            bool isRejected = false;
            try
            {
                JsonReader.Parse(bad);
            }
            catch (FormatException)
            {
                isRejected = true;
            }
            Check("JsonReader_Rejects " + (bad.Length > 12 ? bad.Substring(0, 12) + "..." : bad), isRejected);
        }
        Check("JsonReader_TryParseObject_NonObject", !JsonReader.TryParseObject("[1]", out _, out var error) && error == "not an object");
    }
    /// <summary>Cyclic graph: one level per call.</summary>
    static void Expand_CyclicGraph_OneLevelPerCall()
    {
        ConsoleSession s = new ConsoleSession(2000, "g");
        List<GraphNode> NODE = Enumerable.Range(0, 100).Select(i => new GraphNode { id = i }).ToList();
        for (int i = 0; i < 100; i += 1)
        {
            NODE[i].next = NODE[(i + 1) % 100];
            NODE[i].prev = NODE[(i + 99) % 100];
            NODE[i].NEIGHBOUR.Add(NODE[i].next);
            NODE[i].NEIGHBOUR.Add(NODE[i].prev);
        }
        int root = RootHandle(LogValue(s, NODE[0]));
        Check("Cyclic_LogRegistersOnlyRoot", s.GetHandleCount() == 1, "handles " + s.GetHandleCount());
        int handle = root;
        int maxGrowth = 0;
        for (int step = 0; step < 100; step += 1)
        {
            int before = s.GetHandleCount();
            var reply = GetProps(s, handle);
            maxGrowth = Math.Max(maxGrowth, s.GetHandleCount() - before);
            handle = ChildHandle(Item(reply, "next"));
        }
        Check("Cyclic_GrowthPerCall <= 3 (next, prev, NEIGHBOUR)", maxGrowth <= 3, "max " + maxGrowth);
        Check("Cyclic_LapReturnsRootHandle (same-as marker source)", handle == root, handle + " vs " + root);
        int afterLap = s.GetHandleCount();
        for (int step = 0; step < 100; step += 1) handle = ChildHandle(Item(GetProps(s, handle), "next"));
        Check("Cyclic_SecondLapAllocatesNothing", s.GetHandleCount() == afterLap, afterLap + " -> " + s.GetHandleCount());
        Check("Cyclic_TotalHandlesBounded", afterLap <= 1 + 3 * 100, "handles " + afterLap);
    }
    /// <summary>One million elements chunk.</summary>
    static void List_Million_Chunks()
    {
        ConsoleSession s = new ConsoleSession(2000, "m");
        List<int> BIG = Enumerable.Range(0, 1000000).ToList();
        string line = LogValue(s, BIG);
        Check("Million_RootCount", (double)Root(line)["count"] == 1000000.0);
        Stopwatch sw = Stopwatch.StartNew();
        var top = GetProps(s, RootHandle(line));
        var topItems = Items(top);
        Check("Million_Top100Buckets", topItems.Count == 100 && (string)topItems[0]["name"] == "[0 ... 9999]" && (string)topItems[99]["name"] == "[990000 ... 999999]",
            topItems.Count + " " + topItems[0]["name"]);
        Check("Million_TopKindChunk", topItems.All(i => (string)i["kind"] == "chunk"));
        var mid = GetProps(s, ChildHandle(topItems[0]));
        var midItems = Items(mid);
        Check("Million_Mid100Chunks", midItems.Count == 100 && (string)midItems[0]["name"] == "[0 ... 99]" && (string)midItems[1]["name"] == "[100 ... 199]");
        var leaf = GetProps(s, ChildHandle(midItems[0]));
        var leafItems = Items(leaf);
        Check("Million_Leaf100Items", leafItems.Count == 100 && (string)leafItems[42]["name"] == "[42]" && (string)leafItems[42]["preview"] == "42");
        Check("Million_LeafNoChildren", leafItems.All(i => i["child"] == null));
        sw.Stop();
        Check("Million_ThreeLevelsFast (< 500 ms)", sw.ElapsedMilliseconds < 500, sw.ElapsedMilliseconds + " ms");
        Check("Million_HandlesSmall", s.GetHandleCount() <= 1 + 100 + 100, "handles " + s.GetHandleCount());
    }
    /// <summary>Getters run only on invoke.</summary>
    static void Getter_RunsOnlyOnInvoke_ThrowYieldsError()
    {
        ConsoleSession s = new ConsoleSession(2000, "t");
        Thrower thrower = new Thrower();
        int root = RootHandle(LogValue(s, thrower));
        var reply = GetProps(s, root);
        var boom = Item(reply, "Boom");
        Check("Getter_ListedAsGetter", (string)boom["kind"] == "getter" && (string)boom["preview"] == "(...)");
        Check("Getter_NotRunOnExpand", thrower.calls == 0, "calls " + thrower.calls);
        var counted = Items(Invoke(s, root, "Counted"))[0];
        Check("Getter_InvokeRunsOnce", thrower.calls == 1 && (string)counted["preview"] == "1", "calls " + thrower.calls);
        var error = Items(Invoke(s, root, "Boom"))[0];
        Check("Getter_ThrowBecomesErrorItem", error.ContainsKey("error") && ((string)error["error"]).StartsWith("InvalidOperationException: boom"), (string)error["preview"]);
        var missing = Items(Invoke(s, root, "Nope"))[0];
        Check("Getter_UnknownMemberIsError", missing.ContainsKey("error"));
    }
    /// <summary>Struct snapshot vs class live.</summary>
    static void Struct_Snapshot_ClassLive()
    {
        ConsoleSession s = new ConsoleSession(2000, "s");
        PointStruct point = new PointStruct { x = 1, y = 6 };
        PointClass box = new PointClass { x = 1 };
        List<int> MUTATED = new List<int> { 1, 2, 3 };
        string pointLine = LogValue(s, point);
        string boxLine = LogValue(s, box);
        string listLine = LogValue(s, MUTATED);
        point.x = 99;
        box.x = 99;
        MUTATED.Add(4);
        MUTATED.Add(5);
        Check("Struct_PreviewUsesToString", (string)Root(pointLine)["preview"] == "(1, 6)", (string)Root(pointLine)["preview"]);
        Check("Struct_ExpandShowsSnapshot", (string)Item(GetProps(s, RootHandle(pointLine)), "x")["preview"] == "1");
        Check("Class_ExpandShowsLiveValue", (string)Item(GetProps(s, RootHandle(boxLine)), "x")["preview"] == "99");
        Check("List_PreviewAtLogTime", (string)Root(listLine)["preview"] == "List<int>(3)");
        Check("List_ExpandIsLive", Items(GetProps(s, RootHandle(listLine))).Count == 5);
    }
    /// <summary>Statics group.</summary>
    static void Statics_Group()
    {
        ConsoleSession s = new ConsoleSession(2000, "st");
        int root = RootHandle(LogValue(s, new StaticHolder()));
        var group = Item(GetProps(s, root), "[static]");
        Check("Statics_GroupKind", (string)group["kind"] == "statics");
        var statics = GetProps(s, ChildHandle(group));
        Check("Statics_FieldRead", (string)Item(statics, "staticCounter")["preview"] == "42");
        Check("Statics_GetterNotRun", (string)Item(statics, "StaticName")["preview"] == "(...)");
        Check("Statics_GetterInvoke", (string)Items(Invoke(s, ChildHandle(group), "StaticName"))[0]["preview"] == "\"holder\"");
    }
    /// <summary>Dictionary, 2D, jagged.</summary>
    static void Collections_DictionaryJagged2D()
    {
        ConsoleSession s = new ConsoleSession(2000, "c");
        var dict = new Dictionary<string, List<int[]>> { { "alpha", new List<int[]> { new[] { 1, 2 }, new[] { 3 } } }, { "beta", new List<int[]>() } };
        string dictLine = LogValue(s, dict);
        Check("Dict_Preview", (string)Root(dictLine)["preview"] == "Dictionary<string, List<int[]>>(2)", (string)Root(dictLine)["preview"]);
        var dictReply = GetProps(s, RootHandle(dictLine));
        var alpha = Item(dictReply, "\"alpha\"");
        Check("Dict_KeyKind", (string)alpha["kind"] == "key" && (string)alpha["preview"] == "List<int[]>(2)");
        Check("Dict_EmptyListNoChildren", Item(dictReply, "\"beta\"")["child"] == null);
        var first = Item(GetProps(s, ChildHandle(alpha)), "[0]");
        Check("Dict_InnerArrayPreview", (string)first["preview"] == "int[2]");
        Check("Dict_InnerArrayValues", (string)Item(GetProps(s, ChildHandle(first)), "[1]")["preview"] == "2");
        var objectKeyed = new Dictionary<PointClass, int> { { new PointClass { x = 5 }, 9 } };
        var pair = Item(GetProps(s, RootHandle(LogValue(s, objectKeyed))), "[0]");
        var pairItems = GetProps(s, ChildHandle(pair));
        Check("Dict_ObjectKeyPair", (string)Item(pairItems, "value")["preview"] == "9" && Item(pairItems, "key")["child"] != null);
        int[,] grid = new int[3, 4];
        grid[2, 3] = 23;
        string gridLine = LogValue(s, grid);
        Check("Array2D_Preview", (string)Root(gridLine)["preview"] == "int[3,4]", (string)Root(gridLine)["preview"]);
        var row = Item(GetProps(s, RootHandle(gridLine)), "[2]");
        Check("Array2D_RowPreview", (string)row["preview"] == "int[4]", (string)row["preview"]);
        Check("Array2D_Cell", (string)Item(GetProps(s, ChildHandle(row)), "[3]")["preview"] == "23");
        int[][] jagged = { new[] { 1 }, new[] { 2, 3 }, null };
        string jaggedLine = LogValue(s, jagged);
        Check("Jagged_Preview", (string)Root(jaggedLine)["preview"] == "int[3][]", (string)Root(jaggedLine)["preview"]);
        var jaggedItems = GetProps(s, RootHandle(jaggedLine));
        Check("Jagged_NullRow", (string)Item(jaggedItems, "[2]")["preview"] == "null" && Item(jaggedItems, "[2]")["child"] == null);
    }
    /// <summary>Enumerator vs generator.</summary>
    static void Enumerables_NeverConsumeEnumerator_CapGenerator()
    {
        ConsoleSession s = new ConsoleSession(2000, "e");
        IEnumerator coroutine = Coroutine();
        int coroutineHandle = RootHandle(LogValue(s, coroutine));
        var first = GetProps(s, coroutineHandle);
        Check("Enumerator_NoEnumerateItem", Items(first).All(i => (string)i["name"] != ObjectExpander.enumerateMember));
        string stateBefore = (string)Item(first, "state")["preview"];
        string stateAfter = (string)Item(GetProps(s, coroutineHandle), "state")["preview"];
        Check("Enumerator_StateUntouched", stateBefore == stateAfter && stateBefore == "0", stateBefore + " -> " + stateAfter);
        int generator = RootHandle(LogValue(s, Infinite()));
        Check("Generator_HasEnumerateGetter", (string)Item(GetProps(s, generator), ObjectExpander.enumerateMember)["kind"] == "getter");
        Stopwatch sw = Stopwatch.StartNew();
        var result = Items(Invoke(s, generator, ObjectExpander.enumerateMember))[0];
        sw.Stop();
        Check("Generator_Capped", result.ContainsKey("truncated") && (double)((Dictionary<string, object>)result["child"])["count"] == 10000.0, (string)result["preview"]);
        Check("Generator_CapFast (< 1 s)", sw.ElapsedMilliseconds < 1000, sw.ElapsedMilliseconds + " ms");
        var buckets = Items(GetProps(s, ChildHandle(result)));
        Check("Generator_ResultBucketed", buckets.Count == 100 && (string)buckets[0]["name"] == "[0 ... 99]");
        var linked = new LinkedList<int>(Enumerable.Range(0, 10000));
        var linkedResult = Items(Invoke(s, RootHandle(LogValue(s, linked)), ObjectExpander.enumerateMember))[0];
        Check("LinkedList_EnumerateAll", !linkedResult.ContainsKey("truncated") && (double)((Dictionary<string, object>)linkedResult["child"])["count"] == 10000.0);
    }
    /// <summary>Ring eviction and release.</summary>
    static void Handles_RingEvictionAndRelease()
    {
        ConsoleSession s = new ConsoleSession(3, "r");
        List<int> HANDLE = Enumerable.Range(0, 5).Select(i => RootHandle(LogValue(s, new PointClass { x = i }))).ToList();
        Check("Ring_KeepsCap", s.GetEntryCount() == 3, "entries " + s.GetEntryCount());
        Check("Ring_OldestReleased", GetProps(s, HANDLE[0]).ContainsKey("error"));
        Check("Ring_NewestLive", !GetProps(s, HANDLE[4]).ContainsKey("error"));
        Check("Release_ReplyIsNull", s.HandleRequestLine("{\"v\":1,\"op\":\"release\",\"handles\":[" + HANDLE[4] + "]}") == null);
        Check("Release_HandleGone", GetProps(s, HANDLE[4]).ContainsKey("error"));
        s.HandleRequestLine("{\"v\":1,\"op\":\"release\",\"entries\":[1,2,3,4,5]}");
        Check("Release_EntriesGone", s.GetHandleCount() == 0 && s.GetEntryCount() == 0, s.GetHandleCount() + "/" + s.GetEntryCount());
        string text = LogValue(s, "just text");
        Check("Leaf_NoHandleNoEntry", Root(text)["handle"] == null && s.GetEntryCount() == 0);
        s.SetNewSession("r2");
        Check("NewSession_Id", s.GetSessionId() == "r2");
    }
    /// <summary>Destroyed Unity object seam.</summary>
    static void Destroyed_Probe()
    {
        ConsoleSession s = new ConsoleSession(2000, "d");
        FakeComponent dead = new FakeComponent { isAlive = false, label = "x" };
        FakeHolder holder = new FakeHolder { target = dead };
        ValueFormatter.SetDestroyedProbe(o => o is FakeComponent c && !c.isAlive);
        try
        {
            var root = Root(LogValue(s, dead));
            Check("Destroyed_RootPreview", (string)root["preview"] == "null (destroyed)" && !(bool)root["hasChildren"] && (bool)root["unity"]);
            var field = Item(GetProps(s, RootHandle(LogValue(s, holder))), "target");
            Check("Destroyed_FieldPreview", (string)field["preview"] == "null (destroyed)" && field["child"] == null);
            var alive = Root(LogValue(s, new FakeComponent { isAlive = true, label = "y" }));
            Check("Alive_UnityFlag", (bool)alive["unity"] && (bool)alive["hasChildren"]);
        }
        finally
        {
            ValueFormatter.SetDestroyedProbe(null);
        }
    }
    /// <summary>Reply line cap.</summary>
    static void Reply_LineCap()
    {
        ConsoleSession s = new ConsoleSession(2000, "l");
        HugeText huge = new HugeText { a = new string('a', 3000000), b = new string('b', 3000000) };
        string logLine = LogValue(s, huge);
        Check("Cap_LogLineSmall", logLine.Length < 10000, logLine.Length + " chars");
        string reply = s.HandleRequestLine("{\"v\":1,\"op\":\"getProps\",\"reqId\":1,\"handle\":" + RootHandle(logLine) + "}");
        Check("Cap_ReplyUnder1MB", reply.Length <= 1024 * 1024, reply.Length + " chars");
        Check("Cap_ReplyMarksTruncation", reply.Contains("(+") && reply.Contains(" chars)"));
    }
    /// <summary>Preview formats.</summary>
    static void Previews_Formats()
    {
        Check("Preview_Null", ValueFormatter.GetPreview(null, 100) == "null");
        Check("Preview_String", ValueFormatter.GetPreview("a\"b\n", 100) == "\"a\\\"b\\n\"");
        Check("Preview_Float", ValueFormatter.GetPreview(1.5f, 100) == "1.5");
        Check("Preview_Enum", ValueFormatter.GetPreview(Weekday.wednesday, 100) == "Weekday.wednesday");
        Check("Preview_Flags", ValueFormatter.GetPreview(Perms.read | Perms.write, 100) == "Perms.read | Perms.write", ValueFormatter.GetPreview(Perms.read | Perms.write, 100));
        Check("Preview_FlagsUndefined", ValueFormatter.GetPreview((Weekday)7, 100) == "Weekday(7)");
        Check("Preview_Tuple", ValueFormatter.GetPreview((new PointClass(), 3, new List<int>()), 100) == "(PointClass, 3, List<int>(0))", ValueFormatter.GetPreview((new PointClass(), 3, new List<int>()), 100));
        Check("Preview_Shallow", ValueFormatter.GetPreview(new PointClass { x = 4 }, 100) == "PointClass {x: 4}", ValueFormatter.GetPreview(new PointClass { x = 4 }, 100));
        Check("Preview_NestedStructToString", ValueFormatter.GetPreview(new StructHolder { p = new PointStruct { x = 1, y = 6 }, c = new Thrower() }, 100) == "StructHolder {p: (1, 6), c: Thrower}", ValueFormatter.GetPreview(new StructHolder { p = new PointStruct { x = 1, y = 6 }, c = new Thrower() }, 100));
        Check("TypeName_Nested", ValueFormatter.GetTypeName(typeof(Dictionary<string, List<int[]>>)) == "Dictionary<string, List<int[]>>");
        Check("TypeName_Tuple", ValueFormatter.GetTypeName(typeof((int, string))) == "(int, string)");
        Check("TypeName_Nullable", ValueFormatter.GetTypeName(typeof(int?)) == "int?");
        ConsoleSession s = new ConsoleSession(2000, "p");
        var items = GetProps(s, RootHandle(LogValue(s, new AutoProp { Speed = 3 })));
        Check("AutoProp_ShownAsField", (string)Item(items, "Speed")["kind"] == "field" && (string)Item(items, "Speed")["preview"] == "3");
        Check("AutoProp_NoDuplicateGetter", Items(items).Count(i => (string)i["name"] == "Speed") == 1);
        var nulls = GetProps(s, RootHandle(LogValue(s, new NullHolder())));
        Check("NullFields", Items(nulls).All(i => (string)i["preview"] == "null" && i["child"] == null));
    }
    /// <summary>Stack text.</summary>
    static void Stack_Format()
    {
        string text = StackFormatter.GetText(new StackTrace(0, true), "SPACE_UPM.CustomConsole", "", 5);
        string[] LINE = text.Split(new[] { '\n' }, StringSplitOptions.RemoveEmptyEntries);
        Check("Stack_FirstFrameIsCaller", LINE.Length > 0 && LINE[0].StartsWith("Program:Stack_Format ()"), LINE.Length > 0 ? LINE[0] : "(none)");
        Check("Stack_MaxFrames", LINE.Length <= 5);
        Check("Stack_SkipsPackageFrames", LINE.All(l => !l.StartsWith("SPACE_UPM.CustomConsole")));
    }
    /// <summary>Copy text bounded.</summary>
    static void Copy_BoundedAndCycleSafe()
    {
        ConsoleSession s = new ConsoleSession(2000, "cp");
        GraphNode a = new GraphNode { id = 1 };
        GraphNode b = new GraphNode { id = 2, next = a };
        a.next = b;
        int handle = RootHandle(LogValue(s, a));
        var reply = Ask(s, "{\"v\":1,\"op\":\"copy\",\"reqId\":9,\"handle\":" + handle + ",\"depth\":4}");
        string text = (string)reply["text"];
        Check("Copy_MarksCircular", text.Contains("[Circular GraphNode]"), text.Replace("\n", " "));
        Check("Copy_IsJson", JsonReader.Parse(text) is Dictionary<string, object>);
        var big = Ask(s, "{\"v\":1,\"op\":\"copy\",\"reqId\":9,\"handle\":" + RootHandle(LogValue(s, Enumerable.Range(0, 100000).ToList())) + "}");
        Check("Copy_ListCapped", ((string)big["text"]).Contains("... +99900 more") && ((string)big["text"]).Length < 5000);
    }
    /// <summary>Junk requests ignored.</summary>
    static void Requests_IgnoreJunk()
    {
        ConsoleSession s = new ConsoleSession(2000, "j");
        Check("Junk_BadJson", s.HandleRequestLine("{not json") == null);
        Check("Junk_UnknownOp", s.HandleRequestLine("{\"v\":1,\"op\":\"format_c\"}") == null);
        Check("Junk_WrongVersion", s.HandleRequestLine("{\"v\":2,\"op\":\"stats\",\"reqId\":1}") == null);
        Check("Junk_StringHandle", s.HandleRequestLine("{\"v\":1,\"op\":\"getProps\",\"reqId\":1,\"handle\":\"1\"}") == null);
        var stats = Ask(s, "{\"v\":1,\"op\":\"stats\",\"reqId\":5}");
        Check("Stats_Reply", (string)stats["op"] == "stats" && (double)stats["reqId"] == 5.0 && stats.ContainsKey("managedBytes"));
        var ping = Ask(s, "{\"v\":1,\"op\":\"ping\",\"reqId\":6,\"handle\":1}");
        Check("Ping_ReleasedHandleNotOk", (string)ping["op"] == "ack" && !(bool)ping["ok"]);
    }
    /// <summary>Prompt calls.</summary>
    static void Commands_ParseRegistryCall()
    {
        Check("Parse_Call", CommandParser.TryParse(" Hx.CCONIns.Add(2, 3.5); ", out var name, out var ARG, out _) && name == "Hx.CCONIns.Add" && ARG.Count == 2 && (double)ARG[1] == 3.5);
        Check("Parse_StringEscapes", CommandParser.TryParse("Hx.CCONIns.Echo(\"a \\\"b\\\"\\n\", true, null, wednesday)", out _, out var A2, out _) && (string)A2[0] == "a \"b\"\n" && (bool)A2[1] && A2[2] == null && A2[3] is CommandParser.EnumWord);
        Check("Parse_NoParens", CommandParser.TryParse("Hx.CCONIns.Hello", out var n3, out var A3, out _) && n3 == "Hx.CCONIns.Hello" && A3.Count == 0);
        Check("Parse_RejectsTrailingCode", !CommandParser.TryParse("Hx.CCONIns.Hello(); System.IO.File.Delete(\"x\")", out _, out _, out var err) && err.Contains("unexpected"), err);
        ConsoleSession s = new ConsoleSession(2000, "cmd");
        Func<string, string[]> call = text => s.HandleRequestLine("{\"v\":1,\"op\":\"call\",\"reqId\":7,\"text\":\"" + text.Replace("\"", "\\\"") + "\"}").Split('\n');
        Hx.CCONIns = new Hx();
        string[] ok = call("Hx.CCONIns.Add(2, 3)");
        Check("Call_ResultRowThenStatus", ok.Length == 2 && ok[0].Contains("\"op\":\"log\"") && ok[0].Contains("\"label\":\"> Hx.CCONIns.Add(2, 3)\"") && ok[0].Contains("\"preview\":\"5\"") && ok[1].Contains("\"ok\":true") && ok[1].Contains("ran Hx.CCONIns.Add"), string.Join(" | ", ok));
        string[] obj = call("Hx.CCONIns.MakePoint(4)");
        Check("Call_ObjectResultIsExpandable", obj[0].Contains("\"hasChildren\":true") && RootHandle(obj[0]) > 0, obj[0]);
        Check("Call_EnumWordArgument", call("Hx.CCONIns.Day(wednesday)")[0].Contains("Weekday.wednesday"));
        Check("Call_VoidSaysVoid", call("Hx.CCONIns.Hello()")[0].Contains("(void)") && Hx.CCONIns.helloCount == 1);
        Check("Call_PrivateMethodCallable", call("Hx.CCONIns.Secretish()")[0].Contains("\"text\":\"private ok\""));
        string[] bad = call("Hx.CCONIns.Nope()");
        Check("Call_UnknownIsErrorRowWithoutStack", bad.Length == 2 && bad[0].Contains("\"level\":\"error\"") && bad[0].Contains("\"stack\":\"\"") && bad[0].Contains("declares no method Nope") && bad[1].Contains("\"ok\":false"), bad[0]);
        string[] count = call("Hx.CCONIns.Add(1)");
        Check("Call_WrongArgCount", count[0].Contains("\"level\":\"error\"") && count[1].Contains("takes 2 argument"), string.Join(" | ", count));
        string[] boom = call("Hx.CCONIns.Throw()");
        Check("Call_ThrowBecomesErrorRow", boom[0].Contains("\"level\":\"error\"") && boom[0].Contains("InvalidOperationException: cmd boom") && boom[0].Contains("Hx.Throw") && boom[1].Contains("\"ok\":false"), boom[0]);
        // -> the one rule: ClassName.CCONIns.MethodName(args); everything else is refused
        Check("Rule_BareNameRefused", call("Add(2, 3)")[1].Contains("use ClassName.CCONIns.MethodName(args)"));
        Check("Rule_StaticFormRefused", call("Hx.Add(2, 3)")[1].Contains("use ClassName.CCONIns.MethodName(args)"));
        Check("Rule_OtherStaticNameRefused", call("Hx.Ins.Add(2, 3)")[1].Contains("use ClassName.CCONIns.MethodName(args)"));
        Check("Rule_StaticMethodNotCallable", call("Hx.CCONIns.StaticThing()")[1].Contains("declares no method StaticThing"));
        Check("Rule_ClassWithoutCCONInsRefused", call("HxPlain.CCONIns.Secret()")[1].Contains("no class HxPlain with a static CCONIns"));
        Check("Rule_InheritedSystemMethodsRefused", call("Hx.CCONIns.ToString()")[1].Contains("declares no method ToString") && call("Hx.CCONIns.GetHashCode()")[1].Contains("declares no method GetHashCode"));
        Check("Rule_UnknownClassRefused", call("File.CCONIns.Delete(\"x\")")[1].Contains("no class File"));
        Check("Rule_CCONInsFromGenericBase", call("HxManager.CCONIns.Count()")[0].Contains("\"preview\":\"7\""));
        Hx.CCONIns = null;
        Check("Rule_NullCCONInsExplained", call("Hx.CCONIns.Hello()")[1].Contains("Hx.CCONIns is null"));
        Hx.CCONIns = new Hx();
        s.SetPlayModeProbe(() => false);
        Check("Rule_PlayModeOnly", call("Hx.CCONIns.Add(2, 3)")[1].Contains("Play mode only"));
        s.SetPlayModeProbe(() => true);
        string list = s.HandleRequestLine("{\"v\":1,\"op\":\"commands\",\"reqId\":8}");
        Check("Commands_ListSignatures", list.Contains("\"signature\":\"Hx.CCONIns.Add(int a, int b) -> int\"") && list.Contains("\"name\":\"HxManager.CCONIns.Count\"") && !list.Contains("StaticThing") && !list.Contains("HxPlain") && !list.Contains("ToString"), list.Length.ToString());
        Check("OffMain_CallDeferred", s.TryHandleOffMainThread("{\"v\":1,\"op\":\"call\",\"reqId\":9,\"text\":\"Hx.CCONIns.Hello()\"}") == null && Hx.CCONIns.helloCount == 0);
    }
    /// <summary>Flood guard.</summary>
    static void Flood_BudgetPerSecond()
    {
        FloodGuard guard = new FloodGuard(3);
        int passed = 0;
        // -> a runaway loop: 10 calls inside one second, only 3 pass
        for (int i = 0; i < 10; i += 1)
            if (guard.TryPass(1000 + i, out _)) passed += 1;
        int idleEarly = guard.TakeSkipped(1500);
        bool isNextPassed = guard.TryPass(2100, out var skippedBefore);
        guard.TryPass(2101, out _);
        guard.TryPass(2102, out _);
        guard.TryPass(2103, out _);
        int idleLate = guard.TakeSkipped(3200);
        bool isWrapSafe = new FloodGuard(1).TryPass(int.MaxValue, out _);
        Check("Flood_BudgetPerSecond", passed == 3 && idleEarly == 0 && isNextPassed && skippedBefore == 7 && idleLate == 1 && guard.TakeSkipped(9999) == 0 && isWrapSafe, passed + " " + idleEarly + " " + skippedBefore + " " + idleLate);
    }
    /// <summary>Stop request.</summary>
    static void Stop_RequestSeenThenExpires()
    {
        ConsoleSession s = new ConsoleSession(2000, "st");
        bool isIdle = !s.IsStopPending() && !s.IsStopRequested("Idle (A.cs:1)", out _);
        // -> arrives on the socket thread while the main thread is busy in the loop
        string reply = s.TryHandleOffMainThread("{\"v\":1,\"op\":\"stop\"}");
        // -> nested loops + a recursion: inner sees it first, outer next, the recursive method 3 times
        bool isInner = s.IsStopRequested("Inner (Grid.cs:20)", out var isInnerFirst);
        s.IsStopRequested("Outer (Grid.cs:12)", out var isOuterFirst);
        s.IsStopRequested("Walk (Tree.cs:40)", out var isWalkFirst);
        s.IsStopRequested("Walk (Tree.cs:40)", out var isWalkSecond);
        s.IsStopRequested("Walk (Tree.cs:40)", out _);
        string summary = s.ExpireStopRequest(Environment.TickCount);
        bool isClearedAfterSeen = !s.IsStopPending();
        s.HandleRequestLine("{\"v\":1,\"op\":\"stop\"}");
        string keptUnseen = s.ExpireStopRequest(Environment.TickCount);
        bool isKeptUnseen = s.IsStopPending();
        string expiredUnseen = s.ExpireStopRequest(unchecked(Environment.TickCount + 5000));
        Check("Stop_RequestSeenThenExpires", isIdle && reply == "" && isInner && isInnerFirst && isOuterFirst && isWalkFirst && !isWalkSecond && isClearedAfterSeen && keptUnseen == null && isKeptUnseen && !s.IsStopPending(), summary);
        Check("Stop_SummaryNamesEverySite", summary == "Stop loops ended -- CCON.ShouldStop() was seen at Inner (Grid.cs:20) x1, Outer (Grid.cs:12) x1, Walk (Tree.cs:40) x3" && expiredUnseen == "Stop loops: nothing checked CCON.ShouldStop() within 2 s -- no loop was stopped", expiredUnseen);
    }
    /// <summary>string.Tag().</summary>
    static void Rich_Tag()
    {
        string[] GOT =
        {
            "hp".Tag("lime"),
            "hp".Tag("#0A0B0C"),
            "hp".Tag("#a0b12c", RichTag.bold),
            "hp".Tag(RichTag.bold, RichTag.italic, RichTag.underline, RichTag.strikethrough),
            "hp".Tag(RichTag.cyan),
            "hp".Tag("Lime"),
            "hp".Tag("nope", RichTag.bold),
            "hp".Tag("#12"),
            ((string)null).Tag(RichTag.red),
        };
        string[] WANT =
        {
            "<color=lime>hp</color>",
            "<color=#0A0B0C>hp</color>",
            "<color=#a0b12c><b>hp</b></color>",
            "<s><u><i><b>hp</b></i></u></s>",
            "<color=cyan>hp</color>",
            "<color=lime>hp</color>",
            "<b>hp</b>",
            "hp",
            "<color=red></color>",
        };
        int bad = Enumerable.Range(0, WANT.Length).FirstOrDefault(i => GOT[i] != WANT[i]) ;
        bool isAll = Enumerable.Range(0, WANT.Length).All(i => GOT[i] == WANT[i]);
        Check("Rich_Tag", isAll, isAll ? string.Join(" | ", GOT.Take(4)) : "#" + bad + " got " + GOT[bad] + " want " + WANT[bad]);
    }
    /// <summary>Over() counter.</summary>
    static void Over_SiteBudget()
    {
        // -> the run key is the FRAME: a loop that freezes Unity stays in one frame however slow it is
        int t = 1000;
        // -> 1000 passes are fine, the 1001st trips once, later passes stay tripped without a second report
        bool isOverEarly = false;
        for (int i = 0; i < 1000; i += 1) isOverEarly |= SiteBudget.IsOver("Loop.cs", 10, 1e3, t, out _, out _);
        bool isOver = SiteBudget.IsOver("Loop.cs", 10, 1e3, t, out var count, out var isFirstTrip);
        SiteBudget.IsOver("Loop.cs", 10, 1e3, t, out _, out var isSecondTrip);
        // -> another line has its own count; a new frame starts a fresh run
        bool isOtherFree = !SiteBudget.IsOver("Loop.cs", 11, 1e3, t, out var otherCount, out _);
        bool isFreshRun = !SiteBudget.IsOver("Loop.cs", 10, 1e3, t + 1, out var freshCount, out _);
        // -> nested: the inner line counts every pass of this run (5 outer x 300 inner = 1500 > 1000)
        int innerTrips = 0;
        for (int outer = 0; outer < 5; outer += 1)
            for (int inner = 0; inner < 300; inner += 1)
                if (SiteBudget.IsOver("Grid.cs", 20, 1e3, t, out _, out var first) && first) innerTrips += 1;
        Check("Over_SiteBudget", !isOverEarly && isOver && count == 1001 && isFirstTrip && !isSecondTrip && isOtherFree && otherCount == 1 && isFreshRun && freshCount == 1 && innerTrips == 1, count + " " + otherCount + " " + freshCount + " " + innerTrips);
        // -> recursion: a self-call at the top counts calls; Python-like limit
        int depth = OverRecurse(0);
        Check("Over_StopsRecursion", depth == 1000, depth.ToString());
        Stopwatch watch = Stopwatch.StartNew();
        for (int i = 0; i < 1000000; i += 1) SiteBudget.IsOver("Hot.cs", 1, 1e9, 1, out _, out _);
        double nsPerCall = watch.Elapsed.TotalMilliseconds * 1e6 / 1000000;
        Check("Over_CostPerCall", nsPerCall < 500, nsPerCall.ToString("0") + " ns per call (CoreCLR)");
    }
    /// <summary>Over() ids.</summary>
    static void Over_IdSharesBudget()
    {
        int t = 5000;
        // -> two loops in different files, same id: 600 + 600 passes against one 1000 budget
        int trips = 0;
        for (int i = 0; i < 600; i += 1) if (SiteBudget.IsOver("A.cs", 3, 1e3, t, out _, out _, "solver")) trips += 1;
        for (int i = 0; i < 600; i += 1) if (SiteBudget.IsOver("B.cs", 9, 1e3, t, out _, out _, "solver")) trips += 1;
        // -> an id built at run time is the same id as the literal
        string runtimeId = new string("solver".ToCharArray());
        SiteBudget.IsOver("C.cs", 1, 1e3, t, out var sharedCount, out _, runtimeId);
        // -> the plain line counter of A.cs:3 is untouched; two ids on one line stay apart
        bool isLineFree = !SiteBudget.IsOver("A.cs", 3, 1e3, t, out var lineCount, out _);
        SiteBudget.IsOver("D.cs", 7, 1e3, t, out var countX, out _, "x");
        SiteBudget.IsOver("D.cs", 7, 1e3, t, out var countY, out _, "y");
        // -> ids are objects compared by value: two boxed 7s share; 7, "7" and 7L are three ids; enums work
        int intTrips = 0;
        for (int i = 0; i < 700; i += 1) if (SiteBudget.IsOver("E.cs", 1, 1e3, t, out _, out _, 7)) intTrips += 1;
        for (int i = 0; i < 700; i += 1) if (SiteBudget.IsOver("F.cs", 2, 1e3, t, out _, out _, 7)) intTrips += 1;
        SiteBudget.IsOver("G.cs", 3, 1e3, t, out var textSevenCount, out _, "7");
        SiteBudget.IsOver("G.cs", 3, 1e3, t, out var longSevenCount, out _, 7L);
        SiteBudget.IsOver("H.cs", 4, 1e3, t, out _, out _, DayOfWeek.Monday);
        SiteBudget.IsOver("I.cs", 5, 1e3, t, out var enumCount, out _, DayOfWeek.Monday);
        Check("Over_IdIsAnyValue", intTrips == 400 && textSevenCount == 1 && longSevenCount == 1 && enumCount == 2 && SiteBudget.GetIdText(7) == ", 7" && SiteBudget.GetIdText("bfs") == ", \"bfs\"" && SiteBudget.GetIdText(null) == "", intTrips + " " + textSevenCount + " " + longSevenCount + " " + enumCount + " " + SiteBudget.GetIdText("bfs"));
        Check("Over_IdSharesBudget", trips == 200 && sharedCount == 1201 && isLineFree && lineCount == 1 && countX == 1 && countY == 1, trips + " " + sharedCount + " " + lineCount + " " + countX + " " + countY);
    }
    /// <summary>OverTime() budget.</summary>
    static void OverTime_Budget()
    {
        long f = Stopwatch.Frequency;
        // -> one frame (a loop freezing Unity): 4.9 s is fine, 5.1 s trips once, later calls stay tripped
        bool isEarly = SiteBudget.IsOverTime("T.cs", 1, 5, 7, 0, f, out _, out _);
        bool isMid = SiteBudget.IsOverTime("T.cs", 1, 5, 7, f * 49 / 10, f, out _, out _);
        bool isLate = SiteBudget.IsOverTime("T.cs", 1, 5, 7, f * 51 / 10, f, out var lateMs, out var isFirst);
        SiteBudget.IsOverTime("T.cs", 1, 5, 7, f * 6, f, out _, out var isSecond);
        // -> a new frame is a new run: the clock starts again
        bool isFresh = !SiteBudget.IsOverTime("T.cs", 1, 5, 8, f * 100, f, out var freshMs, out _);
        // -> an id shares one clock across lines: started by the first call of the run
        SiteBudget.IsOverTime("U.cs", 1, 1, 9, 0, f, out _, out _, "solve");
        bool isShared = SiteBudget.IsOverTime("V.cs", 2, 1, 9, f * 2, f, out _, out _, "solve");
        // -> pass and time budgets are separate tables: the same line can use both
        bool isPassFree = !SiteBudget.IsOver("T.cs", 1, 1e3, 7, out var passCount, out _);
        Check("OverTime_Budget", !isEarly && !isMid && isLate && lateMs == 5100 && isFirst && !isSecond && isFresh && freshMs == 0 && isShared && isPassFree && passCount == 1, lateMs + " " + freshMs + " " + passCount);
    }
    /// <summary>Recursion probe for Over.</summary>
    static int OverRecurse(int depth) => SiteBudget.IsOver("Rec.cs", 5, 1e3, 1000, out _, out _) ? depth : OverRecurse(depth + 1);
    /// <summary>Recursion probe.</summary>
    static int Recurse(int left) => left == 0 ? StackFormatter.GetRecursionDepth(new StackTrace(0, false), "SPACE_UPM.CustomConsole") : Recurse(left - 1) + 0;
    /// <summary>Recursion depth.</summary>
    static void Stop_RecursionDepth()
    {
        // -> what the CCON.Stop row reports: 5 nested calls of one method = depth 5, a plain caller = 1
        int deep = Recurse(4);
        int flat = StackFormatter.GetRecursionDepth(new StackTrace(0, false), "SPACE_UPM.CustomConsole");
        Check("Stop_RecursionDepth", deep == 5 && flat == 1, deep + " / " + flat);
    }
    /// <summary>Mirror gate.</summary>
    static void Mirror_RequestFlipsGate()
    {
        ConsoleSession s = new ConsoleSession(2000, "mx");
        bool isDefaultOn = s.IsMirrorOn();
        // -> answered on the socket thread (works while Play is paused), no reply line
        string reply = s.TryHandleOffMainThread("{\"v\":1,\"op\":\"mirror\",\"enabled\":false}");
        bool isOffAfter = !s.IsMirrorOn();
        s.HandleRequestLine("{\"v\":1,\"op\":\"mirror\"}");
        bool isKeptWithoutValue = !s.IsMirrorOn();
        s.HandleRequestLine("{\"v\":1,\"op\":\"mirror\",\"enabled\":true}");
        Check("Mirror_RequestFlipsGate", isDefaultOn && reply == "" && isOffAfter && isKeptWithoutValue && s.IsMirrorOn());
    }
    /// <summary>Anonymous previews.</summary>
    static void Preview_AnonymousShowsCounts()
    {
        // -> the compiler's own ToString would print System.Collections.Generic.List`1[System.Int32] without counts
        var RED = new List<int> { 1, 2, 3 };
        var BLUE = new List<int>();
        object anon = new { RED, BLUE, minRed = (1, "a") };
        string preview = ValueFormatter.GetPreview(anon, 400);
        Check("Preview_AnonymousShowsCounts", preview == "{RED: List<int>(3), BLUE: List<int>(0), minRed: (int, string)}" && ValueFormatter.GetTypeName(anon.GetType()) == "anonymous", preview + " | " + ValueFormatter.GetTypeName(anon.GetType()));
    }
    /// <summary>LogSnapshot copies.</summary>
    static void Snapshot_CopiesThisInstant()
    {
        // -> the day-06 RED / BLUE case: the same list mutated between two logs
        var RED = new List<(GraphNode node, int dist, List<int> ANSC)> { (new GraphNode { id = 1 }, 0, new List<int>()) };
        object full = SnapshotCloner.GetSnapshot(new { RED }, int.MaxValue, 100000, out var fullNote);
        object depth3 = SnapshotCloner.GetSnapshot(new { RED }, 3, 100000, out var note3);
        object depth4 = SnapshotCloner.GetSnapshot(new { RED }, 4, 100000, out _);
        RED.Add((new GraphNode { id = 2 }, 1, new List<int> { 7 }));
        RED[0].ANSC.Add(9);
        Func<object, IList> redOf = snap => (IList)snap.GetType().GetProperty("RED").GetValue(snap);
        var first = ((GraphNode node, int dist, List<int> ANSC))redOf(full)[0];
        Check("Snapshot_ListKeepsLogTimeState", redOf(full).Count == 1 && first.ANSC.Count == 0 && RED.Count == 2, redOf(full).Count + " vs live " + RED.Count + ", " + fullNote);
        var d3 = ((GraphNode node, int dist, List<int> ANSC))redOf(depth3)[0];
        var d4 = ((GraphNode node, int dist, List<int> ANSC))redOf(depth4)[0];
        Check("Snapshot_DepthCountsVisibleLevels", redOf(depth3).Count == 1 && ReferenceEquals(d3.ANSC, RED[0].ANSC) && !ReferenceEquals(d4.ANSC, RED[0].ANSC) && d4.ANSC.Count == 0 && note3.Contains("depth 3"), note3);
        GraphNode ring = new GraphNode { id = 1 };
        ring.next = new GraphNode { id = 2, next = ring };
        GraphNode ringCopy = (GraphNode)SnapshotCloner.GetSnapshot(ring, int.MaxValue, 100000, out _);
        Check("Snapshot_CyclesKept", !ReferenceEquals(ringCopy, ring) && ReferenceEquals(ringCopy.next.next, ringCopy) && ringCopy.next.id == 2);
        FakeComponent unity = new FakeComponent { isAlive = true };
        FakeHolder holderCopy = (FakeHolder)SnapshotCloner.GetSnapshot(new FakeHolder { target = unity }, int.MaxValue, 100000, out _);
        HxFinal final = new HxFinal();
        Check("Snapshot_UnityAndFinalizableStayReferences", ReferenceEquals(holderCopy.target, unity) && ReferenceEquals(SnapshotCloner.GetSnapshot(final, int.MaxValue, 100000, out _), final));
        var DOC = new Dictionary<string, List<int>> { ["a"] = new List<int> { 1 } };
        var docCopy = (Dictionary<string, List<int>>)SnapshotCloner.GetSnapshot(DOC, int.MaxValue, 100000, out _);
        DOC["a"].Add(2);
        DOC["b"] = new List<int>();
        int[,] GRID2 = { { 1, 2 }, { 3, 4 } };
        int[,] gridCopy = (int[,])SnapshotCloner.GetSnapshot(GRID2, int.MaxValue, 100000, out _);
        GRID2[1, 1] = 99;
        Check("Snapshot_DictionaryAndArrays", docCopy.Count == 1 && docCopy["a"].Count == 1 && gridCopy[1, 1] == 4 && gridCopy[0, 1] == 2);
        GraphNode head = new GraphNode { id = 0 };
        GraphNode tail = head;
        for (int i = 1; i < 50; i += 1) tail = tail.next = new GraphNode { id = i };
        SnapshotCloner.GetSnapshot(head, int.MaxValue, 10, out var cutNote);
        Check("Snapshot_BudgetCuts", cutNote.StartsWith("snapshot cut at"), cutNote);
        ConsoleSession s = new ConsoleSession(2000, "sx");
        string line = s.BuildLogLine(LogLevel.log, full, "iter", "", 1, 0, fullNote);
        string liveLine = s.BuildLogLine(LogLevel.log, RED, "live", "", 1, 0);
        Check("Snapshot_LogLineCarriesNote", line.Contains("\"snap\":\"snapshot, ") && RootHandle(line) > 0 && !liveLine.Contains("\"snap\""), line.Contains("\"snap\":\"snapshot, ") + " " + RootHandle(line) + " " + liveLine.Substring(0, Math.Min(300, liveLine.Length)));
    }
    /// <summary>Full-depth copy.</summary>
    static void FullCopy_EveryObjectOnce()
    {
        // -> the day-06 shape: a grid whose NEIGHBOUR lists make every self-avoiding walk reachable
        const int side = 6;
        GraphNode[,] GRID = new GraphNode[side, side];
        for (int y = 0; y < side; y += 1)
            for (int x = 0; x < side; x += 1) GRID[x, y] = new GraphNode { id = y * side + x };
        for (int y = 0; y < side; y += 1)
            for (int x = 0; x < side; x += 1)
                foreach (var d in new[] { (1, 0), (-1, 0), (0, 1), (0, -1) })
                    if (x + d.Item1 >= 0 && x + d.Item1 < side && y + d.Item2 >= 0 && y + d.Item2 < side) GRID[x, y].NEIGHBOUR.Add(GRID[x + d.Item1, y + d.Item2]);
        string text = FullCopyBuilder.GetText(GRID[0, 0], 1L << 30, null, null, out var note, out var objects);
        Check("FullCopy_GridIsLinear", note == "complete" && objects == side * side * 2 && text.Length < 100000, objects + " objects, " + text.Length + " chars");
        string parseError = "";
        bool isValid = false;
        try
        {
            using (var doc = System.Text.Json.JsonDocument.Parse(text, new System.Text.Json.JsonDocumentOptions { MaxDepth = 4096 })) isValid = doc.RootElement.TryGetProperty("$id", out _);
        }
        catch (Exception e)
        {
            parseError = e.Message;
        }
        Check("FullCopy_ValidJson", isValid, parseError);
        Check("FullCopy_RepeatsAreRefs", text.Contains("\"$ref\": ") && !text.Contains("Circular"));
        GraphNode ring = new GraphNode { id = 1 };
        ring.next = new GraphNode { id = 2, next = ring, prev = ring };
        string ringText = FullCopyBuilder.GetText(ring, 1L << 30, null, null, out _, out var ringObjects);
        Check("FullCopy_CycleBackToRootIsRef", ringObjects == 4 && ringText.Contains("\"$ref\": 1"), ringText.Replace("\n", " "));
        GraphNode head = new GraphNode { id = 0 };
        GraphNode tail = head;
        for (int i = 1; i < 10000; i += 1) tail = tail.next = new GraphNode { id = i };
        string chain = null;
        Thread big = new Thread(() => chain = FullCopyBuilder.GetText(head, 1L << 30, null, null, out _, out _), 256 * 1024 * 1024);
        big.Start();
        big.Join();
        Check("FullCopy_10kChainFullDepth", chain != null && chain.Contains("\"id\": 9999") && !chain.Contains("nesting deeper") && chain.Length < 6000000, chain == null ? "null" : chain.Length + " chars");
        FullCopyBuilder.GetText(GRID[0, 0], 2000, null, null, out var capNote, out _);
        Check("FullCopy_CapTruncates", capNote.StartsWith("truncated"), capNote);
        FullCopyBuilder.GetText(GRID[0, 0], 1L << 30, () => true, null, out var cancelNote, out _);
        Check("FullCopy_Cancel", cancelNote == "cancelled", cancelNote);
        ValueFormatter.SetDestroyedProbe(o => throw new InvalidOperationException("native call"));
        try
        {
            string unity = FullCopyBuilder.GetText(new FakeHolder { target = new FakeComponent { isAlive = true } }, 1L << 30, null, null, out var unityNote, out _);
            Check("FullCopy_UnityObjectsNeverTouched", unityNote == "complete" && unity.Contains("\"[UnityEngine.FakeComponent]\"") || unity.Contains("FakeComponent]\""), unity.Replace("\n", " "));
        }
        finally
        {
            ValueFormatter.SetDestroyedProbe(null);
        }
        // -> through the session: a worker thread streams copyChunk lines; joined they equal the builder text
        ConsoleSession s = new ConsoleSession(2000, "fc");
        List<string> SENT = new List<string>();
        s.SetSender(line =>
        {
            lock (SENT) SENT.Add(line);
        });
        List<int> BIG = Enumerable.Range(0, 200000).ToList();
        int handle = RootHandle(LogValue(s, BIG));
        Check("FullCopy_AnsweredOffMainThread", s.TryHandleOffMainThread("{\"v\":1,\"op\":\"copyFull\",\"reqId\":41,\"handle\":" + handle + "}") == "");
        System.Diagnostics.Stopwatch wait = System.Diagnostics.Stopwatch.StartNew();
        while (wait.ElapsedMilliseconds < 20000)
        {
            lock (SENT)
                if (SENT.Any(l => l.Contains("\"op\":\"copyChunk\"") && l.Contains("\"last\":true"))) break;
            Thread.Sleep(20);
        }
        List<Dictionary<string, object>> CHUNK;
        lock (SENT) CHUNK = SENT.Where(l => l.Contains("\"op\":\"copyChunk\"")).Select(l => (Dictionary<string, object>)JsonReader.Parse(l)).ToList();
        string joined = string.Concat(CHUNK.OrderBy(c => (double)c["seq"]).Select(c => (string)c["text"]));
        string expected = FullCopyBuilder.GetText(BIG, 1L << 30, null, null, out _, out _);
        Check("FullCopy_StreamedChunksJoinExactly", CHUNK.Count > 1 && joined == expected && (bool)CHUNK.Last()["last"] && (string)CHUNK.Last()["note"] == "complete", CHUNK.Count + " chunks, " + joined.Length + " vs " + expected.Length);
    }
    /// <summary>Worker-thread answers.</summary>
    static void OffMainThread_PlainAnsweredUnityDeferred()
    {
        ConsoleSession s = new ConsoleSession(2000, "w");
        ValueFormatter.SetDestroyedProbe(o => false);
        try
        {
            int plain = RootHandle(LogValue(s, new PointClass { x = 3 }));
            int unity = RootHandle(LogValue(s, new FakeComponent { isAlive = true, label = "u" }));
            int holder = RootHandle(LogValue(s, new FakeHolder { target = new FakeComponent { isAlive = true } }));
            string get = "{\"v\":1,\"op\":\"getProps\",\"reqId\":1,\"handle\":";
            string reply = s.TryHandleOffMainThread(get + plain + "}");
            Check("OffMain_PlainObjectAnswered", reply != null && reply.Contains("\"name\":\"x\""), reply);
            Check("OffMain_UnityTargetDeferred", s.TryHandleOffMainThread(get + unity + "}") == null);
            Check("OffMain_UnityChildDeferred", s.TryHandleOffMainThread(get + holder + "}") == null);
            Check("OffMain_InvokeDeferred", s.TryHandleOffMainThread("{\"v\":1,\"op\":\"invoke\",\"reqId\":2,\"handle\":" + plain + ",\"member\":\"x\"}") == null);
            Check("OffMain_ReleaseHandledNoReply", s.TryHandleOffMainThread("{\"v\":1,\"op\":\"release\",\"handles\":[999]}") == "");
            Check("OffMain_FlagResetAfterDefer", s.HandleRequestLine(get + holder + "}").Contains("\"name\":\"target\""));
            string fromWorker = null;
            Thread worker = new Thread(() => fromWorker = s.TryHandleOffMainThread(get + plain + "}"));
            worker.Start();
            worker.Join();
            Check("OffMain_RealWorkerThread", fromWorker != null && fromWorker.Contains("\"op\":\"props\""));
        }
        finally
        {
            ValueFormatter.SetDestroyedProbe(null);
        }
    }
    /// <summary>Concurrent loggers.</summary>
    static void Threads_ConcurrentLogging()
    {
        ConsoleSession s = new ConsoleSession(100000, "th");
        HashSet<int> ID = new HashSet<int>();
        object idGate = new object();
        Exception failure = null;
        Thread[] THREAD = Enumerable.Range(0, 8).Select(t => new Thread(() =>
        {
            try
            {
                for (int i = 0; i < 1000; i += 1)
                {
                    var line = (Dictionary<string, object>)JsonReader.Parse(s.BuildLogLine(LogLevel.log, new PointClass { x = i }, "th", "", t, 0));
                    lock (idGate) ID.Add((int)(double)line["entryId"]);
                }
            }
            catch (Exception e)
            {
                failure = e;
            }
        })).ToArray();
        foreach (Thread thread in THREAD) thread.Start();
        for (int i = 0; i < 200; i += 1) s.HandleRequestLine("{\"v\":1,\"op\":\"getProps\",\"reqId\":1,\"handle\":" + (i + 1) + "}");
        foreach (Thread thread in THREAD) thread.Join();
        Check("Threads_NoException", failure == null, failure != null ? failure.Message : "");
        Check("Threads_UniqueEntryIds", ID.Count == 8000, "ids " + ID.Count);
        Check("Threads_AllRegistered", s.GetHandleCount() == 8000, "handles " + s.GetHandleCount());
    }
    /// <summary>Core stays engine-free.</summary>
    static void Purity_NoUnityUsing()
    {
        string coreDir = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "unity-package", "Runtime", "CoreLogic"));
        string[] FILE = Directory.GetFiles(coreDir, "*.cs", SearchOption.AllDirectories);
        // -> the harness defines a stand-in UnityEngine.Object, so the compile gate alone cannot catch a leak:
        //    the only allowed mention is the type-name string constant in ValueFormatter
        var LEAK = FILE.SelectMany(f => File.ReadAllLines(f).Select(l => Path.GetFileName(f) + ": " + l.Trim()))
            .Where(l => !l.Contains(": //") && (l.Contains("UnityEngine") || l.Contains("UnityEditor")) && !l.EndsWith("unityObjectName = \"UnityEngine.Object\";")).ToList();
        Check("Purity_CoreFilesFound", FILE.Length > 0, FILE.Length + " files");
        Check("Purity_NoUnityReference", LEAK.Count == 0, string.Join(" | ", LEAK));
    }
    /// <summary>Deterministic protocol transcript.</summary>
    static string BuildTranscript()
    {
        ConsoleSession s = new ConsoleSession(2000, "transcript-session");
        List<string> LINE = new List<string> { s.BuildHelloLine("U:/demo", "6000.6.3f1", "WindowsEditor", true) };
        GraphNode a = new GraphNode { id = 1 };
        a.next = a;
        a.NEIGHBOUR.Add(a);
        string log = s.BuildLogLine(LogLevel.warn, a, "self-loop", "Demo:Run () (at Assets/Demo.cs:3)\n", 1, 0);
        LINE.Add(log);
        int root = RootHandle(log);
        LINE.Add(s.HandleRequestLine("{\"v\":1,\"op\":\"getProps\",\"reqId\":1,\"handle\":" + root + "}"));
        LINE.Add(s.HandleRequestLine("{\"v\":1,\"op\":\"invoke\",\"reqId\":2,\"handle\":" + root + ",\"member\":\"Describe\"}"));
        LINE.Add(s.BuildLogLine(LogLevel.log, new Dictionary<string, int> { { "k", 1 } }, "dict", "", 1, 0));
        LINE.Add(s.HandleRequestLine("{\"v\":1,\"op\":\"getProps\",\"reqId\":3,\"handle\":" + RootHandle(LINE[LINE.Count - 1]) + "}"));
        return string.Join("\n", LINE) + "\n";
    }
    /// <summary>Wipe, rerun, record, report.</summary>
    static int RunTest()
    {
        string logDir = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "log"));
        Dictionary<string, string> previous = ReadMaps(Path.Combine(logDir, "expected"));
        WipeMaps(logDir);
        string expectedDir = Directory.CreateDirectory(Path.Combine(logDir, "expected")).FullName;
        string actualDir = Directory.CreateDirectory(Path.Combine(logDir, "actual")).FullName;

        Guard(Json_EscapesControlCharsAndQuotes);
        Guard(Json_ReaderRejectsMalformed);
        Guard(Expand_CyclicGraph_OneLevelPerCall);
        Guard(List_Million_Chunks);
        Guard(Getter_RunsOnlyOnInvoke_ThrowYieldsError);
        Guard(Struct_Snapshot_ClassLive);
        Guard(Statics_Group);
        Guard(Collections_DictionaryJagged2D);
        Guard(Enumerables_NeverConsumeEnumerator_CapGenerator);
        Guard(Handles_RingEvictionAndRelease);
        Guard(Destroyed_Probe);
        Guard(Reply_LineCap);
        Guard(Previews_Formats);
        Guard(Stack_Format);
        Guard(Copy_BoundedAndCycleSafe);
        Guard(Requests_IgnoreJunk);
        Guard(Commands_ParseRegistryCall);
        Guard(Flood_BudgetPerSecond);
        Guard(Stop_RequestSeenThenExpires);
        Guard(Rich_Tag);
        Guard(Over_SiteBudget);
        Guard(Over_IdSharesBudget);
        Guard(OverTime_Budget);
        Guard(Stop_RecursionDepth);
        Guard(Mirror_RequestFlipsGate);
        Guard(Preview_AnonymousShowsCounts);
        Guard(Snapshot_CopiesThisInstant);
        Guard(FullCopy_EveryObjectOnce);
        Guard(OffMainThread_PlainAnsweredUnityDeferred);
        Guard(Threads_ConcurrentLogging);
        Guard(Purity_NoUnityUsing);
        Console.WriteLine("=== CustomConsole CoreLogic: " + passCount + " passed, " + failCount + " failed ===");

        foreach (string name in TRANSCRIPT)
        {
            string map = BuildTranscript();
            File.WriteAllText(Path.Combine(actualDir, name + ".txt"), map);
            File.WriteAllText(Path.Combine(expectedDir, name + ".txt"), map);
            string verdict = !previous.TryGetValue(name, out var was) ? "NEW" : was == map ? "MATCH" : "DIFF";
            Console.WriteLine("  " + name + " " + verdict);
        }
        Console.WriteLine("test: " + TRANSCRIPT.Length + " transcript -> log/expected/ + log/actual/");
        return failCount == 0 ? 0 : 1;
    }
    /// <summary>Recorded maps.</summary>
    static Dictionary<string, string> ReadMaps(string dir) =>
        Directory.Exists(dir) ? Directory.GetFiles(dir, "*.txt").ToDictionary(Path.GetFileNameWithoutExtension, File.ReadAllText) : new Dictionary<string, string>();
    /// <summary>Deletes recorded maps only.</summary>
    static void WipeMaps(string logDir)
    {
        foreach (string sub in new[] { "expected", "actual" })
        {
            string d = Path.Combine(logDir, sub);
            if (!Directory.Exists(d)) continue;
            foreach (string f in Directory.GetFiles(d, "*.txt")) File.Delete(f);
        }
    }
    /// <summary>Endless generator.</summary>
    static IEnumerable<int> Infinite()
    {
        int i = 0;
        while (true) yield return i++;
    }
    /// <summary>Coroutine-shaped iterator.</summary>
    static IEnumerator Coroutine()
    {
        yield return null;
        yield return 1;
    }
    #endregion
    #region Public API
    /// <summary>Entry point: `dotnet run -- test`.</summary>
    public static int Main(string[] args) => (args.Length == 0 || args[0] != "test") ? Usage() : RunTest();
    #endregion
}

/// <summary>Cyclic graph node fixture.</summary>
public sealed class GraphNode
{
    /// <summary>Node id.</summary>
    public int id;
    /// <summary>Next node.</summary>
    public GraphNode next;
    /// <summary>Previous node.</summary>
    public GraphNode prev;
    /// <summary>Adjacent nodes.</summary>
    public List<GraphNode> NEIGHBOUR = new List<GraphNode>();
    /// <summary>Side-effect-free getter.</summary>
    public string Describe => "node " + id;
}

/// <summary>Getter side-effect fixture.</summary>
public sealed class Thrower
{
    /// <summary>Getter call counter.</summary>
    public int calls;
    /// <summary>Always throws.</summary>
    public int Boom
    {
        get
        {
            calls += 1;
            throw new InvalidOperationException("boom");
        }
    }
    /// <summary>Counts calls.</summary>
    public int Counted => ++calls;
}

/// <summary>Struct with ToString override fixture.</summary>
public struct PointStruct
{
    /// <summary>X.</summary>
    public int x;
    /// <summary>Y.</summary>
    public int y;
    /// <summary>eg: (1, 6)</summary>
    public override string ToString() => "(" + x + ", " + y + ")";
}

/// <summary>Prompt call fixture (opted in by its static CCONIns).</summary>
public sealed class Hx
{
    /// <summary>The prompt instance.</summary>
    public static Hx CCONIns;
    /// <summary>Hello calls.</summary>
    public int helloCount;
    /// <summary>Adds two ints.</summary>
    int Add(int a, int b) => a + b;
    /// <summary>Class result.</summary>
    PointClass MakePoint(int x) => new PointClass { x = x };
    /// <summary>Enum argument.</summary>
    Weekday Day(Weekday day) => day;
    /// <summary>Void call.</summary>
    void Hello() => helloCount += 1;
    /// <summary>Private still callable.</summary>
    string Secretish() => "private ok";
    /// <summary>Throwing call.</summary>
    int Throw() => throw new InvalidOperationException("cmd boom");
    /// <summary>Static: never callable.</summary>
    static string StaticThing() => "static";
}

/// <summary>No CCONIns: never callable.</summary>
public sealed class HxPlain
{
    /// <summary>Other name: not the opt-in.</summary>
    public static HxPlain Ins = new HxPlain();
    /// <summary>Never callable.</summary>
    void Secret() { }
}

/// <summary>Singleton-style base declaring CCONIns.</summary>
public class HxSingleton<T> where T : class, new()
{
    /// <summary>The prompt instance.</summary>
    public static T CCONIns = new T();
}

/// <summary>CCONIns inherited from a generic base.</summary>
public sealed class HxManager : HxSingleton<HxManager>
{
    /// <summary>Count demo.</summary>
    int Count() => 7;
}

/// <summary>Finalizable: never copied.</summary>
public sealed class HxFinal
{
    /// <summary>Finalizer marker.</summary>
    ~HxFinal() { }
}

/// <summary>Struct-in-class preview fixture.</summary>
public sealed class StructHolder
{
    /// <summary>Struct with ToString.</summary>
    public PointStruct p;
    /// <summary>Class (type name only).</summary>
    public Thrower c;
}

/// <summary>Class value fixture.</summary>
public sealed class PointClass
{
    /// <summary>X.</summary>
    public int x;
}

/// <summary>Statics fixture.</summary>
public sealed class StaticHolder
{
    /// <summary>Static field.</summary>
    public static int staticCounter = 42;
    /// <summary>Static getter.</summary>
    public static string StaticName => "holder";
    /// <summary>Instance field.</summary>
    public int instanceValue = 7;
}

/// <summary>Auto-property fixture.</summary>
public sealed class AutoProp
{
    /// <summary>Auto-property.</summary>
    public int Speed { get; set; }
}

/// <summary>Null fields fixture.</summary>
public sealed class NullHolder
{
    /// <summary>Null string.</summary>
    public string text;
    /// <summary>Null list.</summary>
    public List<int> LIST;
    /// <summary>Null object.</summary>
    public PointClass point;
}

/// <summary>Oversized strings fixture.</summary>
public sealed class HugeText
{
    /// <summary>3 MB.</summary>
    public string a;
    /// <summary>3 MB.</summary>
    public string b;
}

/// <summary>Holder of a maybe-destroyed object.</summary>
public sealed class FakeHolder
{
    /// <summary>Held component.</summary>
    public FakeComponent target;
}

/// <summary>Stand-in for a Unity component.</summary>
public sealed class FakeComponent : UnityEngine.Object
{
    /// <summary>Native side alive.</summary>
    public bool isAlive;
    /// <summary>Name.</summary>
    public string label;
}

/// <summary>Flags fixture.</summary>
[Flags]
public enum Perms
{
    /// <summary>None.</summary>
    none = 0,
    /// <summary>Read.</summary>
    read = 1,
    /// <summary>Write.</summary>
    write = 2,
}

/// <summary>Plain enum fixture.</summary>
public enum Weekday
{
    /// <summary>Monday.</summary>
    monday,
    /// <summary>Tuesday.</summary>
    tuesday,
    /// <summary>Wednesday.</summary>
    wednesday,
}

namespace UnityEngine
{
    /// <summary>Harness-only stand-in so the Unity-object path is testable (CoreLogic never sees it).</summary>
    public class Object
    {
    }
}
