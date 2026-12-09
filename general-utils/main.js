const { app, BrowserWindow, ipcMain, dialog, clipboard, shell, session, net } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const { pathToFileURL } = require('url');
const {
  getTranscript,
  getSampleTranscript,
  getSampleReelTranscript,
  isInstagramUrl,
  fetchInstagramReelInfo,
  downloadInstagramMediaBuffer,
  captionToFallbackSegments,
  buildInstagramTranscriptResult,
} = require('./lib/transcript');
const {
  SUPPORTED_VIDEO_EXTS,
  WHISPER_MODELS,
  COMPUTE_DEVICES,
  getHardwareInfo,
  checkFfmpegAvailable,
  decodeVideoFileWithFfmpeg,
  parseSrtOrVtt,
  extractEmbeddedOrSidecarTranscript,
  transcribePcmFloat32,
  buildVideoTranscriptResult,
  createSampleMkvBuffer,
  createSampleMp4Buffer,
  getMp4AudioDemuxPlan,
  buildMp4AudioWindowBuffer,
} = require('./lib/video-transcript');
const {
  resolveMediaUrl,
  downloadMediaFormat,
  formatByteSize,
} = require('./lib/video-downloader');
// node:sqlite itself is required lazily inside openDevinDb (first open).
const devinLib = require('./lib/devin-sessions');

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
const DOWNLOAD_HISTORY_FILE = path.join(DATA_DIR, 'download-history.json');
const MODELS_DIR = path.join(DATA_DIR, 'models');
const SAMPLES_DIR = path.join(DATA_DIR, 'samples');
const DEVIN_SETTINGS_FILE = path.join(DATA_DIR, 'devin-sessions.json');
// Cached copies of a Devin sessions.db (refreshed incrementally, the newest
// two kept) plus throw-away copies, which are removed on close / quit.
// Dev: next to the app (general-utils/cache, git-ignored). Packaged: userData,
// because the app folder is inside the read-only app.asar.
const DEVIN_CACHE_ROOT = app.isPackaged
  ? path.join(DATA_DIR, 'cache', 'devin-sessions')
  : path.join(__dirname, 'cache', 'devin-sessions');
// Where earlier builds kept the cache; emptied on open once nothing holds it.
const DEVIN_LEGACY_ROOT = path.join(app.getPath('temp'), 'general-utils-devin');
const MAX_DEVIN_RECENT = 6;
const MAX_HISTORY = 25;
const MAX_VIDEO_BYTES = 512 * 1024 * 1024; // 512 MB cap for in-memory audio decode

let mainWindow = null;
let historyCache = null;
let downloadHistoryCache = null;
// Only allow renderer to read bytes for a video file explicitly selected/validated
const authorizedVideoPaths = new Set();
// Cache of parsed MP4 audio demux plans keyed by resolved file path
const mp4AudioPlans = new Map();
// Store pending Instagram Reel metadata/CDN URLs keyed by shortcode
const pendingReelJobs = new Map();
// Store resolved media downloader items keyed by platform:id
const resolvedMediaJobs = new Map();
// Active AbortController for cancelling in-flight Whisper ASR or FFmpeg jobs
let activeTranscribeAbort = null;
// Active AbortController for cancelling in-flight media downloads
let activeDownloadAbort = null;

function beginTranscribeAbort() {
  if (activeTranscribeAbort) {
    try { activeTranscribeAbort.abort(); } catch (_) {}
  }
  activeTranscribeAbort = new AbortController();
  return activeTranscribeAbort.signal;
}

function clearTranscribeAbort(signal) {
  if (activeTranscribeAbort && activeTranscribeAbort.signal === signal) {
    activeTranscribeAbort = null;
  }
}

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

function beginDownloadAbort() {
  if (activeDownloadAbort) {
    try { activeDownloadAbort.abort(); } catch (_) {}
  }
  activeDownloadAbort = new AbortController();
  return activeDownloadAbort.signal;
}

function clearDownloadAbort(signal) {
  if (activeDownloadAbort && activeDownloadAbort.signal === signal) {
    activeDownloadAbort = null;
  }
}

