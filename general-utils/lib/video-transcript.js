// ---------------------------------------------------------------------------
// Local Video (.mp4 / .mkv) Transcript Extraction Engine
//
// Two extraction tiers:
//   1. Embedded & Sidecar Subtitle Tracks (instant, <50ms, 100% exact):
//      - Matroska (.mkv / .webm) EBML parser for S_TEXT/UTF8, S_TEXT/ASS,
//        S_TEXT/SSA, and S_TEXT/WEBVTT subtitle tracks.
//      - ISO BMFF (.mp4 / .m4v / .mov) atom parser for tx3g, text, wvtt, and
//        stpp subtitle tracks.
//      - Sidecar .srt / .vtt detection alongside the video file.
//   2. Speech-to-Text Audio Transcription (offline Whisper ONNX via
//      @huggingface/transformers):
//      - Accepts 16 kHz mono Float32Array decoded from the video's audio track
//        by Chromium's Web Audio engine (or pure-JS PCM track / system ffmpeg)
//        and runs quantized Whisper ASR locally.
// ---------------------------------------------------------------------------

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { formatTimestamp, groupIntoParagraphs, buildMarkdown } = require('./transcript');

const SUPPORTED_VIDEO_EXTS = new Set(['.mp4', '.mkv', '.m4v', '.mov', '.webm']);

const WHISPER_MODELS = {
  'whisper-tiny.en': {
    id: 'Xenova/whisper-tiny.en',
    label: 'Whisper Tiny (English, ~40 MB)',
    multilingual: false,
  },
  'whisper-tiny': {
    id: 'Xenova/whisper-tiny',
    label: 'Whisper Tiny (Multilingual, ~40 MB)',
    multilingual: true,
  },
  'whisper-base.en': {
    id: 'Xenova/whisper-base.en',
    label: 'Whisper Base (English, ~75 MB)',
    multilingual: false,
  },
};

const HALLUCINATION_RE = /^(thank you( for watching| for listening)?|thanks for watching|subtitles by .*|captions by .*|www\..*|\s*\[music\]\s*|\s*\(music\)\s*|\s*you\s*)$/i;

// -- Text & Subtitle Cleaning Helpers ---------------------------------------

function decodeHtmlEntities(text) {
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

function cleanSubtitleText(raw, isAss = false) {
  let text = String(raw == null ? '' : raw).replace(/\0/g, '').trim();
  if (!text) return '';

  if (isAss) {
    // Matroska ASS/SSA block format:
    // ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text
    let commaCount = 0;
    let idx = 0;
    while (commaCount < 8 && idx < text.length) {
      const next = text.indexOf(',', idx);
      if (next === -1) break;
      commaCount += 1;
      idx = next + 1;
    }
    if (commaCount === 8) {
      text = text.slice(idx);
    }
    // Strip ASS override tags like {\an8} or {\pos(100,200)}
    text = text.replace(/\{[^}]*\}/g, '');
    text = text.replace(/\\[Nn]/g, ' ');
    text = text.replace(/\\h/g, ' ');
  }

  // Strip WebVTT / SRT inline HTML tags like <i>, <b>, <c.color>, <v Speaker>
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, '');
  text = decodeHtmlEntities(text);
  return text.replace(/\s+/g, ' ').trim();
}

function dedupeAndSortSegments(rawSegments) {
  const sorted = rawSegments
    .filter((s) => s && typeof s.text === 'string' && s.text.trim().length > 0)
    .map((s) => {
      const offset = Math.max(0, Number(s.offset) || 0);
      const duration = Math.max(0.5, Number(s.duration) || 2.5);
      return {
        offset,
        duration,
        timestamp: formatTimestamp(offset),
        text: s.text.trim(),
      };
    })
    .sort((a, b) => a.offset - b.offset);

  const out = [];
  for (const seg of sorted) {
    const prev = out[out.length - 1];
    if (prev && prev.text === seg.text && Math.abs(seg.offset - prev.offset) < 1.0) {
      prev.duration = Math.max(prev.duration, seg.offset + seg.duration - prev.offset);
      continue;
    }
    out.push(seg);
  }
  return out;
}

// -- SRT / WebVTT Parser ----------------------------------------------------

function parseTimecodeToSeconds(tc) {
  const clean = String(tc || '').trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 3) {
    return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
  }
  if (parts.length === 2) {
    return Number(parts[0]) * 60 + Number(parts[1]);
  }
  return Number(clean) || 0;
}

function parseSrtOrVtt(content) {
  const normalized = String(content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const segments = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length || /^WEBVTT/i.test(lines[0]) || /^NOTE\b/i.test(lines[0])) continue;

    let tcLineIdx = -1;
    for (let i = 0; i < Math.min(3, lines.length); i++) {
      if (lines[i].includes('-->')) {
        tcLineIdx = i;
        break;
      }
    }
    if (tcLineIdx === -1) continue;

    const tcMatch = lines[tcLineIdx].match(/([0-9:.]+,[0-9]+|[0-9:.]+)\s*-->\s*([0-9:.]+,[0-9]+|[0-9:.]+)/);
    if (!tcMatch) continue;

    const start = parseTimecodeToSeconds(tcMatch[1]);
    const end = parseTimecodeToSeconds(tcMatch[2]);
    const rawText = lines.slice(tcLineIdx + 1).join(' ');
    const text = cleanSubtitleText(rawText, false);
    if (text) {
      segments.push({
        offset: start,
        duration: Math.max(0.5, end - start),
        text,
      });
    }
  }

  return dedupeAndSortSegments(segments);
}

// -- Matroska (.mkv / .webm) EBML Container Parser --------------------------

