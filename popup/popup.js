import { getSettings, saveSettings } from '../lib/settings.js';
import { formatTime } from '../lib/transcript.js';

const $ = (id) => document.getElementById(id);

let currentTab = null;
let selectedQuality = '720p';
let pollTimer = null;

function showError(msg) {
  const el = $('bannerError');
  el.textContent = msg;
  el.classList.remove('hidden');
  $('bannerInfo').classList.add('hidden');
}

function showInfo(msg) {
  const el = $('bannerInfo');
  el.textContent = msg;
  el.classList.remove('hidden');
  $('bannerError').classList.add('hidden');
}

function clearBanners() {
  $('bannerError').classList.add('hidden');
  $('bannerInfo').classList.add('hidden');
}

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return '';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function siteLabel(url = '') {
  if (url.includes('youtube.com')) return 'YouTube';
  if (url.includes('ted.com')) return 'TED';
  if (url.includes('bilibili.com')) return 'Bilibili';
  if (/^chrome(-extension)?:/.test(url)) return '系统页';
  return '网页';
}

function isRestrictedUrl(url = '') {
  return /^(chrome|edge|about|chrome-extension|devtools):/i.test(url) ||
    url.includes('chromewebstore.google.com') ||
    url.includes('chrome.google.com/webstore');
}

async function refreshApiStatus() {
  const settings = await getSettings();
  const pill = $('btnApiStatus');
  const txt = $('apiStatusText');
  if (settings.apiKey) {
    pill.classList.add('ok');
    txt.textContent = 'DeepSeek 已配置';
  } else {
    pill.classList.remove('ok');
    txt.textContent = '设置 API Key';
  }
  selectedQuality = settings.recordingQuality || '720p';
  $('chkAudioLoop').checked = settings.audioLoopback !== false;
  $('chkAutoOrganize').checked = Boolean(settings.autoOrganizeAfterStop);
  document.querySelectorAll('.seg[data-quality]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.quality === selectedQuality);
  });
}

async function inspectCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  if (!tab) {
    $('pageTitle').textContent = '未找到当前标签页';
    $('btnStartRec').disabled = true;
    $('btnGrabOnly').disabled = true;
    return;
  }

  $('siteBadge').textContent = siteLabel(tab.url || '');
  $('pageTitle').textContent = (tab.title || tab.url || '').replace(/\s*-\s*YouTube\s*$/i, '');

  if (isRestrictedUrl(tab.url || '')) {
    $('captionBadge').className = 'cap-badge warn';
    $('captionBadge').textContent = '不支持录制系统页';
    $('btnStartRec').disabled = true;
    $('btnGrabOnly').disabled = true;
    $('liveTip').textContent = '请先打开 YouTube / TED 视频页';
    return;
  }

  $('btnStartRec').disabled = false;
  $('btnGrabOnly').disabled = false;
  $('captionBadge').className = 'cap-badge pending';
  $('captionBadge').textContent = '检测字幕中…';

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'INSPECT_TAB_CAPTIONS',
      tabId: tab.id,
    });
    if (res?.ok) {
      if (res.meta?.title) $('pageTitle').textContent = res.meta.title;
      if (res.cueCount > 0) {
        $('captionBadge').className = 'cap-badge ok';
        $('captionBadge').textContent = `已检测到 ${res.cueCount} 条字幕`;
        $('liveTip').textContent = res.source === 'youtube-asr' ? '自动字幕' : res.trackName || '完整时间轴';
      } else {
        $('captionBadge').className = 'cap-badge warn';
        $('captionBadge').textContent = '未抓到完整字幕';
        $('liveTip').textContent = res.hasLiveOverlayText
          ? '已看到画面字幕，录屏时将实时抓取'
          : '建议开启 CC 或录后粘贴文稿';
      }
    }
  } catch {
    $('captionBadge').className = 'cap-badge warn';
    $('captionBadge').textContent = '需刷新页面重试';
  }
}

function renderRecordingView(session, liveStatus) {
  $('idleView').classList.add('hidden');
  $('recView').classList.remove('hidden');

  const paused = Boolean(liveStatus?.paused ?? session?.paused);
  const elapsed = liveStatus?.elapsed ?? ((Date.now() - (session?.startedAt || Date.now())) / 1000);
  $('recTimer').textContent = formatTime(elapsed);
  $('recTitle').textContent = session?.title || '正在录制演讲…';
  $('recSize').textContent = formatBytes(liveStatus?.size || 0);
  $('recStateLabel').textContent = paused ? '录制已暂停' : '正在录制标签页';
  $('recPulse').classList.toggle('paused', paused);
  $('btnPauseRec').textContent = paused ? '继续录制' : '暂停录制';
}

function renderIdleView() {
  $('idleView').classList.remove('hidden');
  $('recView').classList.add('hidden');
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function syncRecordingState() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_RECORDING_STATE' });
    if (res?.ok && res.session) {
      renderRecordingView(res.session, res.liveStatus);
      if (!pollTimer) {
        pollTimer = setInterval(syncRecordingState, 500);
      }
      return true;
    }
  } catch { /* ignore */ }
  renderIdleView();
  return false;
}