function sendDownloaderProgress(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('downloader:progress', payload);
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
    captionText: entry.captionText || null,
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
    return 'Could not reach the server to fetch the transcript. Check your network connection.';
  }
  if (/valid.*YouTube video/i.test(message) || /Instagram Reel/i.test(message)) {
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

app.on('will-quit', () => {
  closeDevinStore();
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
    if (isInstagramUrl(url)) {
      sendVideoProgress({
        stage: 'ig-meta',
        message: 'Fetching Instagram Reel metadata via GraphQL...',
        percent: 15,
      });
      const reel = await fetchInstagramReelInfo(url, { fetchImpl: net.fetch });

      // 1. Check if DASH manifest provided a direct subtitle/WebVTT track
      if (reel.subtitleUrl) {
        try {
          const subBuf = await downloadInstagramMediaBuffer(reel.subtitleUrl, { fetchImpl: net.fetch });
          const subSegments = parseSrtOrVtt(subBuf.toString('utf8'));
          if (subSegments.length > 0) {
            const result = buildInstagramTranscriptResult({
              shortcode: reel.shortcode,
              url: reel.canonicalUrl,
              title: reel.title,
              author: reel.author,
              captionText: reel.captionText,
              durationSeconds: reel.durationSeconds,
              method: 'Instagram Captions',
              segments: subSegments,
            });
            recordHistory(result);
            return { ok: true, ...result, history: summarizeHistory() };
          }
        } catch (_) {}
      }

      // 2. Download audio stream (prefer compact DASH audio track, fallback to progressive video MP4)
      const primaryUrl = reel.dashAudioUrl || reel.videoUrl;
      if (reel.hasAudio && primaryUrl) {
        sendVideoProgress({
          stage: 'ig-download',
          message: 'Downloading Instagram Reel audio stream (' + reel.shortcode + ')...',
          percent: 26,
        });
        const mediaBuf = await downloadInstagramMediaBuffer(primaryUrl, { fetchImpl: net.fetch });
        pendingReelJobs.set(reel.shortcode, reel);
        return {
          ok: true,
          needsAudioDecode: true,
          sourceType: 'ig',
          shortcode: reel.shortcode,
          videoId: reel.shortcode,
          url: reel.canonicalUrl,
          title: reel.title,
          author: reel.author,
          captionText: reel.captionText,
          durationSeconds: reel.durationSeconds,
          hasFallbackVideo: !!(reel.dashAudioUrl && reel.videoUrl && reel.dashAudioUrl !== reel.videoUrl),
          mediaBytes: new Uint8Array(mediaBuf.buffer, mediaBuf.byteOffset, mediaBuf.byteLength),
        };
      }

      // 3. No audio stream (music-muted or silent Reel) -> use post caption if present
      const capSegments = captionToFallbackSegments(reel.captionText, reel.durationSeconds);
      if (capSegments.length > 0) {
        const result = buildInstagramTranscriptResult({
          shortcode: reel.shortcode,
          url: reel.canonicalUrl,
          title: reel.title,
          author: reel.author,
          captionText: reel.captionText,
          durationSeconds: reel.durationSeconds,
          method: 'Post Caption (No Audio)',
          segments: capSegments,
        });
        recordHistory(result);
        return { ok: true, ...result, history: summarizeHistory() };
      }

      throw new Error('This Instagram Reel has no audio track or caption text to transcribe.');
    }

    const result = await getTranscript(url, { fetchImpl: net.fetch });
    result.sourceType = result.sourceType || 'yt';
    recordHistory(result);
    return { ok: true, ...result, history: summarizeHistory() };
  } catch (err) {
    return { ok: false, error: friendlyTranscriptError(err) };
  }
});

ipcMain.handle('transcript:download-ig-fallback', async (event, shortcode) => {
  assertSender(event);
  const job = pendingReelJobs.get(String(shortcode || '').trim());
  if (!job || !job.videoUrl) {
    throw new Error('No fallback video stream available for this Instagram Reel.');
  }
  sendVideoProgress({
    stage: 'ig-download',
    message: 'Downloading progressive MP4 stream for audio decode...',
    percent: 32,
  });
  const buf = await downloadInstagramMediaBuffer(job.videoUrl, { fetchImpl: net.fetch });
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
});