function readVintId(buf, pos) {
  if (pos >= buf.length) return null;
  const first = buf[pos];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    len += 1;
    mask >>= 1;
  }
  if (len > 4 || pos + len > buf.length) return null;
  let id = 0;
  for (let i = 0; i < len; i++) {
    id = id * 256 + buf[pos + i];
  }
  return { id, len };
}

function readVintSize(buf, pos) {
  if (pos >= buf.length) return null;
  const first = buf[pos];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    len += 1;
    mask >>= 1;
  }
  if (len > 8 || pos + len > buf.length) return null;

  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < len; i++) {
    const b = buf[pos + i];
    if (b !== 0xff) allOnes = false;
    value = value * 256 + b;
  }
  return { size: allOnes ? -1 : value, len };
}

function readEbmlUint(buf, start, size) {
  let val = 0;
  for (let i = 0; i < size && start + i < buf.length; i++) {
    val = val * 256 + buf[start + i];
  }
  return val;
}

function readEbmlFloat(buf, start, size) {
  if (size === 4 && start + 4 <= buf.length) return buf.readFloatBE(start);
  if (size === 8 && start + 8 <= buf.length) return buf.readDoubleBE(start);
  return 0;
}

function readEbmlString(buf, start, size) {
  if (size <= 0 || start + size > buf.length) return '';
  return buf.subarray(start, start + size).toString('utf8').replace(/\0+$/, '').trim();
}

function parseMkvContainer(buf) {
  // Check EBML magic 0x1A45DFA3
  if (buf.length < 4 || buf.readUInt32BE(0) !== 0x1A45DFA3) {
    throw new Error('File does not have a valid Matroska (EBML) header.');
  }

  let timestampScale = 1000000; // default 1ms in nanoseconds
  let durationScaled = 0;
  const tracks = [];
  const rawCuesByTrack = new Map();

  function walkElements(start, end, depth, parentId) {
    let pos = start;
    while (pos < end && pos < buf.length) {
      const idInfo = readVintId(buf, pos);
      if (!idInfo) break;
      const sizeInfo = readVintSize(buf, pos + idInfo.len);
      if (!sizeInfo) break;

      const dataStart = pos + idInfo.len + sizeInfo.len;
      const dataEnd = sizeInfo.size < 0 ? end : Math.min(end, dataStart + sizeInfo.size);
      const dataLen = Math.max(0, dataEnd - dataStart);
      const id = idInfo.id;

      // Segment (0x18538067), Info (0x1549A966), Tracks (0x1654AE6B)
      if (id === 0x18538067 || id === 0x1549A966 || id === 0x1654AE6B) {
        walkElements(dataStart, dataEnd, depth + 1, id);
      } else if (parentId === 0x1549A966) {
        if (id === 0x2AD7B1) timestampScale = readEbmlUint(buf, dataStart, dataLen) || 1000000;
        else if (id === 0x4489) durationScaled = readEbmlFloat(buf, dataStart, dataLen);
      } else if (parentId === 0x1654AE6B && id === 0xAE) {
        // TrackEntry
        const track = {
          number: 0,
          type: 0,
          typeName: 'unknown',
          codecId: '',
          language: 'und',
          name: '',
        };
        let tPos = dataStart;
        while (tPos < dataEnd) {
          const tid = readVintId(buf, tPos);
          if (!tid) break;
          const tsz = readVintSize(buf, tPos + tid.len);
          if (!tsz) break;
          const d0 = tPos + tid.len + tsz.len;
          const d1 = tsz.size < 0 ? dataEnd : Math.min(dataEnd, d0 + tsz.size);
          const dLen = Math.max(0, d1 - d0);

          if (tid.id === 0xD7) track.number = readEbmlUint(buf, d0, dLen);
          else if (tid.id === 0x83) track.type = readEbmlUint(buf, d0, dLen);
          else if (tid.id === 0x86) track.codecId = readEbmlString(buf, d0, dLen);
          else if (tid.id === 0x536E) track.name = readEbmlString(buf, d0, dLen);
          else if (tid.id === 0x22B59C || tid.id === 0x22B59D) track.language = readEbmlString(buf, d0, dLen) || 'und';
          tPos = d1;
        }
        track.typeName = track.type === 1 ? 'video' : (track.type === 2 ? 'audio' : (track.type === 0x11 ? 'subtitle' : 'other'));
        if (track.typeName === 'subtitle' || /^S_TEXT\//i.test(track.codecId)) {
          track.typeName = 'subtitle';
          rawCuesByTrack.set(track.number, []);
        }
        tracks.push(track);
      } else if (id === 0x1F43B675) {
        // Cluster
        parseCluster(dataStart, dataEnd);
      }

      if (dataEnd <= pos) break;
      pos = dataEnd;
    }
  }

  function parseBlockPayload(blockStart, blockEnd, clusterTimestamp, blockDurationScaled) {
    if (blockEnd - blockStart < 4) return;
    const trackVint = readVintSize(buf, blockStart);
    if (!trackVint) return;
    const trackNum = trackVint.size;
    if (!rawCuesByTrack.has(trackNum)) return;

    const headerEnd = blockStart + trackVint.len + 3;
    if (headerEnd > blockEnd) return;
    const relTimecode = buf.readInt16BE(blockStart + trackVint.len);
    const flags = buf[blockStart + trackVint.len + 2];
    const lacing = (flags & 0x06) >> 1;
    // Subtitle blocks do not use lacing; take payload from headerEnd..blockEnd
    if (lacing !== 0) return;

    const trackInfo = tracks.find((t) => t.number === trackNum);
    const isAss = trackInfo && /S_TEXT\/(ASS|SSA)/i.test(trackInfo.codecId);
    const rawStr = buf.subarray(headerEnd, blockEnd).toString('utf8');
    const text = cleanSubtitleText(rawStr, isAss);
    if (!text) return;

    const offsetSec = Math.max(0, ((clusterTimestamp + relTimecode) * timestampScale) / 1e9);
    const durSec = blockDurationScaled > 0
      ? Math.max(0.5, (blockDurationScaled * timestampScale) / 1e9)
      : 3.0;

    rawCuesByTrack.get(trackNum).push({
      offset: offsetSec,
      duration: durSec,
      text,
    });
  }

  function parseCluster(cStart, cEnd) {
    let clusterTimestamp = 0;
    let pos = cStart;
    while (pos < cEnd && pos < buf.length) {
      const idInfo = readVintId(buf, pos);
      if (!idInfo) break;
      const sizeInfo = readVintSize(buf, pos + idInfo.len);
      if (!sizeInfo) break;
      const d0 = pos + idInfo.len + sizeInfo.len;
      const d1 = sizeInfo.size < 0 ? cEnd : Math.min(cEnd, d0 + sizeInfo.size);
      const dLen = Math.max(0, d1 - d0);

      if (idInfo.id === 0xE7) {
        clusterTimestamp = readEbmlUint(buf, d0, dLen);
      } else if (idInfo.id === 0xA3) {
        // SimpleBlock
        parseBlockPayload(d0, d1, clusterTimestamp, 0);
      } else if (idInfo.id === 0xA0) {
        // BlockGroup
        let bgPos = d0;
        let blkStart = -1;
        let blkEnd = -1;
        let blkDur = 0;
        while (bgPos < d1) {
          const bid = readVintId(buf, bgPos);
          if (!bid) break;
          const bsz = readVintSize(buf, bgPos + bid.len);
          if (!bsz) break;
          const bd0 = bgPos + bid.len + bsz.len;
          const bd1 = bsz.size < 0 ? d1 : Math.min(d1, bd0 + bsz.size);
          if (bid.id === 0xA1) {
            blkStart = bd0;
            blkEnd = bd1;
          } else if (bid.id === 0x9B) {
            blkDur = readEbmlUint(buf, bd0, bd1 - bd0);
          }
          bgPos = bd1;
        }
        if (blkStart !== -1) {
          parseBlockPayload(blkStart, blkEnd, clusterTimestamp, blkDur);
        }
      }

      if (d1 <= pos) break;
      pos = d1;
    }
  }

  walkElements(0, buf.length, 0, 0);

  const durationSeconds = durationScaled > 0 ? Math.round((durationScaled * timestampScale) / 1e9) : 0;
  const subtitleTracks = [];
  for (const track of tracks) {
    if (track.typeName === 'subtitle') {
      const cues = dedupeAndSortSegments(rawCuesByTrack.get(track.number) || []);
      subtitleTracks.push({
        trackNumber: track.number,
        codecId: track.codecId,
        language: track.language || 'und',
        name: track.name || ('Track #' + track.number),
        segments: cues,
      });
    }
  }

  return {
    container: 'MKV (Matroska)',
    durationSeconds,
    tracks,
    subtitleTracks,
  };
}

