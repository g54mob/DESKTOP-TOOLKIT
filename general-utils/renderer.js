/* --------------------------------------------------------------
   General.Utils -- Electron Renderer
   Utility workbench shell:
     1. YouTube Transcript (URL / ID -> Markdown & Reader)
     2. Video Transcript (Local *.mp4 / *.mkv -> Subtitles & Whisper ASR)
     3. Media Downloader (IG Reel / YT Short & Video / X.com -> MP4)
     4. Devin Sessions (Devin CLI sessions.db -> browse, .md & .zip export)
   -------------------------------------------------------------- */

'use strict';

const $ = (id) => document.getElementById(id);

document.documentElement.dataset.theme = 'dark';

// -- Utility Registry ("a home to lotta utils") ----------------
const UTILITIES = [
  {
    id: 'yt-transcript',
    name: 'YouTube & IG Reel Transcript',
    badge: 'YT / IG REEL',
    deckTitle: 'YOUTUBE & IG REEL TRANSCRIPT // VIDEO TO MARKDOWN',
    icon: 'assets/yt.png',
    desc: 'YouTube URL / ID & Instagram Reel -> Markdown & reader',
    tag: 'READY',
  },
  {
    id: 'video-transcript',
    name: 'Video Transcript (.mp4/.mkv)',
    badge: 'VIDEO TRANSCRIPT',
    deckTitle: 'VIDEO TRANSCRIPT // LOCAL .MP4 & .MKV EXTRACTOR',
    icon: 'assets/video.png',
    desc: 'Local *.mp4 / *.mkv -> Subtitles & Whisper ASR',
    tag: 'READY',
  },
  {
    id: 'media-downloader',
    name: 'Media Downloader (IG/YT/X)',
    badge: 'MEDIA DOWNLOADER',
    deckTitle: 'MEDIA DOWNLOADER // IG REEL, YT SHORT & X.COM VIDEO SAVER',
    icon: 'assets/download.png',
    desc: 'Download IG Reel, YT Short/Video & X.com video to MP4',
    tag: 'READY',
  },
  {
    id: 'devin-sessions',
    name: 'Devin Sessions',
    badge: 'DEVIN SESSIONS',
    deckTitle: 'DEVIN SESSIONS // SESSIONS.DB -> MARKDOWN',
    icon: 'assets/devin.png',
    desc: 'Browse a Devin CLI sessions.db -> .md per session & .zip',
    tag: 'READY',
  },
];

// -- State -----------------------------------------------------
const VIEW_MODES = new Set(['reader', 'markdown', 'split']);
let activeUtilId = localStorage.getItem('gu_util') || 'yt-transcript';
if (!UTILITIES.some((u) => u.id === activeUtilId)) activeUtilId = 'yt-transcript';

let currentView = localStorage.getItem('gu_view') || 'reader';
if (!VIEW_MODES.has(currentView)) currentView = 'reader';

let currentTranscript = null;
let currentDownload = null;
let historyItems = [];
let downloadHistoryItems = [];
let showTimestamps = true;
let groupWindowSec = 30;
let searchQuery = '';
let isBusy = false;
let zoomLevel = 0;
let clearArmedUntil = 0;

// -- DOM References --------------------------------------------
const logoBtn         = $('logo');
const btnSidebar      = $('btn-sidebar');
const activeUtilIco   = $('active-util-ico');
const activeUtilName  = $('active-util-name');
const utilSidebar     = $('util-sidebar');
const sidebarResize   = $('sidebar-resize');
const utilSearch      = $('util-search');
const utilList        = $('util-list');
const utilCount       = $('util-count');
const btnHub          = $('btn-hub');
const histSectionTitle = $('hist-section-title');
const histCount       = $('hist-count');
const btnClearHistory = $('btn-clear-history');
const historyList     = $('history-list');
const sidebarStat     = $('sidebar-stat');

const landing         = $('landing');
const btnHubBack      = $('btn-hub-back');
const hubUrlInput     = $('hub-url-input');
const btnHubFetch     = $('btn-hub-fetch');
const btnHubOpenYt    = $('btn-hub-open-yt');
const btnHubSampleYt  = $('btn-hub-sample-yt');
const btnHubSampleReel = $('btn-hub-sample-reel');
const btnHubBrowseVid = $('btn-hub-browse-video');
const btnHubOpenVid   = $('btn-hub-open-video');
const btnHubSampleMkv = $('btn-hub-sample-mkv');
const btnHubSampleMp4 = $('btn-hub-sample-mp4');
const hubDlUrlInput   = $('hub-dl-url-input');
const btnHubDownload  = $('btn-hub-download');
const btnHubOpenDl    = $('btn-hub-open-dl');
const btnHubSampleDl  = $('btn-hub-sample-dl');
const hubHistCount    = $('hub-hist-count');
const hubHistoryList  = $('hub-history-list');

const tabsEl          = $('tabs');
const groupModeSelect = $('group-mode');
const fontSizeSlider  = $('font-size-slider');
const fontSizeVal     = $('font-size-val');
const btnCopyMd       = $('btn-copy-md');
const btnCopyTxt      = $('btn-copy-txt');
const btnSaveTxt      = $('btn-save-txt');
const btnSaveMd       = $('btn-save-md');

const deckChromeIco   = $('deck-chrome-ico');
const deckChromeTitle = $('deck-chrome-title');
const deckVideoBadge  = $('deck-video-badge');
const ytInputRow      = $('yt-input-row');
const videoInputRow   = $('video-input-row');
const dlInputRow      = $('dl-input-row');

const urlInput        = $('url-input');
const btnPaste        = $('btn-paste');
const btnFetch        = $('btn-fetch');
const fetchBtnIco     = $('fetch-btn-ico');
const fetchBtnLbl     = $('fetch-btn-lbl');
const btnSample       = $('btn-sample');
const btnSampleReel   = $('btn-sample-reel');

const videoPathInput  = $('video-path-input');
const btnVideoBrowse  = $('btn-video-browse');
const videoModeSelect = $('video-mode');
const whisperDeviceSel = $('whisper-device');
const whisperModelSel = $('whisper-model');
const whisperLangSel  = $('whisper-lang');
const btnVideoExtract = $('btn-video-extract');
const videoExtractLbl = $('video-extract-lbl');
const btnSampleMkv    = $('btn-sample-mkv');
const btnSampleMp4    = $('btn-sample-mp4');

const dlUrlInput      = $('dl-url-input');
const btnDlPaste      = $('btn-dl-paste');
const btnDlInspect    = $('btn-dl-inspect');
const dlFormatSelect  = $('dl-format-select');
const btnDlDownload   = $('btn-dl-download');
const dlBtnIco        = $('dl-btn-ico');
const dlBtnLbl        = $('dl-btn-lbl');
const btnDlSaveAs     = $('btn-dl-save-as');
const btnDlSample     = $('btn-dl-sample');

const progressRow     = $('progress-row');
const progressFill    = $('progress-fill');
const progressLabel   = $('progress-label');
const btnCancelJob    = $('btn-cancel-job');

const filterRowLbl    = $('filter-row-lbl');
const filterRowSep    = $('filter-row-sep');
const searchInput     = $('search-input');
const btnClearSearch  = $('btn-clear-search');
const searchCount     = $('search-count');
const btnTimestamps   = $('btn-timestamps');
const statusMsg       = $('status-msg');

const videoMetaStrip  = $('video-meta-strip');
const metaTitle       = $('meta-title');
const metaAuthor      = $('meta-author');
const metaUrl         = $('meta-url');
const metaChips       = $('meta-chips');

const emptyState          = $('empty-state');
const emptyYtBox          = $('empty-yt-box');
const emptyVideoBox       = $('empty-video-box');
const emptyDlBox          = $('empty-dl-box');
const btnEmptyPaste       = $('btn-empty-paste');
const btnEmptySample      = $('btn-empty-sample');
const btnEmptySampleReel  = $('btn-empty-sample-reel');
const videoDropZone       = $('video-drop-zone');
const btnEmptyBrowseVideo = $('btn-empty-browse-video');
const btnEmptySampleMp4   = $('btn-empty-sample-mp4');
const btnEmptySampleMkv   = $('btn-empty-sample-mkv');
const btnEmptyDlPaste     = $('btn-empty-dl-paste');
const btnEmptyDlSample    = $('btn-empty-dl-sample');

const panelReader     = $('panel-reader');
const panelMarkdown   = $('panel-markdown');
const panelSplit      = $('panel-split');
const panelDownloader = $('panel-downloader');
const readerList      = $('reader-list');
const splitReaderList = $('split-reader-list');
const mdEditor        = $('md-editor');
const mdLnums         = $('md-lnums');
const splitEditor     = $('split-editor');
const splitLnums      = $('split-lnums');
const vdivider        = $('vdivider');
const splitLeft       = $('split-left');
const splitRight      = $('split-right');

const dlStageIco          = $('dl-stage-ico');
const dlStageTitle        = $('dl-stage-title');
const dlStageBadge        = $('dl-stage-badge');
const dlVideoPlayer       = $('dl-video-player');
const dlStagePlaceholder  = $('dl-stage-placeholder');
const dlPlaceholderIco    = $('dl-placeholder-ico');
const dlPlaceholderText   = $('dl-placeholder-text');
const dlInfoBadge         = $('dl-info-badge');
const dlPlatformIco       = $('dl-platform-ico');
const dlCardTitle         = $('dl-card-title');
const dlCardAuthor        = $('dl-card-author');
const dlKvPlatform        = $('dl-kv-platform');
const dlKvId              = $('dl-kv-id');
const dlKvDuration        = $('dl-kv-duration');
const dlKvSaved           = $('dl-kv-saved');
const dlKvSize            = $('dl-kv-size');
const btnDlCardSave       = $('btn-dl-card-save');
const dlCardSaveLbl       = $('dl-card-save-lbl');
const btnDlOpenFolder     = $('btn-dl-open-folder');
const btnDlSendTranscript = $('btn-dl-send-to-transcript');
const btnDlCopyUrl        = $('btn-dl-copy-url');
const dlFormatsList       = $('dl-formats-list');
const dlDescBox           = $('dl-desc-box');

const sbUtil          = $('sb-util');
const sbStatus        = $('sb-status');
const sbDevice        = $('sb-device');
const sbCues          = $('sb-cues');
const sbBlocks        = $('sb-blocks');
const sbW             = $('sb-w');
const sbL             = $('sb-l');
const sbC             = $('sb-c');
const sbR             = $('sb-r');
const sbZoomWrap      = $('sb-zoom-wrap');
const sbZoom          = $('sb-zoom');
const sbVideo         = $('sb-video');
const sbView          = $('sb-view');
const toastEl         = $('toast');

// -- Toast & Status Helpers ------------------------------------
let toastTimer = null;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

function setStatus(message, kind) {
  statusMsg.textContent = message || '';
  statusMsg.title = message || '';
  statusMsg.className = kind ? kind : '';
  sbStatus.textContent = kind === 'busy' ? 'working' : (kind === 'err' ? 'error' : (currentTranscript ? 'loaded' : 'ready'));
}

function showProgress(percent, message) {
  progressRow.classList.add('show');
  progressFill.style.width = Math.max(2, Math.min(100, Number(percent) || 0)) + '%';
  progressLabel.textContent = message || 'Working...';
}

function hideProgress() {
  progressRow.classList.remove('show');
  progressFill.style.width = '0%';
}

window.generalUtils.onVideoProgress((info) => {
  if (!info) return;
  showProgress(info.percent || 25, info.message || 'Processing video...');
  setStatus(info.message || 'Processing video...', 'busy');
  if (info.deviceLabel && sbDevice) {
    sbDevice.textContent = info.deviceLabel;
  }
  // Stream partial transcript segments into the Reader/Markdown panels while Whisper is still running
  if (Array.isArray(info.partialSegments) && info.partialSegments.length > 0 && isBusy) {
    currentTranscript = {
      ...(currentTranscript || {}),
      sourceType: activeUtilId === 'video-transcript' ? 'video' : 'ig',
      videoId: (currentTranscript && currentTranscript.videoId) || 'transcribing',
      title: (currentTranscript && currentTranscript.title) ||
        (videoPathInput.value ? videoPathInput.value.split(/[\\/]/).pop() : 'Live Whisper ASR...'),
      author: 'Whisper ASR (Streaming' + (info.deviceLabel ? ' // ' + info.deviceLabel : '') + ')',
      url: videoPathInput.value || urlInput.value || '',
      filePath: videoPathInput.value || null,
      fileName: videoPathInput.value ? videoPathInput.value.split(/[\\/]/).pop() : 'video',
      container: (currentTranscript && currentTranscript.container) || 'Video',
      segments: info.partialSegments,
      segmentCount: info.partialSegments.length,
      wordCount: info.partialSegments.map((s) => s.text).join(' ').split(/\s+/).filter(Boolean).length,
      durationFormatted: info.partialSegments[info.partialSegments.length - 1]?.timestamp || '00:00',
    };
    renderCurrentTranscript();
  }
});

function formatTimestamp(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hh > 0 ? pad(hh) + ':' + pad(mm) + ':' + pad(ss) : pad(mm) + ':' + pad(ss);
}

