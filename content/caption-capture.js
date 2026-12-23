// Content script: detects YouTube / TED / Bilibili talks, grabs DOM transcript panels,
// and observes live CC subtitles during active recording so timestamps stay locked to the speaker.

(() => {
  if (window.__echonoteCaptionCaptureLoaded) return;
  window.__echonoteCaptionCaptureLoaded = true;

  let liveActive = false;
  let liveStartedAtMs = 0;
  let liveStartVideoTime = 0;
  let liveCues = [];
  let observer = null;
  let lastCaptionSnapshot = '';
  let activeCaptionStartRel = 0;

  function getVideoEl() {
    const videos = Array.from(document.querySelectorAll('video')).filter(
      (v) => v.readyState >= 0 && v.getBoundingClientRect().width > 80
    );
    if (videos.length === 0) return document.querySelector('video');
    // Pick largest visible video player
    return videos.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    })[0];
  }

  function detectSite() {
    const host = location.hostname;
    if (host.includes('youtube.com')) return 'youtube';
    if (host.includes('ted.com')) return 'ted';
    if (host.includes('bilibili.com')) return 'bilibili';
    return 'generic';
  }

  function getMetadata() {
    const site = detectSite();
    const video = getVideoEl();
    let title = document.title || '';
    let channel = '';
    let thumbnail = '';

    if (site === 'youtube') {
      const h1 =
        document.querySelector('ytd-watch-metadata h1 yt-formatted-string') ||
        document.querySelector('h1.ytd-watch-metadata') ||
        document.querySelector('#title h1');
      if (h1?.textContent?.trim()) title = h1.textContent.trim();
      const ch =
        document.querySelector('ytd-channel-name a') ||
        document.querySelector('#owner #channel-name a');
      if (ch?.textContent?.trim()) channel = ch.textContent.trim();
      const vid = new URLSearchParams(location.search).get('v');
      if (vid) thumbnail = `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`;
    } else if (site === 'ted') {
      const h1 = document.querySelector('h1');
      if (h1?.textContent?.trim()) title = h1.textContent.trim();
      const ogImg = document.querySelector('meta[property="og:image"]');
      if (ogImg?.content) thumbnail = ogImg.content;
      channel = 'TED';
    } else if (site === 'bilibili') {
      const h1 = document.querySelector('h1.video-title') || document.querySelector('h1');
      if (h1?.textContent?.trim()) title = h1.textContent.trim();
      const up = document.querySelector('.up-name') || document.querySelector('a.username');
      if (up?.textContent?.trim()) channel = up.textContent.trim();
      const ogImg = document.querySelector('meta[property="og:image"]');
      if (ogImg?.content) thumbnail = ogImg.content;
    }

    title = title.replace(/\s*-\s*YouTube\s*$/i, '').replace(/_哔哩哔哩_bilibili\s*$/i, '').trim();
    return {
      site,
      title,
      channel,
      url: location.href,
      thumbnail,
      duration: video && Number.isFinite(video.duration) ? Math.round(video.duration) : 0,
      currentTime: video && Number.isFinite(video.currentTime) ? Number(video.currentTime.toFixed(2)) : 0,
      hasVideo: Boolean(video),
    };
  }

  function parseSimpleTime(str) {
    const clean = String(str || '').trim().replace(',', '.');
    const parts = clean.split(':').map(Number);
    if (parts.some((n) => !Number.isFinite(n))) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0] || 0;
  }

  function scrapeDomTranscriptPanel() {
    const site = detectSite();
    const cues = [];

    if (site === 'youtube') {
      // Classic & 2025/2026 YouTube transcript segment renderers
      const segments = document.querySelectorAll(
        'ytd-transcript-segment-renderer, transcript-segment-view-model'
      );
      for (const seg of segments) {
        const timeEl = seg.querySelector('.segment-timestamp, .ytwTranscriptSegmentViewModelTimestamp');
        const textEl = seg.querySelector('.segment-text, yt-formatted-string.segment-text, .yt-core-attributed-string');
        const text = textEl?.textContent?.replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const start = timeEl ? parseSimpleTime(timeEl.textContent) : 0;
        cues.push({ start, end: start + 3, text });
      }
    } else if (site === 'ted') {
      // TED interactive transcript buttons/lines with timecodes
      const lines = document.querySelectorAll('[data-testid*="transcript"] button, .talk-transcript__para__text span');
      for (const el of lines) {
        const text = el.textContent?.replace(/\s+/g, ' ').trim();
        if (!text || text.length < 2) continue;
        const tAttr = el.getAttribute('data-time') || el.closest('[data-time]')?.getAttribute('data-time');
        const start = tAttr ? Number(tAttr) / (Number(tAttr) > 10000 ? 1000 : 1) : 0;
        cues.push({ start, end: start + 3, text });
      }
    }

    // Refine end times from next cue start
    for (let i = 0; i < cues.length - 1; i++) {
      if (cues[i + 1].start > cues[i].start) {
        cues[i].end = cues[i + 1].start;
      }
    }
    return cues;
  }

  function readCurrentSubtitleOverlay() {
    const site = detectSite();
    if (site === 'youtube') {
      const segs = Array.from(document.querySelectorAll('.ytp-caption-segment'));
      if (segs.length > 0) {
        return segs.map((s) => s.textContent || '').join(' ').replace(/\s+/g, ' ').trim();
      }
    }
    if (site === 'bilibili') {
      const el = document.querySelector('.bpx-player-subtitle-panel-text');
      if (el?.textContent?.trim()) return el.textContent.replace(/\s+/g, ' ').trim();
    }
    // Generic / TED HTML5 video active cue
    const video = getVideoEl();
    if (video?.textTracks) {
      for (const track of video.textTracks) {
        if (track.mode === 'showing' && track.activeCues && track.activeCues.length > 0) {
          const texts = Array.from(track.activeCues)
            .map((c) => c.text || '')
            .join(' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (texts) return texts;
        }
      }
    }
    const fallback = document.querySelector('.vjs-text-track-display, [class*="caption-text"], [class*="subtitle-text"]');
    return fallback?.textContent?.replace(/\s+/g, ' ').trim() || '';
  }

  function getRelativeNow() {
    const video = getVideoEl();
    if (video && Number.isFinite(video.currentTime) && liveStartVideoTime >= 0) {
      const delta = video.currentTime - liveStartVideoTime;
      if (delta >= 0) return Number(delta.toFixed(2));
    }
    return Number(Math.max(0, (Date.now() - liveStartedAtMs) / 1000).toFixed(2));
  }

  function flushCurrentCaption(endRel) {
    if (!lastCaptionSnapshot) return;
    liveCues.push({
      start: activeCaptionStartRel,
      end: Number(Math.max(activeCaptionStartRel + 0.5, endRel).toFixed(2)),
      text: lastCaptionSnapshot,
    });
    lastCaptionSnapshot = '';
  }

  function sampleLiveCaption() {
    if (!liveActive) return;
    const text = readCurrentSubtitleOverlay();
    const nowRel = getRelativeNow();
    if (text === lastCaptionSnapshot) return;
    if (lastCaptionSnapshot) {
      flushCurrentCaption(nowRel);
    }
    if (text) {
      lastCaptionSnapshot = text;
      activeCaptionStartRel = nowRel;
    }
  }

  function startLiveObserver() {
    stopLiveObserver(false);
    const video = getVideoEl();
    liveActive = true;
    liveStartedAtMs = Date.now();
    liveStartVideoTime = video && Number.isFinite(video.currentTime) ? Number(video.currentTime.toFixed(2)) : 0;
    liveCues = [];
    lastCaptionSnapshot = '';
    activeCaptionStartRel = 0;

    sampleLiveCaption();

    observer = new MutationObserver(() => {
      sampleLiveCaption();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    // Polling backup for canvas/shadow-DOM captions or HTML5 TextTrack cuechange
    window.__echonoteLiveTimer = setInterval(sampleLiveCaption, 450);

    return {
      ok: true,
      recordingStartVideoTime: liveStartVideoTime,
      meta: getMetadata(),
    };
  }

  function stopLiveObserver(returnCues = true) {
    if (window.__echonoteLiveTimer) {
      clearInterval(window.__echonoteLiveTimer);
      window.__echonoteLiveTimer = null;
    }
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (liveActive) {
      flushCurrentCaption(getRelativeNow());
    }
    liveActive = false;
    const captured = returnCues ? liveCues.slice() : [];
    const startOffset = liveStartVideoTime;
    return { ok: true, liveCues: captured, recordingStartVideoTime: startOffset };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'CS_GET_PAGE_INFO') {
      sendResponse({
        ok: true,
        meta: getMetadata(),
        domTranscriptCount: scrapeDomTranscriptPanel().length,
        hasLiveOverlayText: Boolean(readCurrentSubtitleOverlay()),
      });
      return false;
    }
    if (msg?.type === 'CS_SCRAPE_DOM_TRANSCRIPT') {
      sendResponse({
        ok: true,
        meta: getMetadata(),
        cues: scrapeDomTranscriptPanel(),
      });
      return false;
    }
    if (msg?.type === 'CS_START_LIVE_CAPTIONS') {
      sendResponse(startLiveObserver());
      return false;
    }
    if (msg?.type === 'CS_STOP_LIVE_CAPTIONS') {
      sendResponse(stopLiveObserver(true));
      return false;
    }
    if (msg?.type === 'CS_GET_LIVE_STATUS') {
      sendResponse({
        ok: true,
        liveActive,
        capturedCount: liveCues.length + (lastCaptionSnapshot ? 1 : 0),
        currentVideoTime: getMetadata().currentTime,
      });
      return false;
    }
    return false;
  });
})();