// -- ISO BMFF (.mp4 / .m4v / .mov) Container Parser -------------------------

function readMp4Box(buf, pos, end) {
  if (pos + 8 > end || pos + 8 > buf.length) return null;
  let size = buf.readUInt32BE(pos);
  const type = buf.subarray(pos + 4, pos + 8).toString('latin1');
  let headerLen = 8;

  if (size === 1) {
    if (pos + 16 > end || pos + 16 > buf.length) return null;
    const hi = buf.readUInt32BE(pos + 8);
    const lo = buf.readUInt32BE(pos + 12);
    size = hi * 4294967296 + lo;
    headerLen = 16;
  } else if (size === 0) {
    size = end - pos;
  }

  if (size < headerLen) return null;
  const boxEnd = Math.min(end, pos + size);
  return {
    type,
    start: pos,
    dataStart: pos + headerLen,
    end: boxEnd,
    size: boxEnd - pos,
  };
}

function unpackMp4Lang(packed) {
  const c1 = ((packed >> 10) & 0x1F) + 0x60;
  const c2 = ((packed >> 5) & 0x1F) + 0x60;
  const c3 = (packed & 0x1F) + 0x60;
  const lang = String.fromCharCode(c1, c2, c3);
  return /^[a-z]{3}$/.test(lang) ? lang : 'und';
}

function parseMp4SubtitleSample(buf, start, end, codec) {
  const len = end - start;
  if (len <= 0 || start >= buf.length) return '';

  if (codec === 'tx3g' || codec === 'text') {
    if (len < 2) return '';
    const strLen = buf.readUInt16BE(start);
    if (strLen <= 0 || start + 2 + strLen > end) return '';
    const raw = buf.subarray(start + 2, start + 2 + strLen).toString('utf8');
    return cleanSubtitleText(raw, false);
  }

  if (codec === 'wvtt') {
    const parts = [];
    let pos = start;
    while (pos + 8 <= end) {
      const box = readMp4Box(buf, pos, end);
      if (!box) break;
      if (box.type === 'vttc') {
        let vpos = box.dataStart;
        while (vpos + 8 <= box.end) {
          const sub = readMp4Box(buf, vpos, box.end);
          if (!sub) break;
          if (sub.type === 'payl') {
            parts.push(buf.subarray(sub.dataStart, sub.end).toString('utf8'));
          }
          vpos = sub.end;
        }
      }
      pos = box.end;
    }
    return cleanSubtitleText(parts.join(' '), false);
  }

  if (codec === 'stpp') {
    const xml = buf.subarray(start, end).toString('utf8');
    const pMatches = xml.match(/<p\b[^>]*>([\s\S]*?)<\/p>/gi) || [];
    const joined = pMatches.map((p) => p.replace(/<[^>]+>/g, ' ')).join(' ');
    return cleanSubtitleText(joined, false);
  }

  return '';
}