// -- Active Utility Switching ----------------------------------
function getPlatformIcon(platformOrUrl) {
  const s = String(platformOrUrl || '').toLowerCase();
  if (s === 'ig' || /(?:instagram\.com|instagr\.am)\//i.test(s)) return 'assets/ig.png';
  if (s === 'x' || /(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com)\//i.test(s)) return 'assets/x.png';
  if (s === 'yt' || /(?:youtube\.com|youtu\.be)\//i.test(s)) return 'assets/yt.png';
  return 'assets/download.png';
}

function selectUtility(utilId) {
  const spec = UTILITIES.find((u) => u.id === utilId) || UTILITIES[0];
  activeUtilId = spec.id;
  localStorage.setItem('gu_util', activeUtilId);
  document.body.dataset.util = activeUtilId;

  activeUtilIco.src = spec.icon;
  activeUtilName.textContent = spec.badge;
  deckChromeIco.src = spec.icon;
  deckChromeTitle.textContent = spec.deckTitle;
  sbUtil.textContent = spec.id;

  const isYt = activeUtilId === 'yt-transcript';
  const isVideo = activeUtilId === 'video-transcript';
  const isDl = activeUtilId === 'media-downloader';
  const isDevin = activeUtilId === DEVIN_ID;
  const isPanelUtil = isDl || isDevin;

  ytInputRow.classList.toggle('hidden', !isYt);
  videoInputRow.classList.toggle('hidden', !isVideo);
  if (dlInputRow) dlInputRow.classList.toggle('hidden', !isDl);
  devinInputRow.classList.toggle('hidden', !isDevin);
  devinOptsRow.classList.toggle('hidden', !isDevin);

  emptyYtBox.style.display = isYt ? '' : 'none';
  emptyVideoBox.style.display = isVideo ? '' : 'none';
  if (emptyDlBox) emptyDlBox.style.display = isDl ? '' : 'none';
  emptyDevinBox.style.display = isDevin ? '' : 'none';

  // The shared filter box filters transcript lines, or Devin sessions.
  searchInput.placeholder = isDevin
    ? 'Filter: text or request_id (Ctrl+F)'
    : 'Search transcript lines... (Ctrl+F)';
  searchInput.value = isDevin ? devin.query : searchQuery;
  if (!isDevin) {
    searchInput.disabled = false;
    btnClearSearch.disabled = false;
  }
  searchCount.textContent = '';
  setSbLabels(isDevin ? SB_LABELS_DEVIN : SB_LABELS_DEFAULT);
  devinAutoSidebar();

  // Toggle filter controls vs downloader status line
  if (filterRowLbl) filterRowLbl.textContent = isDl ? 'Status' : 'Filter';
  searchInput.style.display = isDl ? 'none' : '';
  btnClearSearch.style.display = isDl ? 'none' : '';
  searchCount.style.display = isDl ? 'none' : '';
  if (filterRowSep) filterRowSep.style.display = isDl ? 'none' : '';
  btnTimestamps.style.display = isPanelUtil ? 'none' : '';

  tabsEl.style.display = isPanelUtil ? 'none' : '';
  groupModeSelect.style.display = isPanelUtil ? 'none' : '';

  if (isDevin) {
    panelReader.classList.remove('on');
    panelMarkdown.classList.remove('on');
    panelSplit.classList.remove('on');
    if (panelDownloader) panelDownloader.classList.remove('on');
    panelDevin.classList.add('on');
    sbView.textContent = 'devin';
    renderDevinTable();
    renderDevinChrome();
    if (!devin.summary) {
      setStatus('No database open -- drop a sessions.db here or press Ctrl+O.');
    }
  } else if (isDl) {
    panelDevin.classList.remove('on');
    panelReader.classList.remove('on');
    panelMarkdown.classList.remove('on');
    panelSplit.classList.remove('on');
    if (panelDownloader) panelDownloader.classList.add('on');
    sbView.textContent = 'downloader';
    renderCurrentDownload();
    if (!currentDownload) {
      setStatus('Paste an Instagram Reel, YouTube Short/Video, or X.com video link to download.');
    }
  } else {
    panelDevin.classList.remove('on');
    if (panelDownloader) panelDownloader.classList.remove('on');
    setViewMode(currentView);
    renderCurrentTranscript();
    if (!currentTranscript) {
      setStatus(
        isVideo
          ? 'Select or drop a local .mp4 or .mkv file, or click Sample .mkv / Sample .mp4.'
          : 'Paste a YouTube link, Instagram Reel URL, or click Sample YT / Sample Reel.'
      );
    }
  }

  hideHub();
  renderUtilitiesList();
  renderHistory();
}

// -- Grouping & Formatting -------------------------------------
function computeBlocks(segments, windowSec) {
  if (!Array.isArray(segments) || !segments.length) return [];
  if (windowSec <= 0) {
    return segments.map((seg) => ({
      start: seg.offset,
      timestamp: seg.timestamp || formatTimestamp(seg.offset),
      text: seg.text,
      cueCount: 1,
    }));
  }

  const maxChars = windowSec <= 15 ? 280 : (windowSec >= 60 ? 900 : 500);
  const blocks = [];
  let current = null;

  for (const seg of segments) {
    if (!current) {
      current = { start: seg.offset, texts: [seg.text], cueCount: 1 };
      blocks.push(current);
      continue;
    }
    const elapsed = seg.offset + (seg.duration || 0) - current.start;
    const charCount = current.texts.join(' ').length;
    if (elapsed > windowSec || charCount > maxChars) {
      current = { start: seg.offset, texts: [seg.text], cueCount: 1 };
      blocks.push(current);
    } else {
      current.texts.push(seg.text);
      current.cueCount += 1;
    }
  }

  return blocks.map((b) => ({
    start: b.start,
    timestamp: formatTimestamp(b.start),
    text: b.texts.join(' '),
    cueCount: b.cueCount,
  }));
}

function formatMarkdownOutput(data, blocks) {
  if (!data) return '';
  const isLocalVideo = data.sourceType === 'video';
  const isIg = data.sourceType === 'ig';
  const lines = [
    '# ' + (data.title || 'Transcript'),
    '',
    isLocalVideo
      ? '- **Source File:** `' + (data.filePath || data.url || data.title) + '`'
      : '- **Source:** [' + data.url + '](' + data.url + ')',
    isLocalVideo
      ? '- **Container:** `' + (data.container || 'Video') + '`'
      : (isIg ? '- **Reel Shortcode:** `' : '- **Video ID:** `') + data.videoId + '`',
  ];
  if (data.author) {
    lines.push((isLocalVideo ? '- **Extraction:** ' : (isIg ? '- **Creator:** ' : '- **Channel:** ')) + data.author);
  }
  lines.push(
    '- **Generated:** ' + (data.generatedAt || new Date().toISOString()),
    ''
  );
  if (isIg && data.captionText && String(data.captionText).trim()) {
    lines.push(
      '## Post Caption',
      '',
      String(data.captionText).trim(),
      ''
    );
  }
  lines.push(
    '## Transcript',
    ''
  );

  for (const b of blocks) {
    if (showTimestamps) {
      lines.push('**[' + b.timestamp + ']** ' + b.text);
    } else {
      lines.push(b.text);
    }
    lines.push('');
  }

  return lines.join('\n').trim() + '\n';
}

function formatPlainTextOutput(data, blocks) {
  if (!data) return '';
  const lines = [
    data.title || 'Transcript',
    'Source: ' + (data.filePath || data.url || ''),
    '',
  ];
  if (data.sourceType === 'ig' && data.captionText && String(data.captionText).trim()) {
    lines.push('Post Caption: ' + String(data.captionText).trim(), '');
  }
  for (const b of blocks) {
    lines.push(showTimestamps ? '[' + b.timestamp + '] ' + b.text : b.text);
    lines.push('');
  }
  return lines.join('\n').trim() + '\n';
}

// -- Line numbers for Markdown view (wrap-aware) ---------------
const lineWrapProbe = document.createElement('div');
lineWrapProbe.style.cssText =
  'position:fixed;top:-9999px;left:-9999px;visibility:hidden;pointer-events:none;white-space:pre-wrap;word-break:break-word;padding:0;border:0;';
document.body.appendChild(lineWrapProbe);

function updateLineNumbers(textarea, gutter) {
  const text = textarea.value || '';
  const lines = text.split('\n');
  const cs = getComputedStyle(textarea);
  const lh = parseFloat(cs.lineHeight) || 21;
  const padX = (parseFloat(cs.paddingLeft) || 14) + (parseFloat(cs.paddingRight) || 14);
  const availW = Math.max(80, textarea.clientWidth - padX);

  lineWrapProbe.style.width = availW + 'px';
  lineWrapProbe.style.fontFamily = cs.fontFamily;
  lineWrapProbe.style.fontSize = cs.fontSize;
  lineWrapProbe.style.lineHeight = cs.lineHeight;

  const out = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(String(i + 1));
    if (lines[i].length > 0 && textarea.clientWidth > 0) {
      lineWrapProbe.textContent = lines[i];
      const visualRows = Math.max(1, Math.round(lineWrapProbe.offsetHeight / lh));
      for (let r = 1; r < visualRows; r++) out.push('');
    }
  }
  gutter.textContent = out.length ? out.join('\n') : '1';
}

function refreshAllLineNumbers() {
  updateLineNumbers(mdEditor, mdLnums);
  updateLineNumbers(splitEditor, splitLnums);
}

window.addEventListener('resize', refreshAllLineNumbers);

mdEditor.addEventListener('scroll', () => {
  mdLnums.scrollTop = mdEditor.scrollTop;
});
splitEditor.addEventListener('scroll', () => {
  splitLnums.scrollTop = splitEditor.scrollTop;
});

// -- Render Reader DOM safely (no innerHTML with user data) ----
function appendHighlightedText(container, text, query) {
  if (!query) {
    container.textContent = text;
    return;
  }
  const lowerText = text.toLowerCase();
  const lowerQ = query.toLowerCase();
  let start = 0;
  let idx = lowerText.indexOf(lowerQ, start);
  while (idx !== -1) {
    if (idx > start) {
      container.appendChild(document.createTextNode(text.slice(start, idx)));
    }
    const mark = document.createElement('mark');
    mark.className = 'hl';
    mark.textContent = text.slice(idx, idx + query.length);
    container.appendChild(mark);
    start = idx + query.length;
    idx = lowerText.indexOf(lowerQ, start);
  }
  if (start < text.length) {
    container.appendChild(document.createTextNode(text.slice(start)));
  }
}

function buildReaderNodes(targetEl, blocks, query, data) {
  targetEl.textContent = '';
  const frag = document.createDocumentFragment();

  if (!blocks.length) {
    const empty = document.createElement('div');
    empty.className = 'hist-empty';
    empty.textContent = query
      ? 'No transcript blocks match "' + query + '".'
      : 'No transcript blocks available.';
    frag.appendChild(empty);
    targetEl.appendChild(frag);
    return;
  }

  const isLocalVideo = data && data.sourceType === 'video';
  const isIg = data && data.sourceType === 'ig';

  if (isIg && data.captionText && String(data.captionText).trim()) {
    const capText = String(data.captionText).trim();
    if (!query || capText.toLowerCase().includes(query.toLowerCase())) {
      const capRow = document.createElement('div');
      capRow.className = 't-row';

      const capBadge = document.createElement('button');
      capBadge.className = 't-time';
      capBadge.textContent = '[CAPTION]';
      capBadge.title = 'Click to copy Instagram Reel post caption';
      capBadge.addEventListener('click', async () => {
        await window.generalUtils.copyToClipboard(capText);
        toast('\u2713 Reel caption copied');
      });
      capRow.appendChild(capBadge);

      const capDiv = document.createElement('div');
      capDiv.className = 't-text';
      appendHighlightedText(capDiv, capText, query);
      capRow.appendChild(capDiv);

      const copyCapBtn = document.createElement('button');
      copyCapBtn.className = 't-copy';
      copyCapBtn.textContent = 'Copy';
      copyCapBtn.title = 'Copy Reel post caption';
      copyCapBtn.addEventListener('click', async () => {
        await window.generalUtils.copyToClipboard(capText);
        toast('\u2713 Reel caption copied');
      });
      capRow.appendChild(copyCapBtn);

      frag.appendChild(capRow);
    }
  }

  for (const block of blocks) {
    const row = document.createElement('div');
    row.className = 't-row';

    if (showTimestamps) {
      const timeBtn = document.createElement('button');
      timeBtn.className = 't-time';
      timeBtn.textContent = '[' + block.timestamp + ']';
      const sec = Math.max(0, Math.floor(block.start || 0));
      timeBtn.title = isLocalVideo
        ? 'Click to copy timestamp [' + block.timestamp + ']'
        : (isIg
          ? 'Click to copy timestamped Reel quote & URL'
          : 'Click to copy timestamped YouTube link (t=' + sec + 's)');
      timeBtn.addEventListener('click', async () => {
        const copyVal = isLocalVideo
          ? '[' + block.timestamp + '] ' + block.text
          : (isIg
            ? '[' + block.timestamp + '] ' + block.text + ' (' + (data.url || '') + ')'
            : 'https://www.youtube.com/watch?v=' + data.videoId + '&t=' + sec + 's');
        await window.generalUtils.copyToClipboard(copyVal);
        toast('\u2713 Copied at ' + block.timestamp);
      });
      row.appendChild(timeBtn);
    }

    const textDiv = document.createElement('div');
    textDiv.className = 't-text';
    appendHighlightedText(textDiv, block.text, query);
    row.appendChild(textDiv);

    const copyBtn = document.createElement('button');
    copyBtn.className = 't-copy';
    copyBtn.textContent = 'Copy';
    copyBtn.title = 'Copy this block to clipboard';
    copyBtn.addEventListener('click', async () => {
      const line = showTimestamps ? '[' + block.timestamp + '] ' + block.text : block.text;
      await window.generalUtils.copyToClipboard(line);
      toast('\u2713 Block copied');
    });
    row.appendChild(copyBtn);

    frag.appendChild(row);
  }

  targetEl.appendChild(frag);
}

// -- Render Active Transcript ----------------------------------
function renderCurrentTranscript() {
  if (activeUtilId === DEVIN_ID) {
    renderDevinChrome();
    return;
  }
  const hasData = !!currentTranscript;
  btnCopyMd.disabled = !hasData;
  btnCopyTxt.disabled = !hasData;
  btnSaveTxt.disabled = !hasData;
  btnSaveMd.disabled = !hasData;
  emptyState.classList.toggle('hidden', hasData);

  if (!hasData) {
    videoMetaStrip.classList.remove('show');
    deckVideoBadge.textContent = 'READY';
    searchCount.textContent = '';
    sbCues.textContent = '0';
    sbBlocks.textContent = '0';
    sbW.textContent = '0';
    sbL.textContent = '0';
    sbC.textContent = '0';
    sbR.textContent = '\u2014';
    sbVideo.textContent = 'none';
    return;
  }

  const allBlocks = computeBlocks(currentTranscript.segments || [], groupWindowSec);
  const q = searchQuery.trim();
  const filteredBlocks = q
    ? allBlocks.filter((b) => b.text.toLowerCase().includes(q.toLowerCase()) || b.timestamp.includes(q))
    : allBlocks;

  if (q) {
    searchCount.textContent = filteredBlocks.length + ' / ' + allBlocks.length + ' blocks';
  } else {
    searchCount.textContent = allBlocks.length + ' blocks';
  }

  const mdText = formatMarkdownOutput(currentTranscript, filteredBlocks);
  mdEditor.value = mdText;
  splitEditor.value = mdText;
  refreshAllLineNumbers();

  buildReaderNodes(readerList, filteredBlocks, q, currentTranscript);
  buildReaderNodes(splitReaderList, filteredBlocks, q, currentTranscript);

  // Metadata strip
  const isLocalVideo = currentTranscript.sourceType === 'video';
  const isIg = currentTranscript.sourceType === 'ig';
  if (activeUtilId === 'yt-transcript') {
    const ico = isIg ? 'assets/ig.png' : 'assets/yt.png';
    deckChromeIco.src = ico;
    activeUtilIco.src = ico;
    if (fetchBtnIco) fetchBtnIco.src = ico;
  }
  videoMetaStrip.classList.add('show');
  metaTitle.textContent = currentTranscript.title || currentTranscript.videoId;
  metaAuthor.textContent = currentTranscript.author
    ? (isLocalVideo ? currentTranscript.author : ('by ' + currentTranscript.author))
    : '';
  metaUrl.textContent = isLocalVideo
    ? (currentTranscript.container || 'Local Video')
    : (currentTranscript.url || '');
  metaUrl.title = isLocalVideo
    ? (currentTranscript.filePath || currentTranscript.title || '')
    : (isIg ? 'Open Reel on Instagram in browser' : 'Open video on YouTube in browser');

  deckVideoBadge.textContent = (isLocalVideo
    ? (currentTranscript.container || 'VIDEO')
    : ((isIg ? 'REEL: ' : 'ID: ') + currentTranscript.videoId)) +
    ' // ' + (currentTranscript.durationFormatted || '00:00');

  metaChips.textContent = '';
  const words = currentTranscript.wordCount || 0;
  const readMins = Math.max(1, Math.ceil(words / 200));
  const chipSpecs = [
    ['Duration', currentTranscript.durationFormatted || '00:00'],
    ['Cues', String((currentTranscript.segments || []).length)],
    ['Blocks', String(allBlocks.length)],
    ['Words', words.toLocaleString()],
    ['Read', readMins + 'm'],
  ];
  if (isLocalVideo && Array.isArray(currentTranscript.tracks) && currentTranscript.tracks.length) {
    chipSpecs.unshift(['Tracks', String(currentTranscript.tracks.length)]);
  }
  if (currentTranscript.deviceLabel) {
    chipSpecs.unshift(['Compute', currentTranscript.deviceLabel]);
    if (sbDevice) sbDevice.textContent = currentTranscript.deviceLabel;
  }
  for (const [label, val] of chipSpecs) {
    const chip = document.createElement('span');
    chip.className = 'meta-chip';
    const b = document.createElement('b');
    b.textContent = val;
    chip.appendChild(document.createTextNode(label + ': '));
    chip.appendChild(b);
    metaChips.appendChild(chip);
  }

  // Status bar metrics
  const linesCount = mdText ? mdText.split('\n').length : 0;
  sbCues.textContent = String((currentTranscript.segments || []).length);
  sbBlocks.textContent = String(allBlocks.length);
  sbW.textContent = String(words);
  sbL.textContent = String(linesCount);
  sbC.textContent = String(mdText.length);
  sbR.textContent = readMins + ' min';
  sbVideo.textContent = isLocalVideo ? (currentTranscript.fileName || 'video') : currentTranscript.videoId;
}

// -- Render Utilities Sidebar & History ------------------------
function renderUtilitiesList() {
  const q = (utilSearch.value || '').trim().toLowerCase();
  utilList.textContent = '';
  const matched = UTILITIES.filter((u) =>
    !q || u.name.toLowerCase().includes(q) || u.desc.toLowerCase().includes(q) || u.id.includes(q)
  );
  utilCount.textContent = matched.length + (matched.length === 1 ? ' active' : ' active');

  for (const util of matched) {
    const btn = document.createElement('button');
    btn.className = 'util-item' + (util.id === activeUtilId && landing.classList.contains('hidden') ? ' active' : '');
    btn.dataset.utilId = util.id;
    const img = document.createElement('img');
    img.src = util.icon;
    img.alt = '';
    const info = document.createElement('div');
    info.className = 'util-item-info';
    const nm = document.createElement('div');
    nm.className = 'util-item-name';
    nm.textContent = util.name;
    const desc = document.createElement('div');
    desc.className = 'util-item-desc';
    desc.textContent = util.desc;
    info.appendChild(nm);
    info.appendChild(desc);

    const tag = document.createElement('span');
    tag.className = 'util-item-tag';
    tag.textContent = util.tag;

    btn.appendChild(img);
    btn.appendChild(info);
    btn.appendChild(tag);
    btn.addEventListener('click', () => selectUtility(util.id));
    utilList.appendChild(btn);
  }
}

function buildHistoryListDom(container, items) {
  container.textContent = '';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'hist-empty';
    empty.textContent = 'No transcripts extracted yet. Use YT Transcript or Video Transcript (.mp4/.mkv).';
    container.appendChild(empty);
    return;
  }

  for (const item of items) {
    const isVideo = item.sourceType === 'video';
    const isIg = item.sourceType === 'ig';
    const row = document.createElement('div');
    row.className = 'hist-row' + (currentTranscript && currentTranscript.videoId === item.videoId ? ' active' : '');
    const img = document.createElement('img');
    img.src = isVideo ? 'assets/video.png' : (isIg ? 'assets/ig.png' : 'assets/yt.png');
    img.alt = '';

    const info = document.createElement('div');
    info.className = 'hist-info';
    const title = document.createElement('div');
    title.className = 'hist-title';
    title.textContent = item.title || item.videoId;
    const meta = document.createElement('div');
    meta.className = 'hist-meta';
    const srcTag = isVideo ? (item.container || 'VIDEO') : (isIg ? ('REEL:' + item.videoId) : item.videoId);
    meta.textContent = srcTag + ' \u00B7 ' + (item.durationFormatted || '00:00') + ' \u00B7 ' + (item.wordCount || 0) + ' words';
    info.appendChild(title);
    info.appendChild(meta);

    const delBtn = document.createElement('button');
    delBtn.className = 'hist-del';
    delBtn.textContent = '\u00D7';
    delBtn.title = 'Forget this transcript';
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      historyItems = await window.generalUtils.deleteHistoryItem(item.videoId);
      renderHistory();
      toast('Removed from history');
    });

    row.appendChild(img);
    row.appendChild(info);
    row.appendChild(delBtn);

    row.addEventListener('click', async () => {
      const res = await window.generalUtils.getHistoryItem(item.videoId);
      if (res && res.ok) {
        currentTranscript = res;
        if (res.sourceType === 'video') {
          selectUtility('video-transcript');
          videoPathInput.value = res.filePath || res.title || '';
        } else {
          selectUtility('yt-transcript');
          urlInput.value = res.url || res.videoId;
        }
        renderCurrentTranscript();
        renderHistory();
        setStatus('Loaded "' + (res.title || res.videoId) + '" from history.', 'ok');
      }
    });

    container.appendChild(row);
  }
}

function buildDownloadHistoryListDom(container, items) {
  container.textContent = '';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'hist-empty';
    empty.textContent = 'No videos downloaded yet. Paste an IG Reel, YouTube Short/Video, or X.com link.';
    container.appendChild(empty);
    return;
  }

  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'hist-row' + (currentDownload && currentDownload.key === item.key ? ' active' : '');
    const img = document.createElement('img');
    img.src = getPlatformIcon(item.platform || item.url);
    img.alt = '';

    const info = document.createElement('div');
    info.className = 'hist-info';
    const title = document.createElement('div');
    title.className = 'hist-title';
    title.textContent = item.title || item.fileName || item.id;
    const meta = document.createElement('div');
    meta.className = 'hist-meta';
    const pTag = (item.platform || 'VID').toUpperCase();
    meta.textContent = pTag + ' \u00B7 ' + (item.formatLabel || 'MP4') +
      (item.sizeFormatted ? ' \u00B7 ' + item.sizeFormatted : '') +
      (item.durationFormatted ? ' \u00B7 ' + item.durationFormatted : '');
    info.appendChild(title);
    info.appendChild(meta);

    const delBtn = document.createElement('button');
    delBtn.className = 'hist-del';
    delBtn.textContent = '\u00D7';
    delBtn.title = 'Remove from download history';
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      downloadHistoryItems = await window.generalUtils.deleteDownloadHistoryItem(item.key);
      renderHistory();
      toast('Removed from download history');
    });

    row.appendChild(img);
    row.appendChild(info);
    row.appendChild(delBtn);

    row.addEventListener('click', () => {
      selectUtility('media-downloader');
      currentDownload = {
        ...item,
        previewUrl: item.savedPath ? ('file:///' + item.savedPath.replace(/\\/g, '/')) : null,
      };
      if (dlUrlInput) dlUrlInput.value = item.url || '';
      renderCurrentDownload();
      renderHistory();
      setStatus('Loaded "' + (item.title || item.fileName) + '" from download history.', 'ok');
    });

    container.appendChild(row);
  }
}

function renderHistory() {
  if (activeUtilId === DEVIN_ID) {
    if (histSectionTitle) histSectionTitle.textContent = 'Recent Databases';
    histCount.textContent = String(devin.recent.length);
    hubHistCount.textContent = historyItems.length + ' saved';
    btnClearHistory.disabled = devin.recent.length === 0;
    if (devin.recent.length === 0) {
      btnClearHistory.classList.remove('armed');
      btnClearHistory.textContent = 'Clear';
    }
    sidebarStat.textContent = UTILITIES.length + ' utilities \u00B7 ' + (historyItems.length + downloadHistoryItems.length) + ' cached';
    buildDevinRecentDom(historyList);
    buildHistoryListDom(hubHistoryList, historyItems);
    return;
  }
  const isDl = activeUtilId === 'media-downloader';
  const activeList = isDl ? downloadHistoryItems : historyItems;
  if (histSectionTitle) {
    histSectionTitle.textContent = isDl ? 'Recent Downloads' : 'Recent Transcripts';
  }
  histCount.textContent = String(activeList.length);
  hubHistCount.textContent = historyItems.length + ' saved';
  btnClearHistory.disabled = activeList.length === 0;
  if (activeList.length === 0) {
    btnClearHistory.classList.remove('armed');
    btnClearHistory.textContent = 'Clear';
  }
  const totalCached = historyItems.length + downloadHistoryItems.length;
  sidebarStat.textContent = UTILITIES.length + ' utilities \u00B7 ' + totalCached + ' cached';
  if (isDl) {
    buildDownloadHistoryListDom(historyList, downloadHistoryItems);
  } else {
    buildHistoryListDom(historyList, historyItems);
  }
  buildHistoryListDom(hubHistoryList, historyItems);
}

