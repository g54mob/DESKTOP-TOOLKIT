// ---------------------------------------------------------------------------
// YouTube & Instagram Reel transcript fetching, normalization, grouping,
// and Markdown export.
// ---------------------------------------------------------------------------

const { YoutubeTranscript } = require('youtube-transcript');

const IG_BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const DEFAULT_IG_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const IG_WEB_APP_ID = '936619743392459';
const IG_ASBD_ID = '359341';
const IG_DOC_ID_POST_ROOT = '27128499623469141';
const IG_DOC_ID_LOGGED_OUT = '27130156389949648';

// -- Video ID & Instagram Shortcode extraction ------------------------------

function parseUrlLoose(input) {
  const trimmed = String(input || '').trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed);
  } catch (_) {
    if (/^(www\.|m\.)?(youtube\.com|youtu\.be|instagram\.com|instagr\.am)\//i.test(trimmed)) {
      try {
        return new URL('https://' + trimmed);
      } catch (_2) {
        return null;
      }
    }
    return null;
  }
}

function extractInstagramShortcode(input) {
  if (!input) return null;
  const trimmed = String(input).trim();

  const url = parseUrlLoose(trimmed);
  if (!url) return null;

  const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
  if (host !== 'instagram.com' && host !== 'instagr.am') return null;

  // Match /reel/<id>, /reels/<id>, /p/<id>, /tv/<id>, /<user>/reel/<id>, /share/reel/<id>
  const m = url.pathname.match(
    /\/(?:share\/)?(?:reels?|p|tv)\/([A-Za-z0-9_-]{5,64})/i
  );
  if (m && m[1] && !/^(audio|locations|tags)$/i.test(m[1])) {
    return m[1];
  }
  return null;
}

function isInstagramUrl(input) {
  return !!extractInstagramShortcode(input);
}

function instagramShortcodeToPk(shortcode) {
  const clean = String(shortcode || '').trim();
  const core = clean.length > 28 ? clean.slice(0, -28) : clean;
  let pk = 0n;
  for (const ch of core) {
    const idx = IG_BASE64_CHARS.indexOf(ch);
    if (idx === -1) continue;
    pk = pk * 64n + BigInt(idx);
  }
  return pk.toString();
}

