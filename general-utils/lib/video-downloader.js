// ---------------------------------------------------------------------------
// Media Video Downloader Engine (Instagram Reel, YouTube Short/Video, X.com)
//
// Supported URL families:
//   1. Instagram Reels & Posts:
//      - https://www.instagram.com/reel/<shortcode>/
//      - https://www.instagram.com/reels/<shortcode>/
//      - https://www.instagram.com/p/<shortcode>/
//   2. YouTube Shorts & Videos:
//      - https://www.youtube.com/shorts/<videoId>
//      - https://www.youtube.com/watch?v=<videoId>
//      - https://youtu.be/<videoId>
//   3. X.com / Twitter Status Videos:
//      - https://x.com/<user>/status/<tweetId>
//      - https://twitter.com/<user>/status/<tweetId>
//
// Features:
//   - Direct progressive MP4 stream extraction across all three platforms.
//   - Pure-JS ISO BMFF (fMP4 -> MP4) Video + Audio remuxer so 1080p/720p
//     adaptive DASH streams (YouTube Shorts & Instagram HD Reels) combine
//     into a single self-contained playable .mp4 with zero external tools.
// ---------------------------------------------------------------------------

const {
  extractVideoId,
  extractInstagramShortcode,
  instagramShortcodeToPk,
  formatTimestamp,
} = require('./transcript');

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const YT_ANDROID_UA =
  'com.google.android.youtube/20.03.32 (Linux; U; Android 14) gzip';
const YT_IOS_UA =
  'com.google.ios.youtube/20.03.02 (iPhone16,2; U; CPU iOS 18_2_1 like Mac OS X;)';
const IG_WEB_APP_ID = '936619743392459';
const IG_ASBD_ID = '359341';
const IG_DOC_ID_POST_ROOT = '27128499623469141';
const IG_DOC_ID_LOGGED_OUT = '27130156389949648';

// -- URL Detection & Parsing ------------------------------------------------

function parseUrlLoose(input) {
  const trimmed = String(input || '').trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed);
  } catch (_) {
    if (/^(?:www\.|m\.|mobile\.)?(?:youtube\.com|youtu\.be|instagram\.com|instagr\.am|x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com)\//i.test(trimmed)) {
      try {
        return new URL('https://' + trimmed);
      } catch (_2) {
        return null;
      }
    }
    return null;
  }
}

function extractXStatusInfo(input) {
  if (!input) return null;
  const url = parseUrlLoose(input);
  if (!url) return null;
  const host = url.hostname.toLowerCase().replace(/^(?:www\.|m\.|mobile\.)/, '');
  if (
    host !== 'x.com' &&
    host !== 'twitter.com' &&
    host !== 'fxtwitter.com' &&
    host !== 'vxtwitter.com' &&
    host !== 'fixupx.com'
  ) {
    return null;
  }

  // Match /<user>/status/<id> or /i/status/<id> or /status/<id>
  const m = url.pathname.match(/(?:\/([A-Za-z0-9_]{1,32}))?\/status(?:es)?\/(\d{10,25})/i);
  if (!m) return null;
  const user = (m[1] && m[1].toLowerCase() !== 'i') ? m[1] : 'i';
  const tweetId = m[2];
  return {
    user,
    tweetId,
    canonicalUrl: 'https://x.com/' + user + '/status/' + tweetId,
  };
}