// -- View Mode Switching (Reader / Markdown / Split) -----------
function setViewMode(mode) {
  if (!VIEW_MODES.has(mode)) return;
  currentView = mode;
  localStorage.setItem('gu_view', mode);
  for (const btn of tabsEl.querySelectorAll('.t-btn')) {
    btn.classList.toggle('on', btn.dataset.tab === mode);
  }
  panelReader.classList.toggle('on', mode === 'reader');
  panelMarkdown.classList.toggle('on', mode === 'markdown');
  panelSplit.classList.toggle('on', mode === 'split');
  sbView.textContent = mode;
  refreshAllLineNumbers();
}

tabsEl.addEventListener('click', (e) => {
  const btn = e.target.closest('.t-btn');
  if (!btn) return;
  hideHub();
  setViewMode(btn.dataset.tab);
});

// -- Utility Hub Toggle ----------------------------------------
function showHub() {
  landing.classList.remove('hidden');
  renderUtilitiesList();
}

function hideHub() {
  landing.classList.add('hidden');
  renderUtilitiesList();
}

function toggleHub() {
  if (landing.classList.contains('hidden')) showHub();
  else hideHub();
}

logoBtn.addEventListener('click', toggleHub);
btnHub.addEventListener('click', showHub);
btnHubBack.addEventListener('click', hideHub);

btnHubOpenYt.addEventListener('click', () => {
  selectUtility('yt-transcript');
  urlInput.focus();
});
btnHubOpenVid.addEventListener('click', () => {
  selectUtility('video-transcript');
  videoPathInput.focus();
});
if (btnHubOpenDl) {
  btnHubOpenDl.addEventListener('click', () => {
    selectUtility('media-downloader');
    if (dlUrlInput) dlUrlInput.focus();
  });
}

// -- Busy Lock -------------------------------------------------
const ENGLISH_ONLY_MODELS = new Set([
  'moonshine-base',
  'distil-small.en',
  'distil-large-v3.5',
  'whisper-tiny.en',
  'whisper-base.en',
  'whisper-small.en',
]);

function upgradeToMultilingualModel(modelKey) {
  if (!ENGLISH_ONLY_MODELS.has(modelKey)) return modelKey;
  if (modelKey === 'distil-large-v3.5' || modelKey === 'distil-small.en' || modelKey === 'whisper-small.en') {
    return 'lite-whisper-turbo';
  }
  if (modelKey === 'moonshine-base' || modelKey === 'whisper-base.en') {
    return 'whisper-base';
  }
  if (modelKey === 'whisper-tiny.en') {
    return 'whisper-tiny';
  }
  return 'lite-whisper-turbo';
}

function getWhisperRunSettings() {
  const device = (whisperDeviceSel && whisperDeviceSel.value) || 'auto';
  const rawLang = (whisperLangSel && whisperLangSel.value) || 'en';
  const isTranslate = rawLang === 'translate';
  const language = isTranslate ? 'auto' : rawLang;
  const task = isTranslate ? 'translate' : 'transcribe';
  let modelKey = (whisperModelSel && whisperModelSel.value) || 'distil-small.en';

  // If user selected a non-English language or translation, automatically upgrade
  // an English-only model to a multilingual counterpart so Whisper can handle it.
  if (language !== 'en' && ENGLISH_ONLY_MODELS.has(modelKey)) {
    modelKey = upgradeToMultilingualModel(modelKey);
    if (whisperModelSel) whisperModelSel.value = modelKey;
  }

  return { modelKey, device, language, task };
}

function updateSbDeviceBadge() {
  if (!sbDevice || !whisperDeviceSel) return;
  const val = whisperDeviceSel.value || 'auto';
  const map = {
    auto: 'Auto GPU/CPU',
    gpu: 'GPU (DirectML)',
    dml: 'GPU DirectML',
    webgpu: 'GPU WebGPU',
    cuda: 'GPU CUDA',
    cpu: 'CPU (int8)',
  };
  sbDevice.textContent = map[val] || val;
}

if (whisperDeviceSel) {
  const savedDev = localStorage.getItem('gu_whisper_device');
  if (savedDev && Array.from(whisperDeviceSel.options).some((o) => o.value === savedDev)) {
    whisperDeviceSel.value = savedDev;
  }
  updateSbDeviceBadge();
  whisperDeviceSel.addEventListener('change', () => {
    localStorage.setItem('gu_whisper_device', whisperDeviceSel.value);
    updateSbDeviceBadge();
  });
}

if (whisperModelSel) {
  const savedMod = localStorage.getItem('gu_whisper_model');
  if (savedMod && Array.from(whisperModelSel.options).some((o) => o.value === savedMod)) {
    whisperModelSel.value = savedMod;
  }
  whisperModelSel.addEventListener('change', () => {
    localStorage.setItem('gu_whisper_model', whisperModelSel.value);
  });
}

if (whisperLangSel) {
  const savedLang = localStorage.getItem('gu_whisper_lang');
  if (savedLang && Array.from(whisperLangSel.options).some((o) => o.value === savedLang)) {
    whisperLangSel.value = savedLang;
  }
  whisperLangSel.addEventListener('change', () => {
    localStorage.setItem('gu_whisper_lang', whisperLangSel.value);
    if (whisperLangSel.value !== 'en' && whisperModelSel && ENGLISH_ONLY_MODELS.has(whisperModelSel.value)) {
      whisperModelSel.value = upgradeToMultilingualModel(whisperModelSel.value);
      localStorage.setItem('gu_whisper_model', whisperModelSel.value);
      toast('Switched to multilingual ASR model (' + whisperModelSel.value + ')');
    }
  });
}

if (btnCancelJob) {
  btnCancelJob.addEventListener('click', async () => {
    if (activeUtilId === DEVIN_ID) {
      const res = await window.generalUtils.devinCancel(isBusy ? 'all' : 'find');
      if (devin.find && devin.find.pending) {
        devin.findSeq += 1;
        devin.find = null;
        renderDevinTable();
      }
      if (!isBusy) hideProgress();
      if (res && res.canceled) {
        setStatus('Cancelled.', 'err');
        toast('Cancelled');
      }
      return;
    }
    if (!isBusy) return;
    if (activeUtilId === 'media-downloader') {
      await window.generalUtils.cancelMediaDownload();
      setBusyState(false);
      setStatus('Download cancelled.', 'err');
      toast('Download cancelled');
      return;
    }
    await window.generalUtils.cancelVideoJob();
    setBusyState(false);
    setStatus('Transcription cancelled.', 'err');
    toast('Cancelled');
  });
}

function setBusyState(busy, label) {
  isBusy = busy;
  btnFetch.disabled = busy;
  btnSample.disabled = busy;
  if (btnSampleReel) btnSampleReel.disabled = busy;
  urlInput.disabled = busy;
  btnVideoExtract.disabled = busy;
  btnVideoBrowse.disabled = busy;
  btnSampleMkv.disabled = busy;
  btnSampleMp4.disabled = busy;
  videoPathInput.disabled = busy;
  if (whisperDeviceSel) whisperDeviceSel.disabled = busy;
  if (whisperModelSel) whisperModelSel.disabled = busy;
  if (whisperLangSel) whisperLangSel.disabled = busy;
  if (videoModeSelect) videoModeSelect.disabled = busy;

  if (dlUrlInput) dlUrlInput.disabled = busy;
  if (btnDlPaste) btnDlPaste.disabled = busy;
  if (btnDlInspect) btnDlInspect.disabled = busy;
  if (dlFormatSelect) dlFormatSelect.disabled = busy;
  if (btnDlDownload) btnDlDownload.disabled = busy;
  if (btnDlSaveAs) btnDlSaveAs.disabled = busy;
  if (btnDlSample) btnDlSample.disabled = busy;
  if (btnDlCardSave) btnDlCardSave.disabled = busy;

  fetchBtnLbl.textContent = busy && activeUtilId === 'yt-transcript' ? (label || 'Fetching\u2026') : 'Get Transcript';
  videoExtractLbl.textContent = busy && activeUtilId === 'video-transcript' ? (label || 'Extracting\u2026') : 'Extract';
  if (dlBtnLbl) {
    dlBtnLbl.textContent = busy && activeUtilId === 'media-downloader' ? (label || 'Working\u2026') : 'Download MP4';
  }
  document.body.style.cursor = busy ? 'var(--cursor-wait)' : '';
  if (!busy) hideProgress();
}

async function decodeAudioBytesTo16kMono(rawBytes, statusPrefix) {
  const arrayBuffer = rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength);

  showProgress(38, statusPrefix || 'Decoding audio track via Chromium Web Audio...');
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(arrayBuffer);
  } finally {
    try { await ctx.close(); } catch (_) {}
  }

  showProgress(48, 'Resampling audio to 16 kHz mono PCM...');
  const targetRate = 16000;
  const frameCount = Math.max(1, Math.ceil(decoded.duration * targetRate));
  const offline = new OfflineAudioContext(1, frameCount, targetRate);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start(0);
  const rendered = await offline.startRendering();
  return rendered.getChannelData(0);
}

// -- Module 1: YouTube & Instagram Reel Transcript Fetching ----
async function doFetchTranscript(rawUrl) {
  const target = String(rawUrl != null ? rawUrl : urlInput.value).trim();
  if (!target) {
    setStatus('Paste a YouTube video link/ID or Instagram Reel URL first.', 'err');
    urlInput.focus();
    return;
  }

  const looksIg = /(?:instagram\.com|instagr\.am)\//i.test(target);
  selectUtility('yt-transcript');
  if (fetchBtnIco) fetchBtnIco.src = looksIg ? 'assets/ig.png' : 'assets/yt.png';
  setBusyState(true, 'Fetching\u2026');
  if (looksIg) {
    showProgress(12, 'Fetching Instagram Reel metadata & audio stream...');
    setStatus('Fetching Instagram Reel metadata & stream\u2026', 'busy');
  } else {
    setStatus('Fetching transcript from YouTube\u2026', 'busy');
  }

  try {
    const result = await window.generalUtils.fetchTranscript(target);
    if (!result || !result.ok) {
      setBusyState(false);
      setStatus((result && result.error) || 'Could not fetch transcript.', 'err');
      return;
    }

    if (result.needsAudioDecode && result.sourceType === 'ig') {
      let pcm16k = new Float32Array(0);
      try {
        pcm16k = await decodeAudioBytesTo16kMono(
          result.mediaBytes,
          'Decoding Instagram Reel audio track via Chromium Web Audio...'
        );
      } catch (_firstDecodeErr) {
        if (result.hasFallbackVideo) {
          try {
            const fallbackBytes = await window.generalUtils.downloadIgFallback(result.shortcode);
            pcm16k = await decodeAudioBytesTo16kMono(
              fallbackBytes,
              'Decoding Instagram Reel progressive MP4 audio...'
            );
          } catch (_) {}
        }
      }

      const { modelKey, device, language, task } = getWhisperRunSettings();
      const step2 = await window.generalUtils.transcribeIgPcm({
        shortcode: result.shortcode,
        pcm: pcm16k,
        modelKey,
        device,
        language,
        task,
      });
      setBusyState(false);

      if (!step2 || !step2.ok) {
        setStatus((step2 && step2.error) || 'Could not transcribe Instagram Reel.', 'err');
        return;
      }

      currentTranscript = step2;
      urlInput.value = step2.url || target;
      if (Array.isArray(step2.history)) {
        historyItems = step2.history;
      }
      renderCurrentTranscript();
      renderHistory();
      setStatus(
        '\u2713 Instagram Reel transcript ready (' + step2.segmentCount + ' cues, ' + step2.wordCount + ' words).',
        'ok'
      );
      toast('\u2713 Instagram Reel transcript ready');
      return;
    }

    setBusyState(false);
    currentTranscript = result;
    if (Array.isArray(result.history)) {
      historyItems = result.history;
    }
    renderCurrentTranscript();
    renderHistory();
    setStatus('\u2713 Transcript ready (' + result.segmentCount + ' cues, ' + result.wordCount + ' words).', 'ok');
  } catch (err) {
    setBusyState(false);
    setStatus(err.message || String(err), 'err');
  }
}

async function doLoadSampleYt() {
  selectUtility('yt-transcript');
  setBusyState(true, 'Loading\u2026');
  setStatus('Loading sample YouTube transcript\u2026', 'busy');
  const result = await window.generalUtils.loadSampleTranscript('yt');
  setBusyState(false);
  if (result && result.ok) {
    currentTranscript = result;
    urlInput.value = result.url;
    if (Array.isArray(result.history)) {
      historyItems = result.history;
    }
    renderCurrentTranscript();
    renderHistory();
    setStatus('\u2713 Loaded sample YouTube transcript (' + result.segmentCount + ' cues).', 'ok');
    toast('\u2713 Sample YouTube transcript loaded');
  }
}

async function doLoadSampleReel() {
  selectUtility('yt-transcript');
  setBusyState(true, 'Loading\u2026');
  setStatus('Loading sample Instagram Reel transcript\u2026', 'busy');
  const result = await window.generalUtils.loadSampleTranscript('ig');
  setBusyState(false);
  if (result && result.ok) {
    currentTranscript = result;
    urlInput.value = result.url;
    if (Array.isArray(result.history)) {
      historyItems = result.history;
    }
    renderCurrentTranscript();
    renderHistory();
    setStatus('\u2713 Loaded sample Instagram Reel transcript (' + result.segmentCount + ' cues).', 'ok');
    toast('\u2713 Sample Instagram Reel loaded');
  }
}

// -- Module 2: Local Video (.mp4 / .mkv) Extraction ------------
async function decodeVideoAudioTo16kMono(filePath, audioWindowCount = 0) {
  const count = Number(audioWindowCount) || 0;
  if (count > 0) {
    const chunks = [];
    let totalSamples = 0;
    for (let i = 0; i < count; i++) {
      const pct = Math.round(22 + (i / count) * 26);
      const label = count > 1
        ? 'Demuxing & decoding MP4 audio window [' + (i + 1) + '/' + count + '] via Chromium Web Audio...'
        : 'Demuxing & decoding MP4 audio track via Chromium Web Audio...';
      showProgress(pct, label);
      setStatus(label, 'busy');
      const winBytes = await window.generalUtils.readVideoAudioWindow({
        filePath,
        windowIndex: i,
      });
      const pcmPart = await decodeAudioBytesTo16kMono(winBytes, label);
      chunks.push(pcmPart);
      totalSamples += pcmPart.length;
    }
    if (chunks.length === 1) return chunks[0];
    const combined = new Float32Array(totalSamples);
    let offset = 0;
    for (const part of chunks) {
      combined.set(part, offset);
      offset += part.length;
    }
    return combined;
  }

  showProgress(28, 'Reading video stream for audio decode...');
  const rawBytes = await window.generalUtils.readVideoBytes(filePath);
  return decodeAudioBytesTo16kMono(rawBytes, 'Decoding audio track via Chromium Web Audio...');
}

async function doExtractVideo(rawPath) {
  const filePath = String(rawPath != null ? rawPath : videoPathInput.value).trim();
  if (!filePath) {
    setStatus('Select or drop a local .mp4 or .mkv file first.', 'err');
    videoPathInput.focus();
    return;
  }

  selectUtility('video-transcript');
  videoPathInput.value = filePath;
  const mode = videoModeSelect.value || 'auto';
  const { modelKey, device, language, task } = getWhisperRunSettings();

  setBusyState(true, 'Extracting\u2026');
  showProgress(10, 'Inspecting video container...');
  setStatus('Inspecting ' + filePath.split(/[\\/]/).pop() + '\u2026', 'busy');

  try {
    const step1 = await window.generalUtils.extractVideoTranscript({
      filePath,
      mode,
      modelKey,
      device,
      language,
      task,
    });
    if (!step1 || !step1.ok) {
      setBusyState(false);
      setStatus((step1 && step1.error) || 'Could not extract transcript from video.', 'err');
      return;
    }

    if (!step1.needsAudioDecode) {
      setBusyState(false);
      currentTranscript = step1;
      if (Array.isArray(step1.history)) historyItems = step1.history;
      renderCurrentTranscript();
      renderHistory();
      setStatus(
        '\u2713 Extracted ' + step1.segmentCount + ' cues from ' + (step1.method || 'container') +
          (step1.deviceLabel ? ' [' + step1.deviceLabel + ']' : '') + '.',
        'ok'
      );
      toast('\u2713 Video transcript ready');
      return;
    }

    // Tier 2 (Web Audio fallback when FFmpeg is not installed): Decode audio track to 16 kHz mono Float32Array + run Whisper ASR
    let pcm16k;
    try {
      pcm16k = await decodeVideoAudioTo16kMono(step1.filePath, step1.audioWindowCount);
    } catch (decodeErr) {
      setBusyState(false);
      setStatus(
        'No subtitle track found, and audio track could not be decoded (' +
          (decodeErr.message || 'unsupported audio codec') + ').',
        'err'
      );
      return;
    }

    const step2 = await window.generalUtils.transcribeVideoPcm({
      pcm: pcm16k,
      filePath: step1.filePath,
      fileName: step1.fileName,
      container: step1.container,
      durationSeconds: step1.durationSeconds,
      tracks: step1.tracks,
      modelKey,
      device,
      language,
      task,
    });

    setBusyState(false);
    if (!step2 || !step2.ok) {
      setStatus((step2 && step2.error) || 'Whisper speech-to-text failed.', 'err');
      return;
    }

    currentTranscript = step2;
    if (Array.isArray(step2.history)) historyItems = step2.history;
    renderCurrentTranscript();
    renderHistory();
    setStatus(
      '\u2713 Transcribed ' + step2.segmentCount + ' segments via ' + (step2.author || 'Whisper ASR') + '.',
      'ok'
    );
    toast('\u2713 Whisper ASR transcript ready');
  } catch (err) {
    setBusyState(false);
    setStatus(err.message || String(err), 'err');
  }
}

async function doBrowseVideo() {
  const picked = await window.generalUtils.pickVideoFile();
  if (!picked) return;
  selectUtility('video-transcript');
  videoPathInput.value = picked;
  doExtractVideo(picked);
}

async function doLoadSampleVideo(format = 'mkv') {
  selectUtility('video-transcript');
  setBusyState(true, 'Generating\u2026');
  showProgress(35, 'Generating & parsing sample .' + format + ' container...');
  setStatus('Extracting sample .' + format + ' container\u2026', 'busy');

  const result = await window.generalUtils.loadSampleVideo(format);
  setBusyState(false);
  if (result && result.ok) {
    currentTranscript = result;
    videoPathInput.value = result.filePath || result.fileName;
    if (Array.isArray(result.history)) historyItems = result.history;
    renderCurrentTranscript();
    renderHistory();
    setStatus(
      '\u2713 Extracted ' + result.segmentCount + ' cues from ' + result.fileName + ' (' + result.container + ').',
      'ok'
    );
    toast('\u2713 Sample .' + format.toUpperCase() + ' extracted');
  } else {
    setStatus((result && result.error) || 'Could not load sample video.', 'err');
  }
}

// -- Module 3: Media Downloader (IG Reel, YT Short/Video, X.com) --
window.generalUtils.onDownloaderProgress((info) => {
  if (!info || activeUtilId !== 'media-downloader') return;
  showProgress(info.percent || 30, info.message || 'Downloading media...');
  setStatus(info.message || 'Downloading media...', 'busy');
});

