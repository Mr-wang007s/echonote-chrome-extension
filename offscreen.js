// Offscreen document: owns MediaStream, AudioContext loopback, MediaRecorder, and direct IndexedDB chunk writes.

import { appendVideoChunk, clearVideoChunks, patchWebmDuration } from './lib/db.js';

let mediaStream = null;
let audioCtx = null;
let audioSource = null;
let mediaRecorder = null;

let activeSession = null;
// activeSession = { lessonId, mimeType, startedAt, pausedAt, accumulatedPausedMs, chunkIndex, totalBytes, chunk0Blob, writeChain, stopPromise, resolveStop, cancelled }

function pickSupportedMime() {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  for (const mime of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

function getElapsedSeconds(session) {
  if (!session) return 0;
  const now = Date.now();
  const pauseExtra = session.pausedAt ? now - session.pausedAt : 0;
  return Math.max(0.1, (now - session.startedAt - session.accumulatedPausedMs - pauseExtra) / 1000);
}

function cleanupMedia() {
  try {
    if (audioSource) {
      audioSource.disconnect();
      audioSource = null;
    }
  } catch { /* ignore */ }
  try {
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
  } catch { /* ignore */ }
  try {
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
    }
  } catch { /* ignore */ }
  mediaRecorder = null;
}

async function handleStart(msg) {
  if (activeSession && mediaRecorder && mediaRecorder.state !== 'inactive') {
    throw new Error('当前已有正在进行的录制任务');
  }

  const { lessonId, streamId, quality = '720p', audioLoopback = true } = msg;
  const is1080 = quality === '1080p';
  const maxWidth = is1080 ? 1920 : 1280;
  const maxHeight = is1080 ? 1080 : 720;
  const videoBitsPerSecond = is1080 ? 3200000 : 1800000;

  await clearVideoChunks(lessonId);

  const constraints = {
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
    },
    video: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
        maxWidth,
        maxHeight,
        maxFrameRate: 30,
      },
    },
  };

  mediaStream = await navigator.mediaDevices.getUserMedia(constraints);

  // CRITICAL: tabCapture mutes tab audio to speakers unless looped back through AudioContext!
  if (audioLoopback && mediaStream.getAudioTracks().length > 0) {
    try {
      audioCtx = new AudioContext();
      if (audioCtx.state === 'suspended') await audioCtx.resume();
      audioSource = audioCtx.createMediaStreamSource(mediaStream);
      audioSource.connect(audioCtx.destination);
    } catch {
      // Non-fatal: recording still succeeds without loopback
    }
  }

  const mimeType = pickSupportedMime();
  const options = mimeType
    ? { mimeType, videoBitsPerSecond, audioBitsPerSecond: 128000 }
    : { videoBitsPerSecond, audioBitsPerSecond: 128000 };

  mediaRecorder = new MediaRecorder(mediaStream, options);

  const session = {
    lessonId,
    mimeType: mediaRecorder.mimeType || mimeType || 'video/webm',
    startedAt: Date.now(),
    pausedAt: null,
    accumulatedPausedMs: 0,
    chunkIndex: 0,
    totalBytes: 0,
    chunk0Blob: null,
    writeChain: Promise.resolve(),
    cancelled: false,
    finalized: false,
  };
  activeSession = session;

  mediaRecorder.ondataavailable = (ev) => {
    if (!ev.data || ev.data.size === 0 || session.cancelled) return;
    const idx = session.chunkIndex++;
    const blob = ev.data;
    session.totalBytes += blob.size;
    if (idx === 0) session.chunk0Blob = blob;

    session.writeChain = session.writeChain
      .then(() => appendVideoChunk(session.lessonId, idx, blob))
      .catch((err) => {
        console.error('Failed to persist video chunk', idx, err);
      });
  };

  mediaRecorder.onstop = async () => {
    if (session.finalized) return;
    session.finalized = true;
    const duration = getElapsedSeconds(session);

    try {
      await session.writeChain;
      if (session.cancelled) {
        await clearVideoChunks(session.lessonId);
        cleanupMedia();
        activeSession = null;
        return;
      }

      // Patch WebM header duration in chunk 0 so <video> shows true length and seeks cleanly!
      if (session.chunk0Blob && String(session.mimeType).includes('webm')) {
        try {
          const patched = await patchWebmDuration(session.chunk0Blob, Math.round(duration * 1000));
          if (patched && patched !== session.chunk0Blob) {
            await appendVideoChunk(session.lessonId, 0, patched);
          }
        } catch {
          // Safe fallback: original chunk 0 remains intact
        }
      }

      const result = {
        lessonId: session.lessonId,
        duration: Number(duration.toFixed(2)),
        size: session.totalBytes,
        chunkCount: session.chunkIndex,
        mimeType: session.mimeType,
      };
      cleanupMedia();
      activeSession = null;

      chrome.runtime.sendMessage({
        type: 'OFFSCREEN_RECORDING_FINISHED',
        ...result,
      }).catch(() => {});
    } catch (err) {
      cleanupMedia();
      activeSession = null;
      chrome.runtime.sendMessage({
        type: 'OFFSCREEN_RECORDING_ERROR',
        lessonId: session.lessonId,
        error: String(err?.message || err),
      }).catch(() => {});
    }
  };

  mediaRecorder.onerror = (ev) => {
    chrome.runtime.sendMessage({
      type: 'OFFSCREEN_RECORDING_ERROR',
      lessonId: session.lessonId,
      error: String(ev?.error?.message || 'MediaRecorder 录制异常'),
    }).catch(() => {});
  };

  // Auto-finalize cleanly if the user closes the recorded tab
  const tracks = mediaStream.getVideoTracks();
  if (tracks[0]) {
    tracks[0].addEventListener('ended', () => {
      if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        try { mediaRecorder.stop(); } catch { /* ignore */ }
      }
    });
  }

  mediaRecorder.start(2000);
  return {
    ok: true,
    lessonId,
    startedAt: session.startedAt,
    mimeType: session.mimeType,
  };
}

