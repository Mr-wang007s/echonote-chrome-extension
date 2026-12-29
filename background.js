// Background Service Worker (MV3): orchestrates tab recording, offscreen lifecycle,
// multi-layer caption extraction (YouTube MAIN world timedtext + TED tracks + DOM panel + live CC observer),
// IndexedDB lesson persistence, and launching the split-screen learning studio.

import { saveLesson, clearVideoChunks } from './lib/db.js';
import { getSettings, saveSettings } from './lib/settings.js';
import {
  sanitizeTargetUrl,
  isSpecificNotebookUrl,
  isGeminiGemUrl,
} from './lib/notebook.js';
import {
  parseYouTubeJson3,
  parseVttOrSrt,
  dedupeAndMergeCues,
  shiftCuesForRecording,
  buildUntranslatedParagraphs,
} from './lib/transcript.js';

const SESSION_KEY = 'echonote_active_recording';
const BRIDGE_HANDOFF_KEY = 'echonote_bridge_handoff';
const OFFSCREEN_URL = 'offscreen.html';

let badgeTimer = null;

async function getActiveSession() {
  const store = chrome.storage.session || chrome.storage.local;
  const res = await store.get(SESSION_KEY);
  return res[SESSION_KEY] || null;
}

async function setActiveSession(session) {
  const store = chrome.storage.session || chrome.storage.local;
  if (!session) await store.remove(SESSION_KEY);
  else await store.set({ [SESSION_KEY]: session });
}

function updateBadge(session) {
  if (!session) {
    chrome.action.setBadgeText({ text: '' });
    if (badgeTimer) {
      clearInterval(badgeTimer);
      badgeTimer = null;
    }
    return;
  }
  chrome.action.setBadgeBackgroundColor({ color: session.paused ? '#d97706' : '#dc2626' });
  chrome.action.setBadgeText({ text: session.paused ? 'PAU' : 'REC' });
}

async function ensureOffscreenDocument() {
  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    if (existing.length > 0) return;
  } else if (globalThis.clients) {
    const all = await globalThis.clients.matchAll();
    if (all.some((c) => c.url.includes(OFFSCREEN_URL))) return;
  }

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification: '录制当前标签页视频与音频并在后台回放声音',
  });
}

async function closeOffscreenDocument() {
  try {
    if (chrome.offscreen?.closeDocument) {
      await chrome.offscreen.closeDocument();
    }
  } catch {
    // Ignore if already closed
  }
}

async function ensureContentScript(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'CS_GET_PAGE_INFO' });
    if (res?.ok) return res;
  } catch {
    // Content script might not be loaded yet on an already-open tab
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/caption-capture.js'],
    });
    return await chrome.tabs.sendMessage(tabId, { type: 'CS_GET_PAGE_INFO' });
  } catch {
    return null;
  }
}

/**
 * Layer 1 caption extraction inside the page's MAIN world:
 * reads YouTube captionTracks / TED subtitles / HTML5 <track> elements directly with cookies & origin.
 */