function populateDlFormatSelect(formats, selectedId) {
  if (!dlFormatSelect) return;
  dlFormatSelect.textContent = '';
  if (!Array.isArray(formats) || !formats.length) {
    const opt = document.createElement('option');
    opt.value = 'best';
    opt.textContent = 'Quality: Best MP4 (Video + Audio)';
    dlFormatSelect.appendChild(opt);
    return;
  }
  for (const fmt of formats) {
    const opt = document.createElement('option');
    opt.value = fmt.id;
    opt.textContent = fmt.label || fmt.shortLabel || fmt.id;
    if (selectedId && fmt.id === selectedId) opt.selected = true;
    dlFormatSelect.appendChild(opt);
  }
}

function renderCurrentDownload() {
  if (activeUtilId !== 'media-downloader') return;
  const hasData = !!currentDownload;
  emptyState.classList.toggle('hidden', hasData);
  btnCopyMd.disabled = true;
  btnCopyTxt.disabled = true;
  btnSaveTxt.disabled = true;
  btnSaveMd.disabled = true;

  if (!hasData) {
    videoMetaStrip.classList.remove('show');
    deckVideoBadge.textContent = 'READY';
    if (dlVideoPlayer) {
      dlVideoPlayer.pause();
      dlVideoPlayer.removeAttribute('src');
      dlVideoPlayer.classList.remove('show');
    }
    if (dlStagePlaceholder) dlStagePlaceholder.style.display = '';
    sbVideo.textContent = 'none';
    return;
  }

  const pIcon = getPlatformIcon(currentDownload.platform || currentDownload.url);
  deckChromeIco.src = pIcon;
  activeUtilIco.src = pIcon;
  if (dlBtnIco) dlBtnIco.src = pIcon;
  if (dlPlatformIco) dlPlatformIco.src = pIcon;
  if (dlStageIco) dlStageIco.src = pIcon;
  if (dlPlaceholderIco) dlPlaceholderIco.src = pIcon;

  // Populate top metadata strip
  videoMetaStrip.classList.add('show');
  metaTitle.textContent = currentDownload.title || currentDownload.id || 'Media Stream';
  metaAuthor.textContent = currentDownload.author ? ('by ' + currentDownload.author) : '';
  metaUrl.textContent = currentDownload.url || '';
  metaUrl.title = 'Open original media post in browser';

  deckVideoBadge.textContent = ((currentDownload.platform || 'MEDIA').toUpperCase() + ': ' + (currentDownload.id || '')) +
    (currentDownload.durationFormatted ? (' // ' + currentDownload.durationFormatted) : '');

  metaChips.textContent = '';
  const chips = [
    ['Platform', currentDownload.platformLabel || (currentDownload.platform || 'Video').toUpperCase()],
    ['Duration', currentDownload.durationFormatted || '00:00'],
  ];
  if (currentDownload.formatLabel) chips.push(['Format', currentDownload.formatLabel]);
  if (currentDownload.sizeFormatted) chips.push(['Size', currentDownload.sizeFormatted]);
  for (const [label, val] of chips) {
    const chip = document.createElement('span');
    chip.className = 'meta-chip';
    const b = document.createElement('b');
    b.textContent = val;
    chip.appendChild(document.createTextNode(label + ': '));
    chip.appendChild(b);
    metaChips.appendChild(chip);
  }

  // Populate downloader detail card
  if (dlCardTitle) dlCardTitle.textContent = currentDownload.title || currentDownload.id || 'Media Stream';
  if (dlCardAuthor) dlCardAuthor.textContent = currentDownload.author || '';
  if (dlKvPlatform) dlKvPlatform.textContent = currentDownload.platformLabel || (currentDownload.platform || 'Video').toUpperCase();
  if (dlKvId) dlKvId.textContent = currentDownload.id || '\u2014';
  if (dlKvDuration) dlKvDuration.textContent = currentDownload.durationFormatted || '00:00';
  if (dlKvSaved) dlKvSaved.textContent = currentDownload.savedPath || 'Not downloaded to disk yet (click Download MP4)';
  if (dlKvSize) dlKvSize.textContent = currentDownload.sizeFormatted || '\u2014';
  if (dlDescBox) dlDescBox.textContent = currentDownload.description || '(No caption or description text)';
  if (dlInfoBadge) dlInfoBadge.textContent = currentDownload.formatLabel || 'MP4 / M4A';

  const hasSavedFile = Boolean(currentDownload.savedPath);
  if (btnDlOpenFolder) btnDlOpenFolder.disabled = !hasSavedFile;
  if (btnDlSendTranscript) btnDlSendTranscript.disabled = !hasSavedFile;

  // Video player stage
  if (currentDownload.previewUrl && dlVideoPlayer) {
    if (dlVideoPlayer.getAttribute('src') !== currentDownload.previewUrl) {
      dlVideoPlayer.src = currentDownload.previewUrl;
    }
    dlVideoPlayer.classList.add('show');
    if (dlStagePlaceholder) dlStagePlaceholder.style.display = 'none';
    if (dlStageBadge) dlStageBadge.textContent = currentDownload.formatLabel || 'SAVED MP4';
    if (dlStageTitle) dlStageTitle.textContent = 'LOCAL MP4 PREVIEW // ' + (currentDownload.fileName || currentDownload.id);
  } else {
    if (dlVideoPlayer) {
      dlVideoPlayer.pause();
      dlVideoPlayer.removeAttribute('src');
      dlVideoPlayer.classList.remove('show');
    }
    if (dlStagePlaceholder) dlStagePlaceholder.style.display = '';
    if (dlStageBadge) dlStageBadge.textContent = 'RESOLVED';
    if (dlStageTitle) dlStageTitle.textContent = 'VIDEO PREVIEW STAGE';
  }

  // Formats list inside card
  if (dlFormatsList) {
    dlFormatsList.textContent = '';
    const fmts = Array.isArray(currentDownload.formats) ? currentDownload.formats : [];
    const activeFmtId = (dlFormatSelect && dlFormatSelect.value) || (fmts[0] && fmts[0].id);
    if (!fmts.length) {
      const row = document.createElement('div');
      row.className = 'dl-fmt-row active';
      row.textContent = (currentDownload.formatLabel || 'MP4') +
        (currentDownload.sizeFormatted ? (' // ' + currentDownload.sizeFormatted) : '');
      dlFormatsList.appendChild(row);
    } else {
      for (const fmt of fmts) {
        const row = document.createElement('div');
        row.className = 'dl-fmt-row' + (fmt.id === activeFmtId ? ' active' : '');
        const lbl = document.createElement('span');
        lbl.textContent = fmt.label || fmt.shortLabel || fmt.id;
        const dlBtn = document.createElement('button');
        dlBtn.className = 'sb-mini-btn';
        dlBtn.textContent = 'Download';
        dlBtn.addEventListener('click', () => {
          if (dlFormatSelect) dlFormatSelect.value = fmt.id;
          doDownloadMedia({ formatId: fmt.id, saveAs: false });
        });
        row.appendChild(lbl);
        row.appendChild(dlBtn);
        dlFormatsList.appendChild(row);
      }
    }
  }

  sbVideo.textContent = currentDownload.fileName || currentDownload.id || 'media';
}

async function doInspectMedia(rawUrl) {
  const target = String(rawUrl != null ? rawUrl : (dlUrlInput && dlUrlInput.value) || '').trim();
  if (!target) {
    setStatus('Paste an Instagram Reel, YouTube Short/Video, or X.com video link first.', 'err');
    if (dlUrlInput) dlUrlInput.focus();
    return;
  }

  selectUtility('media-downloader');
  if (dlUrlInput) dlUrlInput.value = target;
  if (dlBtnIco) dlBtnIco.src = getPlatformIcon(target);

  setBusyState(true, 'Inspecting\u2026');
  showProgress(18, 'Resolving media streams & available qualities...');
  setStatus('Resolving media streams for ' + target + '\u2026', 'busy');

  try {
    const res = await window.generalUtils.resolveMediaDownload(target);
    setBusyState(false);
    if (!res || !res.ok) {
      setStatus((res && res.error) || 'Could not resolve media streams.', 'err');
      return;
    }

    currentDownload = res;
    populateDlFormatSelect(res.formats, res.formats && res.formats[0] && res.formats[0].id);
    renderCurrentDownload();
    setStatus(
      '\u2713 Resolved "' + res.title + '" (' + (res.formats ? res.formats.length : 1) + ' formats ready). Click Download MP4.',
      'ok'
    );
    toast('\u2713 Streams resolved (' + res.platformLabel + ')');
  } catch (err) {
    setBusyState(false);
    setStatus(err.message || String(err), 'err');
  }
}

async function doDownloadMedia({ rawUrl, formatId, saveAs = false } = {}) {
  const target = String(
    rawUrl != null
      ? rawUrl
      : ((dlUrlInput && dlUrlInput.value) || (currentDownload && currentDownload.url) || '')
  ).trim();
  if (!target && !(currentDownload && currentDownload.jobKey)) {
    setStatus('Paste an Instagram Reel, YouTube Short/Video, or X.com video URL first.', 'err');
    if (dlUrlInput) dlUrlInput.focus();
    return;
  }

  selectUtility('media-downloader');
  if (target && dlUrlInput) dlUrlInput.value = target;
  if (dlBtnIco) dlBtnIco.src = getPlatformIcon(target || (currentDownload && currentDownload.platform));

  const chosenFormatId = formatId || (dlFormatSelect && dlFormatSelect.value) || undefined;
  const sameUrlAsResolved = currentDownload && currentDownload.jobKey &&
    (!target || target === currentDownload.url || target.includes(currentDownload.id));

  setBusyState(true, 'Downloading\u2026');
  showProgress(14, 'Starting media download...');
  setStatus('Downloading media stream\u2026', 'busy');

  try {
    const res = await window.generalUtils.downloadMedia({
      jobKey: sameUrlAsResolved ? currentDownload.jobKey : undefined,
      url: target,
      formatId: chosenFormatId,
      saveAs,
    });
    setBusyState(false);

    if (res && res.canceled) {
      setStatus('Download cancelled.', 'err');
      return;
    }
    if (!res || !res.ok) {
      setStatus((res && res.error) || 'Media download failed.', 'err');
      return;
    }

    currentDownload = {
      ...(sameUrlAsResolved ? currentDownload : {}),
      ...res,
    };
    if (Array.isArray(res.history)) {
      downloadHistoryItems = res.history;
    }
    renderCurrentDownload();
    renderHistory();
    setStatus(
      '\u2713 Saved "' + res.fileName + '" (' + (res.sizeFormatted || 'MP4') + ') to ' + res.savedPath,
      'ok'
    );
    toast('\u2713 Saved ' + res.fileName);
  } catch (err) {
    setBusyState(false);
    setStatus(err.message || String(err), 'err');
  }
}

async function doLoadSampleDownload() {
  selectUtility('media-downloader');
  setBusyState(true, 'Loading\u2026');
  showProgress(35, 'Generating sample MP4 clip...');
  setStatus('Loading sample downloaded video\u2026', 'busy');

  const res = await window.generalUtils.loadSampleDownload();
  setBusyState(false);
  if (res && res.ok) {
    currentDownload = res;
    if (dlUrlInput) dlUrlInput.value = res.url || '';
    populateDlFormatSelect(res.formats, res.formats && res.formats[0] && res.formats[0].id);
    if (Array.isArray(res.history)) {
      downloadHistoryItems = res.history;
    }
    renderCurrentDownload();
    renderHistory();
    setStatus('\u2713 Loaded sample downloaded clip (' + res.fileName + ').', 'ok');
    toast('\u2713 Sample clip ready');
  } else {
    setStatus((res && res.error) || 'Could not load sample clip.', 'err');
  }
}

// -- Module 4: Devin Sessions (sessions.db -> browse, .md, .zip) --
// The list holds session rows only (cheap); a session's messages are
// fetched when it is selected. The toolbar toggles drive BOTH the view
// and the exports, so what you read is what you export.
const DEVIN_ID = 'devin-sessions';
const DEVIN_OPT_KEYS = ['includeTools', 'includeThinking', 'includeSystem', 'allBranches', 'includeHidden'];
const DEVIN_SORT_KEYS = new Set(['lastActivityAt', 'id', 'title', 'dir', 'model', 'acu', 'nodeCount']);
const DEVIN_ROLES = new Set(['user', 'assistant', 'tool', 'system']);
// A /session-stats request_id: full UUID, or its first 8+ hex digits and a dash.
const DEVIN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f-]{0,27}$/i;
const SB_LABELS_DEFAULT = { cues: 'Cues', blocks: 'Blocks', w: 'Words', l: 'Lines', c: 'Chars', r: 'Read' };
const SB_LABELS_DEVIN = { cues: 'Sessions', blocks: 'Shown', w: 'Main', l: 'Tools', c: 'Tokens', r: 'ACUs' };

const devinInputRow       = $('devin-input-row');
const devinOptsRow        = $('devin-opts-row');
const devinPathInput      = $('devin-path-input');
const btnDevinPick        = $('btn-devin-pick');
const btnDevinReopen      = $('btn-devin-reopen');
const btnDevinExportAll   = $('btn-devin-export-all');
const devinExportAllLbl   = $('devin-export-all-lbl');
const btnDevinShowExport  = $('btn-devin-show-export');
const devinTruncateInput  = $('devin-truncate');
const emptyDevinBox       = $('empty-devin-box');
const devinDropZone       = $('devin-drop-zone');
const btnEmptyDevinPick   = $('btn-empty-devin-pick');
const btnEmptyDevinReopen = $('btn-empty-devin-reopen');
const btnHubDevinPick     = $('btn-hub-devin-pick');
const btnHubOpenDevin     = $('btn-hub-open-devin');
const btnHubDevinReopen   = $('btn-hub-devin-reopen');
const panelDevin          = $('panel-devin');
const devinListPane       = $('devin-list-pane');
const devinDivider        = $('devin-divider');
const devinTableWrap      = $('devin-table-wrap');
const devinTbody          = $('devin-tbody');
const devinListCount      = $('devin-list-count');
const devinListFoot       = $('devin-list-foot');
const devinDetailTitle    = $('devin-detail-title');
const devinDetailBadge    = $('devin-detail-badge');
const devinDetailScroll   = $('devin-detail-scroll');
const devinDetailEmpty    = $('devin-detail-empty');
const devinDetailHead     = $('devin-detail-head');
const devinDTitle         = $('devin-d-title');
const devinDSub           = $('devin-d-sub');
const devinKv             = $('devin-kv');
const devinNote           = $('devin-note');
const btnDevinExportOne   = $('btn-devin-export-one');
const btnDevinCopyMd      = $('btn-devin-copy-md');
const btnDevinCopyId      = $('btn-devin-copy-id');
const btnDevinExpand      = $('btn-devin-expand');
const btnDevinDetails     = $('btn-devin-details');
const DEVIN_DROP_HTML     = $('devin-drop-zone').innerHTML;
const DEVIN_EXPORT_LBL_HTML = $('devin-export-all-lbl').innerHTML;
let devinShowDetails = localStorage.getItem('gu_devin_details2') === '1';
const devinConvoCap       = $('devin-convo-cap');
const devinConvoLbl       = $('devin-convo-lbl');
const devinConvoHint      = $('devin-convo-hint');
const devinConvo          = $('devin-convo');
const sbLabelEls = {
  cues: $('sb-cues-l'), blocks: $('sb-blocks-l'), w: $('sb-w-l'), l: $('sb-l-l'), c: $('sb-c-l'), r: $('sb-r-l'),
};

const devinOpts = (() => {
  const base = {
    includeTools: true, includeThinking: false, includeSystem: false,
    allBranches: false, includeHidden: false, truncate: 2000,
  };
  try {
    const saved = JSON.parse(localStorage.getItem('gu_devin_opts') || '{}');
    for (const k of DEVIN_OPT_KEYS) if (typeof saved[k] === 'boolean') base[k] = saved[k];
    if (Number.isFinite(saved.truncate) && saved.truncate >= 0) base.truncate = Math.floor(saved.truncate);
  } catch (_) {}
  return base;
})();

const devin = {
  summary: null,        // open database (main's dbSummary)
  sessions: [],
  byId: new Map(),
  rows: [],             // filtered + sorted, as drawn
  sortKey: 'lastActivityAt',
  sortDir: -1,
  query: '',
  find: null,           // { query, ids:Set, hits, pending }
  findSeq: 0,
  findTimer: null,
  selectedId: null,
  detail: null,
  detailSeq: 0,
  detailTimer: null,
  hitNodeIds: null,
  recent: [],
  lastPath: '',
  lastExists: false,
  lastExport: null,
  expandAll: false,
};
try {
  const savedSort = JSON.parse(localStorage.getItem('gu_devin_sort') || 'null');
  if (savedSort && DEVIN_SORT_KEYS.has(savedSort.key)) {
    devin.sortKey = savedSort.key;
    devin.sortDir = savedSort.dir === 1 ? 1 : -1;
  }
} catch (_) {}

function saveDevinOpts() {
  localStorage.setItem('gu_devin_opts', JSON.stringify(devinOpts));
}

function devinOptions() {
  return { ...devinOpts };
}

const pad2 = (n) => String(n).padStart(2, '0');
const fmtN = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');

function devinLocal(ms, withSeconds) {
  if (!ms) return '\u2014';
  const d = new Date(ms);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
    pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + (withSeconds ? ':' + pad2(d.getSeconds()) : '');
}

function devinShortTime(sec) {
  if (!sec) return '\u2014';
  const d = new Date(sec * 1000);
  if (d.getFullYear() !== new Date().getFullYear()) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function devinAcu(v) {
  return v == null ? '\u2014' : Number(v).toFixed(3);
}

function devinBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1073741824) return (v / 1073741824).toFixed(2) + ' GB';
  if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB';
  if (v >= 1024) return (v / 1024).toFixed(1) + ' KB';
  return v + ' B';
}

function devinCompact(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e4) return (v / 1e3).toFixed(1) + 'k';
  return fmtN(v);
}

function devinDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return s + 's';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? h + 'h ' + pad2(m) + 'm' : m + 'm ' + pad2(s % 60) + 's';
}

function devinMs(ms) {
  const v = Number(ms) || 0;
  return v >= 1000 ? (v / 1000).toFixed(1) + ' s' : Math.round(v) + ' ms';
}

function devinFirstLine(text, max = 160) {
  const line = String(text || '').split('\n').find((l) => l.trim()) || '';
  return line.trim().slice(0, max);
}

function devinSpan(cls, text) {
  const s = document.createElement('span');
  s.className = cls;
  s.textContent = text;
  return s;
}

