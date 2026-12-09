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
const os = require('os');
const { spawn } = require('child_process');
const { formatTimestamp, groupIntoParagraphs, buildMarkdown } = require('./transcript');

const SUPPORTED_VIDEO_EXTS = new Set(['.mp4', '.mkv', '.m4v', '.mov', '.webm']);

const WHISPER_MODELS = {
  'moonshine-base': {
    id: 'onnx-community/moonshine-base-ONNX',
    label: 'Moonshine Base (English, ~61 MB)',
    shortLabel: 'Moonshine Base',
    multilingual: false,
    arch: 'moonshine',
    gpuDtype: 'fp32',
    cpuDtype: 'q8',
  },
  'distil-small.en': {
    id: 'onnx-community/distil-small.en',
    label: 'Distil-Whisper Small.en (English, ~165 MB)',
    shortLabel: 'Distil-Small.en',
    multilingual: false,
    arch: 'whisper',
    gpuDtype: 'fp32',
    cpuDtype: 'q8',
  },
  'lite-whisper-turbo': {
    id: 'onnx-community/lite-whisper-large-v3-turbo-acc-ONNX',
    label: 'Lite-Whisper Large-v3-Turbo (Multilingual, ~500 MB)',
    shortLabel: 'Lite-Turbo Multi',
    multilingual: true,
    arch: 'whisper',
    gpuDtype: { encoder_model: 'fp16', decoder_model_merged: 'q4' },
    cpuDtype: { encoder_model: 'q8', decoder_model_merged: 'q4' },
  },
  'distil-large-v3.5': {
    id: 'distil-whisper/distil-large-v3.5-ONNX',
    label: 'Distil-Whisper Large-v3.5 (English Pro, ~650 MB)',
    shortLabel: 'Distil-Large-v3.5',
    multilingual: false,
    arch: 'whisper',
    gpuDtype: { encoder_model: 'fp16', decoder_model_merged: 'q4' },
    cpuDtype: { encoder_model: 'q8', decoder_model_merged: 'q4' },
  },
  'whisper-tiny.en': {
    id: 'Xenova/whisper-tiny.en',
    label: 'Whisper Tiny (English, ~40 MB)',
    shortLabel: 'Tiny.en',
    multilingual: false,
    arch: 'whisper',
  },
  'whisper-tiny': {
    id: 'Xenova/whisper-tiny',
    label: 'Whisper Tiny (Multilingual, ~40 MB)',
    shortLabel: 'Tiny Multi',
    multilingual: true,
    arch: 'whisper',
  },
  'whisper-base.en': {
    id: 'Xenova/whisper-base.en',
    label: 'Whisper Base (English, ~75 MB)',
    shortLabel: 'Base.en',
    multilingual: false,
    arch: 'whisper',
  },
  'whisper-base': {
    id: 'Xenova/whisper-base',
    label: 'Whisper Base (Multilingual, ~75 MB)',
    shortLabel: 'Base Multi',
    multilingual: true,
    arch: 'whisper',
  },
  'whisper-small.en': {
    id: 'Xenova/whisper-small.en',
    label: 'Whisper Small (English, ~240 MB)',
    shortLabel: 'Small.en',
    multilingual: false,
    arch: 'whisper',
  },
  'whisper-small': {
    id: 'Xenova/whisper-small',
    label: 'Whisper Small (Multilingual, ~240 MB)',
    shortLabel: 'Small Multi',
    multilingual: true,
    arch: 'whisper',
  },
};

const COMPUTE_DEVICES = {
  auto: {
    id: 'auto',
    label: 'Auto (GPU -> CPU)',
    shortLabel: 'Auto GPU/CPU',
  },
  gpu: {
    id: 'gpu',
    label: 'GPU (DirectML / WebGPU)',
    shortLabel: 'GPU (RTX/DML)',
  },
  dml: {
    id: 'dml',
    label: 'GPU DirectML (DX12)',
    shortLabel: 'GPU DirectML',
  },
  webgpu: {
    id: 'webgpu',
    label: 'GPU WebGPU',
    shortLabel: 'GPU WebGPU',
  },
  cpu: {
    id: 'cpu',
    label: 'CPU (Multi-thread int8)',
    shortLabel: 'CPU (int8)',
  },
};

const HALLUCINATION_RE = /^(thank you( for watching| for listening| very much)?|thanks for watching|subtitles by .*|captions by .*|transcribed by .*|amara\.org|www\..*|\s*\[music\]\s*|\s*\(music\)\s*|\s*\[applause\]\s*|\s*\[silence\]\s*|\s*\[blank_audio\]\s*|\s*you\s*|\s*bye\.?\s*)$/i;