async function extractPageTrackCaptions(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: async () => {
        const host = location.hostname;
        const out = {
          source: 'none',
          format: 'none',
          raw: null,
          trackName: '',
          title: '',
          channel: '',
          thumbnail: '',
          duration: 0,
          currentTime: 0,
        };

        const video = document.querySelector('video');
        if (video) {
          if (Number.isFinite(video.duration)) out.duration = Math.round(video.duration);
          if (Number.isFinite(video.currentTime)) out.currentTime = Number(video.currentTime.toFixed(2));
        }

        // YouTube player response
        if (host.includes('youtube.com')) {
          let pr = null;
          try {
            const player = document.querySelector('#movie_player');
            if (player && typeof player.getPlayerResponse === 'function') {
              pr = player.getPlayerResponse();
            }
          } catch { /* ignore */ }
          if (!pr && window.ytInitialPlayerResponse) pr = window.ytInitialPlayerResponse;

          const details = pr?.videoDetails;
          if (details) {
            out.title = details.title || '';
            out.channel = details.author || '';
            if (details.videoId) out.thumbnail = `https://i.ytimg.com/vi/${details.videoId}/hqdefault.jpg`;
            if (!out.duration && Number(details.lengthSeconds)) out.duration = Number(details.lengthSeconds);
          }

          const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
          if (tracks.length > 0) {
            // Prefer manual English -> en-* -> ASR English -> first available
            const pick =
              tracks.find((t) => t.languageCode === 'en' && t.kind !== 'asr') ||
              tracks.find((t) => /^en(-|$)/i.test(t.languageCode) && t.kind !== 'asr') ||
              tracks.find((t) => t.languageCode === 'en') ||
              tracks.find((t) => /^en/i.test(t.languageCode)) ||
              tracks[0];
            if (pick?.baseUrl) {
              const url = pick.baseUrl.includes('fmt=') ? pick.baseUrl : `${pick.baseUrl}&fmt=json3`;
              try {
                const resp = await fetch(url, { credentials: 'include' });
                if (resp.ok) {
                  const text = await resp.text();
                  if (text.trim().startsWith('{')) {
                    out.source = pick.kind === 'asr' ? 'youtube-asr' : 'youtube-track';
                    out.format = 'json3';
                    out.raw = text;
                    out.trackName = pick.name?.simpleText || pick.languageCode || 'en';
                    return out;
                  }
                  if (text.includes('<text') || text.includes('-->')) {
                    out.source = 'youtube-xml-or-vtt';
                    out.format = 'vtt';
                    out.raw = text;
                    out.trackName = pick.name?.simpleText || pick.languageCode || 'en';
                    return out;
                  }
                }
              } catch { /* fallback to next layers */ }
            }
          }
        }

        // TED.com / generic HTML5 <track> subtitles
        const trackEls = Array.from(document.querySelectorAll('video track[src]'));
        const preferredTrack =
          trackEls.find((t) => /^en/i.test(t.srclang || '') && /subtitles|captions/i.test(t.kind || '')) ||
          trackEls.find((t) => /subtitles|captions/i.test(t.kind || '')) ||
          trackEls[0];

        if (preferredTrack?.src) {
          try {
            const resp = await fetch(preferredTrack.src);
            if (resp.ok) {
              out.source = 'html5-track';
              out.format = 'vtt';
              out.raw = await resp.text();
              out.trackName = preferredTrack.label || preferredTrack.srclang || 'en';
              return out;
            }
          } catch { /* ignore */ }
        }

        // TED __NEXT_DATA__ transcript extraction (if present)
        if (host.includes('ted.com')) {
          try {
            const nd = document.querySelector('#__NEXT_DATA__');
            if (nd?.textContent) {
              const data = JSON.parse(nd.textContent);
              const talk = data?.props?.pageProps?.videoData;
              if (talk?.title) out.title = talk.title;
              if (talk?.presenterDisplayName) out.channel = `TED · ${talk.presenterDisplayName}`;
              if (talk?.primaryImageSet?.[0]?.url) out.thumbnail = talk.primaryImageSet[0].url;
              const vttUrl = talk?.playerData
                ? JSON.parse(talk.playerData)?.resources?.hls?.metadata
                : '';
              if (vttUrl) {
                const resp = await fetch(vttUrl);
                if (resp.ok) {
                  out.source = 'ted-track';
                  out.format = 'vtt';
                  out.raw = await resp.text();
                  out.trackName = 'TED English';
                  return out;
                }
              }
            }
          } catch { /* ignore */ }
        }

        return out;
      },
    });

    const data = results?.[0]?.result;
    if (!data) return { cues: [], source: 'none', meta: {} };

    let cues = [];
    if (data.raw && data.format === 'json3') {
      try {
        cues = parseYouTubeJson3(JSON.parse(data.raw));
      } catch {
        cues = [];
      }
    } else if (data.raw && data.format === 'vtt') {
      cues = parseVttOrSrt(data.raw);
    }

    return {
      cues,
      source: data.source,
      trackName: data.trackName,
      meta: {
        title: data.title,
        channel: data.channel,
        thumbnail: data.thumbnail,
        duration: data.duration,
        currentTime: data.currentTime,
      },
    };
  } catch {
    return { cues: [], source: 'none', meta: {} };
  }
}