function detectMediaPlatform(input) {
  const trimmed = String(input || '').trim();
  if (!trimmed) return null;

  const igCode = extractInstagramShortcode(trimmed);
  if (igCode) {
    return {
      platform: 'ig',
      platformLabel: 'Instagram Reel',
      id: igCode,
      canonicalUrl: 'https://www.instagram.com/reel/' + igCode + '/',
    };
  }

  const xInfo = extractXStatusInfo(trimmed);
  if (xInfo) {
    return {
      platform: 'x',
      platformLabel: 'X.com Video',
      id: xInfo.tweetId,
      user: xInfo.user,
      canonicalUrl: xInfo.canonicalUrl,
    };
  }

  const ytId = extractVideoId(trimmed);
  if (ytId) {
    const isShort = /\/shorts\//i.test(trimmed);
    return {
      platform: 'yt',
      platformLabel: isShort ? 'YouTube Short' : 'YouTube Video',
      id: ytId,
      isShort,
      canonicalUrl: isShort
        ? 'https://www.youtube.com/shorts/' + ytId
        : 'https://www.youtube.com/watch?v=' + ytId,
    };
  }

  return null;
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function formatByteSize(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

// -- 1. Instagram Reel Stream Resolver --------------------------------------

function parseIgDashStreams(dashXml) {
  if (!dashXml || typeof dashXml !== 'string') {
    return { videos: [], audios: [], durationSeconds: 0 };
  }

  let durationSeconds = 0;
  const durMatch = dashXml.match(/mediaPresentationDuration="PT(?:(\d+)H)?(?:(\d+)M)?(?:([0-9.]+)S)?"/i);
  if (durMatch) {
    durationSeconds = Math.round(
      Number(durMatch[1] || 0) * 3600 +
      Number(durMatch[2] || 0) * 60 +
      Number(durMatch[3] || 0)
    );
  }

  const videos = [];
  const audios = [];

  const adaptationBlocks = dashXml.match(/<AdaptationSet\b[\s\S]*?<\/AdaptationSet>/gi) || [];
  for (const block of adaptationBlocks) {
    const isAudio = /contentType="audio"/i.test(block);
    const isVideo = /contentType="video"/i.test(block);
    if (!isAudio && !isVideo) continue;

    const reps = block.match(/<Representation\b[\s\S]*?<\/Representation>/gi) || [];
    for (const rep of reps) {
      const baseMatch = rep.match(/<BaseURL>([\s\S]*?)<\/BaseURL>/i);
      if (!baseMatch || !baseMatch[1]) continue;
      const url = decodeXmlEntities(baseMatch[1].trim());
      const id = (rep.match(/\bid="([^"]+)"/i) || [])[1] || '';
      const codecs = (rep.match(/\bcodecs="([^"]+)"/i) || [])[1] || '';
      const mimeType = (rep.match(/\bmimeType="([^"]+)"/i) || [])[1] || '';
      const width = Number((rep.match(/\bwidth="(\d+)"/i) || [])[1] || 0);
      const height = Number((rep.match(/\bheight="(\d+)"/i) || [])[1] || 0);
      const bandwidth = Number((rep.match(/\bbandwidth="(\d+)"/i) || [])[1] || 0);
      const contentLength = Number((rep.match(/\bFBContentLength="(\d+)"/i) || [])[1] || 0);
      const qualityLabel = (rep.match(/\bFBQualityLabel="([^"]+)"/i) || [])[1] ||
        (height ? height + 'p' : '');

      if (isAudio) {
        audios.push({
          id,
          url,
          codecs,
          mimeType,
          bandwidth,
          contentLength,
        });
      } else {
        videos.push({
          id,
          url,
          codecs,
          mimeType,
          width,
          height,
          bandwidth,
          contentLength,
          qualityLabel,
        });
      }
    }
  }

  videos.sort((a, b) => (b.height * b.width - a.height * a.width) || (b.bandwidth - a.bandwidth));
  audios.sort((a, b) => b.bandwidth - a.bandwidth);
  return { videos, audios, durationSeconds };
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
      'User-Agent': DEFAULT_UA,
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

async function resolveInstagramReelDownload(shortcode, { fetchImpl = fetch } = {}) {
  let rawItem = null;

  const gql1 = await postInstagramGraphql(shortcode, {
    docId: IG_DOC_ID_POST_ROOT,
    friendlyName: 'PolarisPostRootQuery',
    variables: {
      shortcode,
      __relay_internal__pv__PolarisAIGMMediaWebLabelEnabledrelayprovider: false,
    },
    fetchImpl,
  });
  rawItem = gql1?.data?.xdt_api__v1__media__shortcode__web_info?.items?.[0] || null;

  if (!rawItem) {
    const mediaId = instagramShortcodeToPk(shortcode);
    if (mediaId && mediaId !== '0') {
      const gql2 = await postInstagramGraphql(shortcode, {
        docId: IG_DOC_ID_LOGGED_OUT,
        friendlyName: 'PolarisLoggedOutDesktopWWWPostRootContentQuery',
        variables: { media_id: mediaId },
        fetchImpl,
      });
      const media2 = gql2?.data?.xig_polaris_media;
      rawItem = media2?.if_not_gated_logged_out || media2 || null;
    }
  }

  if (!rawItem || typeof rawItem !== 'object') {
    throw new Error('Could not resolve Instagram Reel "' + shortcode + '". Verify the link is public.');
  }

  let mediaNode = rawItem;
  if (
    (!Array.isArray(mediaNode.video_versions) || !mediaNode.video_versions.length) &&
    !mediaNode.video_dash_manifest &&
    Array.isArray(rawItem.carousel_media)
  ) {
    const vidChild = rawItem.carousel_media.find(
      (c) => c && ((Array.isArray(c.video_versions) && c.video_versions.length) || c.video_dash_manifest || c.video_url)
    );
    if (vidChild) {
      mediaNode = {
        ...rawItem,
        ...vidChild,
        user: rawItem.user || vidChild.user,
        caption: rawItem.caption || vidChild.caption,
      };
    }
  }

  const code = mediaNode.code || mediaNode.shortcode || shortcode;
  const user = mediaNode.user || mediaNode.owner || {};
  const username = user.username || null;
  const author = username ? '@' + username : (user.full_name || 'Instagram Creator');
  const captionText = (
    (mediaNode.caption && typeof mediaNode.caption.text === 'string' && mediaNode.caption.text) ||
    (mediaNode.edge_media_to_caption?.edges?.[0]?.node?.text) ||
    ''
  ).trim();

  let title = 'Instagram Reel ' + code;
  if (captionText) {
    const firstLine = captionText.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
    if (firstLine) {
      title = firstLine.length > 84 ? firstLine.slice(0, 81) + '...' : firstLine;
    }
  }

  const dash = parseIgDashStreams(mediaNode.video_dash_manifest || '');
  const durationSeconds = Math.round(Number(mediaNode.video_duration) || 0) || dash.durationSeconds || 0;
  const thumbCandidates = mediaNode.image_versions2?.candidates || [];
  const thumbnailUrl = (thumbCandidates[0] && thumbCandidates[0].url) || mediaNode.display_url || null;

  const formats = [];
  const seenUrls = new Set();

  // 1. Progressive MP4 streams (video + audio already combined)
  const videoVersions = Array.isArray(mediaNode.video_versions) ? mediaNode.video_versions : [];
  for (let i = 0; i < videoVersions.length; i++) {
    const v = videoVersions[i];
    if (!v || !v.url || seenUrls.has(v.url)) continue;
    seenUrls.add(v.url);
    const w = Number(v.width) || 720;
    const h = Number(v.height) || 1280;
    const resTag = Math.min(w, h) + 'p (' + w + 'x' + h + ')';
    formats.push({
      id: 'ig-prog-' + i,
      label: 'MP4 Video + Audio // ' + resTag + (i === 0 ? ' [Recommended]' : ''),
      shortLabel: Math.min(w, h) + 'p MP4',
      ext: 'mp4',
      container: 'MP4',
      kind: 'progressive',
      width: w,
      height: h,
      hasAudio: mediaNode.has_audio !== false,
      hasVideo: true,
      videoUrl: v.url,
      audioUrl: null,
      sizeBytes: 0,
      headers: {
        'User-Agent': DEFAULT_UA,
        'Referer': 'https://www.instagram.com/',
      },
    });
  }

  if (!formats.length && mediaNode.video_url) {
    formats.push({
      id: 'ig-prog-main',
      label: 'MP4 Video + Audio // Direct Stream',
      shortLabel: 'Direct MP4',
      ext: 'mp4',
      container: 'MP4',
      kind: 'progressive',
      width: 720,
      height: 1280,
      hasAudio: mediaNode.has_audio !== false,
      hasVideo: true,
      videoUrl: mediaNode.video_url,
      audioUrl: null,
      sizeBytes: 0,
      headers: {
        'User-Agent': DEFAULT_UA,
        'Referer': 'https://www.instagram.com/',
      },
    });
  }

  // 2. High-bitrate DASH video streams (e.g. 1080p) muxed with DASH audio
  const bestAudio = dash.audios[0] || null;
  for (const dv of dash.videos) {
    if (!dv.url || seenUrls.has(dv.url)) continue;
    const progMaxH = formats.reduce((m, f) => Math.max(m, f.height || 0), 0);
    if (dv.height > progMaxH || formats.length === 0) {
      seenUrls.add(dv.url);
      const totalBytes = (dv.contentLength || 0) + (bestAudio ? (bestAudio.contentLength || 0) : 0);
      const canMux = Boolean(bestAudio && bestAudio.url);
      formats.push({
        id: 'ig-dash-' + (dv.qualityLabel || dv.height),
        label: 'MP4 HD (' + (dv.qualityLabel || (dv.height + 'p')) + ' ' + dv.width + 'x' + dv.height + ')' +
          (totalBytes ? ' // ~' + formatByteSize(totalBytes) : ''),
        shortLabel: (dv.qualityLabel || (dv.height + 'p')) + ' HD',
        ext: 'mp4',
        container: 'MP4',
        kind: canMux ? 'fmp4-mux' : 'progressive',
        width: dv.width,
        height: dv.height,
        hasAudio: Boolean(bestAudio),
        hasVideo: true,
        videoUrl: dv.url,
        videoSize: dv.contentLength || 0,
        audioUrl: canMux ? bestAudio.url : null,
        audioSize: canMux ? (bestAudio.contentLength || 0) : 0,
        sizeBytes: totalBytes,
        headers: {
          'User-Agent': DEFAULT_UA,
          'Referer': 'https://www.instagram.com/',
        },
      });
    }
  }

  // 3. Audio-only M4A option if DASH audio exists
  if (bestAudio && bestAudio.url) {
    formats.push({
      id: 'ig-audio',
      label: 'Audio Only (.m4a AAC)' + (bestAudio.contentLength ? ' // ' + formatByteSize(bestAudio.contentLength) : ''),
      shortLabel: 'Audio .m4a',
      ext: 'm4a',
      container: 'M4A',
      kind: 'progressive',
      width: 0,
      height: 0,
      hasAudio: true,
      hasVideo: false,
      videoUrl: bestAudio.url,
      audioUrl: null,
      sizeBytes: bestAudio.contentLength || 0,
      headers: {
        'User-Agent': DEFAULT_UA,
        'Referer': 'https://www.instagram.com/',
      },
    });
  }

  if (!formats.length) {
    throw new Error('No downloadable video stream found in this Instagram post.');
  }

  return {
    platform: 'ig',
    platformLabel: 'Instagram Reel',
    id: code,
    url: 'https://www.instagram.com/reel/' + code + '/',
    title,
    author,
    description: captionText,
    durationSeconds,
    durationFormatted: formatTimestamp(durationSeconds),
    thumbnailUrl,
    formats,
  };
}

// -- 2. X.com / Twitter Video Stream Resolver -------------------------------

function getTwitterSyndicationToken(idStr) {
  return ((Number(idStr) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

async function resolveXVideoDownload(rawInput, { fetchImpl = fetch } = {}) {
  const xInfo = extractXStatusInfo(rawInput);
  if (!xInfo) {
    throw new Error('Could not find a valid X.com / Twitter status ID in that URL.');
  }
  const { tweetId, user, canonicalUrl } = xInfo;

  let title = 'X Post ' + tweetId;
  let author = user && user !== 'i' ? '@' + user : '@x_user';
  let description = '';
  let durationSeconds = 0;
  let thumbnailUrl = null;
  const mp4Variants = [];

  // Strategy 1: Twitter Syndication Embed API
  try {
    const token = getTwitterSyndicationToken(tweetId);
    const synResp = await fetchImpl(
      'https://cdn.syndication.twimg.com/tweet-result?id=' + tweetId + '&lang=en&token=' + token,
      {
        headers: {
          'User-Agent': DEFAULT_UA,
          'Accept': 'application/json',
        },
      }
    );
    if (synResp.ok) {
      const syn = await synResp.json();
      if (syn && syn.user) {
        author = syn.user.screen_name ? '@' + syn.user.screen_name : (syn.user.name || author);
      }
      if (typeof syn?.text === 'string' && syn.text.trim()) {
        description = syn.text.trim();
      }
      const mediaDetails = Array.isArray(syn?.mediaDetails) ? syn.mediaDetails : [];
      const vidDetail = mediaDetails.find((m) => m && (m.type === 'video' || m.type === 'animated_gif'));
      if (vidDetail && vidDetail.video_info) {
        durationSeconds = Math.round((Number(vidDetail.video_info.duration_millis) || 0) / 1000);
        thumbnailUrl = vidDetail.media_url_https || thumbnailUrl;
        for (const v of (vidDetail.video_info.variants || [])) {
          if (v && v.content_type === 'video/mp4' && v.url) {
            mp4Variants.push({
              url: v.url,
              bitrate: Number(v.bitrate) || 0,
            });
          }
        }
      }
      if (!mp4Variants.length && syn?.video && Array.isArray(syn.video.variants)) {
        durationSeconds = durationSeconds || Math.round((Number(syn.video.durationMs) || 0) / 1000);
        thumbnailUrl = thumbnailUrl || syn.video.poster || null;
        for (const v of syn.video.variants) {
          if (v && v.type === 'video/mp4' && (v.src || v.url)) {
            mp4Variants.push({
              url: v.src || v.url,
              bitrate: Number(v.bitrate) || 0,
            });
          }
        }
      }
    }
  } catch (_) {}

  // Strategy 2: FixTweet (api.fxtwitter.com)
  if (!mp4Variants.length) {
    try {
      const fxResp = await fetchImpl('https://api.fxtwitter.com/Twitter/status/' + tweetId, {
        headers: {
          'User-Agent': 'GeneralUtils/1.0',
          'Accept': 'application/json',
        },
      });
      if (fxResp.ok) {
        const fx = await fxResp.json();
        const t = fx?.tweet;
        if (t) {
          if (t.author?.screen_name) author = '@' + t.author.screen_name;
          if (t.text) description = t.text;
          const vid = (t.media?.videos && t.media.videos[0]) || (t.media?.all && t.media.all.find((m) => m.type === 'video' || m.type === 'gif'));
          if (vid) {
            durationSeconds = Math.round(Number(vid.duration) || 0);
            thumbnailUrl = vid.thumbnail_url || thumbnailUrl;
            const variants = Array.isArray(vid.variants) ? vid.variants : (Array.isArray(vid.formats) ? vid.formats : []);
            for (const v of variants) {
              if (v && v.url && (v.content_type === 'video/mp4' || v.container === 'mp4' || /\.mp4(\?|$)/i.test(v.url))) {
                mp4Variants.push({
                  url: v.url,
                  bitrate: Number(v.bitrate) || 0,
                });
              }
            }
            if (!mp4Variants.length && vid.url) {
              mp4Variants.push({ url: vid.url, bitrate: 5000000 });
            }
          }
        }
      }
    } catch (_) {}
  }

  // Strategy 3: VxTwitter (api.vxtwitter.com)
  if (!mp4Variants.length) {
    try {
      const vxResp = await fetchImpl('https://api.vxtwitter.com/Twitter/status/' + tweetId, {
        headers: {
          'User-Agent': 'GeneralUtils/1.0',
          'Accept': 'application/json',
        },
      });
      if (vxResp.ok) {
        const vx = await vxResp.json();
        if (vx) {
          if (vx.user_screen_name) author = '@' + vx.user_screen_name;
          if (vx.text) description = vx.text;
          for (const m of (vx.media_extended || [])) {
            if (m && (m.type === 'video' || m.type === 'gif') && m.url) {
              durationSeconds = durationSeconds || Math.round((Number(m.duration_millis) || 0) / 1000);
              thumbnailUrl = thumbnailUrl || m.thumbnail_url || null;
              mp4Variants.push({
                url: m.url,
                bitrate: 5000000,
                width: m.size?.width || 0,
                height: m.size?.height || 0,
              });
            }
          }
        }
      }
    } catch (_) {}
  }

  if (!mp4Variants.length) {
    throw new Error('No downloadable video found in X post ' + tweetId + ' (make sure the post contains a video and is public).');
  }

  if (description) {
    const cleanLine = description
      .replace(/https?:\/\/t\.co\/\S+/gi, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (cleanLine) {
      title = cleanLine.length > 84 ? cleanLine.slice(0, 81) + '...' : cleanLine;
    }
  }

  // Dedupe & sort variants from highest resolution/bitrate to lowest
  const parsedVariants = [];
  const seenUrls = new Set();
  for (const v of mp4Variants) {
    const cleanKey = v.url.split('?')[0];
    if (seenUrls.has(cleanKey)) continue;
    seenUrls.add(cleanKey);

    let width = v.width || 0;
    let height = v.height || 0;
    const dimMatch = v.url.match(/\/(\d{2,4})x(\d{2,4})\//);
    if (dimMatch) {
      width = Number(dimMatch[1]);
      height = Number(dimMatch[2]);
    }
    const shortDim = width && height ? Math.min(width, height) : 0;
    parsedVariants.push({
      url: v.url,
      bitrate: v.bitrate || (shortDim * 2000),
      width,
      height,
      shortDim,
    });
  }

  parsedVariants.sort((a, b) => (b.shortDim - a.shortDim) || (b.bitrate - a.bitrate));

  const formats = parsedVariants.map((v, idx) => {
    const resStr = v.width && v.height
      ? (v.shortDim + 'p (' + v.width + 'x' + v.height + ')')
      : (v.bitrate ? Math.round(v.bitrate / 1000) + ' kbps' : 'Direct MP4');
    return {
      id: 'x-mp4-' + idx,
      label: 'MP4 Video + Audio // ' + resStr + (idx === 0 ? ' [Best Quality]' : ''),
      shortLabel: (v.shortDim ? v.shortDim + 'p' : 'MP4') + (idx === 0 ? ' Best' : ''),
      ext: 'mp4',
      container: 'MP4',
      kind: 'progressive',
      width: v.width,
      height: v.height,
      hasAudio: true,
      hasVideo: true,
      videoUrl: v.url,
      audioUrl: null,
      sizeBytes: 0,
      headers: {
        'User-Agent': DEFAULT_UA,
        'Referer': 'https://x.com/',
      },
    };
  });

  return {
    platform: 'x',
    platformLabel: 'X.com Video',
    id: tweetId,
    url: canonicalUrl,
    title,
    author,
    description,
    durationSeconds,
    durationFormatted: formatTimestamp(durationSeconds),
    thumbnailUrl,
    formats,
  };
}

// -- 3. YouTube Short & Video Stream Resolver -------------------------------

async function fetchYoutubePlayerData(videoId, clientSpec, fetchImpl = fetch) {
  const resp = await fetchImpl('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': clientSpec.userAgent,
      'Accept-Language': 'en-US,en;q=0.9',
    },
    body: JSON.stringify({
      videoId,
      context: {
        client: {
          clientName: clientSpec.clientName,
          clientVersion: clientSpec.clientVersion,
          androidSdkVersion: clientSpec.androidSdkVersion,
          deviceMake: clientSpec.deviceMake,
          deviceModel: clientSpec.deviceModel,
          osName: clientSpec.osName,
          osVersion: clientSpec.osVersion,
          hl: 'en',
          gl: 'US',
        },
      },
      contentCheckOk: true,
      racyCheckOk: true,
    }),
  });
  if (!resp.ok) return null;
  try {
    return await resp.json();
  } catch (_) {
    return null;
  }
}

async function resolveYoutubeVideoDownload(rawInput, { fetchImpl = fetch } = {}) {
  const videoId = extractVideoId(rawInput);
  if (!videoId) {
    throw new Error('Could not find a valid 11-character YouTube Video or Short ID.');
  }
  const isShort = /\/shorts\//i.test(String(rawInput || ''));

  const clients = [
    {
      clientName: 'ANDROID',
      clientVersion: '20.03.32',
      androidSdkVersion: 34,
      osName: 'Android',
      osVersion: '14',
      userAgent: YT_ANDROID_UA,
    },
    {
      clientName: 'IOS',
      clientVersion: '20.03.02',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.2.1.22C161',
      userAgent: YT_IOS_UA,
    },
  ];

  let player = null;
  let activeUa = YT_ANDROID_UA;
  for (const c of clients) {
    const data = await fetchYoutubePlayerData(videoId, c, fetchImpl);
    if (
      data &&
      data.playabilityStatus?.status === 'OK' &&
      data.streamingData &&
      ((data.streamingData.formats && data.streamingData.formats.length) ||
        (data.streamingData.adaptiveFormats && data.streamingData.adaptiveFormats.length))
    ) {
      player = data;
      activeUa = c.userAgent;
      break;
    }
  }

  if (!player || !player.streamingData) {
    throw new Error('Could not retrieve downloadable streams for YouTube video "' + videoId + '".');
  }

  const details = player.videoDetails || {};
  const title = details.title || ('YouTube Video ' + videoId);
  const author = details.author || 'YouTube Creator';
  const description = details.shortDescription || '';
  const durationSeconds = Number(details.lengthSeconds) || 0;
  const thumbs = details.thumbnail?.thumbnails || [];
  const thumbnailUrl = (thumbs[thumbs.length - 1] && thumbs[thumbs.length - 1].url) || null;

  const progFormats = (player.streamingData.formats || []).filter((f) => f && f.url);
  const adaptiveFormats = (player.streamingData.adaptiveFormats || []).filter((f) => f && f.url);

  // Locate best AAC audio/mp4 adaptive stream (itag 140 = 128kbps AAC-LC, fallback to any audio/mp4)
  const aacAudios = adaptiveFormats
    .filter((f) => /^audio\/mp4/i.test(f.mimeType || ''))
    .sort((a, b) => {
      const a140 = a.itag === 140 ? 1 : 0;
      const b140 = b.itag === 140 ? 1 : 0;
      if (a140 !== b140) return b140 - a140;
      return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
    });
  const bestAac = aacAudios[0] || null;

  // Locate H.264 (avc1) video/mp4 adaptive streams for lossless fMP4 -> MP4 muxing with AAC audio
  const h264Videos = adaptiveFormats
    .filter((f) => /^video\/mp4/i.test(f.mimeType || '') && /avc1/i.test(f.mimeType || ''))
    .sort((a, b) => {
      const hDiff = (Number(b.height) || 0) - (Number(a.height) || 0);
      if (hDiff !== 0) return hDiff;
      return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
    });

  const formats = [];
  const seenQuality = new Set();

  // 1. Add muxed HD MP4 options (1080p, 720p, 480p, 360p, 240p) when H.264 + AAC are available
  if (bestAac) {
    for (const vf of h264Videos) {
      const qLabel = vf.qualityLabel || (vf.height ? vf.height + 'p' : 'MP4');
      if (seenQuality.has(qLabel)) continue;
      seenQuality.add(qLabel);

      const vBytes = Number(vf.contentLength) || 0;
      const aBytes = Number(bestAac.contentLength) || 0;
      const totalBytes = vBytes && aBytes ? vBytes + aBytes : 0;
      const isTop = formats.length === 0;

      formats.push({
        id: 'yt-mux-' + vf.itag,
        label: 'MP4 Video + Audio // ' + qLabel + ' (' + (vf.width || '?') + 'x' + (vf.height || '?') + ')' +
          (totalBytes ? ' // ~' + formatByteSize(totalBytes) : '') +
          (isTop ? ' [Best HD]' : ''),
        shortLabel: qLabel + ' MP4',
        ext: 'mp4',
        container: 'MP4',
        kind: 'fmp4-mux',
        width: Number(vf.width) || 0,
        height: Number(vf.height) || 0,
        hasAudio: true,
        hasVideo: true,
        videoUrl: vf.url,
        videoSize: vBytes,
        audioUrl: bestAac.url,
        audioSize: aBytes,
        sizeBytes: totalBytes,
        headers: {
          'User-Agent': activeUa,
        },
      });
    }
  }

  // 2. Add progressive MP4 formats (e.g. itag 18 360p direct single-stream MP4)
  for (const pf of progFormats) {
    if (!/^video\/mp4/i.test(pf.mimeType || '')) continue;
    const qLabel = pf.qualityLabel || (pf.height ? pf.height + 'p' : '360p');
    const bytes = Number(pf.contentLength) || 0;
    formats.push({
      id: 'yt-prog-' + pf.itag,
      label: 'MP4 Direct Stream // ' + qLabel + ' (' + (pf.width || 640) + 'x' + (pf.height || 360) + ')' +
        (bytes ? ' // ' + formatByteSize(bytes) : ''),
      shortLabel: qLabel + ' Direct',
      ext: 'mp4',
      container: 'MP4',
      kind: 'progressive',
      width: Number(pf.width) || 640,
      height: Number(pf.height) || 360,
      hasAudio: true,
      hasVideo: true,
      videoUrl: pf.url,
      audioUrl: null,
      sizeBytes: bytes,
      headers: {
        'User-Agent': activeUa,
      },
    });
  }

  // 3. Add Audio-Only M4A option
  if (bestAac) {
    const aBytes = Number(bestAac.contentLength) || 0;
    formats.push({
      id: 'yt-audio-' + bestAac.itag,
      label: 'Audio Only (.m4a AAC 128k)' + (aBytes ? ' // ' + formatByteSize(aBytes) : ''),
      shortLabel: 'Audio .m4a',
      ext: 'm4a',
      container: 'M4A',
      kind: 'progressive',
      width: 0,
      height: 0,
      hasAudio: true,
      hasVideo: false,
      videoUrl: bestAac.url,
      videoSize: aBytes,
      audioUrl: null,
      sizeBytes: aBytes,
      headers: {
        'User-Agent': activeUa,
      },
    });
  }

  if (!formats.length) {
    throw new Error('No compatible MP4 streams found for this YouTube video.');
  }

  return {
    platform: 'yt',
    platformLabel: isShort ? 'YouTube Short' : 'YouTube Video',
    id: videoId,
    url: isShort
      ? 'https://www.youtube.com/shorts/' + videoId
      : 'https://www.youtube.com/watch?v=' + videoId,
    title,
    author,
    description,
    durationSeconds,
    durationFormatted: formatTimestamp(durationSeconds),
    thumbnailUrl,
    formats,
  };
}

// -- Pure-JS ISO BMFF (fMP4 -> Standard MP4) Video + Audio Remuxer ----------

function readMp4Boxes(buf, start = 0, end = buf.length) {
  const out = [];
  let pos = start;
  while (pos + 8 <= end && pos + 8 <= buf.length) {
    let sz = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('latin1');
    let hdr = 8;
    if (sz === 1) {
      if (pos + 16 > end) break;
      sz = buf.readUInt32BE(pos + 8) * 4294967296 + buf.readUInt32BE(pos + 12);
      hdr = 16;
    } else if (sz === 0) {
      sz = end - pos;
    }
    if (sz < hdr || pos + sz > end) break;
    out.push({
      type,
      start: pos,
      dataStart: pos + hdr,
      end: pos + sz,
      size: sz,
    });
    pos += sz;
  }
  return out;
}

function findBox(buf, parentBox, type) {
  return readMp4Boxes(buf, parentBox.dataStart, parentBox.end).find((b) => b.type === type) || null;
}

function mp4Box(type, payload) {
  const body = Array.isArray(payload) ? Buffer.concat(payload) : payload;
  const hdr = Buffer.alloc(8);
  hdr.writeUInt32BE(8 + body.length, 0);
  hdr.write(type, 4, 4, 'latin1');
  return Buffer.concat([hdr, body]);
}

function parseFragmentedMp4Track(buf) {
  const top = readMp4Boxes(buf);
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) throw new Error('Invalid fMP4 stream: missing moov box.');
  const trak = findBox(buf, moov, 'trak');
  if (!trak) throw new Error('Invalid fMP4 stream: missing trak box.');

  let defDuration = 0;
  let defSize = 0;
  let defFlags = 0;
  const mvex = findBox(buf, moov, 'mvex');
  if (mvex) {
    const trex = findBox(buf, mvex, 'trex');
    if (trex && trex.end - trex.dataStart >= 24) {
      defDuration = buf.readUInt32BE(trex.dataStart + 12);
      defSize = buf.readUInt32BE(trex.dataStart + 16);
      defFlags = buf.readUInt32BE(trex.dataStart + 20);
    }
  }

  const tkhd = findBox(buf, trak, 'tkhd');
  const mdia = findBox(buf, trak, 'mdia');
  const mdhd = mdia && findBox(buf, mdia, 'mdhd');
  const hdlr = mdia && findBox(buf, mdia, 'hdlr');
  const minf = mdia && findBox(buf, mdia, 'minf');
  const stbl = minf && findBox(buf, minf, 'stbl');
  const stsd = stbl && findBox(buf, stbl, 'stsd');
  if (!tkhd || !mdia || !mdhd || !hdlr || !minf || !stbl || !stsd) {
    throw new Error('Invalid fMP4 stream: incomplete track header hierarchy.');
  }

  const handlerType = buf.subarray(hdlr.dataStart + 8, hdlr.dataStart + 12).toString('latin1');
  const mdhdVer = buf[mdhd.dataStart];
  const timescale = mdhdVer === 1
    ? (buf.readUInt32BE(mdhd.dataStart + 20) || 1000)
    : (buf.readUInt32BE(mdhd.dataStart + 12) || 1000);

  const samples = [];
  let hasCompositionOffsets = false;

  for (const box of top) {
    if (box.type !== 'moof') continue;
    const traf = findBox(buf, box, 'traf');
    if (!traf) continue;

    let baseDataOffset = box.start;
    let tfhdDur = defDuration;
    let tfhdSize = defSize;
    let tfhdFlagsVal = defFlags;

    const tfhd = findBox(buf, traf, 'tfhd');
    if (tfhd) {
      const flags = buf.readUInt32BE(tfhd.dataStart) & 0xffffff;
      let p = tfhd.dataStart + 8;
      if (flags & 0x000001) {
        baseDataOffset = buf.readUInt32BE(p) * 4294967296 + buf.readUInt32BE(p + 4);
        p += 8;
      }
      if (flags & 0x000002) p += 4;
      if (flags & 0x000008) { tfhdDur = buf.readUInt32BE(p); p += 4; }
      if (flags & 0x000010) { tfhdSize = buf.readUInt32BE(p); p += 4; }
      if (flags & 0x000020) { tfhdFlagsVal = buf.readUInt32BE(p); p += 4; }
    }

    const truns = readMp4Boxes(buf, traf.dataStart, traf.end).filter((b) => b.type === 'trun');
    for (const trun of truns) {
      const version = buf[trun.dataStart];
      const flags = buf.readUInt32BE(trun.dataStart) & 0xffffff;
      const sampleCount = buf.readUInt32BE(trun.dataStart + 4);
      let p = trun.dataStart + 8;
      let dataOffset = 0;
      if (flags & 0x000001) { dataOffset = buf.readInt32BE(p); p += 4; }
      let firstSampleFlags = null;
      if (flags & 0x000004) { firstSampleFlags = buf.readUInt32BE(p); p += 4; }

      let curOffset = baseDataOffset + dataOffset;
      for (let i = 0; i < sampleCount; i++) {
        let dur = tfhdDur;
        let size = tfhdSize;
        let sFlags = (i === 0 && firstSampleFlags !== null) ? firstSampleFlags : tfhdFlagsVal;
        let cto = 0;

        if (flags & 0x000100) { dur = buf.readUInt32BE(p); p += 4; }
        if (flags & 0x000200) { size = buf.readUInt32BE(p); p += 4; }
        if (flags & 0x000400) { sFlags = buf.readUInt32BE(p); p += 4; }
        if (flags & 0x000800) {
          cto = version === 0 ? buf.readUInt32BE(p) : buf.readInt32BE(p);
          if (cto !== 0) hasCompositionOffsets = true;
          p += 4;
        }

        if (size > 0 && curOffset + size <= buf.length) {
          const isKeyframe = (sFlags & 0x00010000) === 0;
          samples.push({
            offset: curOffset,
            size,
            duration: dur || 1,
            cto,
            isKeyframe,
          });
        }
        curOffset += size;
      }
    }
  }

  const totalTicks = samples.reduce((acc, s) => acc + s.duration, 0);
  const sampleBuffers = samples.map((s) => buf.subarray(s.offset, s.offset + s.size));
  const payloadBuffer = Buffer.concat(sampleBuffers);

  return {
    buf,
    tkhd,
    mdhd,
    hdlr,
    minf,
    stsd,
    handlerType,
    timescale,
    totalTicks,
    durationSeconds: timescale > 0 ? totalTicks / timescale : 0,
    samples,
    hasCompositionOffsets,
    payloadBuffer,
  };
}

function buildRunLengthTable(values) {
  const runs = [];
  for (const v of values) {
    const last = runs[runs.length - 1];
    if (last && last.value === v) {
      last.count += 1;
    } else {
      runs.push({ count: 1, value: v });
    }
  }
  return runs;
}

function buildStandardTrakBox(track, trackId, mvhdTimescale, chunkFileOffset) {
  // 1. stsd (copy verbatim from source stream)
  const stsdBox = track.buf.subarray(track.stsd.start, track.stsd.end);

  // 2. stts (Decoding Time to Sample)
  const sttsRuns = buildRunLengthTable(track.samples.map((s) => s.duration));
  const sttsBody = Buffer.alloc(8 + sttsRuns.length * 8);
  sttsBody.writeUInt32BE(sttsRuns.length, 4);
  sttsRuns.forEach((r, i) => {
    sttsBody.writeUInt32BE(r.count, 8 + i * 8);
    sttsBody.writeUInt32BE(r.value, 12 + i * 8);
  });
  const sttsBox = mp4Box('stts', sttsBody);

  // 3. ctts (Composition Time to Sample, if video has B-frames)
  let cttsBox = Buffer.alloc(0);
  if (track.hasCompositionOffsets && track.handlerType === 'vide') {
    const cttsRuns = buildRunLengthTable(track.samples.map((s) => s.cto));
    const hasNeg = cttsRuns.some((r) => r.value < 0);
    const cttsBody = Buffer.alloc(8 + cttsRuns.length * 8);
    cttsBody[0] = hasNeg ? 1 : 0;
    cttsBody.writeUInt32BE(cttsRuns.length, 4);
    cttsRuns.forEach((r, i) => {
      cttsBody.writeUInt32BE(r.count, 8 + i * 8);
      if (hasNeg) cttsBody.writeInt32BE(r.value, 12 + i * 8);
      else cttsBody.writeUInt32BE(r.value >>> 0, 12 + i * 8);
    });
    cttsBox = mp4Box('ctts', cttsBody);
  }

  // 4. stss (Sync Sample Box / Keyframes for video)
  let stssBox = Buffer.alloc(0);
  if (track.handlerType === 'vide') {
    const syncIndices = [];
    track.samples.forEach((s, idx) => {
      if (s.isKeyframe) syncIndices.push(idx + 1);
    });
    if (syncIndices.length > 0 && syncIndices.length < track.samples.length) {
      const stssBody = Buffer.alloc(8 + syncIndices.length * 4);
      stssBody.writeUInt32BE(syncIndices.length, 4);
      syncIndices.forEach((sampleNum, i) => {
        stssBody.writeUInt32BE(sampleNum, 8 + i * 4);
      });
      stssBox = mp4Box('stss', stssBody);
    }
  }

  // 5. stsc (Sample-to-Chunk: 1 contiguous chunk containing all track samples)
  const stscBody = Buffer.alloc(20);
  stscBody.writeUInt32BE(1, 4);
  stscBody.writeUInt32BE(1, 8);
  stscBody.writeUInt32BE(track.samples.length, 12);
  stscBody.writeUInt32BE(1, 16);
  const stscBox = mp4Box('stsc', stscBody);

  // 6. stsz (Sample Sizes)
  const stszBody = Buffer.alloc(12 + track.samples.length * 4);
  stszBody.writeUInt32BE(0, 4);
  stszBody.writeUInt32BE(track.samples.length, 8);
  track.samples.forEach((s, i) => {
    stszBody.writeUInt32BE(s.size, 12 + i * 4);
  });
  const stszBox = mp4Box('stsz', stszBody);

  // 7. stco / co64 (Chunk Offset)
  let stcoBox;
  if (chunkFileOffset > 0xffffffff) {
    const co64Body = Buffer.alloc(16);
    co64Body.writeUInt32BE(1, 4);
    co64Body.writeUInt32BE(Math.floor(chunkFileOffset / 4294967296), 8);
    co64Body.writeUInt32BE(chunkFileOffset >>> 0, 12);
    stcoBox = mp4Box('co64', co64Body);
  } else {
    const stcoBody = Buffer.alloc(12);
    stcoBody.writeUInt32BE(1, 4);
    stcoBody.writeUInt32BE(chunkFileOffset >>> 0, 8);
    stcoBox = mp4Box('stco', stcoBody);
  }

  const stblBox = mp4Box('stbl', [stsdBox, sttsBox, cttsBox, stssBox, stscBox, stszBox, stcoBox]);

  // Preserve vmhd / smhd / dinf from original minf
  const minfChildren = readMp4Boxes(track.buf, track.minf.dataStart, track.minf.end)
    .filter((b) => b.type !== 'stbl')
    .map((b) => track.buf.subarray(b.start, b.end));
  const minfBox = mp4Box('minf', [...minfChildren, stblBox]);

  // Update mdhd duration
  const mdhdRaw = Buffer.from(track.buf.subarray(track.mdhd.start, track.mdhd.end));
  const mdhdDataOffset = track.mdhd.dataStart - track.mdhd.start;
  if (mdhdRaw[mdhdDataOffset] === 1) {
    mdhdRaw.writeUInt32BE(Math.floor(track.totalTicks / 4294967296), mdhdDataOffset + 24);
    mdhdRaw.writeUInt32BE(track.totalTicks >>> 0, mdhdDataOffset + 28);
  } else {
    mdhdRaw.writeUInt32BE(track.totalTicks >>> 0, mdhdDataOffset + 16);
  }
  const hdlrRaw = track.buf.subarray(track.hdlr.start, track.hdlr.end);
  const mdiaBox = mp4Box('mdia', [mdhdRaw, hdlrRaw, minfBox]);

  // Update tkhd track_ID and duration
  const tkhdRaw = Buffer.from(track.buf.subarray(track.tkhd.start, track.tkhd.end));
  const tkhdDataOffset = track.tkhd.dataStart - track.tkhd.start;
  const scaledDur = Math.round(track.durationSeconds * mvhdTimescale);
  tkhdRaw[tkhdDataOffset + 3] = 0x03; // track_enabled | track_in_movie
  if (tkhdRaw[tkhdDataOffset] === 1) {
    tkhdRaw.writeUInt32BE(trackId, tkhdDataOffset + 20);
    tkhdRaw.writeUInt32BE(Math.floor(scaledDur / 4294967296), tkhdDataOffset + 28);
    tkhdRaw.writeUInt32BE(scaledDur >>> 0, tkhdDataOffset + 32);
  } else {
    tkhdRaw.writeUInt32BE(trackId, tkhdDataOffset + 12);
    tkhdRaw.writeUInt32BE(scaledDur >>> 0, tkhdDataOffset + 20);
  }

  return mp4Box('trak', [tkhdRaw, mdiaBox]);
}

function muxFmp4VideoAndAudio(videoBuf, audioBuf) {
  const vTrack = parseFragmentedMp4Track(videoBuf);
  const aTrack = parseFragmentedMp4Track(audioBuf);

  const ftyp = mp4Box('ftyp', Buffer.from('isom\x00\x00\x02\x00isomiso2avc1mp41', 'latin1'));
  const mdatHdrSize = 8;
  const videoChunkOffset = ftyp.length + mdatHdrSize;
  const audioChunkOffset = videoChunkOffset + vTrack.payloadBuffer.length;

  const mvhdTimescale = 1000;
  const maxDurSec = Math.max(vTrack.durationSeconds, aTrack.durationSeconds);
  const mvhdDuration = Math.round(maxDurSec * mvhdTimescale);

  const mvhdBody = Buffer.alloc(100);
  mvhdBody.writeUInt32BE(mvhdTimescale, 12);
  mvhdBody.writeUInt32BE(mvhdDuration >>> 0, 16);
  mvhdBody.writeUInt32BE(0x00010000, 20); // rate 1.0
  mvhdBody.writeUInt16BE(0x0100, 24);     // volume 1.0
  mvhdBody.writeUInt32BE(0x00010000, 36); // unity matrix
  mvhdBody.writeUInt32BE(0x00010000, 52);
  mvhdBody.writeUInt32BE(0x40000000, 68);
  mvhdBody.writeUInt32BE(3, 96);          // next_track_ID = 3
  const mvhdBox = mp4Box('mvhd', mvhdBody);

  const vTrakBox = buildStandardTrakBox(vTrack, 1, mvhdTimescale, videoChunkOffset);
  const aTrakBox = buildStandardTrakBox(aTrack, 2, mvhdTimescale, audioChunkOffset);
  const moovBox = mp4Box('moov', [mvhdBox, vTrakBox, aTrakBox]);
  const mdatBox = mp4Box('mdat', [vTrack.payloadBuffer, aTrack.payloadBuffer]);

  // Place moov before mdat (with adjusted chunk offsets) for instant fast-start playback!
  const fastStartVideoOffset = ftyp.length + moovBox.length + mdatHdrSize;
  const fastStartAudioOffset = fastStartVideoOffset + vTrack.payloadBuffer.length;
  const vTrakFast = buildStandardTrakBox(vTrack, 1, mvhdTimescale, fastStartVideoOffset);
  const aTrakFast = buildStandardTrakBox(aTrack, 2, mvhdTimescale, fastStartAudioOffset);
  const moovFast = mp4Box('moov', [mvhdBox, vTrakFast, aTrakFast]);

  return Buffer.concat([ftyp, moovFast, mdatBox]);
}

// -- Stream Downloading with Progress & Range Chunking ----------------------

async function fetchStreamWithProgress(url, {
  headers = {},
  expectedSize = 0,
  useRangeChunks = false,
  fetchImpl = fetch,
  signal,
  onProgress,
} = {}) {
  if (signal && signal.aborted) {
    throw new Error('Download cancelled by user.');
  }

  // YouTube adaptive streams download much faster when requested with explicit range parameter
  if (useRangeChunks && expectedSize > 0 && /googlevideo\.com/i.test(url)) {
    const chunkSize = 4 * 1024 * 1024; // 4 MB chunks
    const chunks = [];
    let received = 0;

    while (received < expectedSize) {
      if (signal && signal.aborted) {
        throw new Error('Download cancelled by user.');
      }
      const end = Math.min(expectedSize - 1, received + chunkSize - 1);
      const sep = url.includes('?') ? '&' : '?';
      const rangeUrl = url + sep + 'range=' + received + '-' + end;
      const resp = await fetchImpl(rangeUrl, { headers, signal });
      if (!resp.ok) {
        throw new Error('Stream server returned HTTP ' + resp.status + '.');
      }
      const ab = await resp.arrayBuffer();
      const buf = Buffer.from(ab);
      if (!buf.length) break;
      chunks.push(buf);
      received += buf.length;
      if (onProgress) {
        onProgress(received, expectedSize);
      }
    }
    return Buffer.concat(chunks);
  }

  const resp = await fetchImpl(url, { headers, signal });
  if (!resp.ok) {
    throw new Error('Media CDN returned HTTP ' + resp.status + ' while downloading stream.');
  }

  const total = Number(resp.headers.get('content-length')) || expectedSize || 0;
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const ab = await resp.arrayBuffer();
    const buf = Buffer.from(ab);
    if (onProgress) onProgress(buf.length, total || buf.length);
    return buf;
  }

  const reader = resp.body.getReader();
  const chunks = [];
  let received = 0;

  while (true) {
    if (signal && signal.aborted) {
      try { await reader.cancel(); } catch (_) {}
      throw new Error('Download cancelled by user.');
    }
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength) {
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      chunks.push(buf);
      received += buf.length;
      if (onProgress) onProgress(received, total);
    }
  }

  return Buffer.concat(chunks);
}

// -- Unified Public Resolver & Downloader -----------------------------------

async function resolveMediaUrl(rawUrl, { fetchImpl = fetch } = {}) {
  const detected = detectMediaPlatform(rawUrl);
  if (!detected) {
    throw new Error(
      'Unsupported URL. Paste an Instagram Reel URL, YouTube Short/Video URL, or X.com (Twitter) status URL.'
    );
  }

  if (detected.platform === 'ig') {
    return resolveInstagramReelDownload(detected.id, { fetchImpl });
  }
  if (detected.platform === 'x') {
    return resolveXVideoDownload(rawUrl, { fetchImpl });
  }
  return resolveYoutubeVideoDownload(rawUrl, { fetchImpl });
}

async function downloadMediaFormat(mediaInfo, formatId, {
  fetchImpl = fetch,
  signal,
  onProgress,
} = {}) {
  if (!mediaInfo || !Array.isArray(mediaInfo.formats) || !mediaInfo.formats.length) {
    throw new Error('No downloadable formats available for this media item.');
  }
  const fmt = mediaInfo.formats.find((f) => f.id === formatId) || mediaInfo.formats[0];

  if (fmt.kind === 'fmp4-mux' && fmt.videoUrl && fmt.audioUrl) {
    const vExpected = Number(fmt.videoSize) || 0;
    const aExpected = Number(fmt.audioSize) || 0;

    if (onProgress) {
      onProgress({
        stage: 'download-video',
        percent: 15,
        message: 'Downloading HD video stream (' + fmt.shortLabel + ')...',
      });
    }

    const videoBuf = await fetchStreamWithProgress(fmt.videoUrl, {
      headers: fmt.headers || {},
      expectedSize: vExpected,
      useRangeChunks: true,
      fetchImpl,
      signal,
      onProgress: (loaded, total) => {
        if (!onProgress) return;
        const pct = total > 0 ? Math.round(15 + (loaded / total) * 55) : 45;
        onProgress({
          stage: 'download-video',
          percent: pct,
          message: 'Downloading video stream (' + formatByteSize(loaded) +
            (total ? ' / ' + formatByteSize(total) : '') + ')...',
        });
      },
    });

    if (onProgress) {
      onProgress({
        stage: 'download-audio',
        percent: 72,
        message: 'Downloading AAC audio stream...',
      });
    }

    const audioBuf = await fetchStreamWithProgress(fmt.audioUrl, {
      headers: fmt.headers || {},
      expectedSize: aExpected,
      useRangeChunks: true,
      fetchImpl,
      signal,
      onProgress: (loaded, total) => {
        if (!onProgress) return;
        const pct = total > 0 ? Math.round(72 + (loaded / total) * 18) : 82;
        onProgress({
          stage: 'download-audio',
          percent: pct,
          message: 'Downloading audio stream (' + formatByteSize(loaded) +
            (total ? ' / ' + formatByteSize(total) : '') + ')...',
        });
      },
    });

    if (onProgress) {
      onProgress({
        stage: 'mux',
        percent: 93,
        message: 'Muxing H.264 video + AAC audio into fast-start .mp4 container...',
      });
    }

    let muxed;
    try {
      muxed = muxFmp4VideoAndAudio(videoBuf, audioBuf);
    } catch (_) {
      // If stream was already non-fragmented, return videoBuf directly
      muxed = videoBuf;
    }

    return {
      buffer: muxed,
      format: fmt,
    };
  }

  // Progressive single-stream download
  if (onProgress) {
    onProgress({
      stage: 'download',
      percent: 18,
      message: 'Downloading ' + fmt.shortLabel + ' stream...',
    });
  }

  const buffer = await fetchStreamWithProgress(fmt.videoUrl, {
    headers: fmt.headers || {},
    expectedSize: Number(fmt.sizeBytes) || Number(fmt.videoSize) || 0,
    useRangeChunks: /googlevideo\.com/i.test(fmt.videoUrl),
    fetchImpl,
    signal,
    onProgress: (loaded, total) => {
      if (!onProgress) return;
      const pct = total > 0 ? Math.round(18 + (loaded / total) * 76) : 60;
      onProgress({
        stage: 'download',
        percent: pct,
        message: 'Downloading ' + fmt.shortLabel + ' (' + formatByteSize(loaded) +
          (total ? ' / ' + formatByteSize(total) : '') + ')...',
      });
    },
  });

  return {
    buffer,
    format: fmt,
  };
}

module.exports = {
  detectMediaPlatform,
  extractXStatusInfo,
  resolveMediaUrl,
  downloadMediaFormat,
  muxFmp4VideoAndAudio,
  formatByteSize,
};