// Light Markdown for READING ONLY: fenced code, headings, quotes and
// `inline code`. Exports keep the message text verbatim.
function devinRenderProse(el, text) {
  const lines = String(text).split('\n');
  let para = [];
  const flush = () => {
    if (!para.length) return;
    const p = document.createElement('div');
    p.className = 'dv-p';
    devinInline(p, devinJoinLines(para));
    el.appendChild(p);
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const f = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (f) {
      flush();
      const fence = f[1];
      const body = [];
      i += 1;
      while (i < lines.length) {
        const t = lines[i].trim();
        if (t.length >= fence.length && t[0] === fence[0] && /^[`~]+$/.test(t)) break;
        body.push(lines[i]);
        i += 1;
      }
      i += 1; // closing fence (or end of text)
      const pre = document.createElement('pre');
      pre.className = 'dv-codeblock';
      pre.textContent = body.join('\n');
      el.appendChild(pre);
      continue;
    }
    // GFM pipe table: a "| a | b |" row followed by a "|---|---|" rule.
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      flush();
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        rows.push(lines[i]);
        i += 1;
      }
      const cellsOf = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const table = document.createElement('table');
      table.className = 'dv-mdtable';
      rows.forEach((row, r) => {
        if (r === 1) return; // the --- rule
        const tr = document.createElement('tr');
        for (const cellText of cellsOf(row)) {
          const cell = document.createElement(r === 0 ? 'th' : 'td');
          devinInline(cell, cellText);
          tr.appendChild(cell);
        }
        table.appendChild(tr);
      });
      const wrap = document.createElement('div');
      wrap.className = 'dv-mdtable-wrap';
      wrap.appendChild(table);
      el.appendChild(wrap);
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      const d = document.createElement('div');
      d.className = 'dv-h dv-h' + Math.min(3, h[1].length);
      devinInline(d, h[2]);
      el.appendChild(d);
      i += 1;
      continue;
    }
    if (/^>\s?/.test(line)) {
      flush();
      const quote = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      const d = document.createElement('div');
      d.className = 'dv-quote';
      devinInline(d, devinJoinLines(quote));
      el.appendChild(d);
      continue;
    }
    if (!line.trim()) {
      flush(); // blank line = paragraph break
      i += 1;
      continue;
    }
    para.push(line);
    i += 1;
  }
  flush();
}

// Markdown paragraph rule: a single newline is a space, except before list
// items, indented lines, table rows, or after a hard break (two spaces).
function devinJoinLines(lines) {
  let out = '';
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k];
    if (k === 0) {
      out = line;
      continue;
    }
    const keep = /^\s*([-*+]|\d+[.)])\s/.test(line) || /^(\s{2,}|\t)/.test(line) || /^\s*\|/.test(line) || / {2}$/.test(lines[k - 1]);
    out += keep ? '\n' + line : ' ' + line.trim();
  }
  return out;
}

function devinInline(el, text) {
  for (const part of String(text).split(/(`[^`\n]+`)/)) {
    if (part.length > 2 && part[0] === '`' && part[part.length - 1] === '`') {
      const code = part.slice(1, -1);
      el.appendChild(Object.assign(document.createElement('code'), { className: 'dv-code' + (code.length > 40 ? ' long' : ''), textContent: code }));
    } else if (part) {
      devinAppendHighlighted(el, part, devin.textHl || '');
    }
  }
}

// Meta items are separate spans in a one-line wrapping box: an item that
// does not fit wraps out of sight whole, never cut mid-number.
function devinMetaBox(items) {
  const box = document.createElement('span');
  box.className = 'dv-meta';
  for (const item of items) {
    if (Array.isArray(item)) box.appendChild(devinSpan('dv-meta-item ' + item[1], item[0]));
    else box.appendChild(devinSpan('dv-meta-item', item));
  }
  return box;
}

function devinAppendHighlighted(el, text, q) {
  const s = String(text);
  if (!q) {
    el.appendChild(document.createTextNode(s));
    return;
  }
  const low = s.toLowerCase();
  let at = 0;
  for (let i = low.indexOf(q); i >= 0; i = low.indexOf(q, at)) {
    if (i > at) el.appendChild(document.createTextNode(s.slice(at, i)));
    el.appendChild(Object.assign(document.createElement('mark'), { textContent: s.slice(i, i + q.length) }));
    at = i + q.length;
  }
  if (at < s.length) el.appendChild(document.createTextNode(s.slice(at)));
}

// Tool-argument preview: "command: |" says nothing; show the block's first line.
function devinArgsPreview(text) {
  const lines = String(text || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (/:\s*\|$/.test(line)) {
      const next = (lines.slice(i + 1).find((l) => l.trim()) || '').trim();
      return next.slice(0, 160);
    }
    return line.replace(/^[A-Za-z_][\w.-]*:\s+/, '').slice(0, 160);
  }
  return '';
}

// Expanded tool call: colour each top-level "key:" so the payload scans.
function devinFillKeyed(pre, text) {
  pre.textContent = '';
  for (const line of String(text).split(/(?<=\n)/)) {
    const m = /^([A-Za-z_][\w.-]*):(?=\s|$)/.exec(line);
    if (m) {
      pre.appendChild(Object.assign(document.createElement('span'), { className: 'dv-key', textContent: m[0] }));
      pre.appendChild(document.createTextNode(line.slice(m[0].length)));
    } else {
      pre.appendChild(document.createTextNode(line));
    }
  }
}

// Below ~1150 CSS px the 270 px sidebar starves two panes: fold it while
// Devin Sessions is open, unless the user has toggled it themselves.
let devinSidebarAuto = false;
let devinSidebarUserSet = false;
function devinAutoSidebar() {
  const want = activeUtilId === 'devin-sessions' && window.innerWidth < 1400 && !devinSidebarUserSet;
  if (want && !utilSidebar.classList.contains('collapsed')) {
    utilSidebar.classList.add('collapsed');
    btnSidebar.classList.remove('active');
    devinSidebarAuto = true;
  } else if (!want && devinSidebarAuto) {
    utilSidebar.classList.remove('collapsed');
    devinSidebarAuto = false;
  }
  btnSidebar.classList.toggle('active', !utilSidebar.classList.contains('collapsed'));
}
window.addEventListener('resize', () => devinAutoSidebar());

function setSbLabels(map) {
  for (const k of Object.keys(sbLabelEls)) {
    if (sbLabelEls[k]) sbLabelEls[k].textContent = map[k];
  }
}

// -- Session table ---------------------------------------------
// Activity: date over time (or over the year when it is not this year).
function devinTimeCell(s) {
  const td = document.createElement('td');
  td.className = 'c-time';
  td.title = 'Last activity ' + devinLocal(s.lastActivityAt * 1000, true) + '\nCreated ' + devinLocal(s.createdAt * 1000, true);
  const d = new Date((s.lastActivityAt || 0) * 1000);
  const thisYear = d.getFullYear() === new Date().getFullYear();
  td.appendChild(devinSpan('t1', pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())));
  td.appendChild(devinSpan('t2', thisYear ? pad2(d.getHours()) + ':' + pad2(d.getMinutes()) : String(d.getFullYear())));
  return td;
}

// Session: the title gets the width (it is what identifies a session);
// the slug and match chips ride on a dim second line.
function devinSessionCell(s, hl) {
  const td = document.createElement('td');
  td.className = 'c-title';
  const title = s.title || '(untitled)';
  td.title = title + '\n' + s.id + (s.promptCount ? '\n' + s.promptCount + ' typed prompts' : '');
  const t1 = devinSpan('t1', '');
  const atT = hl ? title.toLowerCase().indexOf(hl) : -1;
  devinAppendHighlighted(t1, title, atT > 22 ? '' : hl);
  const t2 = devinSpan('t2', '');
  if (s.hidden) t2.appendChild(devinSpan('tag-hidden', 'HIDDEN'));
  devinAppendHighlighted(t2, s.id, hl);
  const at = hl ? title.toLowerCase().indexOf(hl) : -1;
  if (at > 22) {
    // The match is past the visible part of the title: show it on line 2.
    const snip = devinSpan('snip', '  \u00B7  \u2026');
    const sp = title.lastIndexOf(' ', at - 1);
    const from = sp >= 0 && at - sp <= 18 ? sp + 1 : Math.max(0, at - 6);
    devinAppendHighlighted(snip, title.slice(from, at + hl.length + 16) + '\u2026', hl);
    t2.appendChild(snip);
  }
  if (hl && !s._hayMeta.includes(hl)) {
    const chip = devinSpan('tag-match', 'in prompts');
    chip.title = 'Matched in the prompts typed in this session';
    t2.appendChild(chip);
  }
  td.appendChild(t1);
  td.appendChild(t2);
  return td;
}

function computeDevinRows() {
  const q = devin.query.trim().toLowerCase();
  const findIds = devin.find ? devin.find.ids : null;
  let rows = devin.sessions.filter((s) => devinOpts.includeHidden || !s.hidden);
  if (q) rows = rows.filter((s) => s._hay.includes(q) || (findIds && findIds.has(s.id)));
  const key = devin.sortKey;
  const dir = devin.sortDir;
  rows.sort((a, b) => {
    const av = a[key];
    const bv = b[key];
    let c;
    if (typeof av === 'string' || typeof bv === 'string') {
      c = String(av || '').localeCompare(String(bv || ''), undefined, { sensitivity: 'base', numeric: true });
    } else {
      c = (av == null ? -1 : av) - (bv == null ? -1 : bv);
    }
    return c * dir || (b.lastActivityAt - a.lastActivityAt);
  });
  devin.rows = rows;
}

function renderDevinTable() {
  computeDevinRows();
  for (const th of panelDevin.querySelectorAll('th[data-sort]')) {
    const on = th.dataset.sort === devin.sortKey;
    th.classList.toggle('sorted', on);
    th.classList.toggle('asc', on && devin.sortDir === 1);
    th.classList.toggle('desc', on && devin.sortDir === -1);
  }

  devinTbody.textContent = '';
  const findIds = devin.find ? devin.find.ids : null;
  const visibleTotal = devin.sessions.filter((s) => devinOpts.includeHidden || !s.hidden).length;
  if (!devin.rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = [...panelDevin.querySelectorAll('thead th')].filter((th) => getComputedStyle(th).display !== 'none').length;
    td.className = 'devin-table-empty';
    if (!devin.summary) td.textContent = 'No database open. Drop a sessions.db here or click Open sessions.db...';
    else if (devin.find && devin.find.pending) {
      const box = document.createElement('div');
      box.className = 'devin-find';
      const line = document.createElement('div');
      line.appendChild(document.createTextNode('Searching every session for request_id '));
      line.appendChild(Object.assign(document.createElement('code'), { textContent: devin.find.query }));
      const track = Object.assign(document.createElement('div'), { className: 'prog-track' });
      const fill = Object.assign(document.createElement('div'), { className: 'prog-fill', id: 'devin-find-fill' });
      fill.style.width = (devin.find.percent || 2) + '%';
      track.appendChild(fill);
      const count = Object.assign(document.createElement('div'), { id: 'devin-find-count', textContent: devin.find.progressText || 'Starting' + '\u2026' });
      const cancel = Object.assign(document.createElement('button'), { className: 'hbtn', textContent: 'Cancel search (Esc)' });
      cancel.addEventListener('click', () => { searchInput.value = ''; onDevinQuery(''); searchInput.focus(); });
      box.append(line, track, count, cancel);
      td.appendChild(box);
      td.classList.add('devin-find-cell');
      td.classList.remove('devin-table-empty');
    }
    else if (devin.query) td.textContent = 'No session matches "' + devin.query + '".';
    else td.textContent = 'This database has no visible sessions' + (devinOpts.includeHidden ? '.' : ' (turn on Hidden to list hidden ones).');
    tr.appendChild(td);
    devinTbody.appendChild(tr);
  } else {
    const frag = document.createDocumentFragment();
    const rawQ = devin.query.trim();
    const hl = rawQ && !DEVIN_UUID_RE.test(rawQ) ? rawQ.toLowerCase() : '';
    for (const s of devin.rows) {
      const tr = document.createElement('tr');
      tr.dataset.id = s.id;
      if (s.id === devin.selectedId) tr.className = 'sel';
      if (findIds && findIds.has(s.id)) tr.classList.add('hit');
      tr.appendChild(devinTimeCell(s));
      tr.appendChild(devinSessionCell(s, hl));
      const cells = [
        ['c-dir', s.dir, s.dir],
        ['c-model', s.model, s.model + (s.agentMode ? ' (' + s.agentMode + ')' : '')],
        ['c-num', devinAcu(s.acu), (s.acu == null ? 'n/a' : s.acu.toFixed(6)) + ' ACUs'],
        ['c-num', fmtN(s.nodeCount), fmtN(s.nodeCount) + ' message nodes (all branches)'],
      ];
      for (const [cls, text, title] of cells) {
        const td = document.createElement('td');
        td.className = cls;
        let shown = text;
        if (hl && cls === 'c-dir') {
          // A match past the visible width would look like a false positive: start the cell near it.
          const at = String(text).toLowerCase().indexOf(hl);
          if (at > 18) shown = '\u2026' + String(text).slice(at - 10);
        }
        devinAppendHighlighted(td, shown, cls === 'c-num' ? '' : hl);
        td.title = title;
        tr.appendChild(td);
      }
      frag.appendChild(tr);
    }
    devinTbody.appendChild(frag);
  }

  const searching = !!(devin.find && devin.find.pending);
  devinListCount.textContent = searching ? 'SEARCHING\u2026' : devin.summary
    ? (devin.rows.length === visibleTotal ? visibleTotal + ' SESSIONS' : devin.rows.length + ' / ' + visibleTotal + ' SESSIONS')
    : 'NO DATABASE';
  $('devin-detail-pane').classList.toggle('dimmed', !!(devin.find && devin.find.pending));
  devinListFoot.textContent = '';
  if (devin.selectedId && devin.rows.some((r) => r.id === devin.selectedId)) requestAnimationFrame(() => devinSelectRow(devin.selectedId));
  if (devin.summary && !searching) {
    const acu = devin.rows.reduce((sum, s) => sum + (s.acu || 0), 0);
    const nodes = devin.rows.reduce((sum, s) => sum + (s.nodeCount || 0), 0);
    const hidden = devin.sessions.filter((s) => s.hidden).length;
    const parts = [['Shown', fmtN(devin.rows.length)], ['ACUs', acu.toFixed(3)], ['Nodes', fmtN(nodes)]];
    if (hidden) parts.push(['Hidden', fmtN(hidden) + (devinOpts.includeHidden ? ' (listed)' : ' (not listed)')]);
    if (devin.selectedId && !devin.rows.some((r) => r.id === devin.selectedId)) parts.push(['Open session', 'not in this list']);
    if (devin.find && !devin.find.pending) {
      // fork copies share the message: count messages, not nodes
      parts.push(['request_id hits', fmtN(new Set(devin.find.hits.map((h) => h.messageId || h.nodeId)).size)]);
    }
    for (const [k, v] of parts) {
      const span = document.createElement('span');
      span.appendChild(document.createTextNode(k + ' '));
      span.appendChild(Object.assign(document.createElement('b'), { textContent: v }));
      devinListFoot.appendChild(span);
    }
  }
  if (activeUtilId === DEVIN_ID) {
    searchCount.textContent = '';
    renderDevinStatusBar();
  }
}

function devinSelectRow(id) {
  for (const tr of devinTbody.querySelectorAll('tr.sel')) tr.classList.remove('sel');
  const tr = id ? devinTbody.querySelector('tr[data-id="' + CSS.escape(id) + '"]') : null;
  if (tr) {
    tr.classList.add('sel');
    const wr = devinTableWrap.getBoundingClientRect();
    const rr = tr.getBoundingClientRect();
    if (rr.top < wr.top + 26 || rr.bottom > wr.bottom) {
      tr.scrollIntoView({ block: 'center' });
      const rowH = tr.offsetHeight || 1;
      devinTableWrap.scrollTop = Math.round(devinTableWrap.scrollTop / rowH) * rowH; // no half rows
    }
  }
}

async function selectDevinSession(id, { hitNodeIds = null, keepScroll = false, delay = 0 } = {}) {
  if (!id || !devin.byId.has(id)) return;
  const changed = id !== devin.selectedId;
  devin.selectedId = id;
  devin.hitNodeIds = hitNodeIds;
  if (changed) devin.expandAll = false;
  devinSelectRow(id);
  if (devin.detailTimer) clearTimeout(devin.detailTimer);
  const seq = ++devin.detailSeq;
  devinDetailBadge.textContent = 'LOADING\u2026';
  if (delay) {
    await new Promise((resolve) => { devin.detailTimer = setTimeout(resolve, delay); });
    if (seq !== devin.detailSeq) return;
  }
  let res;
  try {
    res = await window.generalUtils.devinGet({ id, branches: devinOpts.allBranches });
  } catch (err) {
    res = { ok: false, error: err.message || String(err) };
  }
  if (seq !== devin.detailSeq) return;
  if (!res || !res.ok) {
    devin.detail = null;
    renderDevinDetail();
    renderDevinChrome();
    setStatus((res && res.error) || 'Could not load the session.', 'err');
    return;
  }
  devin.detail = res;
  renderDevinDetail({ keepScroll });
  renderDevinChrome();
}

// -- Detail pane -----------------------------------------------
function devinKvRow(label, value, wide, title, clip) {
  const k = devinSpan('k', label);
  const v = document.createElement('span');
  v.className = 'v' + (wide ? ' wide' : '') + (clip ? ' clip' : '');
  if (value instanceof Node) v.appendChild(value);
  else v.textContent = value;
  if (title) v.title = title;
  devinKv.appendChild(k);
  devinKv.appendChild(v);
}

function devinTotalsText(t) {
  return 'in ' + fmtN(t.input) + ' \u00B7 out ' + fmtN(t.output) + ' \u00B7 cache read ' + devinCompact(t.cacheRead) +
    ' \u00B7 cache write ' + devinCompact(t.cacheWrite) + ' (' + fmtN(t.requests) + '\u00A0requests)';
}

function devinCountsText(c) {
  return 'user ' + fmtN(c.user) + ' \u00B7 assistant ' + fmtN(c.assistant) + ' \u00B7 tool ' + fmtN(c.tool) +
    ' \u00B7 system ' + fmtN(c.system) + (c.other ? ' \u00B7 other ' + fmtN(c.other) : '');
}

function renderDevinDetail({ keepScroll = false } = {}) {
  const d = devin.detail;
  const has = !!(d && d.session && d.session.id === devin.selectedId);
  devinDetailEmpty.classList.toggle('devin-hide', has);
  devinDetailHead.classList.toggle('devin-hide', !has);
  devinConvoCap.classList.toggle('devin-hide', !has);
  devinConvo.textContent = '';
  devinKv.textContent = '';
  if (!has) {
    devinDetailTitle.textContent = 'SESSION DETAIL';
    devinDetailBadge.textContent = devin.summary ? 'NONE SELECTED' : 'NO DATABASE';
    devinDetailEmpty.lastElementChild.textContent = devin.summary
      ? 'Select a session on the left to read its conversation.'
      : 'Open a sessions.db to list its sessions here.';
    return;
  }

  const s = d.session;
  devinDetailTitle.textContent = 'SESSION // ' + s.id.toUpperCase();
  devinDetailBadge.textContent = devinAcu(s.acu) + ' ACU';
  devinDTitle.textContent = s.title || '(untitled)';
  devinDTitle.title = s.title || '';
  devinDSub.textContent = s.id + '  \u00B7  ' + s.dir;
  devinDSub.title = s.id + '\n' + s.dir;
  // One-line essentials; the full grid sits behind Show details.
  const sumEl = $('devin-d-summary');
  sumEl.textContent = '';
  const c1 = devinLocal(s.createdAt * 1000, false);
  const l1 = devinLocal(s.lastActivityAt * 1000, false);
  const lineA = [
    [devinAcu(s.acu) + ' ACU', true],
    [devinCompact(d.totals.input + d.totals.output) + ' tok', false],
    [fmtN(d.messages.length) + ' main / ' + fmtN(d.nodeCount) + ' stored msgs', false],
  ];
  const lineB = [
    [c1.slice(5) + ' -> ' + (l1.slice(0, 10) === c1.slice(0, 10) ? l1.slice(11) : l1.slice(5)) + ' (' + devinDuration(s.lastActivityAt - s.createdAt) + ')', false],
    [s.model, false],
  ];
  for (const parts of [lineA, lineB]) {
    const line = document.createElement('span');
    parts.forEach(([text, bold], i) => {
      if (i) line.appendChild(document.createTextNode('  \u00B7  '));
      line.appendChild(bold ? Object.assign(document.createElement('b'), { textContent: text }) : document.createTextNode(text));
    });
    line.title = line.textContent;
    sumEl.appendChild(line);
  }

  const created = devinLocal(s.createdAt * 1000, true);
  const last = devinLocal(s.lastActivityAt * 1000, true);
  // Minutes are enough on screen (the tooltip has seconds); repeat only what changed.
  const c0 = devinLocal(s.createdAt * 1000, false);
  const l0 = devinLocal(s.lastActivityAt * 1000, false);
  const lastShort = l0.slice(0, 10) === c0.slice(0, 10) ? l0.slice(11) : (l0.slice(0, 4) === c0.slice(0, 4) ? l0.slice(5) : l0);
  devinKvRow('Time', c0 + ' -> ' + lastShort + '  (' + devinDuration(s.lastActivityAt - s.createdAt) + ')', true,
    'Created ' + created + '\nLast activity ' + last + ' (local time)', true);
  const modelLine = [s.model || '\u2014', s.agentMode || 'default mode', s.backend].filter(Boolean).join('  \u00B7  ');
  devinKvRow('Model', modelLine, true, 'model ' + s.model + '\nagent mode ' + (s.agentMode || 'default') + '\nbackend ' + s.backend);
  devinKvRow('ACUs', devinAcu(s.acu) + (s.credits ? '  (credits ' + s.credits + ')' : ''), true, s.acu == null ? '' : String(s.acu), true);
  if (s.workspaceDirs.length) devinKvRow('Workspace', s.workspaceDirs.join(', '), true, s.workspaceDirs.join('\n'), true);
  devinKvRow('Tokens', devinTotalsText(d.totals), true, 'Summed from assistant metrics on the main chain (fork copies counted once)');
  if (d.allTotals) devinKvRow('Tokens (all)', devinTotalsText(d.allTotals), true, 'Every branch, de-duplicated by message_id');
  devinKvRow('Messages', devinCountsText(d.counts), true);
  if (d.allCounts) devinKvRow('Messages (all)', devinCountsText(d.allCounts), true);
  devinKvRow('Nodes', fmtN(d.nodeCount) + ' stored \u00B7 ' + fmtN(d.messages.length) + ' on the main chain' +
    (d.branchStats ? ' \u00B7 ' + fmtN(d.branchStats.messages) + ' in ' + fmtN(d.branchStats.branches) +
      ' side branches \u00B7 ' + fmtN(d.branchStats.duplicates) + ' fork copies skipped' : ''), true);

  // Point at All Branches when the main chain is only a slice of the session.
  let note = '';
  if (!devinOpts.allBranches) {
    if (s.acu && d.totals.acu < s.acu * 0.5) {
      note = 'The main chain accounts for ' + d.totals.acu.toFixed(3) + ' of ' + devinAcu(s.acu) +
        ' ACUs -- most of this session ran in side branches (subagents, forks). Turn on All Branches to read and export them.';
    } else if (d.nodeCount > d.messages.length * 3) {
      note = fmtN(d.nodeCount - d.messages.length) + ' of ' + fmtN(d.nodeCount) +
        ' stored nodes are off the main chain. Turn on All Branches to include them.';
    }
  }
  devinNote.textContent = note;
  devinNote.classList.toggle('devin-hide', !note);
  devinKv.classList.toggle('devin-hide', !devinShowDetails);

  btnDevinExpand.textContent = devin.expandAll ? 'Collapse All' : 'Expand All';
  devin.renderHits = devin.hitNodeIds && devin.hitNodeIds.length ? new Set(devin.hitNodeIds) : null;
  renderDevinConvo();
  devin.renderHits = null;
  devinSyncDetailsBtn();

  devinConvo.classList.toggle('has-hit', !!(devin.hitNodeIds && devin.hitNodeIds.length));
  if (devin.hitNodeIds && devin.hitNodeIds.length) {
    const hitQuery = devin.find ? devin.find.query : '';
    const hitIds = devin.hitNodeIds;
    devin.hitNodeIds = null; // consumed: a later re-render must not re-announce it
    let target = null;
    for (const nid of hitIds) {
      target = document.getElementById('dv-node-' + nid);
      if (target) break;
    }
    if (target) {
      target.classList.add('dv-hit');
      // A third of the way down: the hit, with its lead-in visible above it.
      const place = () => {
        devinDetailScroll.scrollTop += target.getBoundingClientRect().top - devinDetailScroll.getBoundingClientRect().top - devinDetailScroll.clientHeight / 3;
      };
      // Rows above use content-visibility:auto, so their real heights arrive
      // only after they scroll into range: re-aim for a few frames.
      let frames = 0;
      const settle = () => {
        place();
        if (++frames < 8) requestAnimationFrame(settle);
      };
      settle();
      setStatus('\u2713 Found in ' + s.id + ': message #' + target.dataset.num +
        '', 'ok');
    } else {
      setStatus('request_id ' + hitQuery + ' is in ' + s.id +
        ', but on a side branch -- turn on All Branches to see that message.', 'warn');
    }
  } else if (!keepScroll) {
    devinDetailScroll.scrollTop = 0;
  }
}

function devinVisible(m) {
  if (m.role === 'system') return devinOpts.includeSystem;
  if (m.role === 'tool') return devinOpts.includeTools;
  return !!(m.text || (m.images && m.images.length) ||
    (m.thinking && devinOpts.includeThinking) || (m.toolCalls.length && devinOpts.includeTools));
}

function makeDevinFold(o) {
  const wrap = document.createElement('div');
  wrap.className = 'dv-fold' + (o.cls ? ' ' + o.cls : '');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'dv-fold-btn';
  if (o.title) btn.title = o.title;
  const caret = devinSpan('dv-caret', '\u25B8');
  btn.appendChild(caret);
  btn.appendChild(devinSpan('dv-fold-kind', o.kind));
  if (o.num) btn.appendChild(devinSpan('dv-num', '#' + o.num));
  if (o.name) btn.appendChild(devinSpan('dv-fold-name', o.name));
  const tagBox = document.createElement('span');
  tagBox.className = 'dv-fold-tags';
  for (const [text, cls] of o.tags || []) {
    if (cls === 'ok' || cls === 'fail') btn.appendChild(devinSpan('dv-fold-tag ' + cls, text));
    else tagBox.appendChild(devinSpan('dv-fold-tag', text));
  }
  btn.appendChild(devinSpan('dv-fold-prev', o.preview || ''));
  btn.appendChild(tagBox);
  if (o.time) btn.appendChild(devinSpan('dv-fold-time', o.time));
  const pre = document.createElement('pre');
  pre.className = 'dv-pre';
  pre.hidden = true;
  let filled = false;
  wrap.setOpen = (open) => {
    if (open && !filled) {
      filled = true;
      const body = (o.text || '(empty)') + (o.cut
        ? '\n\n... [' + fmtN(o.cut) + ' more chars not loaded in the viewer -- the .md export holds them; set Truncate to 0 for tool payloads]'
        : '');
      if (o.keyed) devinFillKeyed(pre, body);
      else pre.textContent = body;
    }
    pre.hidden = !open;
    wrap.classList.toggle('open', open);
    caret.textContent = open ? '\u25BE' : '\u25B8';
  };
  btn.addEventListener('click', () => wrap.setOpen(pre.hidden));
  wrap.appendChild(btn);
  wrap.appendChild(pre);
  if (o.open || devin.expandAll) wrap.setOpen(true);
  return wrap;
}

function devinImagesNote(images) {
  return devinSpan('dv-imgs', '[' + images.length + ' image' + (images.length === 1 ? '' : 's') + ' not shown: ' +
    images.map((i) => (i.width || '?') + 'x' + (i.height || '?')).join(', ') + ']');
}

function buildDevinMessage(m, n, branch) {
  const el = document.createElement('div');
  el.className = 'dv-msg r-' + (DEVIN_ROLES.has(m.role) ? m.role : 'other');
  el.id = 'dv-node-' + m.nodeId;
  el.dataset.node = String(m.nodeId);
  el.dataset.num = String(n);
  const time = devinLocal(m.ts, true).slice(11);
  const fullTime = m.ts ? new Date(m.ts).toISOString() : '';

  if (m.role === 'tool' || m.role === 'system') {
    const isTool = m.role === 'tool';
    const tags = [];
    if (isTool && m.toolOk === true) tags.push(['ok', 'ok']);
    if (isTool && m.toolOk === false) tags.push(['failed', 'fail']);
    if (isTool && m.durationMs != null) tags.push([devinMs(m.durationMs), '']);
    tags.push([fmtN(m.textLength) + ' chars', '']);
    if (branch) tags.push(['branch ' + branch.index, '']);
    el.appendChild(makeDevinFold({
      kind: isTool ? 'RESULT' : 'SYSTEM',
      num: n,
      name: isTool ? (m.toolName || 'tool') : '',
      tags,
      preview: devinFirstLine(m.text),
      time,
      text: m.text,
      cut: m.textCut,
      title: (isTool ? (m.toolCallId || '') + '\n' : '') + 'node #' + m.nodeId + ' \u00B7 ' + fullTime,
    }));
    if (m.images && m.images.length) el.appendChild(devinImagesNote(m.images));
    return el;
  }

  const head = document.createElement('div');
  head.className = 'dv-head';
  head.title = 'node #' + m.nodeId + ' \u00B7 ' + fullTime + (m.requestId ? '\nrequest_id ' + m.requestId : '');
  head.appendChild(devinSpan('dv-role', m.role === 'unknown' ? 'MESSAGE' : m.role.toUpperCase()));
  head.appendChild(devinSpan('dv-num', '#' + n));
  const meta = [];
  const isHit = !!(devin.renderHits && devin.renderHits.has(m.nodeId) && m.requestId);
  if (isHit) meta.push(['request_id ' + m.requestId.slice(0, 8) + '\u2026' + m.requestId.slice(-5), 'hit']);
  if (branch) meta.push('branch ' + branch.index);
  if (m.role === 'assistant') {
    if (m.model && devin.detail && m.model !== devin.detail.session.model) meta.push(m.model);
    if (m.metrics) meta.push('out ' + fmtN(m.metrics.output) + ' tok');
    if (m.metrics && m.metrics.totalMs) meta.push(devinMs(m.metrics.totalMs));
    if (m.acu) meta.push(m.acu.toFixed(3) + ' ACU');
    if (m.requestId && !isHit) meta.push('req ' + m.requestId.slice(0, 8));
  }
  head.appendChild(devinMetaBox(meta));
  head.appendChild(devinSpan('dv-time', time));
  el.appendChild(head);

  if (m.thinking && devinOpts.includeThinking) {
    el.appendChild(makeDevinFold({
      kind: 'THINKING',
      cls: 'dv-fold-think',
      tags: [[fmtN(m.thinkingLength) + ' chars', '']],
      preview: devinFirstLine(m.thinking),
      text: m.thinking,
      cut: m.thinkingCut,
      open: true,
    }));
  }
  if (m.text) {
    const body = document.createElement('div');
    body.className = 'dv-text';
    // Display only: drop blank edge lines (the export keeps the text verbatim).
    devinRenderProse(body, m.text.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/\s+$/, ''));
    el.appendChild(body);
    const lineGuess = m.text.split('\n').reduce((sum, l) => sum + Math.max(1, Math.ceil(l.length / 72)), 0);
    if (lineGuess > 10) {
      body.classList.add('clamped');
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'dv-more';
      const label = () => { more.textContent = body.classList.contains('clamped') ? 'Show all (~' + fmtN(lineGuess) + ' lines)' : 'Show less'; };
      more.addEventListener('click', () => { body.classList.toggle('clamped'); label(); });
      body.setClamped = (on) => { body.classList.toggle('clamped', on); label(); };
      if (devin.expandAll) body.classList.remove('clamped');
      label();
      el.appendChild(more);
    }
    if (m.textCut) {
      el.appendChild(devinSpan('dv-cut', '... ' + fmtN(m.textCut) + ' more chars not loaded in the viewer (the .md export has them)'));
    }
  }
  if (m.images && m.images.length) el.appendChild(devinImagesNote(m.images));
  if (devinOpts.includeTools) {
    for (const tc of m.toolCalls) {
      el.appendChild(makeDevinFold({
        kind: 'CALL',
        name: tc.name,
        tags: [[fmtN(tc.argsLength) + ' chars', '']],
        preview: devinArgsPreview(tc.args),
        keyed: true,
        text: tc.args,
        cut: tc.argsCut,
        title: tc.id,
      }));
    }
  }
  return el;
}

function renderDevinConvo() {
  const d = devin.detail;
  devinConvo.textContent = '';
  if (!d) return;
  const rq = devin.query.trim();
  devin.textHl = rq.length >= 3 && !DEVIN_UUID_RE.test(rq) ? rq.toLowerCase() : '';
  const frag = document.createDocumentFragment();
  let n = 0;
  for (const m of d.messages) {
    if (!devinVisible(m)) continue;
    n += 1;
    frag.appendChild(buildDevinMessage(m, m.num, null));
  }
  const mainShown = n;
  let branchCount = 0;
  if (devinOpts.allBranches && Array.isArray(d.branches)) {
    for (const b of d.branches) {
      const visible = b.messages.filter(devinVisible);
      if (!visible.length) continue;
      branchCount += 1;
      const bv = { ...b, index: branchCount }; // numbered as shown: no gaps
      const where = bv.forkNodeId == null ? 'NEW ROOT' : 'FORKS AFTER #' + (bv.forkNum || '?');
      const only = visible.length === 1 ? visible[0] : null;
      if (only) {
        // One message: one line with a preview; click to read it in full.
        const line = document.createElement('button');
        line.type = 'button';
        line.className = 'dv-branch dv-branch-mini';
        line.id = 'dv-node-' + only.nodeId;
        line.title = 'Click to show this message';
        line.appendChild(devinSpan('dv-caret', '\u25B8'));
        line.appendChild(document.createTextNode('BRANCH ' + bv.index + ' // ' + where + (bv.agentId ? ' // SUBAGENT ' + bv.agentId : '') + ' // '));
        line.appendChild(devinSpan('dv-branch-user', (only.role === 'unknown' ? 'MESSAGE' : only.role.toUpperCase()) + ' #' + only.num + ': '));
        line.appendChild(devinSpan('dv-branch-text', devinFirstLine(only.text || (only.toolCalls[0] ? only.toolCalls[0].name + ' ' + only.toolCalls[0].args : '')) || '(no text)'));
        line.addEventListener('click', () => {
          const cap = document.createElement('div');
          cap.className = 'dv-branch';
          cap.textContent = 'BRANCH ' + bv.index + ' // ' + where + (bv.agentId ? ' // SUBAGENT ' + bv.agentId : '') + ' // 1 MESSAGE';
          line.replaceWith(cap);
          cap.after(buildDevinMessage(only, only.num, bv));
        });
        frag.appendChild(line);
        n += 1;
        continue;
      }
      const cap = document.createElement('div');
      cap.className = 'dv-branch';
      cap.textContent = 'BRANCH ' + bv.index + ' // ' + where +
        (bv.agentId ? ' // SUBAGENT ' + bv.agentId : '') + ' // ' + visible.length + ' MESSAGES';
      frag.appendChild(cap);
      for (const m of visible) {
        n += 1;
        frag.appendChild(buildDevinMessage(m, m.num, bv));
      }
    }
    if (!branchCount) {
      const cap = document.createElement('div');
      cap.className = 'dv-branch';
      cap.textContent = 'NO SIDE BRANCHES TO SHOW // OFF-CHAIN NODES HERE ARE FORK COPIES OF MAIN-CHAIN MESSAGES';
      frag.appendChild(cap);
    }
  }
  devinConvo.appendChild(frag);

  const hiddenKinds = [];
  if (!devinOpts.includeTools) hiddenKinds.push('tools');
  if (!devinOpts.includeThinking) hiddenKinds.push('thinking');
  if (!devinOpts.includeSystem) hiddenKinds.push('system');
  devinConvoLbl.textContent = devinOpts.allBranches ? 'Main chain + side branches' : 'Main chain';
  devinConvoHint.textContent = fmtN(mainShown) + ' shown' +
    (branchCount ? ' + ' + fmtN(n - mainShown) + ' in ' + branchCount + ' branches' : '') +
    (hiddenKinds.length ? ' \u00B7 hidden: ' + hiddenKinds.join(', ') : '');
  renderDevinStatusBar();
}

// -- Chrome: header buttons, meta strip, badges, status bar ---
function renderDevinStatusBar() {
  if (activeUtilId !== DEVIN_ID) return;
  const d = devin.detail && devin.detail.session && devin.detail.session.id === devin.selectedId ? devin.detail : null;
  sbCues.textContent = devin.summary ? fmtN(devin.sessions.length) : '0';
  sbBlocks.textContent = devin.find && devin.find.pending ? '\u2014' : fmtN(devin.rows.length);
  const allMsgs = d && d.allCounts ? Object.values(d.allCounts).reduce((a, b) => a + b, 0) : null;
  sbW.textContent = d ? fmtN(allMsgs != null ? allMsgs : d.messages.length) : '0';
  if (sbLabelEls.w) sbLabelEls.w.textContent = allMsgs != null ? 'All msgs' : 'Main';
  sbL.textContent = d ? fmtN(d.counts.tool) : '0';
  sbC.textContent = d ? devinCompact(d.totals.input + d.totals.output) : '0';
  sbR.textContent = d ? devinAcu(d.session.acu) : '\u2014';
  sbVideo.textContent = d ? d.session.id : (devin.summary ? 'sessions.db' : 'none');
  sbView.textContent = 'devin';
}

function renderDevinChrome() {
  if (activeUtilId !== DEVIN_ID) return;
  const hasDb = !!devin.summary;
  const hasSel = !!(devin.detail && devin.detail.session && devin.detail.session.id === devin.selectedId);
  emptyState.classList.toggle('hidden', hasDb);
  btnCopyMd.disabled = !hasSel;
  btnSaveMd.disabled = !hasSel;
  btnCopyTxt.disabled = true;
  btnSaveTxt.disabled = true;
  btnDevinExportAll.disabled = !hasDb || isBusy;
  for (const b of devinOptsRow.querySelectorAll('.devin-opt')) b.disabled = !hasDb;
  devinTruncateInput.disabled = !hasDb;
  searchInput.disabled = !hasDb;
  btnClearSearch.disabled = !hasDb;
  btnDevinExportOne.disabled = !hasSel;
  btnDevinCopyMd.disabled = !hasSel;
  for (const b of [btnDevinReopen, btnEmptyDevinReopen, btnHubDevinReopen]) {
    if (!b) continue;
    b.disabled = !devin.lastExists || isBusy;
    b.title = devin.lastPath ? 'Open ' + devin.lastPath + ' again' : 'No sessions.db opened yet';
  }
  btnDevinShowExport.classList.toggle('devin-hide', !devin.lastExport);
  if (devin.lastExport) btnDevinShowExport.title = 'Show ' + devin.lastExport + ' in File Explorer';

  if (!hasDb) {
    videoMetaStrip.classList.remove('show');
    deckVideoBadge.textContent = isBusy ? 'OPENING\u2026' : 'NO DATABASE';
  } else {
    const sm = devin.summary;
    videoMetaStrip.classList.remove('show'); // the path is already in the input row
    metaTitle.textContent = 'sessions.db';
    metaAuthor.textContent = sm.mode === 'copy' ? 'cached copy' : 'read-only';
    metaAuthor.title = devinCopyText(sm);
    metaUrl.textContent = devinPathTail(sm.path, 56);
    metaUrl.title = 'Show ' + sm.path + ' in File Explorer';
    deckVideoBadge.textContent = (sm.mode === 'copy' ? 'CACHED COPY' : 'READ-ONLY') + ' // DB ' + devinBytes(sm.size) +
      (sm.hasWal ? ' + WAL ' + devinBytes(sm.walSize) : (sm.walMode ? ' // NO WAL FILE' : ''));
    deckVideoBadge.title = devinCopyText(sm) + (sm.warnings.length ? '\n' + sm.warnings.join('\n') : '');
    metaChips.textContent = '';
    const chips = [
      ['DB', devinBytes(sm.size)],
      ['WAL', sm.hasWal ? devinBytes(sm.walSize) : (sm.walMode ? 'missing' : 'none')],
    ];
    if (sm.hiddenCount) chips.push(['Hidden', fmtN(sm.hiddenCount)]);
    for (const [label, val] of chips) {
      const chip = document.createElement('span');
      chip.className = 'meta-chip' + (label === 'WAL' && !sm.hasWal && sm.walMode ? ' warn' : '');
      chip.appendChild(document.createTextNode(label + ': '));
      chip.appendChild(Object.assign(document.createElement('b'), { textContent: val }));
      if (label === 'WAL' && !sm.hasWal && sm.walMode) chip.title = sm.warnings.join('\n');
      metaChips.appendChild(chip);
    }
  }
  renderDevinStatusBar();
}

function syncDevinOptionButtons() {
  for (const btn of devinOptsRow.querySelectorAll('.devin-opt')) {
    btn.classList.toggle('active', !!devinOpts[btn.dataset.opt]);
  }
  devinTruncateInput.value = String(devinOpts.truncate);
}

// What this open cost on disk: the point of the cache is to write little.
function devinCopyText(sm) {
  if (sm.mode !== 'copy') return 'opened read-only in place';
  const c = sm.copy || {};
  // reason 'lock': no -wal, but the share (\\wsl$) cannot be locked, so it is read via the cache too.
  const wal = c.reason === 'lock' ? 'no WAL' : 'WAL ' + devinBytes(c.walSize || sm.walSize);
  if (!c.cached) return 'throw-away copy (cache busy in another window), ' + devinBytes((c.dbWritten || 0) + (c.walSize || 0)) + ' written';
  if (c.dbMode === 'reused') return 'cache reused ' + '\u00B7' + ' ' + (c.reason === 'lock' ? 'nothing copied' : wal + ' refreshed');
  if (c.dbMode === 'delta') return 'cache updated ' + '\u00B7' + ' ' + devinBytes(c.dbWritten) + ' rewritten';
  return 'first open ' + '\u00B7' + ' ' + devinBytes(sm.size) + ' cached';
}

// Paths matter at their end (the file); keep that part visible.
function devinPathTail(p, max) {
  const s = String(p || '');
  return s.length <= max ? s : '\u2026' + s.slice(s.length - max + 1);
}
function devinShowPathEnd() {
  if (document.activeElement !== devinPathInput) devinPathInput.scrollLeft = devinPathInput.scrollWidth;
}

function setDevinBusy(busy, label) {
  isBusy = busy;
  devinPathInput.disabled = busy;
  btnDevinPick.disabled = busy;
  if (btnEmptyDevinPick) btnEmptyDevinPick.disabled = busy;
  if (btnHubDevinPick) btnHubDevinPick.disabled = busy;
  if (busy && label) devinExportAllLbl.textContent = label;
  else devinExportAllLbl.innerHTML = DEVIN_EXPORT_LBL_HTML;
  document.body.style.cursor = busy ? 'var(--cursor-wait)' : '';
  if (!busy) {
    hideProgress();
    devinDropZone.innerHTML = DEVIN_DROP_HTML;
  }
  renderDevinChrome();
}

// -- Open / list ------------------------------------------------
function resetDevinData() {
  devin.summary = null;
  devin.sessions = [];
  devin.byId = new Map();
  devin.rows = [];
  devin.find = null;
  devin.selectedId = null;
  devin.detail = null;
  devin.hitNodeIds = null;
}

function acceptDevinSessions(list) {
  devin.sessions = (list || []).map((s) => ({
    ...s,
    _hay: [s.id, s.title, s.dir, s.model, s.promptText].join('\n').toLowerCase(),
    _hayMeta: [s.id, s.title, s.dir, s.model].join('\n').toLowerCase(),
  }));
  devin.byId = new Map(devin.sessions.map((s) => [s.id, s]));
}

async function doDevinOpen(rawPath) {
  const target = String(rawPath != null ? rawPath : devinPathInput.value || '').trim();
  if (!target) {
    selectUtility(DEVIN_ID);
    setStatus('Drop a Devin sessions.db (or its folder), or click Open sessions.db...', 'err');
    devinPathInput.focus();
    return;
  }
  if (isBusy) {
    toast('Wait for the current job to finish (or Cancel it)');
    return;
  }
  selectUtility(DEVIN_ID);
  devinPathInput.value = target;
  resetDevinData();
  devin.lastExport = null;
  renderDevinTable();
  renderDevinDetail();
  setDevinBusy(true);
  showProgress(2, 'Inspecting ' + target.split(/[\\/]/).pop() + '...');
  devinDropZone.textContent = 'Opening ' + target + ' \u2026 (progress above)';
  setStatus('Opening ' + target + '\u2026', 'busy');

  let res;
  try {
    res = await window.generalUtils.devinOpen(target);
  } catch (err) {
    res = { ok: false, error: err.message || String(err) };
  }
  if (!res || !res.ok) {
    setDevinBusy(false);
    renderDevinTable();
    renderDevinDetail();
    setStatus(res && res.canceled ? 'Open cancelled.' : ((res && res.error) || 'Could not open the database.'), 'err');
    return;
  }
  devin.summary = res.summary;
  devin.recent = res.recent || devin.recent;
  devin.lastPath = res.summary.path;
  devin.lastExists = true;
  devinPathInput.value = res.summary.path;
  devinShowPathEnd();

  const list = await window.generalUtils.devinList();
  setDevinBusy(false);
  if (!list || !list.ok) {
    resetDevinData();
    renderDevinTable();
    setStatus((list && list.error) || 'Could not list sessions.', 'err');
    return;
  }
  acceptDevinSessions(list.sessions);
  renderDevinTable();
  renderDevinDetail();
  renderDevinChrome();
  renderHistory();

  const sm = devin.summary;
  const how = devinCopyText(sm);
  if (sm.warnings && sm.warnings.length) {
    setStatus('Loaded ' + fmtN(sm.sessionCount) + ' sessions (' + how + '). ' + sm.warnings[0], 'warn');
  } else {
    setStatus('\u2713 ' + fmtN(sm.sessionCount) + ' sessions ' + '\u00B7' + ' ' + how, 'ok');
  }
  if (devin.query) onDevinQuery(devin.query);
  if (devin.rows.length) selectDevinSession(devin.rows[0].id);
}

async function doDevinPick() {
  if (isBusy) {
    toast('Wait for the current job to finish (or Cancel it)');
    return;
  }
  selectUtility(DEVIN_ID);
  const picked = await window.generalUtils.devinPick();
  if (picked) doDevinOpen(picked);
}

function doDevinReopen() {
  if (devin.lastPath) doDevinOpen(devin.lastPath);
  else doDevinPick();
}

// -- request_id search -----------------------------------------
function onDevinQuery(value) {
  devin.query = String(value || '');
  if (devin.findTimer) clearTimeout(devin.findTimer);
  const q = devin.query.trim();
  if (devin.summary && DEVIN_UUID_RE.test(q)) {
    if (!devin.find || devin.find.query !== q.toLowerCase()) {
      devin.find = { query: q.toLowerCase(), ids: new Set(), hits: [], pending: true };
      devin.findTimer = setTimeout(() => runDevinFind(q), 300);
    }
  } else if (devin.find) {
    devin.findSeq += 1;
    devin.find = null;
    devin.hitNodeIds = null;
    window.generalUtils.devinCancel('find');
    if (!isBusy) hideProgress();
  }
  renderDevinTable();
  // Re-mark the open transcript for the new text filter (debounced).
  clearTimeout(devin.hlTimer);
  if (devin.detail && !DEVIN_UUID_RE.test(q)) devin.hlTimer = setTimeout(() => renderDevinConvo(), 250);
  if (devin.summary && !isBusy && !DEVIN_UUID_RE.test(q)) {
    const total = devin.sessions.filter((s) => devinOpts.includeHidden || !s.hidden).length;
    setStatus(q ? fmtN(devin.rows.length) + ' of ' + fmtN(total) + ' sessions match "' + q + '"' : fmtN(total) + ' sessions');
  }
}

async function runDevinFind(q) {
  const seq = ++devin.findSeq;
  setStatus('Searching request_id\u2026', 'busy'); // the table panel has the detail
  let res;
  try {
    res = await window.generalUtils.devinFind(q);
  } catch (err) {
    res = { ok: false, error: err.message || String(err) };
  }
  if (seq !== devin.findSeq) return;
  if (!isBusy) hideProgress();
  if (!res || !res.ok) {
    devin.find = null;
    renderDevinTable();
    setStatus(res && res.canceled ? 'request_id search cancelled.' : ((res && res.error) || 'Search failed.'), 'err');
    return;
  }
  devin.find = { query: res.query, ids: new Set(res.sessionIds), hits: res.hits, pending: false };
  renderDevinTable();
  if (!res.hits.length) {
    setStatus('No assistant message has request_id ' + res.query + '.', 'err');
    return;
  }
  const first = res.sessionIds[0];
  const nodes = res.hits.filter((h) => h.sessionId === first).map((h) => h.nodeId);
  await selectDevinSession(first, { hitNodeIds: nodes });
}

// -- Export ------------------------------------------------------
async function doDevinExportAll() {
  if (!devin.summary) {
    setStatus('Open a sessions.db first.', 'err');
    return;
  }
  if (isBusy) return;
  setDevinBusy(true, 'Exporting\u2026');
  showProgress(1, 'Choose where to save the .zip...');
  setStatus('Choose where to save the .zip\u2026', 'busy');
  let res;
  try {
    res = await window.generalUtils.devinExportAll(devinOptions());
  } catch (err) {
    res = { ok: false, error: err.message || String(err) };
  }
  setDevinBusy(false);
  if (res && res.canceled) {
    setStatus(res.error ? 'Export cancelled -- no .zip was written.' : 'Export cancelled.', 'err');
    return;
  }
  if (!res || !res.ok) {
    setStatus((res && res.error) || 'Export failed.', 'err');
    return;
  }
  devin.lastExport = res.filePath;
  renderDevinChrome();
  setStatus('\u2713 Exported ' + fmtN(res.sessions) + ' sessions + INDEX.md (' + devinBytes(res.bytes) + ') to ' + res.filePath, 'ok');
  toast('\u2713 ZIP ready: ' + fmtN(res.entries) + ' files');
}

async function doDevinExportOne() {
  const id = devin.selectedId;
  if (!id || !devin.detail) return;
  const res = await window.generalUtils.devinExportOne({ id, options: devinOptions() });
  if (res && res.ok) {
    devin.lastExport = res.filePath;
    renderDevinChrome();
    setStatus('\u2713 Saved ' + id + ' (' + devinBytes(res.bytes) + ') to ' + res.filePath, 'ok');
    toast('\u2713 Saved ' + res.fileName);
  } else if (res && !res.canceled) {
    setStatus((res && res.error) || 'Export failed.', 'err');
  }
}

async function doDevinCopyMd() {
  const id = devin.selectedId;
  if (!id || !devin.detail) return;
  const res = await window.generalUtils.devinMarkdown({ id, options: devinOptions() });
  if (!res || !res.ok) {
    setStatus((res && res.error) || 'Could not render Markdown.', 'err');
    return;
  }
  await window.generalUtils.copyToClipboard(res.markdown);
  setStatus('\u2713 Copied ' + id + ' as Markdown (' + fmtN(res.markdown.length) + ' chars).', 'ok');
  toast('\u2713 Markdown copied');
}

// -- Sidebar: recent databases ---------------------------------
function buildDevinRecentDom(container) {
  container.textContent = '';
  if (!devin.recent.length) {
    const empty = document.createElement('div');
    empty.className = 'hist-empty';
    empty.textContent = 'No sessions.db opened yet. Drop one on the window or click Open sessions.db...';
    container.appendChild(empty);
    return;
  }
  for (const item of devin.recent) {
    const row = document.createElement('div');
    row.className = 'hist-row' + (devin.summary && devin.summary.path === item.path ? ' active' : '');
    row.title = item.path;
    const img = document.createElement('img');
    img.src = 'assets/devin.png';
    img.alt = '';
    const info = document.createElement('div');
    info.className = 'hist-info';
    const parts = String(item.path).split(/[\\/]/).filter(Boolean);
    info.appendChild(Object.assign(document.createElement('div'), {
      className: 'hist-title',
      textContent: parts.slice(-3).join('\\') || item.path,
    }));
    info.appendChild(Object.assign(document.createElement('div'), {
      className: 'hist-meta',
      textContent: (item.exists ? '' : 'MISSING \u00B7 ') + fmtN(item.sessions) + ' sessions \u00B7 ' + devinBytes(item.size) +
        ' \u00B7 ' + (item.ts ? devinLocal(Date.parse(item.ts)).slice(5) : ''),
    }));
    const del = document.createElement('button');
    del.className = 'hist-del';
    del.textContent = '\u00D7';
    del.title = 'Forget this database';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      devin.recent = await window.generalUtils.devinForgetRecent(item.path);
      const st = await window.generalUtils.devinState();
      devin.lastPath = st.lastPath;
      devin.lastExists = st.lastExists;
      renderHistory();
      renderDevinChrome();
      toast('Forgot ' + parts.slice(-1)[0]);
    });
    row.appendChild(img);
    row.appendChild(info);
    row.appendChild(del);
    row.addEventListener('click', () => {
      if (!item.exists) {
        setStatus('Not found any more: ' + item.path, 'err');
        return;
      }
      doDevinOpen(item.path);
    });
    container.appendChild(row);
  }
}