ipcMain.handle('transcript:transcribe-ig-pcm', async (event, {
  shortcode,
  pcm,
  modelKey = 'distil-small.en',
  device = 'auto',
  language = 'en',
  task = 'transcribe',
} = {}) => {
  assertSender(event);
  const signal = beginTranscribeAbort();
  try {
    const code = String(shortcode || '').trim();
    const job = pendingReelJobs.get(code) || {
      shortcode: code,
      canonicalUrl: 'https://www.instagram.com/reel/' + code + '/',
      title: 'Instagram Reel ' + code,
      author: 'Instagram Creator',
      captionText: '',
      durationSeconds: 0,
    };

    const float32 = pcm instanceof Float32Array ? pcm : new Float32Array(pcm || []);
    fs.mkdirSync(MODELS_DIR, { recursive: true });

    let segments = [];
    let method = 'Whisper ASR';
    let trackLabel = '';

    try {
      const asr = await transcribePcmFloat32(float32, {
        modelKey,
        device,
        language,
        task,
        cacheDir: MODELS_DIR,
        fetchImpl: net.fetch,
        signal,
        onProgress: (prog) => sendVideoProgress(prog),
      });
      segments = asr.segments;
      trackLabel = asr.modelLabel;
    } catch (asrErr) {
      if (signal.aborted) throw asrErr;
      const fallback = captionToFallbackSegments(job.captionText, job.durationSeconds);
      if (fallback.length > 0) {
        segments = fallback;
        method = 'Post Caption (No Speech Detected)';
      } else {
        throw asrErr;
      }
    }

    const result = buildInstagramTranscriptResult({
      shortcode: job.shortcode,
      url: job.canonicalUrl,
      title: job.title,
      author: job.author + (method === 'Whisper ASR' ? ' // Whisper ASR' : (' // ' + method)),
      captionText: job.captionText,
      durationSeconds: job.durationSeconds || Math.round(float32.length / 16000),
      method,
      trackLabel,
      segments,
    });

    pendingReelJobs.delete(code);
    recordHistory(result);
    return {
      ok: true,
      ...result,
      history: summarizeHistory(),
    };
  } catch (err) {
    return { ok: false, canceled: signal.aborted, error: err.message || String(err) };
  } finally {
    clearTranscribeAbort(signal);
  }
});

ipcMain.handle('transcript:sample', async (event, kind = 'yt') => {
  assertSender(event);
  const isIg = String(kind || '').toLowerCase() === 'ig' || String(kind || '').toLowerCase() === 'reel';
  const result = isIg ? getSampleReelTranscript() : getSampleTranscript();
  result.sourceType = isIg ? 'ig' : 'yt';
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

ipcMain.handle('video:hardware-info', async (event) => {
  assertSender(event);
  const hw = getHardwareInfo();
  const hasFfmpeg = await checkFfmpegAvailable();
  return {
    ...hw,
    hasFfmpeg,
    models: WHISPER_MODELS,
    devices: COMPUTE_DEVICES,
  };
});

ipcMain.handle('video:cancel', (event) => {
  assertSender(event);
  if (activeTranscribeAbort) {
    try { activeTranscribeAbort.abort(); } catch (_) {}
    activeTranscribeAbort = null;
    return { ok: true, canceled: true };
  }
  return { ok: true, canceled: false };
});

ipcMain.handle('video:extract', async (event, {
  filePath,
  mode = 'auto',
  modelKey = 'distil-small.en',
  device = 'auto',
  language = 'en',
  task = 'transcribe',
} = {}) => {
  assertSender(event);
  const signal = beginTranscribeAbort();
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
      percent: 12,
    });

    const inspectRes = await extractEmbeddedOrSidecarTranscript(resolved, {
      skipContainerSubtitles: mode === 'whisper',
    });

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

    const info = inspectRes.info || { container: ext.toUpperCase(), durationSeconds: 0, tracks: [] };

    // Fast path: if FFmpeg is installed on the system, demux audio directly in
    // the main process (zero video-frame memory overhead, no 512 MB cap, supports AC3/EAC3/DTS/Opus)
    const ffmpegPcm = await decodeVideoFileWithFfmpeg(resolved, {
      signal,
      onProgress: (prog) => sendVideoProgress(prog),
    });

    if (ffmpegPcm && ffmpegPcm.length > 0) {
      fs.mkdirSync(MODELS_DIR, { recursive: true });
      const { segments, modelLabel, deviceUsed, deviceLabel } = await transcribePcmFloat32(ffmpegPcm, {
        modelKey,
        device,
        language,
        task,
        cacheDir: MODELS_DIR,
        fetchImpl: net.fetch,
        signal,
        onProgress: (prog) => sendVideoProgress(prog),
      });

      const result = buildVideoTranscriptResult({
        filePath: resolved,
        fileName: path.basename(resolved),
        container: info.container,
        method: 'Whisper ASR',
        trackLabel: modelLabel,
        durationSeconds: info.durationSeconds || Math.round(ffmpegPcm.length / 16000),
        tracks: info.tracks,
        segments,
      });
      result.deviceUsed = deviceUsed;
      result.deviceLabel = deviceLabel;

      recordHistory(result);
      return {
        ok: true,
        ...result,
        history: summarizeHistory(),
      };
    }

    // Fallback: Renderer Web Audio decode + main process Whisper ASR.
    // For MP4/M4V/MOV files, inspect the audio sample tables so multi-hour recordings
    // can be demuxed in 20-minute audio-only windows without hitting Chromium's AudioBuffer limit.
    let audioWindowCount = 0;
    let totalDuration = info.durationSeconds || 0;
    try {
      const plan = await getMp4AudioDemuxPlan(resolved, { maxWindowSec: 1200 });
      if (plan && plan.windows && plan.windows.length > 0) {
        mp4AudioPlans.set(resolved, plan);
        audioWindowCount = plan.windows.length;
        if (plan.durationSeconds > 0) {
          totalDuration = Math.max(totalDuration, plan.durationSeconds);
        }
      }
    } catch (_) {}

    return {
      ok: true,
      needsAudioDecode: true,
      filePath: resolved,
      fileName: path.basename(resolved),
      container: info.container,
      durationSeconds: totalDuration,
      tracks: info.tracks,
      audioWindowCount,
    };
  } catch (err) {
    return { ok: false, canceled: signal.aborted, error: err.message || String(err) };
  } finally {
    clearTranscribeAbort(signal);
  }
});