function parseMp4Container(buf) {
  let durationSeconds = 0;
  const tracks = [];
  const subtitleTracks = [];
  let trackIndex = 0;

  function parseTrak(tStart, tEnd) {
    trackIndex += 1;
    let timescale = 1000;
    let trackDuration = 0;
    let language = 'und';
    let handlerType = '';
    let codec = '';
    let stts = [];
    let stsc = [];
    let defaultSampleSize = 0;
    let sampleSizes = [];
    let chunkOffsets = [];

    function walkTrak(s0, s1) {
      let pos = s0;
      while (pos + 8 <= s1) {
        const box = readMp4Box(buf, pos, s1);
        if (!box) break;
        const d0 = box.dataStart;
        const d1 = box.end;

        if (box.type === 'mdia' || box.type === 'minf' || box.type === 'stbl') {
          walkTrak(d0, d1);
        } else if (box.type === 'mdhd' && d1 - d0 >= 20) {
          const version = buf[d0];
          if (version === 1 && d1 - d0 >= 32) {
            timescale = buf.readUInt32BE(d0 + 20) || 1000;
            trackDuration = buf.readUInt32BE(d0 + 24) * 4294967296 + buf.readUInt32BE(d0 + 28);
            language = unpackMp4Lang(buf.readUInt16BE(d0 + 32));
          } else {
            timescale = buf.readUInt32BE(d0 + 12) || 1000;
            trackDuration = buf.readUInt32BE(d0 + 16);
            if (d1 - d0 >= 22) language = unpackMp4Lang(buf.readUInt16BE(d0 + 20));
          }
        } else if (box.type === 'hdlr' && d1 - d0 >= 12) {
          handlerType = buf.subarray(d0 + 8, d0 + 12).toString('latin1');
        } else if (box.type === 'stsd' && d1 - d0 >= 16) {
          const entryCount = buf.readUInt32BE(d0 + 4);
          if (entryCount >= 1 && d0 + 16 <= d1) {
            codec = buf.subarray(d0 + 12, d0 + 16).toString('latin1').trim();
          }
        } else if (box.type === 'stts' && d1 - d0 >= 8) {
          const count = buf.readUInt32BE(d0 + 4);
          let p = d0 + 8;
          for (let i = 0; i < count && p + 8 <= d1; i++, p += 8) {
            stts.push({ count: buf.readUInt32BE(p), delta: buf.readUInt32BE(p + 4) });
          }
        } else if (box.type === 'stsc' && d1 - d0 >= 8) {
          const count = buf.readUInt32BE(d0 + 4);
          let p = d0 + 8;
          for (let i = 0; i < count && p + 12 <= d1; i++, p += 12) {
            stsc.push({
              firstChunk: buf.readUInt32BE(p),
              samplesPerChunk: buf.readUInt32BE(p + 4),
            });
          }
        } else if (box.type === 'stsz' && d1 - d0 >= 12) {
          defaultSampleSize = buf.readUInt32BE(d0 + 4);
          const count = buf.readUInt32BE(d0 + 8);
          if (defaultSampleSize === 0) {
            let p = d0 + 12;
            for (let i = 0; i < count && p + 4 <= d1; i++, p += 4) {
              sampleSizes.push(buf.readUInt32BE(p));
            }
          } else {
            sampleSizes = new Array(count).fill(defaultSampleSize);
          }
        } else if (box.type === 'stco' && d1 - d0 >= 8) {
          const count = buf.readUInt32BE(d0 + 4);
          let p = d0 + 8;
          for (let i = 0; i < count && p + 4 <= d1; i++, p += 4) {
            chunkOffsets.push(buf.readUInt32BE(p));
          }
        } else if (box.type === 'co64' && d1 - d0 >= 8) {
          const count = buf.readUInt32BE(d0 + 4);
          let p = d0 + 8;
          for (let i = 0; i < count && p + 8 <= d1; i++, p += 8) {
            const hi = buf.readUInt32BE(p);
            const lo = buf.readUInt32BE(p + 4);
            chunkOffsets.push(hi * 4294967296 + lo);
          }
        }

        pos = box.end;
      }
    }

    walkTrak(tStart, tEnd);

    const isSub = handlerType === 'sbtl' || handlerType === 'text' || handlerType === 'subt' ||
      codec === 'tx3g' || codec === 'wvtt' || codec === 'stpp';
    const typeName = handlerType === 'vide' ? 'video' : (handlerType === 'soun' ? 'audio' : (isSub ? 'subtitle' : 'other'));

    tracks.push({
      number: trackIndex,
      typeName,
      codecId: codec || handlerType,
      language,
      name: 'Track #' + trackIndex,
    });

    if (trackDuration > 0 && timescale > 0) {
      durationSeconds = Math.max(durationSeconds, Math.round(trackDuration / timescale));
    }

    if (!isSub || !chunkOffsets.length || !sampleSizes.length) return;

    // Expand sample deltas from stts
    const sampleDeltas = [];
    for (const entry of stts) {
      for (let i = 0; i < entry.count; i++) sampleDeltas.push(entry.delta);
    }

    // Walk chunks -> samples
    const rawCues = [];
    let sampleIdx = 0;
    let currentDts = 0;

    for (let chunkIdx = 0; chunkIdx < chunkOffsets.length; chunkIdx++) {
      const chunkNum = chunkIdx + 1;
      let samplesInChunk = 1;
      for (let i = 0; i < stsc.length; i++) {
        if (stsc[i].firstChunk <= chunkNum) {
          samplesInChunk = stsc[i].samplesPerChunk;
        } else {
          break;
        }
      }

      let byteOffset = chunkOffsets[chunkIdx];
      for (let s = 0; s < samplesInChunk && sampleIdx < sampleSizes.length; s++) {
        const sz = sampleSizes[sampleIdx];
        const delta = sampleDeltas[sampleIdx] || 0;
        const startSec = currentDts / timescale;
        const durSec = delta / timescale;
        currentDts += delta;
        sampleIdx += 1;

        if (sz > 0 && byteOffset + sz <= buf.length) {
          const text = parseMp4SubtitleSample(buf, byteOffset, byteOffset + sz, codec || 'tx3g');
          if (text) {
            rawCues.push({
              offset: startSec,
              duration: Math.max(0.5, durSec || 2.5),
              text,
            });
          }
        }
        byteOffset += sz;
      }
    }

    subtitleTracks.push({
      trackNumber: trackIndex,
      codecId: codec || handlerType,
      language,
      name: 'Track #' + trackIndex,
      segments: dedupeAndSortSegments(rawCues),
    });
  }

  let pos = 0;
  while (pos + 8 <= buf.length) {
    const box = readMp4Box(buf, pos, buf.length);
    if (!box) break;
    if (box.type === 'moov') {
      let mpos = box.dataStart;
      while (mpos + 8 <= box.end) {
        const sub = readMp4Box(buf, mpos, box.end);
        if (!sub) break;
        if (sub.type === 'mvhd' && sub.end - sub.dataStart >= 20) {
          const ver = buf[sub.dataStart];
          if (ver === 1 && sub.end - sub.dataStart >= 32) {
            const ts = buf.readUInt32BE(sub.dataStart + 20) || 1000;
            const dur = buf.readUInt32BE(sub.dataStart + 24) * 4294967296 + buf.readUInt32BE(sub.dataStart + 28);
            durationSeconds = Math.max(durationSeconds, Math.round(dur / ts));
          } else {
            const ts = buf.readUInt32BE(sub.dataStart + 12) || 1000;
            const dur = buf.readUInt32BE(sub.dataStart + 16);
            durationSeconds = Math.max(durationSeconds, Math.round(dur / ts));
          }
        } else if (sub.type === 'trak') {
          parseTrak(sub.dataStart, sub.end);
        }
        mpos = sub.end;
      }
    }
    pos = box.end;
  }

  return {
    container: 'MP4 (ISO BMFF)',
    durationSeconds,
    tracks,
    subtitleTracks,
  };
}

