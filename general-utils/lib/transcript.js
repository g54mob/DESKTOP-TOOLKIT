// ---------------------------------------------------------------------------
// YouTube transcript fetching, normalization, grouping, and Markdown export.
// ---------------------------------------------------------------------------

const { YoutubeTranscript } = require('youtube-transcript');

// -- Video ID extraction ----------------------------------------------------

function extractVideoId(input) {
  if (!input) return null;
  const trimmed = String(input).trim();

  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;

  let url;
  try {
    url = new URL(trimmed);
  } catch (_) {
    return null;
  }

  const host = url.hostname.replace(/^www\./, '').replace(/^m\./, '');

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

function buildMarkdown({ title, author, url, videoId, paragraphs, generatedAt }) {
  const lines = [
    '# ' + (title || 'YouTube Transcript'),
    '',
    '- **Source:** [' + url + '](' + url + ')',
    '- **Video ID:** `' + videoId + '`',
  ];
  if (author) {
    lines.push('- **Channel:** ' + author);
  }
  lines.push(
    '- **Generated:** ' + (generatedAt || new Date().toISOString()),
    '',
    '## Transcript',
    ''
  );

  for (const p of paragraphs) {
    lines.push('**[' + p.timestamp + ']** ' + p.text);
    lines.push('');
  }

  return lines.join('\n').trim() + '\n';
}

function computeStats(segments, paragraphs, meta, videoId, canonicalUrl, generatedAt) {
  const lastSeg = segments[segments.length - 1];
  const durationSeconds = lastSeg ? Math.ceil(lastSeg.offset + (lastSeg.duration || 0)) : 0;
  const fullText = paragraphs.map(p => p.text).join(' ');
  const wordCount = fullText.trim() ? fullText.trim().split(/\s+/).length : 0;
  const markdown = buildMarkdown({
    title: meta.title || videoId,
    author: meta.author || null,
    url: canonicalUrl,
    videoId,
    paragraphs,
    generatedAt,
  });

  return {
    title: meta.title || videoId,
    author: meta.author || null,
    videoId,
    url: canonicalUrl,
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

// -- Built-in Sample Transcript (works offline for instant preview) ---------

function getSampleTranscript() {
  const rawCues = [
    { offset: 0, duration: 6, text: 'Welcome to General.Utils, a modular desktop utility workbench designed around the classic dark-bevel retro Windows aesthetic.' },
    { offset: 6, duration: 7, text: 'Instead of scattering single-purpose scripts across dozens of folders, General.Utils brings everyday developer and media tools under one roof.' },
    { offset: 13, duration: 8, text: 'Our first integrated module is YT Transcript: paste any YouTube watch link, short URL, live stream link, or 11-character video ID.' },
    { offset: 32, duration: 7, text: 'Under the hood, the main process fetches captions through Chromium network stack so corporate proxies and OS certificate stores work out of the box.' },
    { offset: 39, duration: 8, text: 'Individual two-second caption fragments are automatically normalized, HTML-decoded, and grouped into clean, readable thirty-second paragraphs.' },
    { offset: 47, duration: 7, text: 'You can switch effortlessly between the formatted Reader view, the line-numbered Markdown source, or a side-by-side Split workspace.' },
    { offset: 66, duration: 8, text: 'Need to locate a specific quote or technical term? Use the live filter bar to highlight matches across every timestamped block in real time.' },
    { offset: 74, duration: 7, text: 'Click any red timestamp badge to copy a direct deep-link to that exact second in the video, or copy a single paragraph with one click.' },
    { offset: 81, duration: 8, text: 'When you are ready to archive or hand the transcript to an LLM, export straight to a clean .md file or copy the formatted Markdown to your clipboard.' },
    { offset: 102, duration: 7, text: 'Every fetched transcript is also indexed in your local History sidebar, so switching back to a previous video is instantaneous.' },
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
    generatedAt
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

// -- Public API -------------------------------------------------------------

async function getTranscript(rawUrl, { fetchImpl = fetch } = {}) {
  const trimmed = String(rawUrl || '').trim();
  if (trimmed.toLowerCase() === 'sample' || trimmed.toLowerCase() === 'demo') {
    return getSampleTranscript();
  }

  const videoId = extractVideoId(trimmed);
  if (!videoId) {
    throw new Error('Could not find a valid 11-character YouTube video ID in that link.');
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

  return computeStats(segments, paragraphs, meta, videoId, canonicalUrl, generatedAt);
}

module.exports = {
  getTranscript,
  getSampleTranscript,
  extractVideoId,
  formatTimestamp,
  groupIntoParagraphs,
  buildMarkdown,
  isEnglishCaptionTrack,
  prioritizeEnglishCaptionTracks,
};