ipcMain.handle('video:read-audio-window', async (event, { filePath, windowIndex = 0 } = {}) => {
  assertSender(event);
  if (typeof filePath !== 'string' || !filePath) {
    throw new Error('Invalid video path.');
  }
  const resolved = path.resolve(filePath);
  if (!authorizedVideoPaths.has(resolved)) {
    throw new Error('Video path was not authorized for reading.');
  }
  let plan = mp4AudioPlans.get(resolved);
  if (!plan) {
    plan = await getMp4AudioDemuxPlan(resolved, { maxWindowSec: 1200 });
    if (plan) mp4AudioPlans.set(resolved, plan);
  }
  if (!plan || !plan.windows || !plan.windows[windowIndex]) {
    throw new Error('Audio track window could not be demuxed from MP4 container.');
  }
  const buf = await buildMp4AudioWindowBuffer(resolved, plan, Number(windowIndex));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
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
    throw new Error('Video file exceeds the 512 MB in-memory Web Audio decode limit (install FFmpeg on PATH for unlimited file size).');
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
  modelKey = 'distil-small.en',
  device = 'auto',
  language = 'en',
  task = 'transcribe',
} = {}) => {
  assertSender(event);
  const signal = beginTranscribeAbort();
  try {
    const float32 = pcm instanceof Float32Array ? pcm : new Float32Array(pcm || []);
    fs.mkdirSync(MODELS_DIR, { recursive: true });

    const { segments, modelLabel, deviceUsed, deviceLabel } = await transcribePcmFloat32(float32, {
      modelKey,
      device,
      language,
      task,
      cacheDir: MODELS_DIR,
      fetchImpl: net.fetch,
      signal,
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
    result.deviceUsed = deviceUsed;
    result.deviceLabel = deviceLabel;

    recordHistory(result);
    return {
      ok: true,
      ...result,
      history: summarizeHistory(),
    };
  } catch (err) {
    return { ok: false, canceled: signal.aborted, error: err.message || String(err) };
  } finally {
    clearTranscribeAbort(signal);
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

// -- IPC Handlers: Media Downloader (IG Reel, YT Short/Video, X.com) --------

function loadDownloadHistory() {
  if (downloadHistoryCache) return downloadHistoryCache;
  try {
    const raw = JSON.parse(fs.readFileSync(DOWNLOAD_HISTORY_FILE, 'utf8'));
    downloadHistoryCache = Array.isArray(raw) ? raw : [];
  } catch (_) {
    downloadHistoryCache = [];
  }
  return downloadHistoryCache;
}

function flushDownloadHistory() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DOWNLOAD_HISTORY_FILE, JSON.stringify(loadDownloadHistory(), null, 2), 'utf8');
  } catch (err) {
    console.error('[GeneralUtils] failed to write download history:', err.message);
  }
}

function recordDownloadHistory(entry) {
  if (!entry || !entry.key) return;
  const list = loadDownloadHistory().filter((item) => item && item.key !== entry.key);
  list.unshift({
    key: entry.key,
    platform: entry.platform || 'yt',
    platformLabel: entry.platformLabel || 'Video',
    id: entry.id || '',
    title: entry.title || entry.id || 'Downloaded Video',
    author: entry.author || '',
    url: entry.url || '',
    savedPath: entry.savedPath || '',
    fileName: entry.fileName || '',
    formatLabel: entry.formatLabel || 'MP4',
    sizeBytes: entry.sizeBytes || 0,
    sizeFormatted: entry.sizeFormatted || '',
    durationSeconds: entry.durationSeconds || 0,
    durationFormatted: entry.durationFormatted || '00:00',
    downloadedAt: entry.downloadedAt || new Date().toISOString(),
  });
  downloadHistoryCache = list.slice(0, MAX_HISTORY);
  flushDownloadHistory();
}

ipcMain.handle('downloader:resolve', async (event, rawUrl) => {
  assertSender(event);
  try {
    const target = String(rawUrl || '').trim();
    if (!target) {
      throw new Error('Paste an Instagram Reel, YouTube Short/Video, or X.com video URL first.');
    }
    sendDownloaderProgress({
      stage: 'resolve',
      percent: 18,
      message: 'Resolving media streams & metadata...',
    });

    const info = await resolveMediaUrl(target, { fetchImpl: net.fetch });
    const jobKey = info.platform + ':' + info.id;
    resolvedMediaJobs.set(jobKey, info);

    return {
      ok: true,
      jobKey,
      platform: info.platform,
      platformLabel: info.platformLabel,
      id: info.id,
      url: info.url,
      title: info.title,
      author: info.author,
      description: info.description,
      durationSeconds: info.durationSeconds,
      durationFormatted: info.durationFormatted,
      thumbnailUrl: info.thumbnailUrl,
      formats: info.formats.map((f) => ({
        id: f.id,
        label: f.label,
        shortLabel: f.shortLabel,
        ext: f.ext,
        container: f.container,
        kind: f.kind,
        width: f.width,
        height: f.height,
        hasAudio: f.hasAudio,
        hasVideo: f.hasVideo,
        sizeBytes: f.sizeBytes,
      })),
    };
  } catch (err) {
    return {
      ok: false,
      error: (err && err.message) || String(err),
    };
  }
});

ipcMain.handle('downloader:download', async (event, {
  jobKey,
  url,
  formatId,
  saveAs = false,
} = {}) => {
  assertSender(event);
  const signal = beginDownloadAbort();
  try {
    let info = jobKey ? resolvedMediaJobs.get(String(jobKey)) : null;
    if (!info && url) {
      sendDownloaderProgress({
        stage: 'resolve',
        percent: 12,
        message: 'Resolving media streams...',
      });
      info = await resolveMediaUrl(String(url), { fetchImpl: net.fetch });
      resolvedMediaJobs.set(info.platform + ':' + info.id, info);
    }
    if (!info) {
      throw new Error('Resolve a media URL first before downloading.');
    }

    const chosenFmt = info.formats.find((f) => f.id === formatId) || info.formats[0];
    const ext = chosenFmt.ext || 'mp4';
    const baseTag = info.platform + '-' + info.id + '-' + sanitizeFileName(info.title).slice(0, 48).trim();
    const defaultFileName = sanitizeFileName(baseTag) + '.' + ext;
    const downloadsDir = app.getPath('downloads') || DATA_DIR;
    let targetPath = path.join(downloadsDir, defaultFileName);

    if (saveAs) {
      const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
        title: 'Save Downloaded Media As',
        defaultPath: targetPath,
        filters: ext === 'm4a'
          ? [{ name: 'M4A Audio (*.m4a)', extensions: ['m4a'] }, { name: 'All Files', extensions: ['*'] }]
          : [{ name: 'MP4 Video (*.mp4)', extensions: ['mp4'] }, { name: 'All Files', extensions: ['*'] }],
      });
      if (canceled || !filePath) {
        return { ok: false, canceled: true };
      }
      targetPath = filePath;
    }

    const { buffer, format } = await downloadMediaFormat(info, formatId, {
      fetchImpl: net.fetch,
      signal,
      onProgress: (prog) => sendDownloaderProgress(prog),
    });

    sendDownloaderProgress({
      stage: 'write',
      percent: 97,
      message: 'Writing ' + path.basename(targetPath) + ' to disk...',
    });

    await fsp.mkdir(path.dirname(targetPath), { recursive: true });
    await fsp.writeFile(targetPath, buffer);
    authorizedVideoPaths.add(path.resolve(targetPath));

    const entry = {
      key: info.platform + ':' + info.id,
      platform: info.platform,
      platformLabel: info.platformLabel,
      id: info.id,
      title: info.title,
      author: info.author,
      url: info.url,
      savedPath: path.resolve(targetPath),
      fileName: path.basename(targetPath),
      formatLabel: format.shortLabel || format.container || 'MP4',
      sizeBytes: buffer.length,
      sizeFormatted: formatByteSize(buffer.length),
      durationSeconds: info.durationSeconds,
      durationFormatted: info.durationFormatted,
      downloadedAt: new Date().toISOString(),
    };
    recordDownloadHistory(entry);

    return {
      ok: true,
      ...entry,
      previewUrl: pathToFileURL(path.resolve(targetPath)).href,
      history: loadDownloadHistory(),
    };
  } catch (err) {
    return {
      ok: false,
      canceled: signal.aborted,
      error: (err && err.message) || String(err),
    };
  } finally {
    clearDownloadAbort(signal);
  }
});

