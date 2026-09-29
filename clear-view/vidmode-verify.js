// Temp verification harness (deleted after use): renders a real YouTube
// watch page, applies the exact VIDEO_MODE_CSS from index.html, and saves
// screenshots at several window shapes into vidmode-verify-out/.
const { app, BrowserWindow } = require("electron");
const fs = require("fs");
const path = require("path");

const src = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
const m = src.match(/var VIDEO_MODE_CSS = (\[[\s\S]*?\])\.join\("\n"\);/);
if (!m) { console.error("VIDEO_MODE_CSS not found"); process.exit(1); }
const VIDEO_MODE_CSS = eval("(" + m[1] + ")").join("\n");

const OUT = path.join(__dirname, "vidmode-verify-out");
fs.mkdirSync(OUT, { recursive: true });

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function snap(win, name) {
  const img = await win.webContents.capturePage();
  fs.writeFileSync(path.join(OUT, name + ".png"), img.toPNG());
  console.log("saved", name);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1360, height: 800, useContentSize: true,
    webPreferences: { offscreen: false },
  });

  await win.loadURL("https://www.youtube.com/watch?v=9W7oEYlM7Rg");
  await sleep(6000); // let the page finish laying out / start playback

  const cssKey = await win.webContents.insertCSS(VIDEO_MODE_CSS);
  await sleep(2500); // let YouTube's sizer react to the new player geometry

  const info = await win.webContents.executeJavaScript(`(function() {
    var p = document.querySelector("#player-container-outer");
    var v = document.querySelector("video.html5-main-video");
    var pr = p && p.getBoundingClientRect();
    var vr = v && v.getBoundingClientRect();
    return JSON.stringify({
      viewport: [window.innerWidth, window.innerHeight],
      player: pr && [pr.left, pr.top, pr.width, pr.height],
      video: vr && [vr.left, vr.top, vr.width, vr.height],
    });
  })()`);
  console.log("geometry @1360x800:", info);

  await snap(win, "1-wide-1360x800");

  win.setContentSize(760, 900);
  await sleep(2000);
  console.log(await win.webContents.executeJavaScript(
    "JSON.stringify({viewport:[innerWidth,innerHeight],video:(function(){var v=document.querySelector('video.html5-main-video');var r=v&&v.getBoundingClientRect();return r&&[r.left,r.top,r.width,r.height]})()})"));
  await snap(win, "2-portrait-760x900");

  win.setContentSize(1600, 550);
  await sleep(2000);
  console.log(await win.webContents.executeJavaScript(
    "JSON.stringify({viewport:[innerWidth,innerHeight],video:(function(){var v=document.querySelector('video.html5-main-video');var r=v&&v.getBoundingClientRect();return r&&[r.left,r.top,r.width,r.height]})()})"));
  await snap(win, "3-ultrawide-1600x550");

  await win.webContents.removeInsertedCSS(cssKey);
  app.quit();
});
