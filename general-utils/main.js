const { app, BrowserWindow, ipcMain, dialog, clipboard, shell, session, net } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const { pathToFileURL } = require('url');
const { getTranscript, getSampleTranscript } = require('./lib/transcript');
const {
  SUPPORTED_VIDEO_EXTS,
  extractEmbeddedOrSidecarTranscript,
  transcribePcmFloat32,
  buildVideoTranscriptResult,
  createSampleMkvBuffer,
  createSampleMp4Buffer,
} = require('./lib/video-transcript');

// Regenerate the icon and cursor assets on every dev launch so a fresh copy of
// the project always has its taskbar icon, logo, and cursors the moment
// `npx electron .` runs. Packaged builds skip this -- prebuild already baked
// them into app.asar, which is read-only.
if (!app.isPackaged) {
  try {
    fs.rmSync(path.join(__dirname, 'assets'), { recursive: true, force: true });
    require('./generate-icon.js');
  } catch (err) {
    console.error('[GeneralUtils] icon generation failed:', err.message);
  }
}

const iconPath = path.join(__dirname, 'assets', 'icon.ico');
const INDEX_URL = pathToFileURL(path.join(__dirname, 'index.html')).href;

// Runtime data lives in userData when packaged (app.asar is read-only) and in
// userData for window bounds / cached transcripts / Whisper models.
const DATA_DIR = app.getPath('userData');
const BOUNDS_FILE = path.join(DATA_DIR, 'window-bounds.json');
const HISTORY_FILE = path.join(DATA_DIR, 'transcript-history.json');
const MODELS_DIR = path.join(DATA_DIR, 'models');
const SAMPLES_DIR = path.join(DATA_DIR, 'samples');
const MAX_HISTORY = 25;
const MAX_VIDEO_BYTES = 512 * 1024 * 1024; // 512 MB cap for in-memory audio decode

let mainWindow = null;
let historyCache = null;
// Only allow renderer to read bytes for a video file explicitly selected/validated
const authorizedVideoPaths = new Set();

function assertSender(event) {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error('Unauthorized IPC sender.');
  }
}

function sendVideoProgress(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('video:progress', payload);
  }
}

// -- Window bounds persistence ----------------------------------------------

function loadBounds() {
  try {
    return JSON.parse(fs.readFileSync(BOUNDS_FILE, 'utf8'));
  } catch (_) {
    return null;
  }
}

function saveBounds() {
  if (!mainWindow) return;
  try {
    const isMaximized = mainWindow.isMaximized();
    const bounds = isMaximized ? (loadBounds()?.bounds || mainWindow.getNormalBounds()) : mainWindow.getBounds();
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(BOUNDS_FILE, JSON.stringify({ bounds, isMaximized }));
  } catch (_) {}
}

// -- Recent Transcripts History ---------------------------------------------

function loadHistory() {
  if (historyCache) return historyCache;
  try {
    const raw = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    historyCache = Array.isArray(raw) ? raw : [];
  } catch (_) {
    historyCache = [];
  }
  return historyCache;
}

function flushHistory() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(loadHistory(), null, 2), 'utf8');
  } catch (err) {
    console.error('[GeneralUtils] failed to write history:', err.message);
  }
}

function recordHistory(entry) {
  if (!entry || !entry.videoId) return;
  const list = loadHistory().filter(item => item && item.videoId !== entry.videoId);
  list.unshift({
    sourceType: entry.sourceType || 'yt',
    videoId: entry.videoId,
    title: entry.title || entry.videoId,
    author: entry.author || null,
    url: entry.url,
    filePath: entry.filePath || null,
    fileName: entry.fileName || null,
    container: entry.container || null,
    method: entry.method || null,
    trackLabel: entry.trackLabel || null,
    tracks: entry.tracks || [],
    generatedAt: entry.generatedAt || new Date().toISOString(),
    durationSeconds: entry.durationSeconds || 0,
    durationFormatted: entry.durationFormatted || '00:00',
    segmentCount: entry.segmentCount || 0,
    paragraphCount: entry.paragraphCount || 0,
    wordCount: entry.wordCount || 0,
    charCount: entry.charCount || 0,
    segments: entry.segments || [],
    paragraphs: entry.paragraphs || [],
    markdown: entry.markdown || '',
  });
  historyCache = list.slice(0, MAX_HISTORY);
  flushHistory();
}