ipcMain.handle('downloader:cancel', (event) => {
  assertSender(event);
  if (activeDownloadAbort) {
    try { activeDownloadAbort.abort(); } catch (_) {}
    activeDownloadAbort = null;
    return { ok: true, canceled: true };
  }
  return { ok: true, canceled: false };
});

ipcMain.handle('downloader:sample', async (event) => {
  assertSender(event);
  try {
    fs.mkdirSync(SAMPLES_DIR, { recursive: true });
    const samplePath = path.join(SAMPLES_DIR, 'sample-downloaded-clip.mp4');
    const buf = createSampleMp4Buffer();
    fs.writeFileSync(samplePath, buf);
    authorizedVideoPaths.add(samplePath);

    const entry = {
      key: 'sample:demo-short',
      platform: 'yt',
      platformLabel: 'YouTube Short (Sample)',
      id: 'demo-short',
      title: 'General.Utils Media Downloader // Sample MP4 Container Clip',
      author: '@desktop_toolkit',
      url: 'https://www.youtube.com/shorts/jNQXAC9IVRw',
      savedPath: samplePath,
      fileName: path.basename(samplePath),
      formatLabel: '720p MP4',
      sizeBytes: buf.length,
      sizeFormatted: formatByteSize(buf.length),
      durationSeconds: 21,
      durationFormatted: '00:21',
      downloadedAt: new Date().toISOString(),
    };
    recordDownloadHistory(entry);

    return {
      ok: true,
      ...entry,
      previewUrl: pathToFileURL(samplePath).href,
      description: 'Built-in offline sample MP4 container demonstrating the Media Downloader workflow (IG Reel, YT Short/Video, and X.com status video saver).',
      formats: [
        {
          id: 'sample-720p',
          label: 'MP4 Video + Audio // 720p (1280x720) [Sample]',
          shortLabel: '720p MP4',
          ext: 'mp4',
          container: 'MP4',
          kind: 'progressive',
        },
      ],
      history: loadDownloadHistory(),
    };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

ipcMain.handle('downloader:history-list', (event) => {
  assertSender(event);
  return loadDownloadHistory();
});

ipcMain.handle('downloader:history-delete', (event, key) => {
  assertSender(event);
  const k = String(key || '').trim();
  downloadHistoryCache = loadDownloadHistory().filter((item) => item && item.key !== k);
  flushDownloadHistory();
  return loadDownloadHistory();
});

ipcMain.handle('downloader:history-clear', (event) => {
  assertSender(event);
  downloadHistoryCache = [];
  flushDownloadHistory();
  return [];
});

ipcMain.handle('file:show-in-folder', (event, targetPath) => {
  assertSender(event);
  if (typeof targetPath !== 'string' || !targetPath) return false;
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) return false;
  shell.showItemInFolder(resolved);
  return true;
});

// -- IPC Handlers: Devin Sessions (sessions.db browser & Markdown export) --
//
// The user's sessions.db is only ever READ: opened readOnly when it has no
// -wal sibling, otherwise copied to DEVIN_CACHE_ROOT and the copy is opened
// (see lib/devin-sessions.js). Export targets always come from a native
// save dialog -- the renderer never names a write path.

let devinStore = null;
let devinJobAbort = null;   // open (copy) / export-all
let devinFindAbort = null;  // request_id search
let devinSettingsCache = null;

function loadDevinSettings() {
  if (devinSettingsCache) return devinSettingsCache;
  try {
    const raw = JSON.parse(fs.readFileSync(DEVIN_SETTINGS_FILE, 'utf8'));
    devinSettingsCache = {
      lastPath: typeof raw.lastPath === 'string' ? raw.lastPath : '',
      recent: Array.isArray(raw.recent) ? raw.recent.filter((r) => r && typeof r.path === 'string') : [],
    };
  } catch (_) {
    devinSettingsCache = { lastPath: '', recent: [] };
  }
  return devinSettingsCache;
}

function flushDevinSettings() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DEVIN_SETTINGS_FILE, JSON.stringify(loadDevinSettings(), null, 2), 'utf8');
  } catch (err) {
    console.error('[GeneralUtils] failed to write devin settings:', err.message);
  }
}

