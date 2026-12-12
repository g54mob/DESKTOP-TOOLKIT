#if UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Sockets;
using System.Text;
using System.Threading;

namespace SPACE_UPM.CustomConsole
{
    /// <summary>Background TCP client to the viewer: reconnects, sends queued lines, queues requests.</summary>
    public sealed class CconTransport
    {
        #region private API
        /// <summary>Outbox lock and signal.</summary>
        readonly object gate = new object();
        /// <summary>Lines waiting to send.</summary>
        Queue<string> OUTBOX = new Queue<string>();
        /// <summary>Requests for the main thread.</summary>
        readonly ConcurrentQueue<string> INBOX = new ConcurrentQueue<string>();
        /// <summary>hello line source.</summary>
        readonly Func<string> buildHello;
        /// <summary>Dropped-lines notice source.</summary>
        readonly Func<int, string> buildDroppedNotice;
        /// <summary>Worker-thread answer seam.</summary>
        readonly Func<string, string> handleOffMainThread;
        /// <summary>Viewer port.</summary>
        int port;
        /// <summary>Worker should run.</summary>
        volatile bool isRunning;
        /// <summary>Socket is up.</summary>
        volatile bool isConnected;
        /// <summary>Reader saw EOF.</summary>
        volatile bool isBroken;
        /// <summary>Lines dropped while offline.</summary>
        int droppedCount;
        /// <summary>Connect and send thread.</summary>
        Thread worker;
        /// <summary>Live socket.</summary>
        TcpClient client;
        /// <summary>Viewer host (loopback only).</summary>
        const string host = "127.0.0.1";
        /// <summary>Offline queue ceiling.</summary>
        const int outboxCap = 5000;
        /// <summary>Inbound line ceiling.</summary>
        const int lineCap = 1024 * 1024;
        /// <summary>Lines per write.</summary>
        const int batchSize = 256;
        /// <summary>Retry ceiling ms.</summary>
        const int backoffMaxMs = 4000;