function isHallucinatedText(text) {
  const clean = String(text || '').trim();
  if (!clean) return true;
  if (HALLUCINATION_RE.test(clean)) return true;
  // Detect single-char or punctuation-only spam
  if (/^[\s.,!?'"\-~_*]+$/.test(clean)) return true;
  // Detect extreme n-gram repetition loop (e.g. "thank you thank you thank you thank you")
  const words = clean.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length >= 8) {
    const counts = new Map();
    for (const w of words) counts.set(w, (counts.get(w) || 0) + 1);
    let maxCount = 0;
    for (const c of counts.values()) {
      if (c > maxCount) maxCount = c;
    }
    if (maxCount / words.length > 0.72) return true;
  }
  return false;
}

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

// -- Hardware Compute Backend Discovery & FFmpeg Audio Demux ----------------

let cachedFfmpegAvailable = null;

function checkFfmpegAvailable() {
  if (cachedFfmpegAvailable !== null) return Promise.resolve(cachedFfmpegAvailable);
  return new Promise((resolve) => {
    try {
      const proc = spawn('ffmpeg', ['-version'], {
        stdio: ['ignore', 'ignore', 'ignore'],
        windowsHide: true,
      });
      proc.on('error', () => {
        cachedFfmpegAvailable = false;
        resolve(false);
      });
      proc.on('close', (code) => {
        cachedFfmpegAvailable = code === 0;
        resolve(cachedFfmpegAvailable);
      });
    } catch (_) {
      cachedFfmpegAvailable = false;
      resolve(false);
    }
  });
}

async function decodeVideoFileWithFfmpeg(filePath, { onProgress, signal } = {}) {
  const hasFfmpeg = await checkFfmpegAvailable();
  if (!hasFfmpeg) return null;

  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    const maxPcmBytes = 384 * 1024 * 1024; // ~3.3 hours at 16 kHz float32

    if (onProgress) {
      onProgress({
        stage: 'decode',
        message: 'Demuxing & resampling audio to 16 kHz mono via FFmpeg...',
        percent: 32,
      });
    }

    const proc = spawn(
      'ffmpeg',
      [
        '-v', 'error',
        '-nostdin',
        '-i', filePath,
        '-vn',
        '-sn',
        '-dn',
        '-ac', '1',
        '-ar', '16000',
        '-f', 'f32le',
        'pipe:1',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );

    let aborted = false;
    const onAbort = () => {
      aborted = true;
      try { proc.kill('SIGKILL'); } catch (_) {}
      reject(new Error('Transcription cancelled by user.'));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    proc.stdout.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes <= maxPcmBytes) {
        chunks.push(chunk);
      }
    });

    proc.on('error', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(null);
    });

    proc.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (aborted) return;
      if (code !== 0 || totalBytes < 4) {
        resolve(null);
        return;
      }
      const joined = Buffer.concat(chunks);
      const sampleCount = Math.floor(joined.byteLength / 4);
      const float32 = new Float32Array(
        joined.buffer,
        joined.byteOffset,
        sampleCount
      );
      // Copy into a clean aligned Float32Array
      resolve(new Float32Array(float32));
    });
  });
}

function getAvailableOnnxBackends() {
  try {
    const ort = require('onnxruntime-node');
    if (typeof ort.listSupportedBackends === 'function') {
      return ort.listSupportedBackends().map((b) => b.name);
    }
  } catch (_) {}
  return ['cpu'];
}

function getHardwareInfo() {
  const backends = getAvailableOnnxBackends();
  const hasDml = backends.includes('dml');
  const hasCuda = backends.includes('cuda');
  const hasWebGpu = backends.includes('webgpu');
  const hasCoreMl = backends.includes('coreml');
  const cpuModel = (os.cpus() && os.cpus()[0] && os.cpus()[0].model) ? os.cpus()[0].model.trim() : 'CPU';
  const cpuThreads = Math.max(1, (os.cpus() || []).length);

  let primaryGpuBackend = null;
  if (hasDml) primaryGpuBackend = 'dml';
  else if (hasCuda) primaryGpuBackend = 'cuda';
  else if (hasCoreMl) primaryGpuBackend = 'coreml';
  else if (hasWebGpu) primaryGpuBackend = 'webgpu';

  return {
    platform: process.platform,
    arch: process.arch,
    backends,
    hasGpu: Boolean(primaryGpuBackend),
    primaryGpuBackend,
    hasDml,
    hasCuda,
    hasWebGpu,
    cpuModel,
    cpuThreads,
  };
}

function resolveExecutionPlan(requestedDevice = 'auto') {
  const hw = getHardwareInfo();
  const req = String(requestedDevice || 'auto').toLowerCase();

  // Order of attempts: each attempt has { device, dtype, label, isGpu }
  const attempts = [];

  if (req === 'cpu') {
    attempts.push({
      device: 'cpu',
      dtype: 'q8',
      label: 'CPU (int8, ' + hw.cpuThreads + ' threads)',
      isGpu: false,
    });
    return attempts;
  }

  if (req === 'dml') {
    if (hw.hasDml) {
      attempts.push({ device: 'dml', dtype: 'fp32', label: 'GPU DirectML (DX12 fp32)', isGpu: true });
      attempts.push({ device: 'dml', dtype: 'q8', label: 'GPU DirectML (DX12 q8)', isGpu: true });
    }
  } else if (req === 'webgpu') {
    if (hw.hasWebGpu) {
      attempts.push({ device: 'webgpu', dtype: 'fp32', label: 'GPU WebGPU (fp32)', isGpu: true });
    }
  } else if (req === 'cuda') {
    if (hw.hasCuda) {
      attempts.push({ device: 'cuda', dtype: 'fp16', label: 'GPU CUDA (fp16)', isGpu: true });
      attempts.push({ device: 'cuda', dtype: 'fp32', label: 'GPU CUDA (fp32)', isGpu: true });
    }
  } else {
    // 'auto' or 'gpu': prioritize DirectML on Windows (RTX 5060 / DX12), CUDA on Linux, then WebGPU
    if (hw.hasDml) {
      attempts.push({ device: 'dml', dtype: 'fp32', label: 'GPU DirectML (DX12)', isGpu: true });
    }
    if (hw.hasCuda) {
      attempts.push({ device: 'cuda', dtype: 'fp32', label: 'GPU CUDA', isGpu: true });
    }
    if (hw.hasWebGpu) {
      attempts.push({ device: 'webgpu', dtype: 'fp32', label: 'GPU WebGPU', isGpu: true });
    }
  }

  // Always include CPU int8 as rock-solid fallback so a driver/shader quirk never kills transcription
  attempts.push({
    device: 'cpu',
    dtype: 'q8',
    label: 'CPU (int8)',
    isGpu: false,
  });

  return attempts;
}

// -- Audio Signal Conditioning & Silence-Aware VAD Chunking -----------------

function computeAudioStats(samples) {
  if (!samples || !samples.length) return { rms: 0, peak: 0 };
  let sumSq = 0;
  let peak = 0;
  const step = Math.max(1, Math.floor(samples.length / 80000));
  let count = 0;
  for (let i = 0; i < samples.length; i += step) {
    const v = samples[i];
    const av = v < 0 ? -v : v;
    if (av > peak) peak = av;
    sumSq += v * v;
    count += 1;
  }
  return {
    rms: count > 0 ? Math.sqrt(sumSq / count) : 0,
    peak,
  };
}

