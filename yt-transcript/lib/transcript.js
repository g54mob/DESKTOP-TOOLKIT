const { YoutubeTranscript } = require("youtube-transcript");

// ---------------------------------------------------------------------------
// Video ID extraction
// ---------------------------------------------------------------------------

function extractVideoId(input) {
  if (!input) return null;
  const trimmed = input.trim();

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
// Transcript normalization + markdown formatting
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
      text: seg.text.replace(/\s+/g, " ").trim(),
      offset: seg.offset / scale,
      duration: seg.duration / scale,
    }))
    .filter((seg) => seg.text.length > 0);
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

  return paragraphs.map((p) => ({ start: p.start, text: p.texts.join(" ") }));
}

function buildMarkdown({ title, url, videoId, segments }) {
  const paragraphs = groupIntoParagraphs(segments);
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
    lines.push(`**[${formatTimestamp(p.start)}]** ${p.text}`);
    lines.push("");
  }

  return lines.join("\n").trim() + "\n";
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

async function getTranscriptMarkdown(rawUrl, { fetchImpl = fetch } = {}) {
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

  const markdown = buildMarkdown({ title, url: canonicalUrl, videoId, segments });
  return { title: title || videoId, videoId, url: canonicalUrl, markdown };
}

module.exports = { getTranscriptMarkdown, extractVideoId };