async function fetchBestCaptions(tabId) {
  // 1) Page MAIN-world timedtext / track
  const trackRes = await extractPageTrackCaptions(tabId);
  if (trackRes.cues.length > 0) {
    return trackRes;
  }
  // 2) Content script DOM transcript panel scraper
  await ensureContentScript(tabId);
  try {
    const domRes = await chrome.tabs.sendMessage(tabId, { type: 'CS_SCRAPE_DOM_TRANSCRIPT' });
    if (domRes?.cues?.length > 0) {
      return {
        cues: dedupeAndMergeCues(domRes.cues),
        source: 'dom-transcript',
        trackName: 'DOM Transcript',
        meta: { ...trackRes.meta, ...(domRes.meta || {}) },
      };
    }
    return {
      cues: [],
      source: 'none',
      trackName: '',
      meta: { ...trackRes.meta, ...(domRes?.meta || {}) },
    };
  } catch {
    return trackRes;
  }
}

async function openViewerTab(lessonId, autoOrganize = false) {
  const params = new URLSearchParams();
  if (lessonId) params.set('lesson', lessonId);
  if (autoOrganize) params.set('autoOrganize', '1');
  const query = params.toString();
  const url = chrome.runtime.getURL(`viewer/viewer.html${query ? `?${query}` : ''}`);
  await chrome.tabs.create({ url });
}

async function activateBridgeOnTab(tabId, handoff) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, {
      type: 'ECHONOTE_BRIDGE_SHOW',
      handoff,
    });
    if (res?.ok) return true;
  } catch {
    // Content script not injected yet on a pre-existing tab
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/notebook-bridge.js'],
    });
    await chrome.tabs.sendMessage(tabId, {
      type: 'ECHONOTE_BRIDGE_SHOW',
      handoff,
    });
    return true;
  } catch {
    return false;
  }
}

async function handleSendToBridge(msg) {
  const target = msg.target === 'gemini' ? 'gemini' : 'notebook';
  const settings = await getSettings();
  const rawTargetUrl = msg.targetUrl || (target === 'gemini' ? settings.geminiUrl : settings.notebookUrl);
  const targetUrl = sanitizeTargetUrl(rawTargetUrl, target);

  const handoff = {
    id: `handoff_${Date.now()}`,
    target,
    createdAt: Date.now(),
    targetUrl,
    defaultSavedUrl: target === 'gemini' ? settings.geminiUrl : settings.notebookUrl,
    sourceTitle: String(msg.sourceTitle || 'EchoNote 英语精读').slice(0, 180),
    modeLabel: String(msg.modeLabel || ''),
    statsText: String(msg.statsText || ''),
    content: String(msg.content || ''),
    audioPrompt: String(msg.audioPrompt || ''),
    quizPrompt: String(msg.quizPrompt || ''),
    autoFill: msg.autoFill !== undefined ? Boolean(msg.autoFill) : settings.notebookAutoFill !== false,
  };

  if (!handoff.content.trim()) {
    return { ok: false, error: '没有可发送的内容' };
  }

  await chrome.storage.local.set({ [BRIDGE_HANDOFF_KEY]: handoff });

  // Try to reuse an already-open tab smartly
  let matchedTab = null;
  try {
    const queryPatterns = target === 'gemini'
      ? ['https://gemini.google.com/*']
      : ['https://notebooklm.google.com/*', 'https://notebook.google/*'];
    const tabs = await chrome.tabs.query({ url: queryPatterns });

    const norm = (u) => String(u || '').split('#')[0].replace(/\/+$/, '');
    const desiredNorm = norm(targetUrl);

    if (target === 'notebook') {
      if (isSpecificNotebookUrl(targetUrl)) {
        matchedTab = tabs.find((t) => norm(t.url).startsWith(desiredNorm));
      } else {
        // Prefer an already-open specific notebook tab, else any NotebookLM tab
        matchedTab = tabs.find((t) => isSpecificNotebookUrl(t.url)) || tabs[0] || null;
      }
    } else {
      if (isGeminiGemUrl(targetUrl)) {
        matchedTab = tabs.find((t) => norm(t.url).startsWith(desiredNorm));
      } else {
        matchedTab = tabs.find((t) => !isGeminiGemUrl(t.url)) || tabs[0] || null;
      }
    }
  } catch {
    matchedTab = null;
  }

  if (matchedTab?.id) {
    await chrome.tabs.update(matchedTab.id, { active: true });
    if (matchedTab.windowId) {
      await chrome.windows.update(matchedTab.windowId, { focused: true }).catch(() => {});
    }
    await activateBridgeOnTab(matchedTab.id, handoff);
    return { ok: true, reusedTab: true, tabId: matchedTab.id, url: matchedTab.url || targetUrl };
  }

  const created = await chrome.tabs.create({ url: targetUrl, active: true });
  return { ok: true, reusedTab: false, tabId: created?.id || null, url: targetUrl };
}