function normalizeAudioPcm(samples, { targetPeak = 0.92, maxGain = 14.0 } = {}) {
  if (!(samples instanceof Float32Array) || samples.length === 0) return samples;
  const { rms, peak } = computeAudioStats(samples);
  if (rms < 1e-4 || peak <= 0) return samples;

  // Compute DC offset on a stride
  let dcSum = 0;
  let dcCount = 0;
  const step = Math.max(1, Math.floor(samples.length / 32000));
  for (let i = 0; i < samples.length; i += step) {
    dcSum += samples[i];
    dcCount += 1;
  }
  const dcOffset = dcCount > 0 ? dcSum / dcCount : 0;

  const rawGain = targetPeak / peak;
  const gain = Math.min(maxGain, Math.max(0.25, rawGain));
  if (Math.abs(gain - 1.0) < 0.05 && Math.abs(dcOffset) < 1e-3) {
    return samples;
  }

  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    let v = (samples[i] - dcOffset) * gain;
    if (v > 1.0) v = 1.0;
    else if (v < -1.0) v = -1.0;
    out[i] = v;
  }
  return out;
}

/**
 * Splits a 16 kHz mono Float32Array into speech-active windows bounded by
 * natural silence valleys (VAD) so Whisper never hallucinates on long silent
 * gaps and every chunk can report live progress + partial transcript segments.
 */
function segmentAudioWithVad(samples, {
  sampleRate = 16000,
  targetChunkSec = 24,
  maxChunkSec = 29,
  minSilenceMs = 420,
  padMs = 180,
} = {}) {
  const totalSamples = samples.length;
  const totalSec = totalSamples / sampleRate;
  if (totalSec <= maxChunkSec) {
    return [{
      startSample: 0,
      endSample: totalSamples,
      offsetSec: 0,
      durationSec: totalSec,
    }];
  }

  // Compute short-time frame RMS in 20 ms hops (320 samples @ 16 kHz)
  const frameLen = Math.round(sampleRate * 0.02); // 320
  const numFrames = Math.ceil(totalSamples / frameLen);
  const frameRms = new Float32Array(numFrames);
  const sortedRms = [];

  for (let f = 0; f < numFrames; f++) {
    const s0 = f * frameLen;
    const s1 = Math.min(totalSamples, s0 + frameLen);
    let sum = 0;
    for (let i = s0; i < s1; i++) {
      const v = samples[i];
      sum += v * v;
    }
    const r = Math.sqrt(sum / Math.max(1, s1 - s0));
    frameRms[f] = r;
    sortedRms.push(r);
  }

  sortedRms.sort((a, b) => a - b);
  const p20 = sortedRms[Math.floor(sortedRms.length * 0.2)] || 0;
  const p75 = sortedRms[Math.floor(sortedRms.length * 0.75)] || 0.05;
  const silenceThreshold = Math.max(0.008, Math.min(0.045, p20 * 1.8 + p75 * 0.08));

  const minSilenceFrames = Math.max(1, Math.round(minSilenceMs / 20));
  const padFrames = Math.max(1, Math.round(padMs / 20));

  // Identify speech intervals in frames
  const speechRuns = [];
  let inSpeech = false;
  let runStart = 0;
  let silentCount = 0;

  for (let f = 0; f < numFrames; f++) {
    const isActive = frameRms[f] >= silenceThreshold;
    if (isActive) {
      if (!inSpeech) {
        inSpeech = true;
        runStart = Math.max(0, f - padFrames);
      }
      silentCount = 0;
    } else if (inSpeech) {
      silentCount += 1;
      if (silentCount >= minSilenceFrames) {
        const runEnd = Math.min(numFrames, f - silentCount + 1 + padFrames);
        speechRuns.push([runStart, runEnd]);
        inSpeech = false;
        silentCount = 0;
      }
    }
  }
  if (inSpeech) {
    speechRuns.push([runStart, numFrames]);
  }

  // If the entire file looks continuous or no runs found, fall back to valley-snapped windows
  if (!speechRuns.length) {
    return [{
      startSample: 0,
      endSample: totalSamples,
      offsetSec: 0,
      durationSec: totalSec,
    }];
  }

  // Merge adjacent speech runs into windows up to targetChunkSec / maxChunkSec,
  // and split any single speech run that exceeds maxChunkSec at its lowest-energy frame.
  const targetFrames = Math.round((targetChunkSec * 1000) / 20);
  const maxFrames = Math.round((maxChunkSec * 1000) / 20);
  const minSearchFrames = Math.round((14 * 1000) / 20);

  const splitLongRun = (fStart, fEnd) => {
    const out = [];
    let cur = fStart;
    while (cur < fEnd) {
      if (fEnd - cur <= maxFrames) {
        out.push([cur, fEnd]);
        break;
      }
      // Find lowest RMS valley between cur + minSearchFrames and cur + maxFrames
      const searchFrom = Math.min(fEnd - 1, cur + minSearchFrames);
      const searchTo = Math.min(fEnd - 1, cur + maxFrames);
      let bestFrame = Math.min(fEnd, cur + targetFrames);
      let bestScore = Infinity;
      for (let f = searchFrom; f <= searchTo; f++) {
        // 5-frame local average energy
        let localSum = 0;
        for (let k = -2; k <= 2; k++) {
          const idx = Math.max(0, Math.min(numFrames - 1, f + k));
          localSum += frameRms[idx];
        }
        if (localSum < bestScore) {
          bestScore = localSum;
          bestFrame = f;
        }
      }
      out.push([cur, bestFrame]);
      cur = Math.max(cur + 1, bestFrame - padFrames);
    }
    return out;
  };

  const atomicRuns = [];
  for (const [r0, r1] of speechRuns) {
    if (r1 - r0 > maxFrames) {
      atomicRuns.push(...splitLongRun(r0, r1));
    } else {
      atomicRuns.push([r0, r1]);
    }
  }

  const mergedWindows = [];
  let curWin = null;
  for (const [r0, r1] of atomicRuns) {
    if (!curWin) {
      curWin = [r0, r1];
      continue;
    }
    const combinedLen = r1 - curWin[0];
    const gapFrames = r0 - curWin[1];
    // Merge if combined window fits within targetFrames and silence gap is under 3.5s
    if (combinedLen <= targetFrames && gapFrames <= 175) {
      curWin[1] = r1;
    } else {
      mergedWindows.push(curWin);
      curWin = [r0, r1];
    }
  }
  if (curWin) mergedWindows.push(curWin);

  return mergedWindows.map(([f0, f1]) => {
    const startSample = Math.max(0, f0 * frameLen);
    const endSample = Math.min(totalSamples, f1 * frameLen);
    return {
      startSample,
      endSample,
      offsetSec: startSample / sampleRate,
      durationSec: (endSample - startSample) / sampleRate,
    };
  }).filter((w) => w.endSample - w.startSample >= Math.round(sampleRate * 0.25));
}

