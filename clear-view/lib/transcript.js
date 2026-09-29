// ---------------------------------------------------------------------------
// YouTube transcript fetching.
//
// Ported from the sibling yt-transcript app, with one addition: alongside the
// Markdown blob (used for copy / save) it also returns the structured
// paragraphs, so the renderer can build the transcript view as DOM nodes with
// textContent instead of interpreting Markdown as HTML.
// ---------------------------------------------------------------------------

const { YoutubeTranscript } = require("youtube-transcript");

// ---------------------------------------------------------------------------
// Video ID extraction
// ---------------------------------------------------------------------------

function extractVideoId(input) {
  if (!input) return null;
  const trimmed = String(input).trim();

  // Already a bare 11-char video id
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;

  let url;
  try {
    url = new URL(trimmed);
  } catch (_) {
    return null;
  }

  const host = url.hostname.replace(/^www\./, "").replace(/^m\./, "");

  if (host === "youtu.be") {
    const id = url.pathname.split("/").filter(Boolean)[0];
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  }

  if (host === "youtube.com" || host === "music.youtube.com") {
    if (url.searchParams.has("v")) {
      const id = url.searchParams.get("v");
      return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    const match = url.pathname.match(/\/(shorts|embed|live)\/([A-Za-z0-9_-]{11})/);
    if (match) return match[2];
  }

  return null;
}

// ---------------------------------------------------------------------------
// Video title (via YouTube's public oEmbed endpoint -- no API key needed)
// ---------------------------------------------------------------------------

async function fetchVideoTitle(canonicalUrl, fetchImpl) {
  try {
    const resp = await fetchImpl(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    return data.title || null;
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Transcript normalization + formatting
// ---------------------------------------------------------------------------

// The youtube-transcript library can return offset/duration in either
// milliseconds or seconds depending on which YouTube caption format it had
// to fall back to. Detect the unit from the typical gap between segments
// (real captions are usually 1-10s long, i.e. ~1-10 in seconds, ~1000-10000
// in milliseconds) and normalize everything to seconds.
function normalizeSegments(rawSegments) {
  if (!rawSegments.length) return [];

  const gaps = [];
  for (let i = 1; i < rawSegments.length; i++) {
    const gap = rawSegments[i].offset - rawSegments[i - 1].offset;
    if (gap > 0) gaps.push(gap);
  }
  const avgGap = gaps.length
    ? gaps.reduce((a, b) => a + b, 0) / gaps.length
    : rawSegments[0].duration || 0;
  const scale = avgGap > 50 ? 1000 : 1; // > 50 implies milliseconds

  return rawSegments
    .map((seg) => ({
      text: decodeEntities(seg.text).replace(/\s+/g, " ").trim(),
      offset: seg.offset / scale,
      duration: seg.duration / scale,
    }))
    .filter((seg) => seg.text.length > 0);
}

// Caption text arrives HTML-escaped (and sometimes double-escaped).
function decodeEntities(text) {
  let out = String(text == null ? "" : text);
  for (let i = 0; i < 2; i++) {
    out = out.replace(/&(#\d+|#x[0-9a-fA-F]+|amp|lt|gt|quot|apos|#39|nbsp);/g, (m, code) => {
      switch (code) {
        case "amp": return "&";
        case "lt": return "<";
        case "gt": return ">";
        case "quot": return '"';
        case "apos":
        case "#39": return "'";
        case "nbsp": return " ";
        default:
          if (code[0] === "#") {
            const n = code[1] === "x" || code[1] === "X"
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
  const pad = (n) => String(n).padStart(2, "0");
  return hh > 0 ? `${pad(hh)}:${pad(mm)}:${pad(ss)}` : `${pad(mm)}:${pad(ss)}`;
}

// Group individual caption lines into readable paragraphs so the transcript
// isn't one line per couple of words.
function groupIntoParagraphs(segments, { maxSeconds = 30, maxChars = 500 } = {}) {
  const paragraphs = [];
  let current = null;

  for (const seg of segments) {
    if (!current) {
      current = { start: seg.offset, texts: [seg.text] };
      paragraphs.push(current);
      continue;
    }
    const elapsed = seg.offset + seg.duration - current.start;
    const charCount = current.texts.join(" ").length;
    if (elapsed > maxSeconds || charCount > maxChars) {
      current = { start: seg.offset, texts: [seg.text] };
      paragraphs.push(current);
    } else {
      current.texts.push(seg.text);
    }
  }

  return paragraphs.map((p) => ({
    start: p.start,
    timestamp: formatTimestamp(p.start),
    text: p.texts.join(" "),
  }));
}

function buildMarkdown({ title, url, videoId, paragraphs }) {
  const lines = [
    `# ${title || "YouTube Transcript"}`,
    "",
    `- **Source:** [${url}](${url})`,
    `- **Video ID:** ${videoId}`,
    `- **Generated:** ${new Date().toISOString()}`,
    "",
    "## Transcript",
    "",
  ];

  for (const p of paragraphs) {
    lines.push(`**[${p.timestamp}]** ${p.text}`);
    lines.push("");
  }

  return lines.join("\n").trim() + "\n";
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

async function getTranscript(rawUrl, { fetchImpl = fetch } = {}) {
  const videoId = extractVideoId(rawUrl);
  if (!videoId) {
    throw new Error("Could not find a valid YouTube video ID in that link.");
  }

  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;

  const [title, rawSegments] = await Promise.all([
    fetchVideoTitle(canonicalUrl, fetchImpl),
    YoutubeTranscript.fetchTranscript(videoId, { fetch: fetchImpl }),
  ]);

  const segments = normalizeSegments(rawSegments);
  if (!segments.length) {
    throw new Error("No transcript/captions are available for this video.");
  }

  const paragraphs = groupIntoParagraphs(segments);
  const markdown = buildMarkdown({ title, url: canonicalUrl, videoId, paragraphs });

  return {
    title: title || videoId,
    videoId,
    url: canonicalUrl,
    paragraphs,
    markdown,
  };
}

module.exports = { getTranscript, extractVideoId, formatTimestamp };
