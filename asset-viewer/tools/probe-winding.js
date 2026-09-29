/**
 * Throwaway probe: does each format's triangle WINDING agree with its stored
 * vertex normals?
 *
 * A mesh whose winding disagrees with its normals renders with two-sided
 * lighting flipping the normal on every triangle, which looks like "slightly
 * wrong shading" and is invisible in a screenshot comparison. This asks the
 * renderer directly, for the same asset in every format it exists in.
 *
 *   node tools/probe-winding.js [--port 9271]
 */
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const APP_DIR = path.resolve(__dirname, "..");
const port = process.argv.includes("--port")
  ? parseInt(process.argv[process.argv.indexOf("--port") + 1], 10)
  : 9271;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(b));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(2000, () => req.destroy(new Error("timeout")));
  });
}

class CDP {
  constructor(u) {
    this.u = u;
    this.id = 1;
    this.p = new Map();
  }
  connect() {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(this.u);
      this.ws.onopen = res;
      this.ws.onerror = (e) => rej(new Error(String(e && e.message)));
      this.ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id && this.p.has(m.id)) {
          const { res: r, rej: j } = this.p.get(m.id);
          this.p.delete(m.id);
          m.error ? j(new Error(m.error.message)) : r(m.result);
        }
      };
    });
  }
  send(method, params) {
    const id = this.id++;
    this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    return new Promise((res, rej) => this.p.set(id, { res, rej }));
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error(
        (r.exceptionDetails.exception && r.exceptionDetails.exception.description) ||
        r.exceptionDetails.text
      );
    }
    return r.result && r.result.value;
  }
}

// Winding agreement, measured in the page: for each sampled triangle, compare
// the face normal from the vertex order against the stored vertex normal.
const PROBE = `(async () => {
  const v = window.__assetViewer;
  const out = [];
  for (const needle of ['.Elevation Lever Right.glb', 'Elevation_Lever.obj', 'Dancer_skinned.fbx']) {
    const hit = await v.select(needle);
    if (!hit) { out.push({ asset: needle, error: 'not found' }); continue; }
    await v.settle(30000);
    const meshes = v.meshList();
    let agree = 0, total = 0;
    for (const m of meshes) {
      const p = m.positions, n = m.normals, idx = m.indices;
      if (!p || !n || !idx) continue;
      const step = Math.max(3, Math.floor(idx.length / 900) * 3);
      for (let i = 0; i + 2 < idx.length; i += step) {
        const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
        const e1 = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
        const e2 = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
        const fn = [
          e1[1] * e2[2] - e1[2] * e2[1],
          e1[2] * e2[0] - e1[0] * e2[2],
          e1[0] * e2[1] - e1[1] * e2[0],
        ];
        const dot = fn[0] * n[a] + fn[1] * n[a + 1] + fn[2] * n[a + 2];
        if (dot !== 0) { total++; if (dot > 0) agree++; }
      }
    }
    out.push({
      asset: hit,
      format: (v.state().meshFacts || {}).format,
      sampled: total,
      windingMatchesNormals: total ? Math.round((agree / total) * 100) + '%' : 'n/a',
    });
  }
  return JSON.stringify(out, null, 1);
})()`;

async function main() {
  const udd = await fsp.mkdtemp(path.join(os.tmpdir(), "assetviewer-probe-"));
  const bin = path.join(APP_DIR, "node_modules", "electron", "dist", "electron.exe");
  const child = spawn(bin, [APP_DIR, "--remote-debugging-port=" + port, "--user-data-dir=" + udd],
    { cwd: APP_DIR, stdio: "ignore" });
  let cdp = null;
  try {
    const deadline = Date.now() + 30000;
    let page = null;
    for (;;) {
      try {
        const list = await getJson("http://127.0.0.1:" + port + "/json/list");
        page = list.find((t) => t.type === "page" && /index\.html/.test(t.url));
      } catch (_) { /* not up yet */ }
      if (page) break;
      if (Date.now() > deadline) throw new Error("no page");
      await sleep(250);
    }
    cdp = new CDP(page.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Runtime.enable");
    for (;;) {
      if (await cdp.eval("!!window.__assetViewer")) break;
      await sleep(250);
    }
    await cdp.eval("(async () => { const v = window.__assetViewer; await v.openSamples(); return v.settle(30000); })()");
    process.stdout.write(await cdp.eval(PROBE) + "\n");
  } finally {
    child.kill();
    await sleep(600);
    await fsp.rm(udd, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((e) => {
  process.stderr.write("probe failed: " + e.message + "\n");
  process.exit(1);
});