function rememberDevinPath(summary) {
  const s = loadDevinSettings();
  s.lastPath = summary.path;
  s.recent = [{
    path: summary.path,
    ts: new Date().toISOString(),
    sessions: summary.sessionCount,
    size: summary.size,
  }].concat(s.recent.filter((r) => path.resolve(r.path) !== path.resolve(summary.path))).slice(0, MAX_DEVIN_RECENT);
  flushDevinSettings();
}

function devinRecentList() {
  return loadDevinSettings().recent.map((r) => ({ ...r, exists: fs.existsSync(r.path) }));
}

function closeDevinStore() {
  if (devinStore) {
    devinStore.close();
    devinStore = null;
  }
}

function requireDevinStore() {
  if (!devinStore) throw new Error('Open a Devin sessions.db first.');
  return devinStore;
}

function sendDevinProgress(event, payload) {
  try {
    if (!event.sender.isDestroyed()) event.sender.send('devin:progress', payload);
  } catch (_) {}
}

function beginDevinJob() {
  if (devinJobAbort) {
    try { devinJobAbort.abort(); } catch (_) {}
  }
  devinJobAbort = new AbortController();
  return devinJobAbort.signal;
}

function endDevinJob(signal) {
  if (devinJobAbort && devinJobAbort.signal === signal) devinJobAbort = null;
}