function summarizeHistory() {
  return loadHistory().map(item => ({
    sourceType: item.sourceType || 'yt',
    videoId: item.videoId,
    title: item.title,
    author: item.author,
    url: item.url,
    filePath: item.filePath || null,
    fileName: item.fileName || null,
    container: item.container || null,
    method: item.method || null,
    generatedAt: item.generatedAt,
    durationFormatted: item.durationFormatted,
    segmentCount: item.segmentCount,
    paragraphCount: item.paragraphCount,
    wordCount: item.wordCount,
    charCount: item.charCount,
  }));
}

// -- Error formatting -------------------------------------------------------

function sanitizeFileName(name) {
  const cleaned = String(name || 'transcript').replace(/[\\/:*?"<>|]+/g, ' ').trim();
  return cleaned.slice(0, 80) || 'transcript';
}

function friendlyTranscriptError(err) {
  const raw = ((err && err.message) || String(err) || '').trim();
  const message = raw
    .replace(/^\[YoutubeTranscript\]\s*/i, '')
    .replace(/^[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]\s*/u, '')
    .trim();

  if (/transcript is disabled/i.test(message)) {
    return 'Captions are turned off for this video, so no transcript is available.';
  }
  if (/no english transcript/i.test(message) || /no transcripts? are available in en\b/i.test(message)) {
    return 'No English transcript or captions are available for this video.';
  }
  if (/no transcript(s)? (are )?available/i.test(message)) {
    return 'This video does not have any captions or transcripts available.';
  }
  if (/no longer available|video is unavailable/i.test(message)) {
    return 'This video is unavailable or private.';
  }
  if (/too many requests|captcha/i.test(message)) {
    return 'YouTube is rate-limiting transcript requests right now. Try again in a minute.';
  }
  if (/fetch failed|ENOTFOUND|ETIMEDOUT|network/i.test(message)) {
    return 'Could not reach YouTube to fetch the transcript. Check your network connection.';
  }
  if (/valid.*YouTube video ID/i.test(message)) {
    return message;
  }

  return message.replace(/\s*\([A-Za-z0-9_-]{11}\)\s*$/, '') ||
    'Could not load the transcript for this video.';
}

// -- Window creation --------------------------------------------------------

function createWindow() {
  const saved = loadBounds();

  mainWindow = new BrowserWindow({
    width: saved?.bounds?.width || 1320,
    height: saved?.bounds?.height || 860,
    x: saved?.bounds?.x,
    y: saved?.bounds?.y,
    minWidth: 740,
    minHeight: 520,
    title: 'General.Utils',
    icon: iconPath,
    backgroundColor: '#1c1c1c',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  if (saved?.isMaximized) mainWindow.maximize();

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile('index.html');
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    const target = new URL(targetUrl);
    target.hash = '';
    target.search = '';
    if (target.href !== INDEX_URL) event.preventDefault();
  });
  mainWindow.webContents.on('will-attach-webview', event => event.preventDefault());

  mainWindow.on('resize', saveBounds);
  mainWindow.on('move', saveBounds);
  mainWindow.on('close', saveBounds);
}

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// -- IPC Handlers: Theme & YouTube Transcript -------------------------------

ipcMain.on('get-theme', event => {
  assertSender(event);
  try {
    event.returnValue = JSON.parse(fs.readFileSync(path.join(__dirname, 'theme.json'), 'utf8'));
  } catch (_) {
    event.returnValue = { dark: {} };
  }
});

ipcMain.handle('transcript:fetch', async (event, url) => {
  assertSender(event);
  try {
    const result = await getTranscript(url, { fetchImpl: net.fetch });
    result.sourceType = 'yt';
    recordHistory(result);
    return { ok: true, ...result, history: summarizeHistory() };
  } catch (err) {
    return { ok: false, error: friendlyTranscriptError(err) };
  }
});

ipcMain.handle('transcript:sample', async (event) => {
  assertSender(event);
  const result = getSampleTranscript();
  result.sourceType = 'yt';
  recordHistory(result);
  return { ok: true, ...result, history: summarizeHistory() };
});

// -- IPC Handlers: Local Video (.mp4 / .mkv) Transcript ---------------------

ipcMain.handle('video:pick-file', async (event) => {
  assertSender(event);
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Select a Video File (.mp4 or .mkv)',
    properties: ['openFile'],
    filters: [
      { name: 'Video Files (*.mp4, *.mkv)', extensions: ['mp4', 'mkv', 'm4v', 'mov', 'webm'] },
      { name: 'All Files', extensions: ['*'] },
    ],
  });
  if (canceled || !filePaths || !filePaths.length) return null;
  const resolved = path.resolve(filePaths[0]);
  authorizedVideoPaths.add(resolved);
  return resolved;
});