// -- Sidecar Subtitle Lookup (.srt / .vtt next to video) --------------------

function findSidecarSubtitles(videoPath) {
  try {
    const dir = path.dirname(videoPath);
    const ext = path.extname(videoPath);
    const base = path.basename(videoPath, ext);
    const candidates = [
      base + '.en.srt',
      base + '.en.vtt',
      base + '.eng.srt',
      base + '.eng.vtt',
      base + '.srt',
      base + '.vtt',
    ];
    for (const name of candidates) {
      const full = path.join(dir, name);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const text = fs.readFileSync(full, 'utf8');
        const segments = parseSrtOrVtt(text);
        if (segments.length > 0) {
          return {
            fileName: name,
            filePath: full,
            segments,
          };
        }
      }
    }
  } catch (_) {}
  return null;
}

// -- Container Inspection & Embedded Transcript Extraction ------------------

function inspectVideoBuffer(buf, fileName = 'video.mp4') {
  const ext = path.extname(fileName).toLowerCase();
  const isMkvMagic = buf.length >= 4 && buf.readUInt32BE(0) === 0x1A45DFA3;
  if (ext === '.mkv' || ext === '.webm' || isMkvMagic) {
    return parseMkvContainer(buf);
  }
  return parseMp4Container(buf);
}

function buildVideoTranscriptResult({
  filePath,
  fileName,
  container,
  method,
  trackLabel,
  durationSeconds,
  tracks,
  segments,
  generatedAt,
}) {
  const lastSeg = segments[segments.length - 1];
  const computedDur = Math.max(
    durationSeconds || 0,
    lastSeg ? Math.ceil(lastSeg.offset + (lastSeg.duration || 0)) : 0
  );
  const paragraphs = groupIntoParagraphs(segments);
  const fullText = paragraphs.map((p) => p.text).join(' ');
  const wordCount = fullText.trim() ? fullText.trim().split(/\s+/).length : 0;
  const ts = generatedAt || new Date().toISOString();

  const markdown = buildMarkdown({
    title: fileName,
    author: container + ' // ' + method + (trackLabel ? ' (' + trackLabel + ')' : ''),
    url: filePath || fileName,
    videoId: path.extname(fileName).replace('.', '').toUpperCase() || 'VIDEO',
    paragraphs,
    generatedAt: ts,
  });

  return {
    sourceType: 'video',
    videoId: 'file:' + (filePath || fileName),
    title: fileName,
    author: method + (trackLabel ? ' [' + trackLabel + ']' : ''),
    url: filePath || fileName,
    filePath: filePath || null,
    fileName,
    container,
    method,
    trackLabel: trackLabel || '',
    tracks: tracks || [],
    generatedAt: ts,
    durationSeconds: computedDur,
    durationFormatted: formatTimestamp(computedDur),
    segmentCount: segments.length,
    paragraphCount: paragraphs.length,
    wordCount,
    charCount: markdown.length,
    segments,
    paragraphs,
    markdown,
  };
}