// -- Wiring ------------------------------------------------------
window.generalUtils.onDevinProgress((p) => {
  if (!p || activeUtilId !== DEVIN_ID) return;
  if (p.stage === 'find' && isBusy) return; // never hijack an open/export bar
  if (p.stage === 'find') {
    if (devin.find) {
      devin.find.percent = p.percent;
      devin.find.progressText = p.message;
      const fill = document.getElementById('devin-find-fill');
      const count = document.getElementById('devin-find-count');
      if (fill) fill.style.width = Math.max(2, p.percent || 0) + '%';
      if (count) count.textContent = p.message || '';
      const nm = /(\d+) \/ (\d+)/.exec(p.message || '');
      if (nm) setStatus('Searching ' + nm[1] + '/' + nm[2] + '\u2026', 'busy');
    }
    return;
  }
  showProgress(Math.max(2, p.percent || 0), p.message || 'Working...');
});

btnDevinPick.addEventListener('click', doDevinPick);
btnDevinReopen.addEventListener('click', doDevinReopen);
btnDevinExportAll.addEventListener('click', doDevinExportAll);
btnDevinExportOne.addEventListener('click', doDevinExportOne);
btnDevinCopyMd.addEventListener('click', doDevinCopyMd);
btnDevinShowExport.addEventListener('click', () => {
  if (devin.lastExport) window.generalUtils.showItemInFolder(devin.lastExport);
});
btnDevinCopyId.addEventListener('click', async () => {
  if (!devin.selectedId) return;
  await window.generalUtils.copyToClipboard(devin.selectedId);
  toast('\u2713 Copied ' + devin.selectedId);
});
btnDevinDetails.addEventListener('click', () => {
  if ($('devin-detail-pane').clientWidth <= 532 || getComputedStyle(panelDevin).flexDirection === 'column') {
    // Narrow reading pane folds the grid away by default; this shows it on demand.
    devinKv.classList.toggle('compact-open');
  } else {
    devinShowDetails = !devinShowDetails;
    localStorage.setItem('gu_devin_details2', devinShowDetails ? '1' : '0');
    devinKv.classList.toggle('devin-hide', !devinShowDetails);
  }
  devinSyncDetailsBtn();
});
function devinSyncDetailsBtn() {
  const shown = getComputedStyle(devinKv).display !== 'none';
  btnDevinDetails.textContent = shown ? 'Hide details' : 'Show details';
  btnDevinDetails.classList.toggle('active', shown);
}
let devinResizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(devinResizeTimer);
  devinResizeTimer = setTimeout(() => { if (activeUtilId === DEVIN_ID) devinSyncDetailsBtn(); }, 120);
});
btnDevinExpand.addEventListener('click', () => {
  devin.expandAll = !devin.expandAll;
  for (const f of devinConvo.querySelectorAll('.dv-fold')) f.setOpen(devin.expandAll);
  for (const t of devinConvo.querySelectorAll('.dv-text')) if (t.setClamped) t.setClamped(!devin.expandAll);
  btnDevinExpand.textContent = devin.expandAll ? 'Collapse All' : 'Expand All';
});
devinPathInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doDevinOpen();
});
devinDropZone.addEventListener('click', doDevinPick);
btnEmptyDevinPick.addEventListener('click', doDevinPick);
btnEmptyDevinReopen.addEventListener('click', doDevinReopen);
btnHubDevinPick.addEventListener('click', doDevinPick);
btnHubDevinReopen.addEventListener('click', doDevinReopen);
btnHubOpenDevin.addEventListener('click', () => {
  selectUtility(DEVIN_ID);
  if (devin.summary) devinTableWrap.focus();
});

