/* --------------------------------------------------------------
   General.Utils -- Electron Renderer
   Utility workbench shell:
     1. YouTube Transcript (URL / ID -> Markdown & Reader)
     2. Video Transcript (Local *.mp4 / *.mkv -> Subtitles & Whisper ASR)
   -------------------------------------------------------------- */

'use strict';

const $ = (id) => document.getElementById(id);

document.documentElement.dataset.theme = 'dark';

// -- Utility Registry ("a home to lotta utils") ----------------
const UTILITIES = [
  {
    id: 'yt-transcript',
    name: 'YouTube Transcript',
    badge: 'YT TRANSCRIPT',
    deckTitle: 'YOUTUBE TRANSCRIPT // VIDEO TO MARKDOWN',
    icon: 'assets/yt.png',
    desc: 'Video URL / ID -> Markdown & timestamped reader',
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
];

// -- State -----------------------------------------------------
const VIEW_MODES = new Set(['reader', 'markdown', 'split']);
let activeUtilId = localStorage.getItem('gu_util') || 'yt-transcript';
if (!UTILITIES.some((u) => u.id === activeUtilId)) activeUtilId = 'yt-transcript';

let currentView = localStorage.getItem('gu_view') || 'reader';
if (!VIEW_MODES.has(currentView)) currentView = 'reader';

let currentTranscript = null;
let historyItems = [];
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
const btnHubBrowseVid = $('btn-hub-browse-video');
const btnHubOpenVid   = $('btn-hub-open-video');
const btnHubSampleMkv = $('btn-hub-sample-mkv');
const btnHubSampleMp4 = $('btn-hub-sample-mp4');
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

const urlInput        = $('url-input');
const btnPaste        = $('btn-paste');
const btnFetch        = $('btn-fetch');
const fetchBtnLbl     = $('fetch-btn-lbl');
const btnSample       = $('btn-sample');

const videoPathInput  = $('video-path-input');
const btnVideoBrowse  = $('btn-video-browse');
const videoModeSelect = $('video-mode');
const whisperModelSel = $('whisper-model');
const btnVideoExtract = $('btn-video-extract');
const videoExtractLbl = $('video-extract-lbl');
const btnSampleMkv    = $('btn-sample-mkv');
const btnSampleMp4    = $('btn-sample-mp4');

const progressRow     = $('progress-row');
const progressFill    = $('progress-fill');
const progressLabel   = $('progress-label');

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
const btnEmptyPaste       = $('btn-empty-paste');
const btnEmptySample      = $('btn-empty-sample');
const videoDropZone       = $('video-drop-zone');
const btnEmptyBrowseVideo = $('btn-empty-browse-video');
const btnEmptySampleMp4   = $('btn-empty-sample-mp4');
const btnEmptySampleMkv   = $('btn-empty-sample-mkv');

const panelReader     = $('panel-reader');
const panelMarkdown   = $('panel-markdown');
const panelSplit      = $('panel-split');
const readerList      = $('reader-list');
const splitReaderList = $('split-reader-list');
const mdEditor        = $('md-editor');
const mdLnums         = $('md-lnums');
const splitEditor     = $('split-editor');
const splitLnums      = $('split-lnums');
const vdivider        = $('vdivider');
const splitLeft       = $('split-left');
const splitRight      = $('split-right');

const sbUtil          = $('sb-util');
const sbStatus        = $('sb-status');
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
function selectUtility(utilId) {
  const spec = UTILITIES.find((u) => u.id === utilId) || UTILITIES[0];
  activeUtilId = spec.id;
  localStorage.setItem('gu_util', activeUtilId);

  activeUtilIco.src = spec.icon;
  activeUtilName.textContent = spec.badge;
  deckChromeIco.src = spec.icon;
  deckChromeTitle.textContent = spec.deckTitle;
  sbUtil.textContent = spec.id;

  const isVideo = activeUtilId === 'video-transcript';
  ytInputRow.classList.toggle('hidden', isVideo);
  videoInputRow.classList.toggle('hidden', !isVideo);
  emptyYtBox.style.display = isVideo ? 'none' : '';
  emptyVideoBox.style.display = isVideo ? '' : 'none';

  if (!currentTranscript) {
    setStatus(
      isVideo
        ? 'Select or drop a local .mp4 or .mkv file, or click Sample .mkv / Sample .mp4.'
        : 'Paste a YouTube link or click Sample to inspect a transcript.'
    );
  }

  hideHub();
  renderUtilitiesList();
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
  const lines = [
    '# ' + (data.title || 'Transcript'),
    '',
    isLocalVideo
      ? '- **Source File:** `' + (data.filePath || data.url || data.title) + '`'
      : '- **Source:** [' + data.url + '](' + data.url + ')',
    isLocalVideo
      ? '- **Container:** `' + (data.container || 'Video') + '`'
      : '- **Video ID:** `' + data.videoId + '`',
  ];
  if (data.author) {
    lines.push((isLocalVideo ? '- **Extraction:** ' : '- **Channel:** ') + data.author);
  }
  lines.push(
    '- **Generated:** ' + (data.generatedAt || new Date().toISOString()),
    '',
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
        : 'Click to copy timestamped YouTube link (t=' + sec + 's)';
      timeBtn.addEventListener('click', async () => {
        const copyVal = isLocalVideo
          ? '[' + block.timestamp + '] ' + block.text
          : 'https://www.youtube.com/watch?v=' + data.videoId + '&t=' + sec + 's';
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
    : 'Open video on YouTube in browser';

  deckVideoBadge.textContent = (isLocalVideo ? (currentTranscript.container || 'VIDEO') : ('ID: ' + currentTranscript.videoId)) +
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
    const row = document.createElement('div');
    row.className = 'hist-row' + (currentTranscript && currentTranscript.videoId === item.videoId ? ' active' : '');
    const img = document.createElement('img');
    img.src = isVideo ? 'assets/video.png' : 'assets/yt.png';
    img.alt = '';

    const info = document.createElement('div');
    info.className = 'hist-info';
    const title = document.createElement('div');
    title.className = 'hist-title';
    title.textContent = item.title || item.videoId;
    const meta = document.createElement('div');
    meta.className = 'hist-meta';
    const srcTag = isVideo ? (item.container || 'VIDEO') : item.videoId;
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

function renderHistory() {
  histCount.textContent = String(historyItems.length);
  hubHistCount.textContent = historyItems.length + ' saved';
  btnClearHistory.disabled = historyItems.length === 0;
  if (historyItems.length === 0) {
    btnClearHistory.classList.remove('armed');
    btnClearHistory.textContent = 'Clear';
  }
  sidebarStat.textContent = UTILITIES.length + ' utilities \u00B7 ' + historyItems.length + ' cached';
  buildHistoryListDom(historyList, historyItems);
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

// -- Busy Lock -------------------------------------------------
function setBusyState(busy, label) {
  isBusy = busy;
  btnFetch.disabled = busy;
  btnSample.disabled = busy;
  urlInput.disabled = busy;
  btnVideoExtract.disabled = busy;
  btnVideoBrowse.disabled = busy;
  btnSampleMkv.disabled = busy;
  btnSampleMp4.disabled = busy;
  videoPathInput.disabled = busy;

  fetchBtnLbl.textContent = busy && activeUtilId === 'yt-transcript' ? (label || 'Fetching\u2026') : 'Get Transcript';
  videoExtractLbl.textContent = busy && activeUtilId === 'video-transcript' ? (label || 'Extracting\u2026') : 'Extract';
  document.body.style.cursor = busy ? 'var(--cursor-wait)' : '';
  if (!busy) hideProgress();
}

// -- Module 1: YouTube Transcript Fetching ---------------------
async function doFetchTranscript(rawUrl) {
  const target = String(rawUrl != null ? rawUrl : urlInput.value).trim();
  if (!target) {
    setStatus('Paste a YouTube video link or 11-character video ID first.', 'err');
    urlInput.focus();
    return;
  }

  selectUtility('yt-transcript');
  setBusyState(true, 'Fetching\u2026');
  setStatus('Fetching transcript from YouTube\u2026', 'busy');

  const result = await window.generalUtils.fetchTranscript(target);
  setBusyState(false);

  if (!result || !result.ok) {
    setStatus((result && result.error) || 'Could not fetch transcript.', 'err');
    return;
  }

  currentTranscript = result;
  if (Array.isArray(result.history)) {
    historyItems = result.history;
  }
  renderCurrentTranscript();
  renderHistory();
  setStatus('\u2713 Transcript ready (' + result.segmentCount + ' cues, ' + result.wordCount + ' words).', 'ok');
}

async function doLoadSampleYt() {
  selectUtility('yt-transcript');
  setBusyState(true, 'Loading\u2026');
  setStatus('Loading sample YouTube transcript\u2026', 'busy');
  const result = await window.generalUtils.loadSampleTranscript();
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

// -- Module 2: Local Video (.mp4 / .mkv) Extraction ------------
async function decodeVideoAudioTo16kMono(filePath) {
  showProgress(28, 'Reading video stream for audio decode...');
  const rawBytes = await window.generalUtils.readVideoBytes(filePath);
  const arrayBuffer = rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength);

  showProgress(38, 'Decoding audio track via Chromium Web Audio...');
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
  const modelKey = whisperModelSel.value || 'whisper-tiny.en';

  setBusyState(true, 'Extracting\u2026');
  showProgress(10, 'Inspecting video container...');
  setStatus('Inspecting ' + filePath.split(/[\\/]/).pop() + '\u2026', 'busy');

  try {
    const step1 = await window.generalUtils.extractVideoTranscript({ filePath, mode });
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
        '\u2713 Extracted ' + step1.segmentCount + ' cues from ' + (step1.method || 'container') + '.',
        'ok'
      );
      toast('\u2713 Video transcript ready');
      return;
    }

    // Tier 2: Decode audio track to 16 kHz mono Float32Array + run Whisper ASR
    let pcm16k;
    try {
      pcm16k = await decodeVideoAudioTo16kMono(step1.filePath);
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
      language: 'en',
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

// -- Wire Buttons & Inputs -------------------------------------
btnFetch.addEventListener('click', () => doFetchTranscript());
urlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doFetchTranscript();
});

btnSample.addEventListener('click', doLoadSampleYt);
btnEmptySample.addEventListener('click', doLoadSampleYt);
btnHubSampleYt.addEventListener('click', doLoadSampleYt);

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
  searchQuery = searchInput.value;
  renderCurrentTranscript();
});

btnClearSearch.addEventListener('click', () => {
  if (!searchInput.value) return;
  searchInput.value = '';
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
    historyItems = await window.generalUtils.clearHistory();
    renderHistory();
    toast('History cleared');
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

// -- Drag & Drop .mp4 / .mkv Files Anywhere --------------------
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
  if (/\.(mp4|mkv|m4v|mov|webm)$/i.test(droppedPath)) {
    selectUtility('video-transcript');
    videoPathInput.value = droppedPath;
    doExtractVideo(droppedPath);
  } else {
    toast('Drop a .mp4 or .mkv video file');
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
    doBrowseVideo();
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
    if (currentTranscript) handleSave('md');
    return;
  }
  if (ctrl && e.shiftKey && (e.key === 'c' || e.key === 'C')) {
    e.preventDefault();
    if (currentTranscript) btnCopyMd.click();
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
    historyItems = await window.generalUtils.listHistory();
  } catch (_) {
    historyItems = [];
  }
  renderHistory();
})();