// -- Local Whisper ONNX ASR Pipeline ----------------------------------------

let cachedTranscriber = null;
let cachedModelKey = null;

async function getWhisperPipeline(modelKey, { cacheDir, fetchImpl, onProgress } = {}) {
  const spec = WHISPER_MODELS[modelKey] || WHISPER_MODELS['whisper-tiny.en'];
  if (cachedTranscriber && cachedModelKey === spec.id) {
    return { transcriber: cachedTranscriber, spec };
  }

  const hf = await import('@huggingface/transformers');
  if (cacheDir) {
    hf.env.cacheDir = cacheDir;
    hf.env.useFSCache = true;
    hf.env.allowLocalModels = true;
  }
  if (fetchImpl) {
    hf.env.fetch = fetchImpl;
  }

  if (onProgress) {
    onProgress({
      stage: 'model',
      message: 'Loading ' + spec.label + ' ONNX model...',
      percent: 10,
    });
  }

  cachedTranscriber = await hf.pipeline('automatic-speech-recognition', spec.id, {
    dtype: 'q8',
    session_options: {
      enableCpuMemArena: false,
    },
    progress_callback: (info) => {
      if (!onProgress || !info) return;
      if (info.status === 'progress' && Number.isFinite(info.progress)) {
        onProgress({
          stage: 'download',
          message: 'Downloading ' + (info.file || spec.id) + ' (' + Math.round(info.progress) + '%)...',
          percent: Math.round(info.progress),
        });
      }
    },
  });
  cachedModelKey = spec.id;

  return { transcriber: cachedTranscriber, spec };
}

function computeAudioRms(samples) {
  if (!samples || !samples.length) return 0;
  let sumSq = 0;
  const step = Math.max(1, Math.floor(samples.length / 50000));
  let count = 0;
  for (let i = 0; i < samples.length; i += step) {
    const v = samples[i];
    sumSq += v * v;
    count += 1;
  }
  return count > 0 ? Math.sqrt(sumSq / count) : 0;
}

async function transcribePcmFloat32(float32Samples, {
  modelKey = 'whisper-tiny.en',
  language = 'en',
  cacheDir,
  fetchImpl,
  onProgress,
} = {}) {
  if (!(float32Samples instanceof Float32Array) || float32Samples.length === 0) {
    throw new Error('Decoded audio stream is empty.');
  }

  const rms = computeAudioRms(float32Samples);
  if (rms < 1e-4) {
    throw new Error('The video audio track contains only silence.');
  }

  const { transcriber, spec } = await getWhisperPipeline(modelKey, {
    cacheDir,
    fetchImpl,
    onProgress,
  });

  if (onProgress) {
    onProgress({
      stage: 'transcribe',
      message: 'Running local Whisper ASR on ' + Math.round(float32Samples.length / 16000) + 's of 16 kHz audio...',
      percent: 55,
    });
  }

  const opts = {
    return_timestamps: true,
    chunk_length_s: 30,
    stride_length_s: 5,
  };
  if (spec.multilingual && language && language !== 'auto') {
    opts.language = language;
    opts.task = 'transcribe';
  }

  const output = await transcriber(float32Samples, opts);
  const rawChunks = Array.isArray(output?.chunks) && output.chunks.length
    ? output.chunks
    : (output?.text ? [{ timestamp: [0, float32Samples.length / 16000], text: output.text }] : []);

  const rawSegments = [];
  for (const ch of rawChunks) {
    const text = cleanSubtitleText(ch.text, false);
    if (!text || HALLUCINATION_RE.test(text)) continue;
    const t0 = Array.isArray(ch.timestamp) && Number.isFinite(ch.timestamp[0]) ? ch.timestamp[0] : 0;
    const t1 = Array.isArray(ch.timestamp) && Number.isFinite(ch.timestamp[1]) ? ch.timestamp[1] : (t0 + 4);
    rawSegments.push({
      offset: Math.max(0, t0),
      duration: Math.max(0.5, t1 - t0),
      text,
    });
  }

  const segments = dedupeAndSortSegments(rawSegments);
  if (!segments.length) {
    throw new Error('Whisper completed but no spoken words were detected in the audio track.');
  }

  return {
    segments,
    modelLabel: spec.label,
  };
}

// -- Programmatic Sample .mkv & .mp4 Builders (for instant testing) ---------

function encodeVintId(id) {
  const bytes = [];
  let v = id;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return Buffer.from(bytes);
}

function encodeVintSize(size) {
  if (size < 0x7f) return Buffer.from([0x80 | size]);
  if (size < 0x3fff) return Buffer.from([0x40 | ((size >> 8) & 0x3f), size & 0xff]);
  return Buffer.from([
    0x20 | ((size >> 16) & 0x1f),
    (size >> 8) & 0xff,
    size & 0xff,
  ]);
}

function ebmlEl(id, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([encodeVintId(id), encodeVintSize(body.length), body]);
}

function ebmlUint(id, num) {
  const bytes = [];
  let v = num;
  do {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  } while (v > 0);
  return ebmlEl(id, Buffer.from(bytes));
}