async function handleStartRecording(msg) {
  const existing = await getActiveSession();
  if (existing) {
    return { ok: false, error: '当前已有录制任务在进行中，请先停止' };
  }

  const settings = await getSettings();
  const { tabId, streamId } = msg;
  const lessonId = `lesson_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  // Grab page metadata + pre-captured full caption track + start live CC observer
  const pageInfo = await ensureContentScript(tabId);
  const trackInfo = await fetchBestCaptions(tabId);

  let startVideoTime = trackInfo.meta?.currentTime || pageInfo?.meta?.currentTime || 0;
  try {
    const liveStart = await chrome.tabs.sendMessage(tabId, { type: 'CS_START_LIVE_CAPTIONS' });
    if (liveStart?.ok && Number.isFinite(liveStart.recordingStartVideoTime)) {
      startVideoTime = liveStart.recordingStartVideoTime;
    }
  } catch {
    // Non-fatal: e.g. recording a non-YouTube tab
  }

  await ensureOffscreenDocument();
  const offRes = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'OFFSCREEN_START',
    lessonId,
    streamId,
    quality: msg.quality || settings.recordingQuality,
    audioLoopback: msg.audioLoopback ?? settings.audioLoopback,
  });

  if (!offRes?.ok) {
    await closeOffscreenDocument();
    return { ok: false, error: offRes?.error || '无法启动标签页录屏' };
  }

  const session = {
    lessonId,
    tabId,
    startedAt: offRes.startedAt || Date.now(),
    paused: false,
    recordingStartVideoTime: startVideoTime,
    title: msg.title || trackInfo.meta?.title || pageInfo?.meta?.title || '英语演讲录制',
    channel: trackInfo.meta?.channel || pageInfo?.meta?.channel || '',
    sourceUrl: msg.url || pageInfo?.meta?.url || '',
    thumbnail: trackInfo.meta?.thumbnail || pageInfo?.meta?.thumbnail || '',
    captionSource: trackInfo.source || 'none',
    preCapturedCues: trackInfo.cues || [],
    mimeType: offRes.mimeType || 'video/webm',
    autoOpenViewer: settings.autoOpenViewer,
    autoOrganizeAfterStop: settings.autoOrganizeAfterStop,
  };

  await setActiveSession(session);
  updateBadge(session);

  return {
    ok: true,
    lessonId,
    startedAt: session.startedAt,
    preCapturedCount: session.preCapturedCues.length,
    captionSource: session.captionSource,
  };
}

async function handleStopRecording(cancel = false) {
  const session = await getActiveSession();
  if (!session) {
    await closeOffscreenDocument();
    updateBadge(null);
    return { ok: true, alreadyStopped: true };
  }

  // Stop live caption observer and collect observed lines
  let liveCues = [];
  try {
    const stopCs = await chrome.tabs.sendMessage(session.tabId, { type: 'CS_STOP_LIVE_CAPTIONS' });
    if (Array.isArray(stopCs?.liveCues)) liveCues = stopCs.liveCues;
  } catch {
    // Tab might have closed or navigated away
  }

  await setActiveSession({
    ...session,
    liveCues,
    stopping: true,
    cancelled: cancel,
  });

  await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'OFFSCREEN_STOP',
    cancel,
  }).catch(() => {});

  if (cancel) {
    await clearVideoChunks(session.lessonId);
    await setActiveSession(null);
    updateBadge(null);
    setTimeout(closeOffscreenDocument, 400);
  }

  return { ok: true, stopping: true };
}

async function finalizeFinishedRecording(msg) {
  const session = await getActiveSession();
  const lessonId = msg.lessonId || session?.lessonId;
  if (!lessonId) {
    await closeOffscreenDocument();
    updateBadge(null);
    return;
  }

  const duration = Number(msg.duration) || 0;
  const startOffset = Number(session?.recordingStartVideoTime) || 0;

  let finalCues = [];
  let captionSource = session?.captionSource || 'none';

  // Prefer full-track / DOM transcript shifted to recording start; fall back to live observed CC lines!
  if (Array.isArray(session?.preCapturedCues) && session.preCapturedCues.length > 0) {
    finalCues = shiftCuesForRecording(session.preCapturedCues, startOffset, duration);
  }
  if (finalCues.length === 0 && Array.isArray(session?.liveCues) && session.liveCues.length > 0) {
    finalCues = dedupeAndMergeCues(session.liveCues);
    captionSource = 'live-dom-observer';
  }
  // If user stopped after opening the transcript panel mid-recording, try one final scrape
  if (finalCues.length === 0 && session?.tabId) {
    try {
      const retry = await fetchBestCaptions(session.tabId);
      if (retry.cues.length > 0) {
        finalCues = shiftCuesForRecording(retry.cues, startOffset, duration);
        captionSource = retry.source;
      }
    } catch { /* ignore */ }
  }

  const lesson = {
    id: lessonId,
    title: session?.title || '英语演讲录制',
    channel: session?.channel || '',
    sourceUrl: session?.sourceUrl || '',
    thumbnail: session?.thumbnail || '',
    duration,
    hasVideo: true,
    videoMime: msg.mimeType || 'video/webm',
    videoSize: msg.size || 0,
    chunkCount: msg.chunkCount || 0,
    startOffset,
    status: 'raw',
    captionSource,
    rawCues: finalCues,
    paragraphs: buildUntranslatedParagraphs(finalCues, 5),
    masteredIds: [],
  };

  await saveLesson(lesson);
  await setActiveSession(null);
  updateBadge(null);
  await closeOffscreenDocument();

  const shouldOpen = session?.autoOpenViewer !== false;
  if (shouldOpen) {
    const autoOrg = Boolean(session?.autoOrganizeAfterStop && finalCues.length > 0);
    await openViewerTab(lessonId, autoOrg);
  }
}

async function handleGrabTranscriptOnly(msg) {
  const { tabId } = msg;
  const pageInfo = await ensureContentScript(tabId);
  const trackInfo = await fetchBestCaptions(tabId);
  const cues = dedupeAndMergeCues(trackInfo.cues || []);
  const lessonId = `lesson_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  const lesson = {
    id: lessonId,
    title: msg.title || trackInfo.meta?.title || pageInfo?.meta?.title || '导入的英语演讲文稿',
    channel: trackInfo.meta?.channel || pageInfo?.meta?.channel || '',
    sourceUrl: msg.url || pageInfo?.meta?.url || '',
    thumbnail: trackInfo.meta?.thumbnail || pageInfo?.meta?.thumbnail || '',
    duration: trackInfo.meta?.duration || pageInfo?.meta?.duration || (cues.length ? cues[cues.length - 1].end : 0),
    hasVideo: false,
    videoMime: '',
    videoSize: 0,
    status: 'raw',
    captionSource: trackInfo.source || 'none',
    rawCues: cues,
    paragraphs: buildUntranslatedParagraphs(cues, 5),
    masteredIds: [],
  };

  await saveLesson(lesson);
  await openViewerTab(lessonId, false);
  return { ok: true, lessonId, count: cues.length, source: trackInfo.source };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Ignore messages routed strictly to offscreen
  if (msg?.target === 'offscreen') return false;

  (async () => {
    try {
      if (msg?.type === 'GET_RECORDING_STATE') {
        const session = await getActiveSession();
        let liveStatus = null;
        if (session) {
          liveStatus = await chrome.runtime
            .sendMessage({ target: 'offscreen', type: 'OFFSCREEN_STATUS' })
            .catch(() => null);
        }
        sendResponse({ ok: true, session, liveStatus });
        return;
      }
      if (msg?.type === 'INSPECT_TAB_CAPTIONS') {
        const pageInfo = await ensureContentScript(msg.tabId);
        const trackRes = await fetchBestCaptions(msg.tabId);
        sendResponse({
          ok: true,
          meta: { ...(pageInfo?.meta || {}), ...(trackRes.meta || {}) },
          cueCount: trackRes.cues.length,
          source: trackRes.source,
          trackName: trackRes.trackName || '',
          hasLiveOverlayText: Boolean(pageInfo?.hasLiveOverlayText),
        });
        return;
      }
      if (msg?.type === 'START_RECORDING') {
        sendResponse(await handleStartRecording(msg));
        return;
      }
      if (msg?.type === 'PAUSE_RECORDING') {
        const session = await getActiveSession();
        if (!session) return sendResponse({ ok: false, error: '当前没有录制任务' });
        const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_PAUSE' });
        if (r?.ok) {
          const next = { ...session, paused: true };
          await setActiveSession(next);
          updateBadge(next);
        }
        sendResponse(r);
        return;
      }
      if (msg?.type === 'RESUME_RECORDING') {
        const session = await getActiveSession();
        if (!session) return sendResponse({ ok: false, error: '当前没有录制任务' });
        const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_RESUME' });
        if (r?.ok) {
          const next = { ...session, paused: false };
          await setActiveSession(next);
          updateBadge(next);
        }
        sendResponse(r);
        return;
      }
      if (msg?.type === 'STOP_RECORDING') {
        sendResponse(await handleStopRecording(Boolean(msg.cancel)));
        return;
      }
      if (msg?.type === 'OFFSCREEN_RECORDING_FINISHED') {
        await finalizeFinishedRecording(msg);
        sendResponse({ ok: true });
        return;
      }
      if (msg?.type === 'OFFSCREEN_RECORDING_ERROR') {
        const session = await getActiveSession();
        await setActiveSession(null);
        updateBadge(null);
        await closeOffscreenDocument();
        if (session?.lessonId) await clearVideoChunks(session.lessonId);
        console.error('Offscreen recorder error:', msg.error);
        sendResponse({ ok: true });
        return;
      }
      if (msg?.type === 'GRAB_TRANSCRIPT_ONLY') {
        sendResponse(await handleGrabTranscriptOnly(msg));
        return;
      }
      if (msg?.type === 'OPEN_VIEWER') {
        await openViewerTab(msg.lessonId || '', false);
        sendResponse({ ok: true });
        return;
      }
      if (msg?.type === 'SEND_TO_BRIDGE') {
        sendResponse(await handleSendToBridge(msg));
        return;
      }
      if (msg?.type === 'SAVE_BRIDGE_TARGET') {
        const patch = msg.target === 'gemini'
          ? { geminiUrl: sanitizeTargetUrl(msg.url, 'gemini') }
          : { notebookUrl: sanitizeTargetUrl(msg.url, 'notebook') };
        const nextSettings = await saveSettings(patch);
        sendResponse({ ok: true, settings: nextSettings });
        return;
      }
      if (msg?.type === 'CLEAR_BRIDGE_HANDOFF') {
        await chrome.storage.local.remove(BRIDGE_HANDOFF_KEY);
        sendResponse({ ok: true });
        return;
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();

  return true;
});