// -- Local Whisper ONNX ASR Pipeline ----------------------------------------

let cachedTranscriber = null;
let cachedPipelineSig = null;
let cachedDeviceInfo = null;

/**
 * Some HuggingFace ONNX exports (notably onnx-community/lite-whisper-large-v3-turbo-*)
 * ship a minimal generation_config.json that omits `is_multilingual`, `lang_to_id`,
 * `task_to_id`, and `no_timestamps_token_id` even though the tokenizer and model
 * have all 99 Whisper language/task/timestamp tokens. Without this repair,
 * Transformers.js throws:
 *   "Cannot specify `task` or `language` for an English-only model."
 * and produces NaN in WhisperTimeStampLogitsProcessor (`no_timestamps_token_id + 1`).
 */
function ensureWhisperGenerationConfig(transcriber, spec) {
  const genCfg = transcriber && transcriber.model && transcriber.model.generation_config;
  if (!genCfg || spec.arch === 'moonshine') return;

  const addedTokens = (
    transcriber.tokenizer &&
    transcriber.tokenizer._tokenizerJSON &&
    Array.isArray(transcriber.tokenizer._tokenizerJSON.added_tokens)
  )
    ? transcriber.tokenizer._tokenizerJSON.added_tokens
    : [];

  const tokenMap = new Map();
  for (const tok of addedTokens) {
    if (tok && typeof tok.content === 'string' && Number.isFinite(tok.id)) {
      tokenMap.set(tok.content, tok.id);
    }
  }

  if (genCfg.no_timestamps_token_id == null) {
    const noTsId = tokenMap.get('<|notimestamps|>');
    if (Number.isFinite(noTsId)) {
      genCfg.no_timestamps_token_id = noTsId;
    } else if (Number.isFinite(transcriber.tokenizer?.timestamp_begin)) {
      genCfg.no_timestamps_token_id = transcriber.tokenizer.timestamp_begin - 1;
    } else {
      genCfg.no_timestamps_token_id = spec.multilingual ? 50364 : 50362;
    }
  }

  if (!Number.isFinite(genCfg.max_initial_timestamp_index)) {
    genCfg.max_initial_timestamp_index = 50;
  }

  if (spec.multilingual) {
    genCfg.is_multilingual = true;

    if (!genCfg.task_to_id || typeof genCfg.task_to_id !== 'object') {
      genCfg.task_to_id = {
        transcribe: tokenMap.get('<|transcribe|>') || 50360,
        translate: tokenMap.get('<|translate|>') || 50359,
      };
    }

    if (!genCfg.lang_to_id || typeof genCfg.lang_to_id !== 'object') {
      const langToId = {};
      for (const [content, id] of tokenMap.entries()) {
        if (/^<\|[a-z]{2,3}\|>$/.test(content)) {
          langToId[content] = id;
        }
      }
      if (!langToId['<|en|>']) langToId['<|en|>'] = 50259;
      genCfg.lang_to_id = langToId;
    }
  }
}

async function getWhisperPipeline(modelKey, {
  device = 'auto',
  cacheDir,
  fetchImpl,
  onProgress,
} = {}) {
  const spec = WHISPER_MODELS[modelKey] || WHISPER_MODELS['whisper-tiny.en'];
  const plan = resolveExecutionPlan(device);

  const hf = await import('@huggingface/transformers');
  if (cacheDir) {
    hf.env.cacheDir = cacheDir;
    hf.env.useFSCache = true;
    hf.env.allowLocalModels = true;
  }
  if (fetchImpl) {
    hf.env.fetch = fetchImpl;
  }

  const cpuThreads = Math.max(1, Math.min(12, (os.cpus() || []).length));
  let lastErr = null;

  for (let i = 0; i < plan.length; i++) {
    const attempt = plan[i];
    const effectiveDtype = attempt.isGpu
      ? (spec.gpuDtype || attempt.dtype)
      : (spec.cpuDtype || attempt.dtype);
    const dtypeKey = typeof effectiveDtype === 'string'
      ? effectiveDtype
      : JSON.stringify(effectiveDtype);
    const sig = spec.id + '::' + attempt.device + '::' + dtypeKey;
    if (cachedTranscriber && cachedPipelineSig === sig && cachedDeviceInfo) {
      return {
        transcriber: cachedTranscriber,
        spec,
        deviceInfo: cachedDeviceInfo,
      };
    }

    if (onProgress) {
      onProgress({
        stage: 'model',
        message: 'Loading ' + spec.shortLabel + ' on ' + attempt.label + '...',
        percent: 12,
        device: attempt.device,
        deviceLabel: attempt.label,
      });
    }

    const sessionOptions = attempt.isGpu
      ? {
          enableCpuMemArena: true,
          enableMemPattern: true,
          executionMode: 'sequential',
        }
      : {
          enableCpuMemArena: false,
          intraOpNumThreads: cpuThreads,
          interOpNumThreads: 1,
        };

    try {
      const transcriber = await hf.pipeline('automatic-speech-recognition', spec.id, {
        device: attempt.device,
        dtype: effectiveDtype,
        session_options: sessionOptions,
        progress_callback: (info) => {
          if (!onProgress || !info) return;
          if (info.status === 'progress' && Number.isFinite(info.progress)) {
            onProgress({
              stage: 'download',
              message: 'Downloading ' + (info.file || spec.id) + ' (' + Math.round(info.progress) + '%)...',
              percent: Math.max(12, Math.min(45, Math.round(info.progress * 0.45))),
              device: attempt.device,
              deviceLabel: attempt.label,
            });
          }
        },
      });

      ensureWhisperGenerationConfig(transcriber, spec);

      cachedTranscriber = transcriber;
      cachedPipelineSig = sig;
      cachedDeviceInfo = attempt;

      return {
        transcriber,
        spec,
        deviceInfo: attempt,
      };
    } catch (err) {
      lastErr = err;
      cachedTranscriber = null;
      cachedPipelineSig = null;
      cachedDeviceInfo = null;
    }
  }

  throw lastErr || new Error('Failed to initialize Whisper ONNX session.');
}