function createSampleMkvBuffer(cues) {
  const sampleCues = cues || [
    { offsetMs: 0, text: 'Welcome to the General.Utils Video Transcript module for local MP4 and MKV files.' },
    { offsetMs: 7000, text: 'When you drop an MKV or MP4 container, the EBML and ISO BMFF parsers first inspect every embedded track.' },
    { offsetMs: 15000, text: 'If the container carries soft subtitle tracks such as S_TEXT/UTF8, ASS/SSA, tx3g, or WebVTT, cues extract in under fifty milliseconds.' },
    { offsetMs: 33000, text: 'When a video has no subtitle track, General.Utils decodes the audio stream to 16 kHz mono PCM via Chromium Web Audio.' },
    { offsetMs: 41000, text: 'The decoded waveform is then transcribed locally on-device using an int8 quantized ONNX Whisper model with zero cloud calls.' },
    { offsetMs: 50000, text: 'Every extracted transcript supports live search highlighting, paragraph grouping, and one-click Markdown export.' },
  ];

  const ebmlHeader = ebmlEl(0x1A45DFA3, Buffer.concat([
    ebmlUint(0x4286, 1),
    ebmlUint(0x42F7, 1),
    ebmlUint(0x42F2, 4),
    ebmlUint(0x42F3, 8),
    ebmlEl(0x4282, Buffer.from('matroska', 'ascii')),
    ebmlUint(0x4287, 4),
    ebmlUint(0x4285, 2),
  ]));

  const durFloat = Buffer.alloc(4);
  durFloat.writeFloatBE(58000, 0);
  const info = ebmlEl(0x1549A966, Buffer.concat([
    ebmlUint(0x2AD7B1, 1000000), // 1ms scale
    ebmlEl(0x4489, durFloat),
  ]));

  const videoTrack = ebmlEl(0xAE, Buffer.concat([
    ebmlUint(0xD7, 1),
    ebmlUint(0x83, 1),
    ebmlEl(0x86, Buffer.from('V_MPEG4/ISO/AVC', 'ascii')),
    ebmlEl(0x536E, Buffer.from('Main Video', 'utf8')),
  ]));

  const audioTrack = ebmlEl(0xAE, Buffer.concat([
    ebmlUint(0xD7, 2),
    ebmlUint(0x83, 2),
    ebmlEl(0x86, Buffer.from('A_AAC', 'ascii')),
    ebmlEl(0x22B59C, Buffer.from('eng', 'ascii')),
  ]));

  const subTrack = ebmlEl(0xAE, Buffer.concat([
    ebmlUint(0xD7, 3),
    ebmlUint(0x83, 0x11),
    ebmlEl(0x86, Buffer.from('S_TEXT/UTF8', 'ascii')),
    ebmlEl(0x22B59C, Buffer.from('eng', 'ascii')),
    ebmlEl(0x536E, Buffer.from('English Captions', 'utf8')),
  ]));

  const tracks = ebmlEl(0x1654AE6B, Buffer.concat([videoTrack, audioTrack, subTrack]));

  const clusters = sampleCues.map((cue) => {
    const textBuf = Buffer.from(cue.text, 'utf8');
    const blockHeader = Buffer.from([0x83, 0x00, 0x00, 0x80]); // track 3, relTime 0, keyframe
    const simpleBlock = ebmlEl(0xA3, Buffer.concat([blockHeader, textBuf]));
    return ebmlEl(0x1F43B675, Buffer.concat([
      ebmlUint(0xE7, cue.offsetMs),
      simpleBlock,
    ]));
  });

  const segment = ebmlEl(0x18538067, Buffer.concat([info, tracks, ...clusters]));
  return Buffer.concat([ebmlHeader, segment]);
}

function mp4Box(type, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const hdr = Buffer.alloc(8);
  hdr.writeUInt32BE(8 + body.length, 0);
  hdr.write(type, 4, 4, 'latin1');
  return Buffer.concat([hdr, body]);
}

