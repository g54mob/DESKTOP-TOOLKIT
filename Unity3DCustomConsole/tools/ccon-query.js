// tools/ccon-query.js -- ask a headless Unity3DCustomConsole about live Unity objects.
// One command, one bounded JSON answer on stdout; exit code 0 = ok, 1 = error.
// Must run under WINDOWS node (WSL cannot reach a Windows process's 127.0.0.1):
//   "/mnt/c/Program Files/nodejs/node.exe" tools/ccon-query.js <command> [args] [--flags]
//
//   status                                  connections, ports, entry count
//   entries [--label L] [--level error] [--last 50] [--since ID] [--contains]
//   wait <label> [--since ID] [--timeout 30000]      block until an entry arrives
//   stop                                    loops checking CCON.ShouldStop() end (works while they block Unity)
//   expand <label> [step ...] [--start N] [--count 200]
//   (<label> may be #<entryId>: one entry of a label logged many times; entries shows the ids)
//   invoke <label> [step ...] <member>      run a getter (main thread)
//   copy <label> [step ...] [--depth 3]     bounded JSON of fields (depth 1-6, lists capped at 100)
//   copy <label> [step ...] --full [--out f] full depth: every object once, repeats as {"$ref": n};
//                                           --out writes the JSON to a file, stdout gets a summary
//   call "<Class.CCONIns.Method(args)>"     run a game method in Unity (Play mode)
//   commands                                list every Class.CCONIns.Method form
//   stats                                   Unity handle / entry / memory counts
//   quit                                    stop the headless viewer
// Steps are item names exactly as the viewer shows them: B_flat "[0 ... 99]" "[15]" NEIGHBOUR.
// Common flags: --control-port 47322 (or env CCON_CONTROL), --project <substring>, --timeout <ms>.

"use strict";

const net = require("net");

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      pos.push(a);
      continue;
    }
    const name = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) flags[name] = true;
    else flags[name] = argv[++i];
  }
  return { pos, flags };
}

function buildCommand(pos, flags) {
  const [cmd, ...rest] = pos;
  const num = (v) => (v === undefined || v === true ? undefined : parseInt(v, 10));
  const base = { cmd, project: flags.project, timeoutMs: num(flags.timeout) };
  switch (cmd) {
    case "entries":
      return Object.assign(base, { label: flags.label, level: flags.level, last: num(flags.last), since: num(flags.since), contains: !!flags.contains });
    case "wait":
      return Object.assign(base, { label: rest[0], since: num(flags.since) });
    case "expand":
      return Object.assign(base, { label: rest[0], path: rest.slice(1), start: num(flags.start), count: num(flags.count) });
    case "invoke":
      return Object.assign(base, { label: rest[0], path: rest.slice(1, -1), member: rest[rest.length - 1] });
    case "copy":
      return Object.assign(base, { label: rest[0], path: rest.slice(1), depth: num(flags.depth), full: !!flags.full, out: typeof flags.out === "string" ? flags.out : undefined });
    case "call":
      return Object.assign(base, { text: rest.join(" ") });
    case "status":
    case "commands":
    case "stats":
    case "stop":
    case "quit":
      return base;
    default:
      return null;
  }
}

function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = buildCommand(pos, flags);
  if (!cmd) {
    process.stderr.write("usage: ccon-query.js <status|entries|wait|expand|invoke|copy|call|commands|stats|quit> ... (see the header of this file)\n");
    process.exitCode = 1;
    return;
  }
  const port = parseInt(flags["control-port"] || process.env.CCON_CONTROL || "47322", 10);
  const socket = net.connect(port, "127.0.0.1");
  let buf = "";
  socket.setEncoding("utf8");
  socket.setTimeout((cmd.timeoutMs || (cmd.full ? 600000 : 30000)) + 5000, () => {
    process.stderr.write("no answer from the headless viewer on 127.0.0.1:" + port + "\n");
    process.exitCode = 1;
    socket.destroy();
  });
  socket.on("connect", () => socket.write(JSON.stringify(cmd) + "\n"));
  socket.on("error", (err) => {
    process.stderr.write("cannot reach the headless viewer on 127.0.0.1:" + port + " (" + err.code + "). Start it with: electron.exe . --headless\n");
    process.exitCode = 1;
  });
  socket.on("data", (chunk) => {
    buf += chunk;
    const nl = buf.indexOf("\n");
    if (nl < 0) return;
    const reply = JSON.parse(buf.slice(0, nl));
    process.stdout.write(JSON.stringify(reply.ok ? reply.value : { error: reply.error }, null, 2) + "\n");
    process.exitCode = reply.ok ? 0 : 1;
    socket.end();
  });
}

main();