function computeAudioRms(samples) {
  return computeAudioStats(samples).rms;
}

async function runWhisperWindows(transcriber, spec, deviceInfo, normalizedSamples, windows, {
  language = 'en',
  task = 'transcribe',
  onProgress,
  signal,
} = {}) {
  const totalSec = Math.max(1, Math.round(normalizedSamples.length / 16000));
  const rawSegments = [];

  for (let wIdx = 0; wIdx < windows.length; wIdx++) {
    if (signal && signal.aborted) {
      throw new Error('Transcription cancelled by user.');
    }

    const win = windows[wIdx];
    const slice = normalizedSamples.subarray(win.startSample, win.endSample);
    const pct = Math.round(52 + ((wIdx / Math.max(1, windows.length)) * 44));

    if (onProgress) {
      const rangeStr = formatTimestamp(win.offsetSec) + ' - ' + formatTimestamp(win.offsetSec + win.durationSec);
      onProgress({
        stage: 'transcribe',
        message: 'Transcribing [' + (wIdx + 1) + '/' + windows.length + '] (' + rangeStr + ' / ' + formatTimestamp(totalSec) + ') on ' + deviceInfo.label + '...',
        percent: pct,
        device: deviceInfo.device,
        deviceLabel: deviceInfo.label,
        partialSegments: rawSegments.length ? dedupeAndSortSegments(rawSegments) : undefined,
      });
    }

    // Yield briefly to keep the Electron main process event loop responsive
    await new Promise((r) => setImmediate(r));

    const isMoonshine = spec.arch === 'moonshine';
    const isActuallyMultilingual = Boolean(
      spec.multilingual ||
      (transcriber.model && transcriber.model.generation_config && transcriber.model.generation_config.is_multilingual)
    );
    const opts = isMoonshine
      ? {}
      : { return_timestamps: true };

    if (!isMoonshine && win.durationSec > 28) {
      opts.chunk_length_s = 28;
      opts.stride_length_s = 4;
    }
    if (!isMoonshine && isActuallyMultilingual) {
      if (language && language !== 'auto') {
        opts.language = language;
      }
      opts.task = task || 'transcribe';
    }

    const output = await transcriber(slice, opts);
    const rawChunks = Array.isArray(output?.chunks) && output.chunks.length
      ? output.chunks
      : (output?.text ? [{ timestamp: [0, win.durationSec], text: output.text }] : []);

    for (const ch of rawChunks) {
      const text = cleanSubtitleText(ch.text, false);
      if (!text || isHallucinatedText(text)) continue;
      const rel0 = Array.isArray(ch.timestamp) && Number.isFinite(ch.timestamp[0]) ? ch.timestamp[0] : 0;
      const rel1 = Array.isArray(ch.timestamp) && Number.isFinite(ch.timestamp[1])
        ? ch.timestamp[1]
        : Math.min(win.durationSec, rel0 + 4);
      const absStart = Math.max(0, win.offsetSec + rel0);
      const absEnd = Math.max(absStart + 0.5, win.offsetSec + rel1);
      rawSegments.push({
        offset: absStart,
        duration: Math.max(0.5, absEnd - absStart),
        text,
      });
    }
  }

  return rawSegments;
}