function devinError(err, signal) {
  const canceled = !!((signal && signal.aborted) || (err && (err.canceled || err.name === 'AbortError')));
  return { ok: false, canceled, error: canceled ? 'Cancelled.' : ((err && err.message) || String(err)) };
}

function localDateStamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

ipcMain.handle('devin:state', (event) => {
  assertSender(event);
  const s = loadDevinSettings();
  return {
    lastPath: s.lastPath,
    lastExists: !!(s.lastPath && fs.existsSync(s.lastPath)),
    recent: devinRecentList(),
    open: devinStore ? devinStore.dbSummary() : null,
    defaultTruncate: devinLib.DEFAULT_TRUNCATE,
  };
});

ipcMain.handle('devin:pick', async (event) => {
  assertSender(event);
  const last = loadDevinSettings().lastPath;
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Open a Devin CLI sessions.db',
    defaultPath: last ? path.dirname(last) : undefined,
    properties: ['openFile'],
    filters: [
      { name: 'Devin sessions database (*.db)', extensions: ['db'] },
      { name: 'All Files', extensions: ['*'] },
    ],
  });
  if (canceled || !filePaths || !filePaths.length) return null;
  return filePaths[0];
});

ipcMain.handle('devin:open', async (event, inputPath) => {
  assertSender(event);
  const signal = beginDevinJob();
  if (devinFindAbort) {
    try { devinFindAbort.abort(); } catch (_) {}
    devinFindAbort = null;
  }
  try {
    if (typeof inputPath !== 'string' || !inputPath.trim() || inputPath.length > 4096) {
      throw new Error('Drop a Devin sessions.db (or the folder holding it).');
    }
    closeDevinStore();
    try {
      devinLib.clearCaches(DEVIN_LEGACY_ROOT);   // skips anything another instance holds
      devinLib.cleanupTempRoot(DEVIN_LEGACY_ROOT);
      fs.rmdirSync(DEVIN_LEGACY_ROOT);           // only succeeds once it is empty
    } catch (_) {}
    sendDevinProgress(event, { stage: 'inspect', percent: 2, message: 'Inspecting ' + path.basename(inputPath) + '...' });
    const store = await devinLib.openDevinDb(inputPath, {
      tempRoot: DEVIN_CACHE_ROOT,
      signal,
      onProgress: (p) => sendDevinProgress(event, p),
    });
    if (signal.aborted) {
      store.close();
      throw new Error('Cancelled.');
    }
    devinStore = store;
    const summary = store.dbSummary();
    rememberDevinPath(summary);
    return { ok: true, summary, recent: devinRecentList() };
  } catch (err) {
    return devinError(err, signal);
  } finally {
    endDevinJob(signal);
  }
});

ipcMain.handle('devin:list', (event) => {
  assertSender(event);
  try {
    const store = requireDevinStore();
    return { ok: true, sessions: store.listSessions(), summary: store.dbSummary() };
  } catch (err) {
    return devinError(err);
  }
});