// Event bindings
document.querySelectorAll('.seg[data-quality]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    selectedQuality = btn.dataset.quality;
    document.querySelectorAll('.seg[data-quality]').forEach((b) =>
      b.classList.toggle('active', b === btn)
    );
    await saveSettings({ recordingQuality: selectedQuality });
  });
});

$('chkAudioLoop').addEventListener('change', async (e) => {
  await saveSettings({ audioLoopback: e.target.checked });
});

$('chkAutoOrganize').addEventListener('change', async (e) => {
  const checked = e.target.checked;
  const settings = await getSettings();
  if (checked && !settings.apiKey) {
    showInfo('尚未配置 DeepSeek API Key，请点右上角「设置 API Key」填写后再启用自动整理。');
    e.target.checked = false;
    return;
  }
  await saveSettings({ autoOrganizeAfterStop: checked });
});

$('btnRefreshCap').addEventListener('click', () => {
  clearBanners();
  inspectCurrentTab();
});

$('btnApiStatus').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('viewer/viewer.html?openSettings=1') });
});

$('btnOpenViewer').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OPEN_VIEWER' });
});

$('btnGrabOnly').addEventListener('click', async () => {
  clearBanners();
  if (!currentTab) return;
  $('btnGrabOnly').disabled = true;
  $('btnGrabOnly').textContent = '抓取中…';
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'GRAB_TRANSCRIPT_ONLY',
      tabId: currentTab.id,
      title: $('pageTitle').textContent,
      url: currentTab.url,
    });
    if (!res?.ok) showError(res?.error || '抓取字幕失败');
    else window.close();
  } catch (err) {
    showError(String(err?.message || err));
  } finally {
    $('btnGrabOnly').disabled = false;
    $('btnGrabOnly').textContent = '仅抓文稿';
  }
});

$('btnStartRec').addEventListener('click', async () => {
  clearBanners();
  if (!currentTab) return;
  if (isRestrictedUrl(currentTab.url || '')) {
    showError('Chrome 系统页面不支持录屏，请先切到 YouTube / TED 视频页');
    return;
  }

  const btn = $('btnStartRec');
  btn.disabled = true;
  btn.querySelector('span:last-child').textContent = '正在启动录屏…';

  try {
    // Obtain tabCapture streamId inside popup user-gesture context (MV3 best practice)
    const streamId = await new Promise((resolve, reject) => {
      chrome.tabCapture.getMediaStreamId({ targetTabId: currentTab.id }, (id) => {
        if (chrome.runtime.lastError || !id) {
          reject(new Error(chrome.runtime.lastError?.message || '无法获取标签页录制授权'));
        } else {
          resolve(id);
        }
      });
    });

    const res = await chrome.runtime.sendMessage({
      type: 'START_RECORDING',
      tabId: currentTab.id,
      streamId,
      title: $('pageTitle').textContent,
      url: currentTab.url,
      quality: selectedQuality,
      audioLoopback: $('chkAudioLoop').checked,
    });

    if (!res?.ok) {
      showError(res?.error || '启动录屏失败');
      return;
    }

    await syncRecordingState();
    showInfo(
      res.preCapturedCount > 0
        ? `录屏已开始，已同步预抓取 ${res.preCapturedCount} 条字幕。`
        : '录屏已开始！请保持 CC 字幕开启以便实时抓取。'
    );
  } catch (err) {
    showError(String(err?.message || err));
  } finally {
    btn.disabled = false;
    btn.querySelector('span:last-child').textContent = '开始录屏 + 抓取字幕';
  }
});

$('btnPauseRec').addEventListener('click', async () => {
  clearBanners();
  const isPaused = $('btnPauseRec').textContent.includes('继续');
  const res = await chrome.runtime.sendMessage({
    type: isPaused ? 'RESUME_RECORDING' : 'PAUSE_RECORDING',
  });
  if (!res?.ok) showError(res?.error || '操作失败');
  await syncRecordingState();
});

$('btnStopRec').addEventListener('click', async () => {
  clearBanners();
  $('btnStopRec').disabled = true;
  $('btnStopRec').querySelector('span:last-child').textContent = '正在保存视频…';
  try {
    await chrome.runtime.sendMessage({ type: 'STOP_RECORDING', cancel: false });
    showInfo('正在保存并打开双栏学习台…');
    setTimeout(() => window.close(), 700);
  } catch (err) {
    showError(String(err?.message || err));
    $('btnStopRec').disabled = false;
    $('btnStopRec').querySelector('span:last-child').textContent = '停止并打开学习台';
  }
});

$('btnCancelRec').addEventListener('click', async () => {
  if (!confirm('确定要取消当前录制并丢弃已录视频吗？')) return;
  await chrome.runtime.sendMessage({ type: 'STOP_RECORDING', cancel: true });
  await syncRecordingState();
  inspectCurrentTab();
});

// Init
(async () => {
  await refreshApiStatus();
  const isRecording = await syncRecordingState();
  if (!isRecording) await inspectCurrentTab();
})();