function extractVideoId(input) {
  if (!input) return null;
  const trimmed = String(input).trim();

  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;

  const url = parseUrlLoose(trimmed);
  if (!url) return null;

  const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');

  if (host === 'youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0];
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  }

  if (host === 'youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
    if (url.searchParams.has('v')) {
      const id = url.searchParams.get('v');
      return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    const match = url.pathname.match(/\/(shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
    if (match) return match[2];
  }

  return null;
}

// -- Video metadata (YouTube public oEmbed endpoint -- no API key needed) ---

async function fetchVideoMeta(canonicalUrl, fetchImpl) {
  try {
    const resp = await fetchImpl(
      'https://www.youtube.com/oembed?url=' + encodeURIComponent(canonicalUrl) + '&format=json'
    );
    if (!resp.ok) return { title: null, author: null };
    const data = await resp.json();
    return {
      title: data.title || null,
      author: data.author_name || null,
    };
  } catch (_) {
    return { title: null, author: null };
  }
}

// -- Transcript normalization + formatting ----------------------------------

function decodeEntities(text) {
  let out = String(text == null ? '' : text);
  for (let i = 0; i < 2; i++) {
    out = out.replace(/&(#\d+|#x[0-9a-fA-F]+|amp|lt|gt|quot|apos|#39|nbsp);/g, (m, code) => {
      switch (code) {
        case 'amp': return '&';
        case 'lt': return '<';
        case 'gt': return '>';
        case 'quot': return '"';
        case 'apos':
        case '#39': return "'";
        case 'nbsp': return ' ';
        default:
          if (code[0] === '#') {
            const n = code[1] === 'x' || code[1] === 'X'
              ? parseInt(code.slice(2), 16)
              : parseInt(code.slice(1), 10);
            return Number.isFinite(n) ? String.fromCodePoint(n) : m;
          }
          return m;
      }
    });
  }
  return out;
}

function formatTimestamp(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hh > 0 ? pad(hh) + ':' + pad(mm) + ':' + pad(ss) : pad(mm) + ':' + pad(ss);
}

function normalizeSegments(rawSegments) {
  if (!Array.isArray(rawSegments) || !rawSegments.length) return [];

  const gaps = [];
  for (let i = 1; i < rawSegments.length; i++) {
    const gap = rawSegments[i].offset - rawSegments[i - 1].offset;
    if (gap > 0) gaps.push(gap);
  }
  const avgGap = gaps.length
    ? gaps.reduce((a, b) => a + b, 0) / gaps.length
    : rawSegments[0].duration || 0;
  const scale = avgGap > 50 ? 1000 : 1;

  return rawSegments
    .map((seg) => {
      const offset = Math.max(0, Number(seg.offset || 0) / scale);
      const duration = Math.max(0, Number(seg.duration || 0) / scale);
      return {
        text: decodeEntities(seg.text).replace(/\s+/g, ' ').trim(),
        offset,
        duration,
        timestamp: formatTimestamp(offset),
      };
    })
    .filter((seg) => seg.text.length > 0);
}

function groupIntoParagraphs(segments, { maxSeconds = 30, maxChars = 500 } = {}) {
  const paragraphs = [];
  let current = null;

  for (const seg of segments) {
    if (!current) {
      current = { start: seg.offset, end: seg.offset + seg.duration, texts: [seg.text], cueCount: 1 };
      paragraphs.push(current);
      continue;
    }
    const elapsed = seg.offset + seg.duration - current.start;
    const charCount = current.texts.join(' ').length;
    if (elapsed > maxSeconds || charCount > maxChars) {
      current = { start: seg.offset, end: seg.offset + seg.duration, texts: [seg.text], cueCount: 1 };
      paragraphs.push(current);
    } else {
      current.texts.push(seg.text);
      current.end = Math.max(current.end, seg.offset + seg.duration);
      current.cueCount += 1;
    }
  }

  return paragraphs.map((p) => ({
    start: p.start,
    end: p.end,
    cueCount: p.cueCount,
    timestamp: formatTimestamp(p.start),
    text: p.texts.join(' '),
  }));
}

function buildMarkdown({ title, author, url, videoId, sourceType, captionText, paragraphs, generatedAt }) {
  const isIg = sourceType === 'ig';
  const lines = [
    '# ' + (title || (isIg ? 'Instagram Reel Transcript' : 'YouTube Transcript')),
    '',
    '- **Source:** [' + url + '](' + url + ')',
    (isIg ? '- **Reel Shortcode:** `' : '- **Video ID:** `') + videoId + '`',
  ];
  if (author) {
    lines.push((isIg ? '- **Creator:** ' : '- **Channel:** ') + author);
  }
  lines.push(
    '- **Generated:** ' + (generatedAt || new Date().toISOString()),
    ''
  );

  if (captionText && String(captionText).trim()) {
    lines.push(
      '## Post Caption',
      '',
      String(captionText).trim(),
      ''
    );
  }

  lines.push(
    '## Transcript',
    ''
  );

  for (const p of paragraphs) {
    lines.push('**[' + p.timestamp + ']** ' + p.text);
    lines.push('');
  }

  return lines.join('\n').trim() + '\n';
}

function computeStats(segments, paragraphs, meta, videoId, canonicalUrl, generatedAt, extra = {}) {
  const lastSeg = segments[segments.length - 1];
  const durationSeconds = Math.max(
    Number(extra.durationSeconds) || 0,
    lastSeg ? Math.ceil(lastSeg.offset + (lastSeg.duration || 0)) : 0
  );
  const fullText = paragraphs.map(p => p.text).join(' ');
  const wordCount = fullText.trim() ? fullText.trim().split(/\s+/).length : 0;
  const sourceType = extra.sourceType || 'yt';
  const captionText = extra.captionText || null;
  const markdown = buildMarkdown({
    title: meta.title || videoId,
    author: meta.author || null,
    url: canonicalUrl,
    videoId,
    sourceType,
    captionText,
    paragraphs,
    generatedAt,
  });

  return {
    sourceType,
    title: meta.title || videoId,
    author: meta.author || null,
    videoId,
    url: canonicalUrl,
    captionText,
    method: extra.method || null,
    trackLabel: extra.trackLabel || null,
    generatedAt,
    durationSeconds,
    durationFormatted: formatTimestamp(durationSeconds),
    segmentCount: segments.length,
    paragraphCount: paragraphs.length,
    wordCount,
    charCount: markdown.length,
    segments,
    paragraphs,
    markdown,
  };
}

// -- Built-in Sample Transcripts (work offline for instant preview) ---------

function getSampleTranscript() {
  const rawCues = [
    { offset: 0, duration: 6, text: 'Welcome to General.Utils, a modular desktop utility workbench designed around the classic dark-bevel retro Windows aesthetic.' },
    { offset: 6, duration: 7, text: 'Instead of scattering single-purpose scripts across dozens of folders, General.Utils brings everyday developer and media tools under one roof.' },
    { offset: 13, duration: 8, text: 'Our first integrated module is YT & Reel Transcript: paste any YouTube link, 11-character video ID, or Instagram Reel URL.' },
    { offset: 32, duration: 7, text: 'Under the hood, the main process fetches captions and Reel streams through Chromium network stack so corporate proxies and OS certificate stores work out of the box.' },
    { offset: 39, duration: 8, text: 'Individual two-second caption fragments are automatically normalized, HTML-decoded, and grouped into clean, readable thirty-second paragraphs.' },
    { offset: 47, duration: 7, text: 'You can switch effortlessly between the formatted Reader view, the line-numbered Markdown source, or a side-by-side Split workspace.' },
    { offset: 66, duration: 8, text: 'Need to locate a specific quote or technical term? Use the live filter bar to highlight matches across every timestamped block in real time.' },
    { offset: 74, duration: 7, text: 'Click any red timestamp badge to copy a direct deep-link to that exact second in the video, or copy a single paragraph with one click.' },
    { offset: 81, duration: 8, text: 'When you are ready to archive or hand the transcript to an LLM, export straight to a clean .md file or copy the formatted Markdown to your clipboard.' },
    { offset: 102, duration: 7, text: 'Every fetched transcript is also indexed in your local History sidebar, so switching back to a previous video or Reel is instantaneous.' },
    { offset: 109, duration: 6, text: 'More utilities drop right into the left navigation rail as the workbench grows. Select a tool, run your workflow, and stay in flow.' },
  ];
  const segments = normalizeSegments(rawCues);
  const paragraphs = groupIntoParagraphs(segments);
  const videoId = 'dQw4w9WgXcQ';
  const canonicalUrl = 'https://www.youtube.com/watch?v=' + videoId;
  const generatedAt = '2026-10-19T12:00:00.000Z';
  return computeStats(
    segments,
    paragraphs,
    {
      title: 'General.Utils Workbench // YouTube Transcript Architecture Overview',
      author: 'Desktop Toolkit Engineering',
    },
    videoId,
    canonicalUrl,
    generatedAt,
    { sourceType: 'yt' }
  );
}

function getSampleReelTranscript() {
  const rawCues = [
    { offset: 0, duration: 5, text: 'I found a cozy indie game where your entire job is sorting four thousand paving stones by hand.' },
    { offset: 5, duration: 6, text: 'Every stone has its own shape, color gradient, and surface pattern, and you arrange them into neat Mosaic grids.' },
    { offset: 11, duration: 6, text: 'When you paste an Instagram Reel link into General.Utils, it queries Instagram GraphQL for the Reel metadata and DASH audio stream.' },
    { offset: 17, duration: 7, text: 'The compact M4A audio stream is decoded to 16 kHz mono PCM via Chromium Web Audio and transcribed locally with Whisper ONNX.' },
    { offset: 24, duration: 6, text: 'Both the creator post caption and the timestamped spoken transcript are combined into a single clean Markdown document.' },
  ];
  const segments = normalizeSegments(rawCues);
  const paragraphs = groupIntoParagraphs(segments);
  const shortcode = 'DdD9Kb6qZt5';
  const canonicalUrl = 'https://www.instagram.com/reel/' + shortcode + '/';
  const generatedAt = '2026-10-19T12:00:00.000Z';
  return computeStats(
    segments,
    paragraphs,
    {
      title: 'I Found a Game About Sorting 4,000 Paving Stones',
      author: '@misseosttv',
    },
    shortcode,
    canonicalUrl,
    generatedAt,
    {
      sourceType: 'ig',
      durationSeconds: 45,
      captionText: 'I Found a Game About Sorting 4,000 Paving Stones #CozyGames #IndieGames #NewGameReleases #steamgames #organizinggames',
      method: 'Whisper ASR',
    }
  );
}

// -- English Caption Track Selection ----------------------------------------

function isEnglishLanguageCode(code) {
  const norm = String(code || '').trim().toLowerCase();
  return norm === 'en' || norm === 'eng' || norm.startsWith('en-') || norm.startsWith('en_');
}

function getCaptionTrackLabel(track) {
  if (!track || !track.name) return '';
  if (typeof track.name.simpleText === 'string') return track.name.simpleText.trim();
  if (Array.isArray(track.name.runs)) {
    return track.name.runs.map((r) => (r && r.text) || '').join('').trim();
  }
  return '';
}

function isAsrCaptionTrack(track) {
  if (!track || typeof track !== 'object') return false;
  if (String(track.kind || '').trim().toLowerCase() === 'asr') return true;
  const vss = String(track.vssId || '').trim().toLowerCase();
  return vss.startsWith('a.');
}

function isEnglishCaptionTrack(track) {
  if (!track || typeof track !== 'object') return false;
  if (isEnglishLanguageCode(track.languageCode)) return true;
  const vss = String(track.vssId || '').trim().toLowerCase();
  if (vss === '.en' || vss === 'a.en' || vss.startsWith('.en-') || vss.startsWith('a.en-') || vss.startsWith('.en_') || vss.startsWith('a.en_')) {
    return true;
  }
  const label = getCaptionTrackLabel(track).toLowerCase();
  return /^english\b/.test(label);
}

function englishTrackPriority(track) {
  const code = String((track && track.languageCode) || '').trim().toLowerCase();
  const asr = isAsrCaptionTrack(track);
  const base = asr ? 10 : 0;
  if (code === 'en') return base + 0;
  if (code === 'en-us' || code === 'en_us' || code === 'en-gb' || code === 'en_gb') return base + 1;
  if (isEnglishLanguageCode(code)) return base + 2;
  return base + 3;
}

function prioritizeEnglishCaptionTracks(captionTracks) {
  if (!Array.isArray(captionTracks) || !captionTracks.length) return captionTracks;
  const enTracks = captionTracks
    .filter(isEnglishCaptionTrack)
    .slice()
    .sort((a, b) => englishTrackPriority(a) - englishTrackPriority(b));

  if (!enTracks.length) {
    return captionTracks;
  }

  return enTracks.map((track) => ({
    ...track,
    languageCode: 'en',
  }));
}

function rewritePlayerResponseCaptions(playerData) {
  const tracklist = playerData &&
    playerData.captions &&
    playerData.captions.playerCaptionsTracklistRenderer;
  if (tracklist && Array.isArray(tracklist.captionTracks)) {
    tracklist.captionTracks = prioritizeEnglishCaptionTracks(tracklist.captionTracks);
  }
  return playerData;
}

function rewriteInlinePlayerResponseHtml(html) {
  if (typeof html !== 'string') return html;
  const token = 'var ytInitialPlayerResponse = ';
  const startIdx = html.indexOf(token);
  if (startIdx === -1) return html;
  const jsonStart = startIdx + token.length;
  let depth = 0;
  for (let i = jsonStart; i < html.length; i++) {
    const ch = html[i];
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(html.slice(jsonStart, i + 1));
          rewritePlayerResponseCaptions(parsed);
          return html.slice(0, jsonStart) + JSON.stringify(parsed) + html.slice(i + 1);
        } catch (_) {
          return html;
        }
      }
    }
  }
  return html;
}