ipcMain.handle('devin:get', (event, { id, branches = false } = {}) => {
  assertSender(event);
  try {
    const detail = requireDevinStore().getSession(String(id || ''), { branches: !!branches });
    return { ok: true, ...devinLib.sessionToView(detail) };
  } catch (err) {
    return devinError(err);
  }
});

ipcMain.handle('devin:find', async (event, query) => {
  assertSender(event);
  if (devinFindAbort) {
    try { devinFindAbort.abort(); } catch (_) {}
  }
  const ctrl = new AbortController();
  devinFindAbort = ctrl;
  try {
    const res = await requireDevinStore().findByRequestId(String(query || ''), {
      signal: ctrl.signal,
      onProgress: (p) => sendDevinProgress(event, p),
    });
    return { ok: true, ...res };
  } catch (err) {
    return devinError(err, ctrl.signal);
  } finally {
    if (devinFindAbort === ctrl) devinFindAbort = null;
  }
});

ipcMain.handle('devin:markdown', (event, { id, options } = {}) => {
  assertSender(event);
  try {
    const store = requireDevinStore();
    const opts = devinLib.normaliseOptions(options);
    const detail = store.getSession(String(id || ''), { branches: opts.allBranches });
    return {
      ok: true,
      markdown: devinLib.renderSessionMarkdown(detail, opts, { source: store.info.source.dbPath }),
      fileName: devinLib.sessionFileName(detail.session),
    };
  } catch (err) {
    return devinError(err);
  }
});

ipcMain.handle('devin:export-one', async (event, { id, options } = {}) => {
  assertSender(event);
  try {
    const store = requireDevinStore();
    const row = store.sessionRow(String(id || ''));
    if (!row) throw new Error('Session not found: ' + id);
    const fileName = devinLib.sessionFileName(store.normaliseSession(row));
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Export this Devin session as Markdown',
      defaultPath: path.join(app.getPath('downloads') || DATA_DIR, fileName),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    const res = await store.exportOne(String(id), filePath, options);
    return { ok: true, ...res };
  } catch (err) {
    return devinError(err);
  }
});

ipcMain.handle('devin:export-all', async (event, options = {}) => {
  assertSender(event);
  let signal = null;
  try {
    const store = requireDevinStore();
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Export ALL Devin sessions to a .zip of Markdown files',
      defaultPath: path.join(app.getPath('downloads') || DATA_DIR, 'devin-sessions-' + localDateStamp() + '.zip'),
      filters: [{ name: 'ZIP archive', extensions: ['zip'] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    signal = beginDevinJob();
    sendDevinProgress(event, { stage: 'export', percent: 1, message: 'Starting export...' });
    const res = await store.exportAll(filePath, options, {
      signal,
      onProgress: (p) => sendDevinProgress(event, p),
    });
    return { ok: true, ...res };
  } catch (err) {
    return devinError(err, signal);
  } finally {
    if (signal) endDevinJob(signal);
  }
});

// scope 'find' stops only a request_id search (editing the filter must
// never cancel a running export); anything else stops everything.
ipcMain.handle('devin:cancel', (event, scope) => {
  assertSender(event);
  const findOnly = scope === 'find';
  let canceled = false;
  for (const ctrl of findOnly ? [devinFindAbort] : [devinJobAbort, devinFindAbort]) {
    if (ctrl) {
      try { ctrl.abort(); } catch (_) {}
      canceled = true;
    }
  }
  if (!findOnly) devinJobAbort = null;
  devinFindAbort = null;
  return { ok: true, canceled };
});

ipcMain.handle('devin:forget-recent', (event, targetPath) => {
  assertSender(event);
  const s = loadDevinSettings();
  const key = path.resolve(String(targetPath || ''));
  s.recent = s.recent.filter((r) => path.resolve(r.path) !== key);
  if (!devinStore || path.resolve(devinStore.info.source.dbPath) !== key) devinLib.removeCacheFor(DEVIN_CACHE_ROOT, key);
  if (s.lastPath && path.resolve(s.lastPath) === key) s.lastPath = s.recent.length ? s.recent[0].path : '';
  flushDevinSettings();
  return devinRecentList();
});

ipcMain.handle('devin:clear-recent', (event) => {
  assertSender(event);
  const s = loadDevinSettings();
  s.recent = [];
  s.lastPath = '';
  flushDevinSettings();
  devinLib.clearCaches(DEVIN_CACHE_ROOT); // skips the copy that is open right now
  return [];
});