function handlePause() {
  if (!activeSession || !mediaRecorder || mediaRecorder.state !== 'recording') {
    return { ok: false, error: '当前未在录制中' };
  }
  mediaRecorder.pause();
  activeSession.pausedAt = Date.now();
  return { ok: true, paused: true, elapsed: getElapsedSeconds(activeSession) };
}

function handleResume() {
  if (!activeSession || !mediaRecorder || mediaRecorder.state !== 'paused') {
    return { ok: false, error: '当前未处于暂停状态' };
  }
  mediaRecorder.resume();
  if (activeSession.pausedAt) {
    activeSession.accumulatedPausedMs += Date.now() - activeSession.pausedAt;
    activeSession.pausedAt = null;
  }
  return { ok: true, paused: false, elapsed: getElapsedSeconds(activeSession) };
}

function handleStop(cancel = false) {
  if (!activeSession || !mediaRecorder) {
    cleanupMedia();
    activeSession = null;
    return { ok: true, alreadyStopped: true };
  }
  if (cancel) activeSession.cancelled = true;
  if (mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
  }
  return { ok: true, stopping: true, elapsed: getElapsedSeconds(activeSession) };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;

  (async () => {
    try {
      if (msg.type === 'OFFSCREEN_START') {
        sendResponse(await handleStart(msg));
      } else if (msg.type === 'OFFSCREEN_PAUSE') {
        sendResponse(handlePause());
      } else if (msg.type === 'OFFSCREEN_RESUME') {
        sendResponse(handleResume());
      } else if (msg.type === 'OFFSCREEN_STOP') {
        sendResponse(handleStop(Boolean(msg.cancel)));
      } else if (msg.type === 'OFFSCREEN_STATUS') {
        sendResponse({
          ok: true,
          recording: Boolean(activeSession),
          paused: Boolean(activeSession?.pausedAt),
          lessonId: activeSession?.lessonId || null,
          elapsed: getElapsedSeconds(activeSession),
          size: activeSession?.totalBytes || 0,
        });
      } else {
        sendResponse({ ok: false, error: `Unknown offscreen message: ${msg.type}` });
      }
    } catch (err) {
      cleanupMedia();
      activeSession = null;
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();

  return true;
});