function createEnglishFetch(fetchImpl) {
  return async function englishFetch(input, init) {
    const urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : String(input));
    let nextInit = init ? { ...init } : {};
    const headers = new Headers((init && init.headers) || {});

    if (!headers.has('Accept-Language')) {
      headers.set('Accept-Language', 'en-US,en;q=0.9');
    } else {
      headers.set('Accept-Language', 'en-US,en;q=0.9');
    }
    nextInit.headers = headers;

    const isInnerTubePlayer = urlStr.includes('/youtubei/v1/player');
    if (isInnerTubePlayer && typeof nextInit.body === 'string') {
      try {
        const parsedBody = JSON.parse(nextInit.body);
        if (parsedBody && parsedBody.context && parsedBody.context.client) {
          parsedBody.context.client.hl = 'en';
          parsedBody.context.client.gl = 'US';
          nextInit.body = JSON.stringify(parsedBody);
        }
      } catch (_) {}
    }

    const resp = await fetchImpl(input, nextInit);

    if (isInnerTubePlayer && resp && typeof resp.json === 'function') {
      return new Proxy(resp, {
        get(target, prop) {
          if (prop === 'json') {
            return async () => {
              const data = await target.json();
              return rewritePlayerResponseCaptions(data);
            };
          }
          const val = target[prop];
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }

    const isWatchPage = urlStr.includes('youtube.com/watch');
    if (isWatchPage && resp && typeof resp.text === 'function') {
      return new Proxy(resp, {
        get(target, prop) {
          if (prop === 'text') {
            return async () => {
              const rawHtml = await target.text();
              return rewriteInlinePlayerResponseHtml(rawHtml);
            };
          }
          const val = target[prop];
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }

    return resp;
  };
}

async function fetchEnglishTranscriptSegments(videoId, fetchImpl) {
  const englishFetch = createEnglishFetch(fetchImpl);
  try {
    return await YoutubeTranscript.fetchTranscript(videoId, {
      lang: 'en',
      fetch: englishFetch,
    });
  } catch (err) {
    const msg = (err && err.message) || String(err);
    const availMatch = msg.match(/Available languages:\s*(.+)$/i);
    if (availMatch) {
      const avail = availMatch[1]
        .split(',')
        .map((s) => s.trim().replace(/\s*\([A-Za-z0-9_-]{11}\)\s*$/, ''))
        .filter(Boolean);
      const enVariant = avail.find(isEnglishLanguageCode);
      if (enVariant) {
        return await YoutubeTranscript.fetchTranscript(videoId, {
          lang: enVariant,
          fetch: fetchImpl,
        });
      }
      throw new Error('No English transcript or captions are available for this video.');
    }
    throw err;
  }
}

// -- Instagram Reel Metadata & Stream Extraction ----------------------------

function parseIsoDurationSeconds(isoStr) {
  if (!isoStr || typeof isoStr !== 'string') return 0;
  const m = isoStr.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:([0-9.]+)S)?/i);
  if (!m) return 0;
  const h = Number(m[1] || 0);
  const min = Number(m[2] || 0);
  const s = Number(m[3] || 0);
  return Math.round(h * 3600 + min * 60 + s);
}

function parseDashManifest(dashXml) {
  if (!dashXml || typeof dashXml !== 'string') {
    return { durationSeconds: 0, audioUrl: null, subtitleUrl: null };
  }
  const durMatch = dashXml.match(/mediaPresentationDuration="([^"]+)"/i);
  const durationSeconds = durMatch ? parseIsoDurationSeconds(durMatch[1]) : 0;

  let audioUrl = null;
  const audioBlock = dashXml.match(/<AdaptationSet\b[^>]*contentType="audio"[\s\S]*?<\/AdaptationSet>/i);
  if (audioBlock) {
    const baseMatch = audioBlock[0].match(/<BaseURL>([\s\S]*?)<\/BaseURL>/i);
    if (baseMatch && baseMatch[1]) {
      audioUrl = decodeEntities(baseMatch[1]).trim();
    }
  }

  let subtitleUrl = null;
  const textBlock = dashXml.match(/<AdaptationSet\b[^>]*contentType="(?:text|subtitles)"[\s\S]*?<\/AdaptationSet>/i);
  if (textBlock) {
    const baseMatch = textBlock[0].match(/<BaseURL>([\s\S]*?)<\/BaseURL>/i);
    if (baseMatch && baseMatch[1]) {
      subtitleUrl = decodeEntities(baseMatch[1]).trim();
    }
  }

  return { durationSeconds, audioUrl, subtitleUrl };
}

function deriveReelTitle(captionText, author, shortcode) {
  if (captionText && typeof captionText === 'string') {
    const lines = captionText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^(#\S+\s*)+$/.test(l));
    if (lines.length > 0) {
      let first = lines[0].replace(/(?:\s+#[A-Za-z0-9_]+)+\s*$/, '').trim();
      if (!first) first = lines[0];
      if (first.length > 88) first = first.slice(0, 85).trim() + '...';
      return first;
    }
  }
  return 'Instagram Reel by ' + (author || shortcode);
}

async function postInstagramGraphql(shortcode, { docId, friendlyName, variables, fetchImpl = fetch }) {
  const csrf = 'gu' + shortcode.replace(/[^A-Za-z0-9]/g, '').slice(0, 12) + 'csrf';
  const lsd = 'AVqbxe3J_YA';
  const body = new URLSearchParams({
    lsd,
    fb_api_caller_class: 'RelayModern',
    fb_api_req_friendly_name: friendlyName,
    server_timestamps: 'true',
    variables: JSON.stringify(variables),
    doc_id: docId,
  });

  const resp = await fetchImpl('https://www.instagram.com/api/graphql', {
    method: 'POST',
    headers: {
      'User-Agent': DEFAULT_IG_UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-IG-App-ID': IG_WEB_APP_ID,
      'X-ASBD-ID': IG_ASBD_ID,
      'X-IG-WWW-Claim': '0',
      'X-FB-Friendly-Name': friendlyName,
      'X-CSRFToken': csrf,
      'X-FB-LSD': lsd,
      'X-Requested-With': 'XMLHttpRequest',
      'Sec-Fetch-Dest': 'empty',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Site': 'same-origin',
      'Origin': 'https://www.instagram.com',
      'Referer': 'https://www.instagram.com/reel/' + shortcode + '/',
      'Cookie': 'csrftoken=' + csrf,
    },
    body: body.toString(),
  });

  if (!resp.ok) return null;
  const text = await resp.text();
  if (!text || text.trim()[0] !== '{') return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

function normalizeInstagramMediaItem(rawItem, fallbackShortcode) {
  if (!rawItem || typeof rawItem !== 'object') return null;

  // Unwrap carousel if the root item is a multi-item post containing a video
  let mediaNode = rawItem;
  if (
    (!Array.isArray(mediaNode.video_versions) || !mediaNode.video_versions.length) &&
    !mediaNode.video_dash_manifest &&
    Array.isArray(rawItem.carousel_media)
  ) {
    const vidChild = rawItem.carousel_media.find(
      (c) => c && ((Array.isArray(c.video_versions) && c.video_versions.length) || c.video_dash_manifest || c.video_url)
    );
    if (vidChild) mediaNode = { ...rawItem, ...vidChild, user: rawItem.user || vidChild.user, caption: rawItem.caption || vidChild.caption };
  }

  const shortcode = mediaNode.code || mediaNode.shortcode || fallbackShortcode;
  const canonicalUrl = 'https://www.instagram.com/reel/' + shortcode + '/';
  const user = mediaNode.user || mediaNode.owner || {};
  const username = user.username || null;
  const fullName = user.full_name || null;
  const author = username ? '@' + username : (fullName || 'Instagram Creator');

  const captionText = (
    (mediaNode.caption && typeof mediaNode.caption.text === 'string' && mediaNode.caption.text) ||
    (mediaNode.edge_media_to_caption?.edges?.[0]?.node?.text) ||
    ''
  ).trim();

  const dashInfo = parseDashManifest(mediaNode.video_dash_manifest || '');
  const videoVersions = Array.isArray(mediaNode.video_versions) ? mediaNode.video_versions : [];
  const videoUrl = (videoVersions[0] && videoVersions[0].url) || mediaNode.video_url || null;

  let durationSeconds = Math.round(Number(mediaNode.video_duration) || 0) || dashInfo.durationSeconds;
  if (!durationSeconds && videoUrl) {
    try {
      const efgParam = new URL(videoUrl).searchParams.get('efg');
      if (efgParam) {
        const efg = JSON.parse(Buffer.from(efgParam, 'base64').toString('utf8'));
        if (efg && Number(efg.duration_s) > 0) {
          durationSeconds = Math.round(Number(efg.duration_s));
        }
      }
    } catch (_) {}
  }

  const hasAudio = mediaNode.has_audio !== false;
  const title = deriveReelTitle(captionText, author, shortcode);

  return {
    shortcode,
    canonicalUrl,
    title,
    author,
    username,
    fullName,
    captionText,
    hasAudio,
    durationSeconds,
    dashAudioUrl: dashInfo.audioUrl || null,
    subtitleUrl: dashInfo.subtitleUrl || mediaNode.video_subtitles_uri || null,
    videoUrl,
  };
}

async function fetchInstagramReelInfo(rawUrlOrShortcode, { fetchImpl = fetch } = {}) {
  const shortcode = extractInstagramShortcode(rawUrlOrShortcode) || String(rawUrlOrShortcode || '').trim();
  if (!shortcode || !/^[A-Za-z0-9_-]{5,64}$/.test(shortcode)) {
    throw new Error('Could not find a valid Instagram Reel shortcode in that URL.');
  }

  // Strategy 1: PolarisPostRootQuery (doc_id 27128499623469141)
  const gql1 = await postInstagramGraphql(shortcode, {
    docId: IG_DOC_ID_POST_ROOT,
    friendlyName: 'PolarisPostRootQuery',
    variables: {
      shortcode,
      __relay_internal__pv__PolarisAIGMMediaWebLabelEnabledrelayprovider: false,
    },
    fetchImpl,
  });
  const item1 = gql1?.data?.xdt_api__v1__media__shortcode__web_info?.items?.[0];
  if (item1) {
    const norm = normalizeInstagramMediaItem(item1, shortcode);
    if (norm && (norm.dashAudioUrl || norm.videoUrl || norm.captionText)) {
      return norm;
    }
  }

  // Strategy 2: PolarisLoggedOutDesktopWWWPostRootContentQuery (doc_id 27130156389949648)
  const mediaId = instagramShortcodeToPk(shortcode);
  if (mediaId && mediaId !== '0') {
    const gql2 = await postInstagramGraphql(shortcode, {
      docId: IG_DOC_ID_LOGGED_OUT,
      friendlyName: 'PolarisLoggedOutDesktopWWWPostRootContentQuery',
      variables: { media_id: mediaId },
      fetchImpl,
    });
    const media2 = gql2?.data?.xig_polaris_media;
    const item2 = media2?.if_not_gated_logged_out || media2;
    if (item2 && typeof item2 === 'object') {
      const norm = normalizeInstagramMediaItem(item2, shortcode);
      if (norm && (norm.dashAudioUrl || norm.videoUrl || norm.captionText)) {
        return norm;
      }
    }
  }

  throw new Error(
    'Could not load Instagram Reel "' + shortcode + '". Make sure the Reel URL is public and accessible.'
  );
}

async function downloadInstagramMediaBuffer(mediaUrl, { fetchImpl = fetch } = {}) {
  if (!mediaUrl || typeof mediaUrl !== 'string') {
    throw new Error('No media stream URL available for this Instagram Reel.');
  }
  const resp = await fetchImpl(mediaUrl, {
    headers: {
      'User-Agent': DEFAULT_IG_UA,
      'Referer': 'https://www.instagram.com/',
      'Accept': '*/*',
    },
  });
  if (!resp.ok) {
    throw new Error('Instagram CDN returned HTTP ' + resp.status + ' while downloading Reel stream.');
  }
  const ab = await resp.arrayBuffer();
  return Buffer.from(ab);
}

function captionToFallbackSegments(captionText, durationSeconds) {
  const cleaned = String(captionText || '').trim();
  if (!cleaned) return [];
  const rawLines = cleaned
    .split(/\r?\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!rawLines.length) return [];

  const totalDur = Math.max(5, Number(durationSeconds) || rawLines.length * 4);
  const step = Math.max(2, totalDur / rawLines.length);

  return rawLines.map((line, idx) => {
    const offset = Math.round(idx * step);
    return {
      offset,
      duration: Math.max(2, Math.round(step)),
      timestamp: formatTimestamp(offset),
      text: line,
    };
  });
}

function buildInstagramTranscriptResult({
  shortcode,
  url,
  title,
  author,
  captionText,
  durationSeconds,
  method,
  trackLabel,
  segments,
  generatedAt,
}) {
  const normalized = normalizeSegments(segments);
  const paragraphs = groupIntoParagraphs(normalized);
  const ts = generatedAt || new Date().toISOString();
  const canonicalUrl = url || ('https://www.instagram.com/reel/' + shortcode + '/');

  return computeStats(
    normalized,
    paragraphs,
    {
      title: title || ('Instagram Reel ' + shortcode),
      author: author || 'Instagram Creator',
    },
    shortcode,
    canonicalUrl,
    ts,
    {
      sourceType: 'ig',
      captionText: captionText || null,
      durationSeconds: durationSeconds || 0,
      method: method || 'Whisper ASR',
      trackLabel: trackLabel || null,
    }
  );
}

// -- Public API -------------------------------------------------------------

async function getTranscript(rawUrl, { fetchImpl = fetch } = {}) {
  const trimmed = String(rawUrl || '').trim();
  if (trimmed.toLowerCase() === 'sample' || trimmed.toLowerCase() === 'demo') {
    return getSampleTranscript();
  }
  if (trimmed.toLowerCase() === 'sample-reel' || trimmed.toLowerCase() === 'sample-ig') {
    return getSampleReelTranscript();
  }

  const videoId = extractVideoId(trimmed);
  if (!videoId) {
    throw new Error('Could not find a valid YouTube video URL/ID or Instagram Reel URL.');
  }

  const canonicalUrl = 'https://www.youtube.com/watch?v=' + videoId;

  const [meta, rawSegments] = await Promise.all([
    fetchVideoMeta(canonicalUrl, fetchImpl),
    fetchEnglishTranscriptSegments(videoId, fetchImpl),
  ]);

  const segments = normalizeSegments(rawSegments);
  if (!segments.length) {
    throw new Error('No English transcript or captions are available for this video.');
  }

  const paragraphs = groupIntoParagraphs(segments);
  const generatedAt = new Date().toISOString();

  return computeStats(segments, paragraphs, meta, videoId, canonicalUrl, generatedAt, { sourceType: 'yt' });
}

module.exports = {
  getTranscript,
  getSampleTranscript,
  getSampleReelTranscript,
  extractVideoId,
  extractInstagramShortcode,
  isInstagramUrl,
  instagramShortcodeToPk,
  fetchInstagramReelInfo,
  downloadInstagramMediaBuffer,
  captionToFallbackSegments,
  buildInstagramTranscriptResult,
  formatTimestamp,
  groupIntoParagraphs,
  buildMarkdown,
  isEnglishCaptionTrack,
  prioritizeEnglishCaptionTracks,
};