function createSampleMp4Buffer(cues) {
  const sampleCues = cues || [
    { deltaMs: 6000, text: 'Sample MP4 container with an ISO BMFF tx3g timed text subtitle track.' },
    { deltaMs: 7000, text: 'The MP4 parser walks moov, trak, mdia, minf, and stbl sample tables directly in memory.' },
    { deltaMs: 8000, text: 'Each tx3g sample stores a 16-bit big-endian UTF-8 byte length followed by the caption payload.' },
  ];

  const ftyp = mp4Box('ftyp', Buffer.from('isom\x00\x00\x02\x00isomiso2mp41', 'latin1'));

  const sampleBuffers = sampleCues.map((c) => {
    const strBuf = Buffer.from(c.text, 'utf8');
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(strBuf.length, 0);
    return Buffer.concat([lenBuf, strBuf]);
  });

  // ftyp is 28 bytes; mdat header is 8 bytes -> mdat data starts at offset 36
  const mdatPayload = Buffer.concat(sampleBuffers);
  const mdat = mp4Box('mdat', mdatPayload);
  const firstSampleOffset = ftyp.length + 8;

  const totalDurMs = sampleCues.reduce((a, b) => a + b.deltaMs, 0);

  // mvhd (version 0)
  const mvhdBody = Buffer.alloc(100);
  mvhdBody.writeUInt32BE(1000, 12); // timescale = 1000
  mvhdBody.writeUInt32BE(totalDurMs, 16);
  const mvhd = mp4Box('mvhd', mvhdBody);

  // mdhd (version 0)
  const mdhdBody = Buffer.alloc(24);
  mdhdBody.writeUInt32BE(1000, 12);
  mdhdBody.writeUInt32BE(totalDurMs, 16);
  mdhdBody.writeUInt16BE(0x15C7, 20); // 'eng'
  const mdhd = mp4Box('mdhd', mdhdBody);

  // hdlr ('sbtl')
  const hdlrBody = Buffer.alloc(24);
  hdlrBody.write('sbtl', 8, 4, 'latin1');
  const hdlr = mp4Box('hdlr', hdlrBody);

  // stsd ('tx3g')
  const stsdBody = Buffer.alloc(24);
  stsdBody.writeUInt32BE(1, 4);
  stsdBody.writeUInt32BE(16, 8);
  stsdBody.write('tx3g', 12, 4, 'latin1');
  const stsd = mp4Box('stsd', stsdBody);

  // stts
  const sttsBody = Buffer.alloc(8 + sampleCues.length * 8);
  sttsBody.writeUInt32BE(sampleCues.length, 4);
  sampleCues.forEach((c, i) => {
    sttsBody.writeUInt32BE(1, 8 + i * 8);
    sttsBody.writeUInt32BE(c.deltaMs, 12 + i * 8);
  });
  const stts = mp4Box('stts', sttsBody);

  // stsc (1 chunk with N samples)
  const stscBody = Buffer.alloc(20);
  stscBody.writeUInt32BE(1, 4);
  stscBody.writeUInt32BE(1, 8);
  stscBody.writeUInt32BE(sampleCues.length, 12);
  stscBody.writeUInt32BE(1, 16);
  const stsc = mp4Box('stsc', stscBody);

  // stsz
  const stszBody = Buffer.alloc(12 + sampleBuffers.length * 4);
  stszBody.writeUInt32BE(0, 4);
  stszBody.writeUInt32BE(sampleBuffers.length, 8);
  sampleBuffers.forEach((b, i) => {
    stszBody.writeUInt32BE(b.length, 12 + i * 4);
  });
  const stsz = mp4Box('stsz', stszBody);

  // stco
  const stcoBody = Buffer.alloc(12);
  stcoBody.writeUInt32BE(1, 4);
  stcoBody.writeUInt32BE(firstSampleOffset, 8);
  const stco = mp4Box('stco', stcoBody);

  const stbl = mp4Box('stbl', Buffer.concat([stsd, stts, stsc, stsz, stco]));
  const minf = mp4Box('minf', stbl);
  const mdia = mp4Box('mdia', Buffer.concat([mdhd, hdlr, minf]));
  const trak = mp4Box('trak', mdia);
  const moov = mp4Box('moov', Buffer.concat([mvhd, trak]));

  return Buffer.concat([ftyp, mdat, moov]);
}

function getSampleVideoTranscript() {
  const buf = createSampleMkvBuffer();
  const info = inspectVideoBuffer(buf, 'sample-lecture-architecture.mkv');
  const subTrack = info.subtitleTracks[0];
  return buildVideoTranscriptResult({
    filePath: 'sample-lecture-architecture.mkv',
    fileName: 'sample-lecture-architecture.mkv',
    container: info.container,
    method: 'Embedded Subtitle Track',
    trackLabel: subTrack.name + ' (' + subTrack.language + ', ' + subTrack.codecId + ')',
    durationSeconds: info.durationSeconds,
    tracks: info.tracks,
    segments: subTrack.segments,
    generatedAt: '2026-10-19T12:00:00.000Z',
  });
}

async function extractEmbeddedOrSidecarTranscript(filePath, { preferredTrackNumber = null } = {}) {
  const resolved = path.resolve(filePath);
  const ext = path.extname(resolved).toLowerCase();
  if (!SUPPORTED_VIDEO_EXTS.has(ext)) {
    throw new Error('Unsupported video extension "' + ext + '". Select a .mp4 or .mkv file.');
  }
  const stat = await fsp.stat(resolved);
  if (!stat.isFile()) {
    throw new Error('Selected path is not a regular file.');
  }

  const fileName = path.basename(resolved);
  const buf = await fsp.readFile(resolved);
  const info = inspectVideoBuffer(buf, fileName);

  // 1. Check embedded subtitle tracks inside container
  const nonEmptyTracks = (info.subtitleTracks || []).filter((t) => t.segments && t.segments.length > 0);
  if (nonEmptyTracks.length > 0) {
    const isEnSub = (t) => /^en/i.test(t.language || '') || /\b(english|eng)\b/i.test(t.name || '');
    const chosen = (preferredTrackNumber != null && nonEmptyTracks.find((t) => t.trackNumber === Number(preferredTrackNumber)))
      || nonEmptyTracks.find(isEnSub)
      || nonEmptyTracks[0];

    return {
      found: true,
      result: buildVideoTranscriptResult({
        filePath: resolved,
        fileName,
        container: info.container,
        method: 'Embedded Subtitle Track',
        trackLabel: chosen.name + ' (' + chosen.language + ', ' + chosen.codecId + ')',
        durationSeconds: info.durationSeconds,
        tracks: info.tracks,
        segments: chosen.segments,
      }),
    };
  }

  // 2. Check sidecar .srt / .vtt next to the video file
  const sidecar = findSidecarSubtitles(resolved);
  if (sidecar) {
    return {
      found: true,
      result: buildVideoTranscriptResult({
        filePath: resolved,
        fileName,
        container: info.container,
        method: 'Sidecar Subtitle File',
        trackLabel: sidecar.fileName,
        durationSeconds: info.durationSeconds,
        tracks: info.tracks,
        segments: sidecar.segments,
      }),
    };
  }

  return {
    found: false,
    info,
    fileName,
    filePath: resolved,
  };
}

module.exports = {
  SUPPORTED_VIDEO_EXTS,
  WHISPER_MODELS,
  inspectVideoBuffer,
  parseMkvContainer,
  parseMp4Container,
  parseSrtOrVtt,
  extractEmbeddedOrSidecarTranscript,
  transcribePcmFloat32,
  buildVideoTranscriptResult,
  createSampleMkvBuffer,
  createSampleMp4Buffer,
  getSampleVideoTranscript,
};