ipcMain.handle('video:extract', async (event, { filePath, mode = 'auto' } = {}) => {
  assertSender(event);
  try {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw new Error('Select or drop a .mp4 or .mkv video file first.');
    }
    const resolved = path.resolve(filePath.trim());
    const ext = path.extname(resolved).toLowerCase();
    if (!SUPPORTED_VIDEO_EXTS.has(ext)) {
      throw new Error('Unsupported file extension "' + (ext || 'none') + '". Only .mp4 and .mkv video files are accepted.');
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error('Video file not found on disk: ' + resolved);
    }

    authorizedVideoPaths.add(resolved);
    sendVideoProgress({
      stage: 'inspect',
      message: 'Inspecting ' + path.basename(resolved) + ' container & tracks...',
      percent: 15,
    });

    const inspectRes = await extractEmbeddedOrSidecarTranscript(resolved);

    if (mode !== 'whisper' && inspectRes.found) {
      recordHistory(inspectRes.result);
      return {
        ok: true,
        ...inspectRes.result,
        history: summarizeHistory(),
      };
    }

    if (mode === 'subtitles' && !inspectRes.found) {
      return {
        ok: false,
        error: 'No embedded subtitle track (tx3g/wvtt/UTF8/ASS) or sidecar .srt/.vtt found in "' +
          path.basename(resolved) + '". Switch mode to "Auto" or "Whisper ASR" to transcribe the audio track.',
      };
    }

    // Needs audio decoding + Whisper ASR
    const info = inspectRes.info || { container: ext.toUpperCase(), durationSeconds: 0, tracks: [] };
    return {
      ok: true,
      needsAudioDecode: true,
      filePath: resolved,
      fileName: path.basename(resolved),
      container: info.container,
      durationSeconds: info.durationSeconds,
      tracks: info.tracks,
    };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

ipcMain.handle('video:read-bytes', async (event, filePath) => {
  assertSender(event);
  if (typeof filePath !== 'string' || !filePath) {
    throw new Error('Invalid video path.');
  }
  const resolved = path.resolve(filePath);
  if (!authorizedVideoPaths.has(resolved)) {
    throw new Error('Video path was not authorized for reading.');
  }
  const stat = await fsp.stat(resolved);
  if (!stat.isFile() || stat.size > MAX_VIDEO_BYTES) {
    throw new Error('Video file exceeds the 512 MB in-memory audio decode limit.');
  }
  const buf = await fsp.readFile(resolved);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
});

ipcMain.handle('video:transcribe-pcm', async (event, {
  pcm,
  filePath,
  fileName,
  container,
  durationSeconds,
  tracks,
  modelKey = 'whisper-tiny.en',
  language = 'en',
} = {}) => {
  assertSender(event);
  try {
    const float32 = pcm instanceof Float32Array ? pcm : new Float32Array(pcm || []);
    fs.mkdirSync(MODELS_DIR, { recursive: true });

    const { segments, modelLabel } = await transcribePcmFloat32(float32, {
      modelKey,
      language,
      cacheDir: MODELS_DIR,
      fetchImpl: net.fetch,
      onProgress: (prog) => sendVideoProgress(prog),
    });

    const result = buildVideoTranscriptResult({
      filePath: filePath || fileName,
      fileName: fileName || path.basename(filePath || 'video.mp4'),
      container: container || 'Video Container',
      method: 'Whisper ASR',
      trackLabel: modelLabel,
      durationSeconds: durationSeconds || Math.round(float32.length / 16000),
      tracks: tracks || [],
      segments,
    });

    recordHistory(result);
    return {
      ok: true,
      ...result,
      history: summarizeHistory(),
    };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

ipcMain.handle('video:sample', async (event, format = 'mkv') => {
  assertSender(event);
  try {
    fs.mkdirSync(SAMPLES_DIR, { recursive: true });
    const isMp4 = String(format).toLowerCase() === 'mp4';
    const sampleName = isMp4 ? 'sample-architecture-overview.mp4' : 'sample-architecture-overview.mkv';
    const samplePath = path.join(SAMPLES_DIR, sampleName);
    const buf = isMp4 ? createSampleMp4Buffer() : createSampleMkvBuffer();
    fs.writeFileSync(samplePath, buf);
    authorizedVideoPaths.add(samplePath);

    const extracted = await extractEmbeddedOrSidecarTranscript(samplePath);
    if (!extracted.found) {
      throw new Error('Sample container extraction failed.');
    }
    recordHistory(extracted.result);
    return {
      ok: true,
      ...extracted.result,
      history: summarizeHistory(),
    };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

// -- IPC Handlers: Shared History, Clipboard, Save, External ----------------

ipcMain.handle('transcript:history-list', async (event) => {
  assertSender(event);
  return summarizeHistory();
});

ipcMain.handle('transcript:history-get', async (event, videoId) => {
  assertSender(event);
  const id = String(videoId || '').trim();
  const found = loadHistory().find(item => item.videoId === id);
  if (!found) return { ok: false, error: 'Transcript entry is no longer in history.' };
  return { ok: true, ...found };
});

ipcMain.handle('transcript:history-delete', async (event, videoId) => {
  assertSender(event);
  const id = String(videoId || '').trim();
  historyCache = loadHistory().filter(item => item.videoId !== id);
  flushHistory();
  return summarizeHistory();
});

ipcMain.handle('transcript:history-clear', async (event) => {
  assertSender(event);
  historyCache = [];
  flushHistory();
  return [];
});

ipcMain.handle('clipboard:copy', (event, text) => {
  assertSender(event);
  clipboard.writeText(typeof text === 'string' ? text : '');
  return { ok: true };
});

ipcMain.handle('clipboard:read', (event) => {
  assertSender(event);
  return clipboard.readText() || '';
});

ipcMain.handle('file:save', async (event, { suggestedName, content, format } = {}) => {
  assertSender(event);
  if (typeof content !== 'string' || !content) {
    return { ok: false, error: 'Nothing to save.' };
  }
  const isTxt = format === 'txt';
  const ext = isTxt ? 'txt' : 'md';
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: isTxt ? 'Save Transcript as Plain Text' : 'Save Transcript as Markdown',
    defaultPath: sanitizeFileName(suggestedName) + '.' + ext,
    filters: isTxt
      ? [{ name: 'Plain Text', extensions: ['txt'] }, { name: 'Markdown', extensions: ['md'] }]
      : [{ name: 'Markdown', extensions: ['md'] }, { name: 'Plain Text', extensions: ['txt'] }],
  });

  if (canceled || !filePath) return { ok: false, canceled: true };

  try {
    await fsp.writeFile(filePath, content, 'utf8');
    return { ok: true, filePath };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

ipcMain.handle('open-external', async (event, rawUrl) => {
  assertSender(event);
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 4096) return false;
  try {
    const target = new URL(rawUrl);
    if (!['https:', 'http:'].includes(target.protocol)) return false;
    if (target.username || target.password) return false;
    await shell.openExternal(target.href);
    return true;
  } catch (_) {
    return false;
  }
});