async function transcribePcmFloat32(float32Samples, {
  modelKey = 'whisper-tiny.en',
  device = 'auto',
  language = 'en',
  task = 'transcribe',
  cacheDir,
  fetchImpl,
  onProgress,
  signal,
} = {}) {
  if (!(float32Samples instanceof Float32Array) || float32Samples.length === 0) {
    throw new Error('Decoded audio stream is empty.');
  }

  const { rms } = computeAudioStats(float32Samples);
  if (rms < 1e-4) {
    throw new Error('The video audio track contains only silence.');
  }

  // 1. Peak & DC-offset normalization so quiet recordings transcribe cleanly
  const normalizedSamples = normalizeAudioPcm(float32Samples);

  const spec = WHISPER_MODELS[modelKey] || WHISPER_MODELS['distil-small.en'] || WHISPER_MODELS['whisper-tiny.en'];
  const isMoonshine = spec.arch === 'moonshine';

  // 2. Energy-based VAD segmentation to skip dead air and prevent silence hallucinations.
  // Moonshine uses variable-length RoPE without 30s padding, so 15s windows give finer timestamps.
  const windows = segmentAudioWithVad(normalizedSamples, {
    sampleRate: 16000,
    targetChunkSec: isMoonshine ? 14 : 24,
    maxChunkSec: isMoonshine ? 18 : 29,
  });
  if (!windows.length) {
    throw new Error('The video audio track contains no detectable speech intervals.');
  }

  // 3. Load pipeline on requested device (e.g. DirectML GPU on RTX 5060, or CPU int8)
  let pipelineBundle = await getWhisperPipeline(modelKey, {
    device,
    cacheDir,
    fetchImpl,
    onProgress,
  });

  let rawSegments;
  try {
    rawSegments = await runWhisperWindows(
      pipelineBundle.transcriber,
      pipelineBundle.spec,
      pipelineBundle.deviceInfo,
      normalizedSamples,
      windows,
      { language, task, onProgress, signal }
    );
  } catch (inferErr) {
    if (signal && signal.aborted) throw inferErr;
    // If GPU execution provider failed mid-inference (e.g. driver/shader limit),
    // automatically fall back to CPU int8 so the user still gets their transcript.
    if (pipelineBundle.deviceInfo && pipelineBundle.deviceInfo.isGpu && device !== 'dml-strict') {
      cachedTranscriber = null;
      cachedPipelineSig = null;
      cachedDeviceInfo = null;
      if (onProgress) {
        onProgress({
          stage: 'model',
          message: 'GPU provider encountered an error (' + (inferErr.message || 'fallback') + '); switching to CPU int8...',
          percent: 50,
          device: 'cpu',
          deviceLabel: 'CPU (int8 fallback)',
        });
      }
      pipelineBundle = await getWhisperPipeline(modelKey, {
        device: 'cpu',
        cacheDir,
        fetchImpl,
        onProgress,
      });
      rawSegments = await runWhisperWindows(
        pipelineBundle.transcriber,
        pipelineBundle.spec,
        pipelineBundle.deviceInfo,
        normalizedSamples,
        windows,
        { language, task, onProgress, signal }
      );
    } else {
      throw inferErr;
    }
  }

  const segments = dedupeAndSortSegments(rawSegments);
  if (!segments.length) {
    throw new Error('Whisper completed but no spoken words were detected in the audio track.');
  }

  const activeDeviceLabel = (pipelineBundle.deviceInfo && pipelineBundle.deviceInfo.label) || 'CPU';
  return {
    segments,
    modelLabel: pipelineBundle.spec.label + ' // ' + activeDeviceLabel,
    deviceUsed: (pipelineBundle.deviceInfo && pipelineBundle.deviceInfo.device) || 'cpu',
    deviceLabel: activeDeviceLabel,
    windowCount: windows.length,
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

// -- Chunked MP4 Audio Track Demuxer (for multi-hour recordings without FFmpeg) --

async function findMp4MoovBoxInFile(filePath) {
  const stat = await fsp.stat(filePath);
  const fd = await fsp.open(filePath, 'r');
  try {
    let pos = 0;
    const hdr = Buffer.alloc(16);
    while (pos + 8 <= stat.size) {
      const { bytesRead } = await fd.read(hdr, 0, Math.min(16, stat.size - pos), pos);
      if (bytesRead < 8) break;
      let sz = hdr.readUInt32BE(0);
      const type = hdr.subarray(4, 8).toString('latin1');
      let hdrLen = 8;
      if (sz === 1) {
        if (bytesRead < 16) break;
        sz = hdr.readUInt32BE(8) * 4294967296 + hdr.readUInt32BE(12);
        hdrLen = 16;
      } else if (sz === 0) {
        sz = stat.size - pos;
      }
      if (sz < hdrLen || pos + sz > stat.size) break;
      if (type === 'moov') {
        const moovBuf = Buffer.allocUnsafe(sz);
        await fd.read(moovBuf, 0, sz, pos);
        return moovBuf;
      }
      pos += sz;
    }
    return null;
  } finally {
    await fd.close();
  }
}

function parseMp4AudioSamplePlan(moovBuf, maxWindowSec = 1200) {
  const moov = readMp4Box(moovBuf, 0, moovBuf.length);
  if (!moov || moov.type !== 'moov') return null;

  let pos = moov.dataStart;
  while (pos + 8 <= moov.end) {
    const box = readMp4Box(moovBuf, pos, moov.end);
    if (!box) break;
    if (box.type === 'trak') {
      let handlerType = '';
      let timescale = 48000;
      let stsdBuf = null;
      const stts = [];
      const stsc = [];
      let sampleSizes = [];
      const chunkOffsets = [];

      const walk = (s0, s1) => {
        let p = s0;
        while (p + 8 <= s1) {
          const b = readMp4Box(moovBuf, p, s1);
          if (!b) break;
          const d0 = b.dataStart;
          const d1 = b.end;
          if (b.type === 'mdia' || b.type === 'minf' || b.type === 'stbl') {
            walk(d0, d1);
          } else if (b.type === 'hdlr' && d1 - d0 >= 12) {
            handlerType = moovBuf.subarray(d0 + 8, d0 + 12).toString('latin1');
          } else if (b.type === 'mdhd' && d1 - d0 >= 20) {
            const ver = moovBuf[d0];
            timescale = ver === 1
              ? (moovBuf.readUInt32BE(d0 + 20) || 48000)
              : (moovBuf.readUInt32BE(d0 + 12) || 48000);
          } else if (b.type === 'stsd') {
            stsdBuf = Buffer.from(moovBuf.subarray(b.start, b.end));
          } else if (b.type === 'stts' && d1 - d0 >= 8) {
            const count = moovBuf.readUInt32BE(d0 + 4);
            let q = d0 + 8;
            for (let i = 0; i < count && q + 8 <= d1; i++, q += 8) {
              stts.push({ count: moovBuf.readUInt32BE(q), delta: moovBuf.readUInt32BE(q + 4) });
            }
          } else if (b.type === 'stsc' && d1 - d0 >= 8) {
            const count = moovBuf.readUInt32BE(d0 + 4);
            let q = d0 + 8;
            for (let i = 0; i < count && q + 12 <= d1; i++, q += 12) {
              stsc.push({
                firstChunk: moovBuf.readUInt32BE(q),
                samplesPerChunk: moovBuf.readUInt32BE(q + 4),
              });
            }
          } else if (b.type === 'stsz' && d1 - d0 >= 12) {
            const defSz = moovBuf.readUInt32BE(d0 + 4);
            const count = moovBuf.readUInt32BE(d0 + 8);
            sampleSizes = new Uint32Array(count);
            if (defSz === 0) {
              let q = d0 + 12;
              for (let i = 0; i < count && q + 4 <= d1; i++, q += 4) {
                sampleSizes[i] = moovBuf.readUInt32BE(q);
              }
            } else {
              sampleSizes.fill(defSz);
            }
          } else if (b.type === 'stco' && d1 - d0 >= 8) {
            const count = moovBuf.readUInt32BE(d0 + 4);
            let q = d0 + 8;
            for (let i = 0; i < count && q + 4 <= d1; i++, q += 4) {
              chunkOffsets.push(moovBuf.readUInt32BE(q));
            }
          } else if (b.type === 'co64' && d1 - d0 >= 8) {
            const count = moovBuf.readUInt32BE(d0 + 4);
            let q = d0 + 8;
            for (let i = 0; i < count && q + 8 <= d1; i++, q += 8) {
              chunkOffsets.push(moovBuf.readUInt32BE(q) * 4294967296 + moovBuf.readUInt32BE(q + 4));
            }
          }
          p = b.end;
        }
      };

      walk(box.dataStart, box.end);

      if (handlerType === 'soun' && stsdBuf && sampleSizes.length > 0 && chunkOffsets.length > 0) {
        const totalSamples = sampleSizes.length;
        const sampleDeltas = new Uint32Array(totalSamples);
        let dIdx = 0;
        for (const entry of stts) {
          for (let i = 0; i < entry.count && dIdx < totalSamples; i++) {
            sampleDeltas[dIdx++] = entry.delta;
          }
        }
        const fallbackDelta = stts[0] ? stts[0].delta : 1024;
        while (dIdx < totalSamples) sampleDeltas[dIdx++] = fallbackDelta;

        // Group chunks into windows of at most maxWindowSec (default 20 minutes)
        const maxTicks = Math.max(timescale * 60, Math.round(maxWindowSec * timescale));
        const windows = [];
        let curWin = null;
        let sampleCursor = 0;
        let stscCursor = 0;

        for (let cIdx = 0; cIdx < chunkOffsets.length && sampleCursor < totalSamples; cIdx++) {
          const chunkNum = cIdx + 1;
          while (stscCursor + 1 < stsc.length && stsc[stscCursor + 1].firstChunk <= chunkNum) {
            stscCursor += 1;
          }
          const samplesInChunk = stsc[stscCursor] ? stsc[stscCursor].samplesPerChunk : 1;
          const count = Math.min(samplesInChunk, totalSamples - sampleCursor);

          let chunkBytes = 0;
          let chunkTicks = 0;
          for (let i = 0; i < count; i++) {
            chunkBytes += sampleSizes[sampleCursor + i];
            chunkTicks += sampleDeltas[sampleCursor + i];
          }

          if (!curWin) {
            curWin = {
              firstSample: sampleCursor,
              sampleCount: 0,
              totalBytes: 0,
              totalTicks: 0,
              chunks: [],
            };
            windows.push(curWin);
          }

          curWin.chunks.push({
            fileOffset: chunkOffsets[cIdx],
            byteLength: chunkBytes,
            sampleCount: count,
          });
          curWin.sampleCount += count;
          curWin.totalBytes += chunkBytes;
          curWin.totalTicks += chunkTicks;
          sampleCursor += count;

          if (curWin.totalTicks >= maxTicks && sampleCursor < totalSamples) {
            curWin = null;
          }
        }

        const totalTicks = windows.reduce((acc, w) => acc + w.totalTicks, 0);
        return {
          timescale,
          stsdBuf,
          sampleSizes,
          sampleDeltas,
          totalSamples,
          durationSeconds: Math.round(totalTicks / timescale),
          windows,
        };
      }
    }
    pos = box.end;
  }
  return null;
}

async function buildMp4AudioWindowBuffer(filePath, plan, windowIndex) {
  const win = plan.windows[windowIndex];
  if (!win) throw new Error('Audio window index out of range.');

  const ftyp = mp4Box('ftyp', Buffer.from('isom\x00\x00\x02\x00isomiso2mp41', 'latin1'));
  const mdatHdrLen = 8;
  const firstSampleOffset = ftyp.length + mdatHdrLen;

  // Read audio chunks from file into a single contiguous mdat payload
  const mdatPayload = Buffer.allocUnsafe(win.totalBytes);
  const fd = await fsp.open(filePath, 'r');
  try {
    let writePos = 0;
    for (const ch of win.chunks) {
      if (ch.byteLength > 0) {
        await fd.read(mdatPayload, writePos, ch.byteLength, ch.fileOffset);
        writePos += ch.byteLength;
      }
    }
  } finally {
    await fd.close();
  }
  const mdat = mp4Box('mdat', mdatPayload);

  const durMs = Math.max(1, Math.round((win.totalTicks / plan.timescale) * 1000));
  const mvhdBody = Buffer.alloc(100);
  mvhdBody.writeUInt32BE(1000, 12);
  mvhdBody.writeUInt32BE(durMs >>> 0, 16);
  mvhdBody.writeUInt32BE(0x00010000, 20);
  mvhdBody.writeUInt16BE(0x0100, 24);
  mvhdBody.writeUInt32BE(0x00010000, 36);
  mvhdBody.writeUInt32BE(0x00010000, 52);
  mvhdBody.writeUInt32BE(0x40000000, 68);
  mvhdBody.writeUInt32BE(2, 96);
  const mvhd = mp4Box('mvhd', mvhdBody);

  const tkhdBody = Buffer.alloc(84);
  tkhdBody[3] = 0x07;
  tkhdBody.writeUInt32BE(1, 12);
  tkhdBody.writeUInt32BE(durMs >>> 0, 20);
  tkhdBody.writeUInt16BE(0x0100, 36);
  tkhdBody.writeUInt32BE(0x00010000, 40);
  tkhdBody.writeUInt32BE(0x00010000, 56);
  tkhdBody.writeUInt32BE(0x40000000, 72);
  const tkhd = mp4Box('tkhd', tkhdBody);

  const mdhdBody = Buffer.alloc(24);
  mdhdBody.writeUInt32BE(plan.timescale, 12);
  mdhdBody.writeUInt32BE(win.totalTicks >>> 0, 16);
  mdhdBody.writeUInt16BE(0x55c4, 20);
  const mdhd = mp4Box('mdhd', mdhdBody);

  const hdlrBody = Buffer.alloc(32);
  hdlrBody.write('soun', 8, 4, 'latin1');
  hdlrBody.write('SoundHandler', 24, 12, 'latin1');
  const hdlr = mp4Box('hdlr', hdlrBody);

  const smhd = mp4Box('smhd', Buffer.alloc(8));
  const drefEntry = mp4Box('url ', Buffer.from([0x00, 0x00, 0x00, 0x01]));
  const drefBody = Buffer.alloc(8);
  drefBody.writeUInt32BE(1, 4);
  const dinf = mp4Box('dinf', mp4Box('dref', Buffer.concat([drefBody, drefEntry])));

  // Run-length encode stts for this window
  const sttsRuns = [];
  for (let i = 0; i < win.sampleCount; i++) {
    const d = plan.sampleDeltas[win.firstSample + i];
    const last = sttsRuns[sttsRuns.length - 1];
    if (last && last.delta === d) last.count += 1;
    else sttsRuns.push({ count: 1, delta: d });
  }
  const sttsBody = Buffer.alloc(8 + sttsRuns.length * 8);
  sttsBody.writeUInt32BE(sttsRuns.length, 4);
  sttsRuns.forEach((r, idx) => {
    sttsBody.writeUInt32BE(r.count, 8 + idx * 8);
    sttsBody.writeUInt32BE(r.delta, 12 + idx * 8);
  });
  const stts = mp4Box('stts', sttsBody);

  const stscBody = Buffer.alloc(20);
  stscBody.writeUInt32BE(1, 4);
  stscBody.writeUInt32BE(1, 8);
  stscBody.writeUInt32BE(win.sampleCount, 12);
  stscBody.writeUInt32BE(1, 16);
  const stsc = mp4Box('stsc', stscBody);

  const stszBody = Buffer.alloc(12 + win.sampleCount * 4);
  stszBody.writeUInt32BE(0, 4);
  stszBody.writeUInt32BE(win.sampleCount, 8);
  for (let i = 0; i < win.sampleCount; i++) {
    stszBody.writeUInt32BE(plan.sampleSizes[win.firstSample + i], 12 + i * 4);
  }
  const stsz = mp4Box('stsz', stszBody);

  const stcoBody = Buffer.alloc(12);
  stcoBody.writeUInt32BE(1, 4);
  stcoBody.writeUInt32BE(firstSampleOffset >>> 0, 8);
  const stco = mp4Box('stco', stcoBody);

  const stbl = mp4Box('stbl', Buffer.concat([plan.stsdBuf, stts, stsc, stsz, stco]));
  const minf = mp4Box('minf', Buffer.concat([smhd, dinf, stbl]));
  const mdia = mp4Box('mdia', Buffer.concat([mdhd, hdlr, minf]));
  const trak = mp4Box('trak', Buffer.concat([tkhd, mdia]));
  const moov = mp4Box('moov', Buffer.concat([mvhd, trak]));

  return Buffer.concat([ftyp, mdat, moov]);
}

async function getMp4AudioDemuxPlan(filePath, { maxWindowSec = 1200 } = {}) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== '.mp4' && ext !== '.m4v' && ext !== '.mov') return null;
  const moovBuf = await findMp4MoovBoxInFile(filePath);
  if (!moovBuf) return null;
  return parseMp4AudioSamplePlan(moovBuf, maxWindowSec);
}