        /// <summary>Connect loop.</summary>
        void RunWorker()
        {
            int backoffMs = 250;
            while (isRunning)
            {
                TcpClient candidate = TryConnect();
                if (candidate == null)
                {
                    WaitWhileRunning(backoffMs);
                    backoffMs = Math.Min(backoffMs * 2, backoffMaxMs);
                    continue;
                }
                backoffMs = 250;
                RunConnection(candidate);
            }
        }
        /// <summary>One connect attempt.</summary>
        TcpClient TryConnect()
        {
            TcpClient candidate = new TcpClient { NoDelay = true };
            try
            {
                candidate.Connect(host, port);
                return candidate;
            }
            catch (Exception)
            {
                candidate.Close();
                return null;
            }
        }
        /// <summary>Interruptible sleep.</summary>
        void WaitWhileRunning(int ms)
        {
            lock (gate)
            {
                if (isRunning) Monitor.Wait(gate, ms);
            }
        }
        /// <summary>Send loop for one socket.</summary>
        void RunConnection(TcpClient candidate)
        {
            NetworkStream stream = candidate.GetStream();
            isBroken = false;
            lock (gate) client = candidate;
            Thread reader = new Thread(() => RunReader(stream)) { IsBackground = true, Name = "CCON reader" };
            reader.Start();
            isConnected = true;
            List<string> BATCH = new List<string>();
            try
            {
                Write(stream, new List<string> { buildHello() });
                while (isRunning && !isBroken)
                {
                    // -> drops happen offline AND when a flood outruns the socket: report both
                    int dropped;
                    lock (gate)
                    {
                        dropped = droppedCount;
                        droppedCount = 0;
                    }
                    if (dropped > 0) Write(stream, new List<string> { buildDroppedNotice(dropped) });
                    BATCH = TakeBatch();
                    if (BATCH.Count > 0) Write(stream, BATCH);
                    BATCH.Clear();
                }
            }
            catch (Exception)
            {
                // -> a write failed mid-batch: put the unsent lines back in front for the next socket
                lock (gate) OUTBOX = new Queue<string>(BATCH.Concat(OUTBOX).Take(outboxCap));
            }
            finally
            {
                isConnected = false;
                lock (gate) client = null;
                candidate.Close();
                reader.Join(500);
            }
        }
        /// <summary>Next lines to send.</summary>
        List<string> TakeBatch()
        {
            lock (gate)
            {
                if (OUTBOX.Count == 0 && isRunning && !isBroken) Monitor.Wait(gate, 500);
                List<string> BATCH = new List<string>();
                while (OUTBOX.Count > 0 && BATCH.Count < batchSize) BATCH.Add(OUTBOX.Dequeue());
                return BATCH;
            }
        }
        /// <summary>Newline-joined write.</summary>
        static void Write(Stream stream, List<string> LINE)
        {
            StringBuilder sb = new StringBuilder();
            foreach (string line in LINE) sb.Append(line).Append('\n');
            byte[] BYTE = Encoding.UTF8.GetBytes(sb.ToString());
            stream.Write(BYTE, 0, BYTE.Length);
            stream.Flush();
        }
        /// <summary>Worker answer or main-thread queue.</summary>
        void Dispatch(string line)
        {
            string reply = null;
            try
            {
                // -> plain C# objects are answered right here, so a paused or unfocused Unity still expands
                reply = handleOffMainThread != null ? handleOffMainThread(line) : null;
            }
            catch (Exception)
            {
                reply = null;
            }
            if (reply == null) INBOX.Enqueue(line);
            else if (reply.Length > 0) Send(reply);
        }
        /// <summary>Inbound line splitter.</summary>
        void RunReader(Stream stream)
        {
            byte[] BUFFER = new byte[65536];
            MemoryStream pending = new MemoryStream();
            bool isDiscarding = false;
            try
            {
                while (true)
                {
                    int read = stream.Read(BUFFER, 0, BUFFER.Length);
                    if (read <= 0) break;
                    for (int i = 0; i < read; i += 1)
                    {
                        if (BUFFER[i] != (byte)'\n')
                        {
                            if (isDiscarding) continue;
                            pending.WriteByte(BUFFER[i]);
                            // -> an oversized request is dropped whole, up to its newline
                            if (pending.Length > lineCap) isDiscarding = true;
                            continue;
                        }
                        if (!isDiscarding && pending.Length > 0) Dispatch(Encoding.UTF8.GetString(pending.GetBuffer(), 0, (int)pending.Length));
                        pending.SetLength(0);
                        isDiscarding = false;
                    }
                }
            }
            catch (Exception)
            {
                // -> socket closed under us: same as EOF
            }
            isBroken = true;
            lock (gate) Monitor.PulseAll(gate);
        }
        #endregion
        #region Public API
        /// <summary>Client that greets every new socket with buildHello().</summary>
        public CconTransport(Func<string> buildHello, Func<int, string> buildDroppedNotice, Func<string, string> handleOffMainThread)
        {
            this.handleOffMainThread = handleOffMainThread;
            this.buildHello = buildHello;
            this.buildDroppedNotice = buildDroppedNotice;
        }
        /// <summary>Starts the background connect loop.</summary>
        public void Start(int port)
        {
            this.port = port;
            isRunning = true;
            worker = new Thread(RunWorker) { IsBackground = true, Name = "CCON transport" };
            worker.Start();
        }
        /// <summary>Stops the loop and closes the socket.</summary>
        public void Stop()
        {
            isRunning = false;
            lock (gate)
            {
                if (client != null) client.Close();
                Monitor.PulseAll(gate);
            }
            if (worker != null && worker != Thread.CurrentThread) worker.Join(1000);
        }
        /// <summary>Queues one line (any thread); oldest lines drop past the cap.</summary>
        public void Send(string line)
        {
            lock (gate)
            {
                if (OUTBOX.Count >= outboxCap)
                {
                    OUTBOX.Dequeue();
                    droppedCount += 1;
                }
                OUTBOX.Enqueue(line);
                Monitor.Pulse(gate);
            }
        }
        /// <summary>Next request line, if any.</summary>
        public bool TryDequeueInbound(out string line) => INBOX.TryDequeue(out line);
        /// <summary>True while a socket is up.</summary>
        public bool IsConnected() => isConnected;
        #endregion
    }
}
#endif