for (const btn of devinOptsRow.querySelectorAll('.devin-opt')) {
  btn.addEventListener('click', () => {
    const key = btn.dataset.opt;
    devinOpts[key] = !devinOpts[key];
    saveDevinOpts();
    syncDevinOptionButtons();
    if (key === 'includeHidden') {
      renderDevinTable();
    } else if (key === 'allBranches') {
      if (devin.selectedId) selectDevinSession(devin.selectedId, { keepScroll: false });
    } else {
      renderDevinDetail({ keepScroll: true });
    }
    renderDevinChrome();
  });
}

devinTruncateInput.addEventListener('change', () => {
  const v = Math.floor(Number(devinTruncateInput.value));
  devinOpts.truncate = Number.isFinite(v) && v >= 0 ? v : 2000;
  devinTruncateInput.value = String(devinOpts.truncate);
  saveDevinOpts();
  toast(devinOpts.truncate ? 'Exports keep ' + fmtN(devinOpts.truncate) + ' chars per tool payload' : 'Exports keep tool payloads in full');
});

panelDevin.querySelector('thead').addEventListener('click', (e) => {
  const th = e.target.closest('th[data-sort]');
  if (!th) return;
  const key = th.dataset.sort;
  if (devin.sortKey === key) devin.sortDir = -devin.sortDir;
  else {
    devin.sortKey = key;
    devin.sortDir = key === 'id' || key === 'title' || key === 'dir' || key === 'model' ? 1 : -1;
  }
  localStorage.setItem('gu_devin_sort', JSON.stringify({ key: devin.sortKey, dir: devin.sortDir }));
  renderDevinTable();
});

devinTbody.addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (tr) {
    devinTableWrap.focus({ preventScroll: true });
    selectDevinSession(tr.dataset.id);
  }
});