async function extractEmbeddedOrSidecarTranscript(filePath, {
  preferredTrackNumber = null,
  skipContainerSubtitles = false,
} = {}) {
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

  // If user explicitly requested Whisper ASR mode or the file is huge (>512 MB),
  // inspect only up to the first 16 MB header for container metadata when skipping subtitles.
  let info;
  if (skipContainerSubtitles || stat.size > 512 * 1024 * 1024) {
    const headLen = Math.min(stat.size, 16 * 1024 * 1024);
    const fd = await fsp.open(resolved, 'r');
    try {
      const headBuf = Buffer.allocUnsafe(headLen);
      const { bytesRead } = await fd.read(headBuf, 0, headLen, 0);
      info = inspectVideoBuffer(headBuf.subarray(0, bytesRead), fileName);
    } finally {
      await fd.close();
    }
    // If MP4 moov was placed at the end of the file, read moov directly so duration & tracks are exact
    if ((!info.tracks || !info.tracks.length) && (ext === '.mp4' || ext === '.m4v' || ext === '.mov')) {
      try {
        const moovBuf = await findMp4MoovBoxInFile(resolved);
        if (moovBuf) {
          info = parseMp4Container(moovBuf);
        }
      } catch (_) {}
    }
  } else {
    const buf = await fsp.readFile(resolved);
    info = inspectVideoBuffer(buf, fileName);
  }

  if (!skipContainerSubtitles) {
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
  }

  return {
    found: false,
    info,
    fileName,
    filePath: resolved,
    fileSize: stat.size,
  };
}

module.exports = {
  SUPPORTED_VIDEO_EXTS,
  WHISPER_MODELS,
  COMPUTE_DEVICES,
  getHardwareInfo,
  resolveExecutionPlan,
  ensureWhisperGenerationConfig,
  checkFfmpegAvailable,
  decodeVideoFileWithFfmpeg,
  normalizeAudioPcm,
  segmentAudioWithVad,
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
  getMp4AudioDemuxPlan,
  buildMp4AudioWindowBuffer,
};