devinTableWrap.addEventListener('keydown', (e) => {
  if (!devin.rows.length) return;
  const idx = devin.rows.findIndex((s) => s.id === devin.selectedId);
  let next = idx;
  if (e.key === 'ArrowDown') next = Math.min(devin.rows.length - 1, idx + 1);
  else if (e.key === 'ArrowUp') next = Math.max(0, idx < 0 ? 0 : idx - 1);
  else if (e.key === 'PageDown') next = Math.min(devin.rows.length - 1, idx + 15);
  else if (e.key === 'PageUp') next = Math.max(0, idx - 15);
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = devin.rows.length - 1;
  else return;
  e.preventDefault();
  if (next !== idx && devin.rows[next]) selectDevinSession(devin.rows[next].id, { delay: 140 });
});

(function wireDevinDivider() {
  const saved = Number(localStorage.getItem('gu_devin_split'));
  if (saved >= 25 && saved <= 75) devinListPane.style.flex = '0 0 ' + saved + '%';
  let dragging = false;
  devinDivider.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    devinDivider.classList.add('dragging');
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const rect = panelDevin.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = Math.max(25, Math.min(75, ((e.clientX - rect.left) / rect.width) * 100));
    devinListPane.style.flex = '0 0 ' + pct.toFixed(1) + '%';
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    devinDivider.classList.remove('dragging');
    const m = /([\d.]+)%/.exec(devinListPane.style.flex || '');
    if (m) localStorage.setItem('gu_devin_split', m[1]);
  });
})();

syncDevinOptionButtons();

// -- Wire Buttons & Inputs -------------------------------------
btnFetch.addEventListener('click', () => doFetchTranscript());
urlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doFetchTranscript();
});
urlInput.addEventListener('input', () => {
  const looksIg = /(?:instagram\.com|instagr\.am)\//i.test(urlInput.value);
  if (fetchBtnIco) fetchBtnIco.src = looksIg ? 'assets/ig.png' : 'assets/yt.png';
});

btnSample.addEventListener('click', doLoadSampleYt);
btnEmptySample.addEventListener('click', doLoadSampleYt);
btnHubSampleYt.addEventListener('click', doLoadSampleYt);

if (btnSampleReel) btnSampleReel.addEventListener('click', doLoadSampleReel);
if (btnEmptySampleReel) btnEmptySampleReel.addEventListener('click', doLoadSampleReel);
if (btnHubSampleReel) btnHubSampleReel.addEventListener('click', doLoadSampleReel);

btnVideoBrowse.addEventListener('click', doBrowseVideo);
btnEmptyBrowseVideo.addEventListener('click', doBrowseVideo);
videoDropZone.addEventListener('click', doBrowseVideo);
btnHubBrowseVid.addEventListener('click', doBrowseVideo);

btnVideoExtract.addEventListener('click', () => doExtractVideo());
videoPathInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doExtractVideo();
});

btnSampleMkv.addEventListener('click', () => doLoadSampleVideo('mkv'));
btnEmptySampleMkv.addEventListener('click', () => doLoadSampleVideo('mkv'));
btnHubSampleMkv.addEventListener('click', () => doLoadSampleVideo('mkv'));

btnSampleMp4.addEventListener('click', () => doLoadSampleVideo('mp4'));
btnEmptySampleMp4.addEventListener('click', () => doLoadSampleVideo('mp4'));
btnHubSampleMp4.addEventListener('click', () => doLoadSampleVideo('mp4'));

if (btnDlInspect) btnDlInspect.addEventListener('click', () => doInspectMedia());
if (btnDlDownload) btnDlDownload.addEventListener('click', () => doDownloadMedia({ saveAs: false }));
if (btnDlSaveAs) btnDlSaveAs.addEventListener('click', () => doDownloadMedia({ saveAs: true }));
if (btnDlCardSave) btnDlCardSave.addEventListener('click', () => doDownloadMedia({ saveAs: false }));
if (btnDlSample) btnDlSample.addEventListener('click', doLoadSampleDownload);
if (btnEmptyDlSample) btnEmptyDlSample.addEventListener('click', doLoadSampleDownload);
if (btnHubSampleDl) btnHubSampleDl.addEventListener('click', doLoadSampleDownload);

if (dlUrlInput) {
  dlUrlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doDownloadMedia({ saveAs: false });
  });
  dlUrlInput.addEventListener('input', () => {
    if (dlBtnIco) dlBtnIco.src = getPlatformIcon(dlUrlInput.value);
  });
}

if (dlFormatSelect) {
  dlFormatSelect.addEventListener('change', () => {
    renderCurrentDownload();
  });
}

if (btnDlPaste) {
  btnDlPaste.addEventListener('click', async () => {
    const clip = await window.generalUtils.readClipboard();
    if (clip && clip.trim()) {
      dlUrlInput.value = clip.trim();
      if (dlBtnIco) dlBtnIco.src = getPlatformIcon(dlUrlInput.value);
      dlUrlInput.focus();
      toast('Pasted from clipboard');
    } else {
      setStatus('Clipboard is empty.', 'err');
    }
  });
}

if (btnEmptyDlPaste) {
  btnEmptyDlPaste.addEventListener('click', async () => {
    const clip = await window.generalUtils.readClipboard();
    if (clip && clip.trim()) {
      if (dlUrlInput) dlUrlInput.value = clip.trim();
      doDownloadMedia({ rawUrl: clip.trim(), saveAs: false });
    } else {
      setStatus('Clipboard is empty. Paste an IG Reel, YouTube Short, or X.com link above.', 'err');
      if (dlUrlInput) dlUrlInput.focus();
    }
  });
}

if (btnHubDownload) {
  btnHubDownload.addEventListener('click', () => {
    const val = (hubDlUrlInput && hubDlUrlInput.value.trim()) || '';
    if (val) {
      if (dlUrlInput) dlUrlInput.value = val;
      doDownloadMedia({ rawUrl: val, saveAs: false });
    } else {
      selectUtility('media-downloader');
      if (dlUrlInput) dlUrlInput.focus();
    }
  });
}
if (hubDlUrlInput) {
  hubDlUrlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && btnHubDownload) btnHubDownload.click();
  });
}

if (btnDlOpenFolder) {
  btnDlOpenFolder.addEventListener('click', async () => {
    if (currentDownload && currentDownload.savedPath) {
      await window.generalUtils.showItemInFolder(currentDownload.savedPath);
    }
  });
}

if (btnDlSendTranscript) {
  btnDlSendTranscript.addEventListener('click', () => {
    if (currentDownload && currentDownload.savedPath) {
      selectUtility('video-transcript');
      videoPathInput.value = currentDownload.savedPath;
      doExtractVideo(currentDownload.savedPath);
    }
  });
}

if (btnDlCopyUrl) {
  btnDlCopyUrl.addEventListener('click', async () => {
    const u = (currentDownload && currentDownload.url) || (dlUrlInput && dlUrlInput.value) || '';
    if (u) {
      await window.generalUtils.copyToClipboard(u);
      toast('\u2713 Copied source URL');
    }
  });
}

btnHubFetch.addEventListener('click', () => {
  const val = hubUrlInput.value.trim();
  if (val) {
    urlInput.value = val;
    doFetchTranscript(val);
  } else {
    selectUtility('yt-transcript');
    urlInput.focus();
  }
});
hubUrlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') btnHubFetch.click();
});

btnPaste.addEventListener('click', async () => {
  const clip = await window.generalUtils.readClipboard();
  if (clip && clip.trim()) {
    urlInput.value = clip.trim();
    urlInput.focus();
    toast('Pasted from clipboard');
  } else {
    setStatus('Clipboard is empty.', 'err');
  }
});

btnEmptyPaste.addEventListener('click', async () => {
  const clip = await window.generalUtils.readClipboard();
  if (clip && clip.trim()) {
    urlInput.value = clip.trim();
    doFetchTranscript(clip.trim());
  } else {
    setStatus('Clipboard is empty. Paste a YouTube URL above or click Sample.', 'err');
    urlInput.focus();
  }
});

// -- Search, Grouping, Timestamps, Font Size -------------------
searchInput.addEventListener('input', () => {
  if (activeUtilId === DEVIN_ID) {
    onDevinQuery(searchInput.value);
    return;
  }
  searchQuery = searchInput.value;
  renderCurrentTranscript();
});

btnClearSearch.addEventListener('click', () => {
  if (!searchInput.value) return;
  searchInput.value = '';
  if (activeUtilId === DEVIN_ID) {
    onDevinQuery('');
    searchInput.focus();
    return;
  }
  searchQuery = '';
  renderCurrentTranscript();
  searchInput.focus();
});

groupModeSelect.addEventListener('change', () => {
  groupWindowSec = Number(groupModeSelect.value);
  renderCurrentTranscript();
});

btnTimestamps.addEventListener('click', () => {
  showTimestamps = !showTimestamps;
  btnTimestamps.classList.toggle('active', showTimestamps);
  renderCurrentTranscript();
});

fontSizeSlider.addEventListener('input', () => {
  const px = fontSizeSlider.value + 'px';
  const lh = Math.round(Number(fontSizeSlider.value) * 1.62) + 'px';
  fontSizeVal.textContent = px;
  document.documentElement.style.setProperty('--ed-fs', px);
  document.documentElement.style.setProperty('--ed-lh', lh);
  refreshAllLineNumbers();
});

// -- Copy & Export Actions -------------------------------------
btnCopyMd.addEventListener('click', async () => {
  if (activeUtilId === DEVIN_ID) {
    doDevinCopyMd();
    return;
  }
  if (!currentTranscript) return;
  const blocks = computeBlocks(currentTranscript.segments || [], groupWindowSec);
  const md = formatMarkdownOutput(currentTranscript, blocks);
  await window.generalUtils.copyToClipboard(md);
  setStatus('\u2713 Copied Markdown to clipboard.', 'ok');
  toast('\u2713 Markdown copied to clipboard');
});

btnCopyTxt.addEventListener('click', async () => {
  if (!currentTranscript) return;
  const blocks = computeBlocks(currentTranscript.segments || [], groupWindowSec);
  const txt = formatPlainTextOutput(currentTranscript, blocks);
  await window.generalUtils.copyToClipboard(txt);
  setStatus('\u2713 Copied plain text to clipboard.', 'ok');
  toast('\u2713 Plain text copied to clipboard');
});

async function handleSave(format) {
  if (activeUtilId === DEVIN_ID) {
    if (format === 'md') doDevinExportOne();
    return;
  }
  if (!currentTranscript) return;
  const blocks = computeBlocks(currentTranscript.segments || [], groupWindowSec);
  const content = format === 'txt'
    ? formatPlainTextOutput(currentTranscript, blocks)
    : formatMarkdownOutput(currentTranscript, blocks);

  const res = await window.generalUtils.saveFile({
    suggestedName: currentTranscript.title || currentTranscript.videoId,
    content,
    format,
  });

  if (res && res.ok) {
    setStatus('\u2713 Saved to ' + res.filePath, 'ok');
    toast('\u2713 Saved ' + format.toUpperCase() + ' file');
  } else if (res && !res.canceled && res.error) {
    setStatus(res.error, 'err');
  }
}

btnSaveMd.addEventListener('click', () => handleSave('md'));
btnSaveTxt.addEventListener('click', () => handleSave('txt'));

metaUrl.addEventListener('click', async () => {
  if (activeUtilId === DEVIN_ID) {
    if (devin.summary) window.generalUtils.showItemInFolder(devin.summary.path);
    return;
  }
  if (activeUtilId === 'media-downloader') {
    if (currentDownload && currentDownload.url) {
      window.generalUtils.openExternal(currentDownload.url);
    }
    return;
  }
  if (!currentTranscript) return;
  if (currentTranscript.sourceType === 'video' && currentTranscript.filePath) {
    await window.generalUtils.copyToClipboard(currentTranscript.filePath);
    toast('\u2713 Copied video file path');
  } else if (currentTranscript.url) {
    window.generalUtils.openExternal(currentTranscript.url);
  }
});

// -- Sidebar Toggle, Filter & Two-Click Clear History ----------
btnSidebar.addEventListener('click', () => {
  devinSidebarAuto = false;
  devinSidebarUserSet = true;
  const collapsed = utilSidebar.classList.toggle('collapsed');
  btnSidebar.classList.toggle('active', !collapsed);
  refreshAllLineNumbers();
});

utilSearch.addEventListener('input', renderUtilitiesList);

btnClearHistory.addEventListener('click', async () => {
  const now = Date.now();
  if (now < clearArmedUntil) {
    clearArmedUntil = 0;
    btnClearHistory.classList.remove('armed');
    btnClearHistory.textContent = 'Clear';
    if (activeUtilId === DEVIN_ID) {
      devin.recent = await window.generalUtils.devinClearRecent();
      devin.lastPath = '';
      devin.lastExists = false;
      renderHistory();
      renderDevinChrome();
      toast('Recent databases cleared');
    } else if (activeUtilId === 'media-downloader') {
      downloadHistoryItems = await window.generalUtils.clearDownloadHistory();
      renderHistory();
      toast('Download history cleared');
    } else {
      historyItems = await window.generalUtils.clearHistory();
      renderHistory();
      toast('History cleared');
    }
    return;
  }
  clearArmedUntil = now + 3000;
  btnClearHistory.classList.add('armed');
  btnClearHistory.textContent = 'Clear?';
});

// -- Resizable Sidebar & Split Divider -------------------------
(function wireSidebarResize() {
  let dragging = false;
  sidebarResize.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    sidebarResize.classList.add('dragging');
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const w = Math.max(210, Math.min(480, e.clientX));
    utilSidebar.style.width = w + 'px';
    refreshAllLineNumbers();
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    sidebarResize.classList.remove('dragging');
  });
})();

(function wireSplitDivider() {
  let dragging = false;
  vdivider.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    vdivider.classList.add('dragging');
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const rect = panelSplit.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0.2, Math.min(0.8, (e.clientX - rect.left) / rect.width));
    splitLeft.style.flex = String(ratio);
    splitRight.style.flex = String(1 - ratio);
    refreshAllLineNumbers();
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    vdivider.classList.remove('dragging');
  });
})();

// -- Drag & Drop: .mp4 / .mkv video, or a Devin sessions.db / folder --
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  document.body.classList.add('drag-over');
});
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) document.body.classList.remove('drag-over');
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('drag-over');
  const files = e.dataTransfer && e.dataTransfer.files;
  if (!files || !files.length) return;
  const droppedPath = window.generalUtils.getDroppedPath(files[0]);
  if (!droppedPath) return;
  const baseName = droppedPath.split(/[\\/]/).pop() || '';
  if (/\.(mp4|mkv|m4v|mov|webm)$/i.test(droppedPath)) {
    selectUtility('video-transcript');
    videoPathInput.value = droppedPath;
    doExtractVideo(droppedPath);
  } else if (/\.db(-wal|-shm)?$/i.test(baseName) || !/\.[a-z0-9]{1,8}$/i.test(baseName) || activeUtilId === DEVIN_ID) {
    // A sessions.db, its -wal/-shm, or a folder (main checks which it is).
    doDevinOpen(droppedPath);
  } else {
    toast('Drop a .mp4 / .mkv video, or a Devin sessions.db (or its folder)');
  }
});

// -- Zoom & Keyboard Shortcuts ---------------------------------
function applyZoom(level) {
  zoomLevel = Math.max(-3, Math.min(5, level));
  window.generalUtils.setZoomLevel(zoomLevel);
  const pct = Math.round(Math.pow(1.2, zoomLevel) * 100);
  sbZoom.textContent = pct + '%';
}

sbZoomWrap.addEventListener('click', () => applyZoom(0));

window.addEventListener('keydown', (e) => {
  const ctrl = e.ctrlKey || e.metaKey;
  if (e.key === 'Escape') {
    if (!landing.classList.contains('hidden')) {
      e.preventDefault();
      hideHub();
      return;
    }
    if (document.activeElement === searchInput && searchInput.value) {
      e.preventDefault();
      btnClearSearch.click();
      return;
    }
  }
  if (e.altKey && (e.key === 'h' || e.key === 'H')) {
    e.preventDefault();
    toggleHub();
    return;
  }
  if (ctrl && (e.key === 'b' || e.key === 'B')) {
    e.preventDefault();
    btnSidebar.click();
    return;
  }
  if (ctrl && (e.key === 'o' || e.key === 'O')) {
    e.preventDefault();
    if (activeUtilId === DEVIN_ID) doDevinPick();
    else doBrowseVideo();
    return;
  }
  if (ctrl && (e.key === 'f' || e.key === 'F')) {
    e.preventDefault();
    hideHub();
    searchInput.focus();
    searchInput.select();
    return;
  }
  if (ctrl && (e.key === 's' || e.key === 'S')) {
    e.preventDefault();
    if (activeUtilId === DEVIN_ID) doDevinExportOne();
    else if (currentTranscript) handleSave('md');
    return;
  }
  if (ctrl && e.shiftKey && (e.key === 'c' || e.key === 'C')) {
    e.preventDefault();
    if (activeUtilId === DEVIN_ID) doDevinCopyMd();
    else if (currentTranscript) btnCopyMd.click();
    return;
  }
  if (ctrl && (e.key === '=' || e.key === '+')) {
    e.preventDefault();
    applyZoom(zoomLevel + 0.5);
    return;
  }
  if (ctrl && e.key === '-') {
    e.preventDefault();
    applyZoom(zoomLevel - 0.5);
    return;
  }
  if (ctrl && e.key === '0') {
    e.preventDefault();
    applyZoom(0);
  }
});

// -- Initial Boot ----------------------------------------------
(async function init() {
  setViewMode(currentView);
  selectUtility(activeUtilId);
  renderCurrentTranscript();
  try {
    const hw = await window.generalUtils.getHardwareInfo();
    if (hw && whisperDeviceSel) {
      const autoOpt = whisperDeviceSel.querySelector('option[value="auto"]');
      if (autoOpt) {
        if (hw.hasDml) autoOpt.textContent = 'Device: Auto (GPU DirectML -> CPU)';
        else if (hw.hasCuda) autoOpt.textContent = 'Device: Auto (GPU CUDA -> CPU)';
        else if (hw.hasWebGpu) autoOpt.textContent = 'Device: Auto (GPU WebGPU -> CPU)';
        else autoOpt.textContent = 'Device: Auto (CPU ' + (hw.cpuThreads || '') + 'T)';
      }
      if (sbDevice && (!whisperDeviceSel.value || whisperDeviceSel.value === 'auto')) {
        sbDevice.textContent = hw.hasDml
          ? 'Auto (DirectML)'
          : (hw.hasCuda ? 'Auto (CUDA)' : (hw.hasWebGpu ? 'Auto (WebGPU)' : 'CPU (int8)'));
      }
    }
  } catch (_) {}
  try {
    historyItems = await window.generalUtils.listHistory();
  } catch (_) {
    historyItems = [];
  }
  try {
    downloadHistoryItems = await window.generalUtils.listDownloadHistory();
  } catch (_) {
    downloadHistoryItems = [];
  }
  try {
    // Never re-open the last sessions.db at launch: a live one is a 2+ GB
    // copy. Offer it on Reopen Last instead. (st.open is only set after a
    // renderer reload, when main still holds the database.)
    const st = await window.generalUtils.devinState();
    devin.recent = st.recent || [];
    devin.lastPath = st.lastPath || '';
    devin.lastExists = !!st.lastExists;
    if (devin.lastPath) {
      devinPathInput.value = devin.lastPath;
      requestAnimationFrame(devinShowPathEnd);
    }
    if (st.open) {
      const list = await window.generalUtils.devinList();
      if (list && list.ok) {
        devin.summary = list.summary;
        acceptDevinSessions(list.sessions);
      }
    }
  } catch (_) {}
  renderDevinTable();
  renderDevinDetail();
  renderDevinChrome();
  renderHistory();
})();
