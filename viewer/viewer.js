import {
  saveLesson,
  getLesson,
  listLessons,
  deleteLesson,
  storeVideoBlob,
  getVideoBlob,
} from '../lib/db.js';
import { getSettings, saveSettings, AI_PROVIDER_PRESETS } from '../lib/settings.js';
import {
  DEFAULT_NOTEBOOK_URL,
  DEFAULT_GEMINI_URL,
  sanitizeTargetUrl,
  getLessonStudyStats,
  buildNotebookSourceMarkdown,
  buildMultiLessonNotebookPack,
  buildNotebookAudioPrompt,
  buildNotebookQuizPrompt,
  buildNotebookRetellPrompt,
  buildGeminiCoachPrompt,
  buildGeminiGemInstruction,
} from '../lib/notebook.js';
import {
  formatTime,
  parseAnyTranscript,
  buildUntranslatedParagraphs,
  tokenizeHighlightedSegments,
  sanitizeFilename,
  exportMarkdown,
  exportSrt,
  exportAnkiTsv,
  exportStandaloneHtml,
} from '../lib/transcript.js';
import {
  testDeepSeekConnection,
  organizeTranscriptWithDeepSeek,
  lookupWordWithDeepSeek,
} from '../lib/deepseek.js';
import { createSampleLesson, SAMPLE_LESSON_ID } from '../lib/sample-lesson.js';

const $ = (id) => document.getElementById(id);

const SUB_MODES = [
  { id: 'bilingual', label: '双语字幕' },
  { id: 'en', label: '仅英文字幕' },
  { id: 'zh', label: '仅中文字幕' },
  { id: 'off', label: '隐藏字幕' },
];

const state = {
  settings: null,
  lessons: [],
  currentLesson: null,
  videoObjectUrl: null,
  hasRealVideo: false,
  // Virtual clock (drives timeline cleanly even when no video is attached)
  virtualTime: 0,
  virtualPlaying: false,
  virtualLastTick: 0,
  playbackRate: 1,
  // Recitation & sync state
  subModeIdx: 0,
  reciteMode: 'bilingual', // bilingual | hide-zh | hide-en | cloze
  loopSentence: false,
  autoPause: false,
  autoScroll: true,
  showVocabCol: true,
  scriptScale: 1,
  abStart: null,
  abEnd: null,
  activeSentId: null,
  lastSentencePausedId: null,
  // Organize abort controller
  organizeAbort: null,
  // Selection state for add-vocab
  pendingSelection: null,
  // Notebook & Gemini Hub state
  notebookMode: 'full',
  geminiCoachMode: 'sentences',
  selectedMultiLessonIds: new Set(),
  rafId: null,
  toastTimer: null,
};

// -------------------- Utilities --------------------

function showToast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function copyTextToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

function formatShortDateTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function getAllSentences(lesson = state.currentLesson) {
  const list = [];
  for (const p of lesson?.paragraphs || []) {
    for (const s of p.sentences || []) {
      list.push({ ...s, paragraphId: p.id });
    }
  }
  return list;
}

function getEffectiveDuration() {
  const v = $('videoPlayer');
  if (state.hasRealVideo && Number.isFinite(v.duration) && v.duration > 0) {
    return v.duration;
  }
  if (state.currentLesson?.duration > 0) return state.currentLesson.duration;
  const sents = getAllSentences();
  return sents.length ? sents[sents.length - 1].end : 60;
}

function getCurrentTime() {
  if (state.hasRealVideo) return $('videoPlayer').currentTime || 0;
  return state.virtualTime || 0;
}

function isPlaying() {
  if (state.hasRealVideo) return !$('videoPlayer').paused && !$('videoPlayer').ended;
  return state.virtualPlaying;
}

function seekTo(sec, autoPlay = false) {
  const dur = getEffectiveDuration();
  const clamped = Math.max(0, Math.min(dur > 0 ? dur : Infinity, Number(sec) || 0));
  state.lastSentencePausedId = null;

  if (state.hasRealVideo) {
    const v = $('videoPlayer');
    v.currentTime = clamped;
    if (autoPlay && v.paused) v.play().catch(() => {});
  } else {
    state.virtualTime = clamped;
    state.virtualLastTick = performance.now();
    if (autoPlay) setVirtualPlaying(true);
  }
  syncUiToTime(clamped, true);
}

function setVirtualPlaying(play) {
  state.virtualPlaying = Boolean(play);
  state.virtualLastTick = performance.now();
  updatePlayButtonUi();
}

function togglePlay() {
  if (state.hasRealVideo) {
    const v = $('videoPlayer');
    if (v.paused || v.ended) {
      if (v.ended) v.currentTime = 0;
      v.play().catch(() => showToast('请先点击视频区域授权播放'));
    } else {
      v.pause();
    }
  } else {
    if (!state.virtualPlaying && state.virtualTime >= getEffectiveDuration() - 0.1) {
      state.virtualTime = 0;
    }
    setVirtualPlaying(!state.virtualPlaying);
  }
  updatePlayButtonUi();
}

function updatePlayButtonUi() {
  const playing = isPlaying();
  $('btnPlayPause').textContent = playing ? '⏸' : '▶';
  $('btnPlaceholderPlay').textContent = playing ? '暂停时间轴试练' : '开始时间轴试练';
}

// -------------------- Lesson Loading & Persistence --------------------

async function ensureInitialLessons() {
  let all = await listLessons();
  if (all.length === 0) {
    const sample = createSampleLesson();
    await saveLesson(sample);
    all = [sample];
  }
  state.lessons = all;
  $('libraryCount').textContent = String(all.length);
  return all;
}

async function loadLessonById(id) {
  const lesson = await getLesson(id) || state.lessons[0];
  if (!lesson) return;

  // Stop previous playback cleanly
  setVirtualPlaying(false);
  const video = $('videoPlayer');
  video.pause();
  if (state.videoObjectUrl) {
    URL.revokeObjectURL(state.videoObjectUrl);
    state.videoObjectUrl = null;
  }

  state.currentLesson = lesson;
  // Auto-upgrade legacy fixed-count raw paragraphs (status==='raw') to clean sentence-aware paragraphs
  if (
    lesson.status === 'raw' &&
    Array.isArray(lesson.rawCues) &&
    lesson.rawCues.length > 0 &&
    !(lesson.paragraphs || []).some((p) => Boolean(p.zh) || (p.vocab && p.vocab.length > 0))
  ) {
    const upgraded = buildUntranslatedParagraphs(lesson.rawCues);
    if (upgraded.length > 0) {
      const oldJson = JSON.stringify((lesson.paragraphs || []).map((p) => p.en));
      const newJson = JSON.stringify(upgraded.map((p) => p.en));
      if (oldJson !== newJson) {
        lesson.paragraphs = upgraded;
        lesson.masteredIds = [];
        await saveLesson(lesson);
      }
    }
  }
  state.virtualTime = 0;
  state.abStart = null;
  state.abEnd = null;
  state.activeSentId = null;
  state.lastSentencePausedId = null;
  state.hasRealVideo = false;

  $('lessonTitleInput').value = lesson.title || '';
  $('printTitle').textContent = lesson.title || '';
  $('printMeta').textContent = [
    lesson.channel,
    lesson.duration ? `时长 ${formatTime(lesson.duration)}` : '',
    lesson.sourceUrl,
  ].filter(Boolean).join(' · ');

  if (lesson.sourceUrl) {
    $('sourceLink').href = lesson.sourceUrl;
    $('sourceLink').classList.remove('hidden');
  } else {
    $('sourceLink').classList.add('hidden');
  }

  // Try to assemble video blob from IndexedDB
  if (lesson.hasVideo) {
    try {
      const blob = await getVideoBlob(lesson.id, lesson.videoMime || 'video/webm');
      if (blob && blob.size > 0) {
        state.videoObjectUrl = URL.createObjectURL(blob);
        video.src = state.videoObjectUrl;
        video.playbackRate = state.playbackRate;
        video.classList.remove('hidden');
        $('stagePlaceholder').classList.add('hidden');
        state.hasRealVideo = true;
      }
    } catch (err) {
      console.error('Failed to load video blob', err);
    }
  }

  if (!state.hasRealVideo) {
    video.removeAttribute('src');
    video.load();
    video.classList.add('hidden');
    $('stagePlaceholder').classList.remove('hidden');
    $('stageBadge').textContent = lesson.isSample ? 'EchoNote Chrome 插件 · 排版示例' : '仅文稿 · 可用插件录屏采集视频';
    $('stageTitle').textContent = lesson.title || '英语演讲精读';
  }

  renderScript();
  renderScrubberTicks();
  updateMasteryUi();
  updateNoticeBar();
  updateAbUi();
  updatePlayButtonUi();
  syncUiToTime(0, true);
}

async function persistCurrentLesson() {
  if (!state.currentLesson) return;
  const saved = await saveLesson(state.currentLesson);
  state.currentLesson = saved;
  state.lessons = await listLessons();
  $('libraryCount').textContent = String(state.lessons.length);
}

// -------------------- Script & Vocabulary Rendering (XSS-Safe DOM) --------------------

function updateMasteryUi() {
  const paras = state.currentLesson?.paragraphs || [];
  const mastered = new Set(state.currentLesson?.masteredIds || []);
  const done = paras.filter((p) => mastered.has(p.id)).length;
  $('masteryBadge').textContent = `已背 ${done}/${paras.length}`;

  const wordCount = paras.reduce((n, p) => n + (p.vocab || []).filter((v) => v.kind !== 'phrase').length, 0);
  const phraseCount = paras.reduce((n, p) => n + (p.vocab || []).filter((v) => v.kind === 'phrase').length, 0);
  const pill = $('vocabSummaryPill');
  if (wordCount + phraseCount > 0) {
    pill.textContent = `词 ${wordCount} · 短语 ${phraseCount}`;
    pill.classList.remove('hidden');
  } else {
    pill.classList.add('hidden');
  }

  const hasZh = paras.some((p) => Boolean(p.zh));
  const baseUrl = String(state.settings?.baseUrl || '').toLowerCase();
  const providerName = baseUrl.includes('googleapis.com')
    ? 'Gemini API'
    : baseUrl.includes('deepseek.com') || !baseUrl
      ? 'DeepSeek'
      : 'AI';
  $('btnOrganizeText').textContent = hasZh && !state.currentLesson?.isSample ? '重新整理' : `${providerName} 整理`;
}

async function updateNoticeBar() {
  const lesson = state.currentLesson;
  const bar = $('scriptNotice');
  if (!lesson) {
    bar.classList.add('hidden');
    return;
  }
  const hasCues = (lesson.rawCues || []).length > 0;
  const hasTranslated = (lesson.paragraphs || []).some((p) => Boolean(p.zh));
  const settings = state.settings || await getSettings();
  const hasKey = Boolean(settings?.apiKey);

  bar.textContent = '';
  if (lesson.isSample) {
    const span = document.createElement('span');
    span.textContent = '这是排版预览示例。安装 Chrome 插件后，在 YouTube / TED 点右上角 EchoNote 录屏即可把真实演讲视频和字幕导入这里。';
    bar.appendChild(span);
    bar.classList.remove('hidden');
    return;
  }
  if (!hasCues && (lesson.paragraphs || []).length === 0) {
    const span = document.createElement('span');
    span.textContent = '未检测到字幕文稿。请点击右上角「导入」粘贴 SRT / VTT 或英文演讲稿，再点击「DeepSeek 整理」。';
    bar.appendChild(span);
    bar.classList.remove('hidden');
    return;
  }
  if (!hasTranslated && hasCues) {
    const steps = document.createElement('div');
    steps.className = 'notice-steps';
    const line1 = document.createElement('div');
    const strong1 = document.createElement('strong');
    strong1.textContent = `① 已按完整句子整理 ${lesson.paragraphs.length} 段英文（${lesson.rawCues.length} 条字幕时间轴）✓`;
    line1.appendChild(strong1);
    const line2 = document.createElement('div');
    line2.textContent = hasKey
      ? '② 尚未生成中文翻译、音标与绿色/蓝色词表 — 点击右侧按钮一键生成。'
      : '② 尚未配置 DeepSeek API Key，暂无法自动生成中文翻译、音标与重点词表。';
    steps.append(line1, line2);

    const actions = document.createElement('div');
    actions.className = 'notice-actions';
    if (!hasKey) {
      const cfgBtn = document.createElement('button');
      cfgBtn.className = 'notice-btn';
      cfgBtn.textContent = '填写 API Key 并生成';
      cfgBtn.addEventListener('click', openSettingsModal);
      actions.appendChild(cfgBtn);
    } else {
      const runBtn = document.createElement('button');
      runBtn.className = 'notice-btn';
      runBtn.textContent = '✦ 立即 DeepSeek 整理';
      runBtn.addEventListener('click', runDeepSeekOrganize);
      actions.appendChild(runBtn);
    }
    bar.append(steps, actions);
    bar.classList.remove('hidden');
    return;
  }
  bar.classList.add('hidden');
}

function renderHighlightedNodes(container, text, vocabList) {
  const segs = tokenizeHighlightedSegments(text, vocabList);
  for (const seg of segs) {
    if (!seg.vocab) {
      container.appendChild(document.createTextNode(seg.text));
      continue;
    }
    const mark = document.createElement('mark');
    mark.className = seg.vocab.kind === 'phrase' ? 'hl-phrase' : 'hl-word';
    mark.dataset.term = seg.vocab.term.toLowerCase();
    mark.textContent = seg.text;
    mark.title = `${seg.vocab.term} ${seg.vocab.phonetic || ''} ${seg.vocab.meaning || ''}`.trim();
    mark.addEventListener('click', (e) => {
      if (state.reciteMode === 'cloze' && !mark.classList.contains('revealed')) {
        e.stopPropagation();
        mark.classList.add('revealed');
        return;
      }
      // Highlight matching glossary card
      highlightVocabCard(seg.vocab.term.toLowerCase());
    });
    container.appendChild(mark);
  }
}

function highlightVocabCard(termLower) {
  document.querySelectorAll('.vocab-card.active').forEach((el) => el.classList.remove('active'));
  const card = document.querySelector(`.vocab-card[data-term="${CSS.escape(termLower)}"]`);
  if (card) {
    card.classList.add('active');
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    setTimeout(() => card.classList.remove('active'), 1600);
  }
}

function renderScript() {
  const container = $('paragraphsContainer');
  container.textContent = '';
  const paras = state.currentLesson?.paragraphs || [];
  const mastered = new Set(state.currentLesson?.masteredIds || []);

  if (paras.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const h3 = document.createElement('h3');
    h3.textContent = '暂无文稿内容';
    const p = document.createElement('p');
    p.textContent = '点击右上角「导入」粘贴演讲英文字幕或文本，或回到 YouTube / TED 开启 CC 字幕后点击插件录屏。';
    empty.append(h3, p);
    container.appendChild(empty);
    return;
  }

  paras.forEach((para, pIdx) => {
    const row = document.createElement('section');
    row.className = `para-row${mastered.has(para.id) ? ' mastered' : ''}`;
    row.dataset.paraId = para.id;

    // Main column
    const main = document.createElement('div');
    main.className = 'para-main';

    const meta = document.createElement('div');
    meta.className = 'para-meta';

    const tsBtn = document.createElement('button');
    tsBtn.className = 'para-ts';
    tsBtn.textContent = `§${pIdx + 1} · ${formatTime(para.start)} – ${formatTime(para.end)}`;
    tsBtn.title = '跳转到本段开头';
    tsBtn.addEventListener('click', () => seekTo(para.start, true));

    const masterBtn = document.createElement('button');
    masterBtn.className = `master-btn${mastered.has(para.id) ? ' checked' : ''}`;
    masterBtn.textContent = mastered.has(para.id) ? '✓ 已背熟' : '标为已背熟';
    masterBtn.addEventListener('click', async () => {
      const set = new Set(state.currentLesson.masteredIds || []);
      if (set.has(para.id)) set.delete(para.id);
      else set.add(para.id);
      state.currentLesson.masteredIds = Array.from(set);
      row.classList.toggle('mastered', set.has(para.id));
      masterBtn.classList.toggle('checked', set.has(para.id));
      masterBtn.textContent = set.has(para.id) ? '✓ 已背熟' : '标为已背熟';
      updateMasteryUi();
      await persistCurrentLesson();
    });

    meta.append(tsBtn, masterBtn);
    main.appendChild(meta);

    // English sentences
    const enP = document.createElement('p');
    enP.className = 'para-en';
    const sents = Array.isArray(para.sentences) && para.sentences.length > 0
      ? para.sentences
      : [{ id: `${para.id}_s0`, en: para.en, zh: para.zh, start: para.start, end: para.end }];

    sents.forEach((sent, sIdx) => {
      const span = document.createElement('span');
      span.className = 'sent';
      span.dataset.sentId = sent.id;
      span.dataset.paraId = para.id;
      span.title = `${formatTime(sent.start)} · 点击跳转并播放`;
      renderHighlightedNodes(span, sent.en || '', para.vocab || []);
      span.addEventListener('click', (e) => {
        // Don't hijack drag text selection
        const sel = window.getSelection();
        if (sel && String(sel).trim().length > 0) return;

        if (state.reciteMode === 'hide-en' && !span.classList.contains('revealed')) {
          span.classList.add('revealed');
          return;
        }
        if (e.target.tagName === 'MARK' && state.reciteMode === 'cloze') return;
        seekTo(sent.start, true);
      });
      enP.appendChild(span);
      if (sIdx < sents.length - 1) enP.appendChild(document.createTextNode(' '));
    });
    main.appendChild(enP);

    // Chinese translation paragraph
    const zhP = document.createElement('p');
    if (para.zh) {
      zhP.className = 'para-zh';
      zhP.textContent = para.zh;
      zhP.title = '在「遮盖中文」模式下点击显示/隐藏译文';
      zhP.addEventListener('click', () => {
        if (state.reciteMode === 'hide-zh') zhP.classList.toggle('revealed');
      });
    } else {
      zhP.className = 'para-zh-missing';
      zhP.textContent = '（尚未生成中文翻译，点击右上角「DeepSeek 整理」自动补全）';
    }
    main.appendChild(zhP);

    // Right margin glossary column
    const vocabCol = document.createElement('aside');
    vocabCol.className = 'para-vocab';

    const vocabList = para.vocab || [];
    if (vocabList.length === 0) {
      const hint = document.createElement('div');
      hint.className = 'vocab-empty';
      hint.textContent = '划选左侧英文可添加词卡';
      vocabCol.appendChild(hint);
    } else {
      vocabList.forEach((v, vIdx) => {
        const card = document.createElement('div');
        card.className = 'vocab-card';
        card.dataset.term = v.term.toLowerCase();

        const head = document.createElement('div');
        head.className = 'vocab-head';
        const badge = document.createElement('span');
        badge.className = `vocab-badge ${v.kind === 'phrase' ? 'phrase' : 'word'}`;
        badge.textContent = v.term;

        const delBtn = document.createElement('button');
        delBtn.className = 'vocab-del';
        delBtn.textContent = '×';
        delBtn.title = '从本段词表移除';
        delBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          para.vocab.splice(vIdx, 1);
          await persistCurrentLesson();
          renderScript();
          syncUiToTime(getCurrentTime(), false);
        });
        head.append(badge, delBtn);
        card.appendChild(head);

        if (v.phonetic) {
          const ipa = document.createElement('div');
          ipa.className = 'vocab-ipa';
          ipa.textContent = v.phonetic;
          card.appendChild(ipa);
        }

        const mean = document.createElement('div');
        mean.className = 'vocab-mean';
        if (v.pos) {
          const em = document.createElement('em');
          em.textContent = v.pos;
          mean.appendChild(em);
        }
        mean.appendChild(document.createTextNode(v.meaning || ''));
        card.appendChild(mean);

        card.addEventListener('click', () => {
          // Reveal & pulse mark in paragraph, then jump video to containing sentence
          const marks = row.querySelectorAll(`mark[data-term="${CSS.escape(v.term.toLowerCase())}"]`);
          marks.forEach((m) => {
            m.classList.add('revealed', 'pulse');
            setTimeout(() => m.classList.remove('pulse'), 1400);
          });
          const hitSent = sents.find((s) =>
            (s.en || '').toLowerCase().includes(v.term.toLowerCase())
          );
          seekTo(hitSent ? hitSent.start : para.start, false);
        });

        vocabCol.appendChild(card);
      });
    }

    row.append(main, vocabCol);
    container.appendChild(row);
  });
}

// -------------------- Video Sync & Scrubber --------------------

function renderScrubberTicks() {
  const wrap = $('scrubberTicks');
  wrap.textContent = '';
  const dur = getEffectiveDuration();
  if (!dur || dur <= 0) return;
  const sents = getAllSentences();
  for (const s of sents) {
    if (s.start <= 0.1 || s.start >= dur) continue;
    const tick = document.createElement('span');
    tick.className = 'scrubber-tick';
    tick.style.left = `${(s.start / dur) * 100}%`;
    wrap.appendChild(tick);
  }
}

function updateAbUi() {
  const range = $('abRange');
  const btn = $('btnABLoop');
  const dur = getEffectiveDuration();
  if (state.abStart !== null && state.abEnd !== null && dur > 0) {
    btn.classList.add('active');
    btn.textContent = `A-B (${formatTime(state.abStart)}–${formatTime(state.abEnd)})`;
    range.classList.remove('hidden');
    range.style.left = `${(state.abStart / dur) * 100}%`;
    range.style.width = `${Math.max(1, ((state.abEnd - state.abStart) / dur) * 100)}%`;
  } else if (state.abStart !== null) {
    btn.classList.add('active');
    btn.textContent = `已设 A (${formatTime(state.abStart)})`;
    range.classList.add('hidden');
  } else {
    btn.classList.remove('active');
    btn.textContent = 'A-B';
    range.classList.add('hidden');
  }
}

function findSentenceAtTime(t) {
  const sents = getAllSentences();
  if (sents.length === 0) return null;
  for (const s of sents) {
    if (t >= s.start - 0.05 && t < s.end) return s;
  }
  if (t >= sents[sents.length - 1].end) return sents[sents.length - 1];
  return sents[0];
}

function syncUiToTime(t, forceScroll = false) {
  const dur = getEffectiveDuration();
  const pct = dur > 0 ? Math.max(0, Math.min(100, (t / dur) * 100)) : 0;
  $('scrubberFill').style.width = `${pct}%`;
  $('scrubberThumb').style.left = `${pct}%`;
  $('timeCurrent').textContent = formatTime(t);
  $('timeTotal').textContent = formatTime(dur);

  const sent = findSentenceAtTime(t);
  const subMode = SUB_MODES[state.subModeIdx].id;
  const overlay = $('subtitleOverlay');
  if (!sent || subMode === 'off') {
    overlay.classList.add('empty');
    $('subEn').textContent = '';
    $('subZh').textContent = '';
  } else {
    overlay.classList.remove('empty');
    $('subEn').textContent = subMode === 'bilingual' || subMode === 'en' ? sent.en || '' : '';
    $('subZh').textContent = subMode === 'bilingual' || subMode === 'zh' ? sent.zh || '' : '';
  }

  if (sent && (sent.id !== state.activeSentId || forceScroll)) {
    const prev = document.querySelector('.sent.active');
    if (prev) prev.classList.remove('active');
    const nextEl = document.querySelector(`.sent[data-sent-id="${CSS.escape(sent.id)}"]`);
    if (nextEl) {
      nextEl.classList.add('active');
      if (state.autoScroll && (isPlaying() || forceScroll)) {
        nextEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
    state.activeSentId = sent.id;
  }
}

function animationTick() {
  if (!state.hasRealVideo && state.virtualPlaying) {
    const now = performance.now();
    const dt = (now - state.virtualLastTick) / 1000;
    state.virtualLastTick = now;
    state.virtualTime += dt * state.playbackRate;
    const dur = getEffectiveDuration();
    if (state.virtualTime >= dur) {
      state.virtualTime = dur;
      setVirtualPlaying(false);
    }
  }

  if (isPlaying()) {
    const t = getCurrentTime();
    // A-B Repeat enforcement
    if (state.abStart !== null && state.abEnd !== null && t >= state.abEnd - 0.05) {
      seekTo(state.abStart, true);
    } else if (state.loopSentence && state.activeSentId) {
      const sents = getAllSentences();
      const cur = sents.find((s) => s.id === state.activeSentId);
      if (cur && t >= cur.end - 0.06) {
        seekTo(cur.start, true);
      }
    } else if (state.autoPause && state.activeSentId && state.lastSentencePausedId !== state.activeSentId) {
      const sents = getAllSentences();
      const cur = sents.find((s) => s.id === state.activeSentId);
      if (cur && t >= cur.end - 0.07) {
        state.lastSentencePausedId = cur.id;
        if (state.hasRealVideo) $('videoPlayer').pause();
        else setVirtualPlaying(false);
        updatePlayButtonUi();
      }
    }
    syncUiToTime(t, false);
  }

  state.rafId = requestAnimationFrame(animationTick);
}

function stepSentence(delta) {
  const sents = getAllSentences();
  if (sents.length === 0) return;
  const idx = sents.findIndex((s) => s.id === state.activeSentId);
  const nextIdx = Math.max(0, Math.min(sents.length - 1, (idx === -1 ? 0 : idx) + delta));
  seekTo(sents[nextIdx].start, true);
}

// -------------------- DeepSeek Organize --------------------

async function runDeepSeekOrganize() {
  if (!state.currentLesson) return;
  const settings = await getSettings();
  state.settings = settings;
  if (!settings.apiKey) {
    openSettingsModal();
    showToast('请先填写 DeepSeek API Key 后再整理文稿');
    return;
  }

  const lesson = state.currentLesson;
  let cues = lesson.rawCues || [];
  if (cues.length === 0 && (lesson.paragraphs || []).length > 0) {
    cues = lesson.paragraphs.flatMap((p) =>
      (p.sentences || [{ start: p.start, end: p.end, en: p.en }]).map((s) => ({
        start: s.start,
        end: s.end,
        text: s.en,
      }))
    );
  }
  if (cues.length === 0) {
    openImportModal('transcript');
    showToast('当前课程没有英文字幕，请先导入或粘贴文稿');
    return;
  }

  if (state.organizeAbort) state.organizeAbort.abort();
  state.organizeAbort = new AbortController();

  $('btnOrganize').disabled = true;
  $('btnOrganizeText').textContent = '整理中…';
  $('progressBarWrap').classList.remove('hidden');
  $('progressFill').style.width = '5%';
  $('progressText').textContent = '正在准备调用 DeepSeek…';

  try {
    const paragraphs = await organizeTranscriptWithDeepSeek({
      rawCues: cues,
      title: lesson.title,
      settings,
      signal: state.organizeAbort.signal,
      onProgress: async ({ current, total, message, paragraphsSoFar }) => {
        $('progressText').textContent = message;
        $('progressFill').style.width = `${Math.round((current / Math.max(1, total)) * 100)}%`;
        if (paragraphsSoFar && paragraphsSoFar.length > 0) {
          lesson.paragraphs = paragraphsSoFar;
          lesson.status = 'partial';
          await persistCurrentLesson();
          renderScript();
        }
      },
    });

    lesson.paragraphs = paragraphs;
    lesson.status = 'organized';
    lesson.isSample = false;
    await persistCurrentLesson();
    renderScript();
    renderScrubberTicks();
    updateMasteryUi();
    updateNoticeBar();
    syncUiToTime(getCurrentTime(), false);
    showToast(`整理完成！共生成 ${paragraphs.length} 段双语文稿与重点词表`);
  } catch (err) {
    if (err?.name === 'AbortError') {
      showToast('已取消 DeepSeek 整理');
    } else {
      showToast(`整理失败：${err?.message || err}`, 4500);
    }
  } finally {
    state.organizeAbort = null;
    $('btnOrganize').disabled = false;
    updateMasteryUi();
    setTimeout(() => $('progressBarWrap').classList.add('hidden'), 600);
  }
}

// -------------------- Selection -> Add Vocab --------------------

function hideSelectionPopover() {
  $('selectionPopover').classList.add('hidden');
}

function handleScriptSelection() {
  const sel = window.getSelection();
  const text = String(sel || '').trim().replace(/\s+/g, ' ');
  if (!text || text.length > 60 || !/[A-Za-z]/.test(text)) {
    hideSelectionPopover();
    return;
  }
  const anchorEl = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
  const sentEl = anchorEl?.closest?.('.sent');
  if (!sentEl) {
    hideSelectionPopover();
    return;
  }
  const paraId = sentEl.dataset.paraId;
  const rect = sel.getRangeAt(0).getBoundingClientRect();
  state.pendingSelection = {
    term: text.replace(/^[^A-Za-z]+|[^A-Za-z']+$/g, ''),
    paraId,
    contextSentence: sentEl.textContent || '',
  };
  if (!state.pendingSelection.term) {
    hideSelectionPopover();
    return;
  }
  const pop = $('selectionPopover');
  pop.style.left = `${Math.max(12, Math.min(window.innerWidth - 260, rect.left + rect.width / 2 - 110))}px`;
  pop.style.top = `${Math.max(54, rect.top - 42)}px`;
  pop.classList.remove('hidden');
}

async function addVocabToParagraph(paraId, entry) {
  const para = (state.currentLesson?.paragraphs || []).find((p) => p.id === paraId);
  if (!para) return;
  para.vocab = Array.isArray(para.vocab) ? para.vocab : [];
  const exists = para.vocab.findIndex((v) => v.term.toLowerCase() === entry.term.toLowerCase());
  if (exists >= 0) para.vocab[exists] = entry;
  else para.vocab.push(entry);
  await persistCurrentLesson();
  renderScript();
  syncUiToTime(getCurrentTime(), false);
  showToast(`已将「${entry.term}」加入本段词表`);
}

// -------------------- Library, Settings, Import, Export --------------------

async function openLibraryModal() {
  state.lessons = await listLessons();
  $('libraryCount').textContent = String(state.lessons.length);
  renderLibraryList('');
  $('libraryModal').classList.remove('hidden');
}

function renderLibraryList(query = '') {
  const list = $('libraryList');
  list.textContent = '';
  const q = query.trim().toLowerCase();
  const filtered = state.lessons.filter(
    (l) => !q || (l.title || '').toLowerCase().includes(q) || (l.channel || '').toLowerCase().includes(q)
  );

  if (filtered.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted-note';
    empty.textContent = '没有找到匹配的课程';
    list.appendChild(empty);
    return;
  }

  for (const item of filtered) {
    const card = document.createElement('div');
    card.className = `lib-item${item.id === state.currentLesson?.id ? ' active' : ''}`;

    const main = document.createElement('div');
    main.className = 'lib-main';
    const title = document.createElement('div');
    title.className = 'lib-title';
    title.textContent = item.title || '未命名演讲';

    const meta = document.createElement('div');
    meta.className = 'lib-meta';

    if (item.hasVideo) {
      const tag = document.createElement('span');
      tag.className = 'lib-tag vid';
      tag.textContent = '含视频';
      meta.appendChild(tag);
    }
    if (item.notebookSyncedAt) {
      const tag = document.createElement('span');
      tag.className = 'lib-tag nb';
      tag.textContent = '已入 Notebook';
      meta.appendChild(tag);
    }
    if (item.status === 'organized') {
      const tag = document.createElement('span');
      tag.className = 'lib-tag ok';
      tag.textContent = '已整理双语';
      meta.appendChild(tag);
    } else if (item.isSample) {
      const tag = document.createElement('span');
      tag.className = 'lib-tag ok';
      tag.textContent = '示例';
      meta.appendChild(tag);
    } else {
      const tag = document.createElement('span');
      tag.className = 'lib-tag';
      tag.textContent = '待整理';
      meta.appendChild(tag);
    }

    const extra = document.createElement('span');
    const vocabCount = (item.paragraphs || []).reduce((n, p) => n + (p.vocab?.length || 0), 0);
    const done = (item.masteredIds || []).length;
    const total = (item.paragraphs || []).length;
    extra.textContent = `${item.duration ? `${formatTime(item.duration)} · ` : ''}${total} 段 · ${vocabCount} 词 · 已背 ${done}/${total}`;
    meta.appendChild(extra);

    main.append(title, meta);

    const delBtn = document.createElement('button');
    delBtn.className = 'lib-del';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(`确定删除课程「${item.title}」及其视频吗？`)) return;
      await deleteLesson(item.id);
      await ensureInitialLessons();
      if (state.currentLesson?.id === item.id) {
        await loadLessonById(state.lessons[0].id);
      }
      renderLibraryList($('librarySearch').value);
    });

    card.append(main, delBtn);
    card.addEventListener('click', async () => {
      await loadLessonById(item.id);
      $('libraryModal').classList.add('hidden');
    });
    list.appendChild(card);
  }
}

async function openSettingsModal() {
  const s = await getSettings();
  state.settings = s;
  $('setApiKey').value = s.apiKey || '';
  $('setBaseUrl').value = s.baseUrl || 'https://api.deepseek.com';
  $('setModel').value = s.model || 'deepseek-chat';
  $('setTargetLevel').value = s.targetLevel || '六级 / 雅思核心 (CET-6 / IELTS)';
  $('setMaxVocab').value = s.maxVocabPerParagraph || 5;
  $('setNotebookUrl').value = s.notebookUrl && s.notebookUrl !== DEFAULT_NOTEBOOK_URL ? s.notebookUrl : '';
  $('setGeminiUrl').value = s.geminiUrl && s.geminiUrl !== DEFAULT_GEMINI_URL ? s.geminiUrl : '';
  $('setAutoOpen').checked = s.autoOpenViewer !== false;
  $('setAutoOrganize').checked = Boolean(s.autoOrganizeAfterStop);
  $('setNotebookAutoFill').checked = s.notebookAutoFill !== false;
  $('testApiResult').classList.add('hidden');
  $('settingsModal').classList.remove('hidden');
}

// -------------------- Notebook & Gemini Pro Integration Hub --------------------

function switchNotebookTab(tabName) {
  document.querySelectorAll('.nb-tab').forEach((b) =>
    b.classList.toggle('active', b.dataset.nbtab === tabName)
  );
  document.querySelectorAll('.nbtab-pane').forEach((p) =>
    p.classList.toggle('hidden', p.id !== `nbtab-${tabName}`)
  );
}

function getSelectedLessonsForNotebook() {
  const current = state.currentLesson;
  if (!current) return [];
  if (!$('nbIncludeMulti').checked) return [current];
  const extras = state.lessons.filter(
    (l) => l.id !== current.id && state.selectedMultiLessonIds.has(l.id)
  );
  return [current, ...extras];
}

function renderMultiLessonSelector() {
  const wrap = $('nbMultiListWrap');
  wrap.textContent = '';
  const others = state.lessons.filter((l) => l.id !== state.currentLesson?.id);
  if (others.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'nb-multi-meta';
    empty.textContent = '学习库中暂无其他课程可合并。';
    wrap.appendChild(empty);
    return;
  }

  for (const item of others) {
    const label = document.createElement('label');
    label.className = 'nb-multi-item';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.selectedMultiLessonIds.has(item.id);
    cb.addEventListener('change', () => {
      if (cb.checked) state.selectedMultiLessonIds.add(item.id);
      else state.selectedMultiLessonIds.delete(item.id);
      refreshNotebookPreview();
    });

    const title = document.createElement('span');
    title.className = 'nb-multi-title';
    title.textContent = item.title || '未命名演讲';

    const st = getLessonStudyStats(item);
    const meta = document.createElement('span');
    meta.className = 'nb-multi-meta';
    meta.textContent = `${st.vocabCount} 词${item.notebookSyncedAt ? ' · 已同步' : ''}`;

    label.append(cb, title, meta);
    wrap.appendChild(label);
  }
}

function refreshNotebookSyncBadge() {
  const pill = $('nbSyncBadge');
  const ts = state.currentLesson?.notebookSyncedAt;
  if (ts) {
    pill.textContent = `已同步 · ${formatShortDateTime(ts)}`;
    pill.classList.add('synced');
  } else {
    pill.textContent = '尚未同步';
    pill.classList.remove('synced');
  }
}

function refreshNotebookPreview() {
  const lessons = getSelectedLessonsForNotebook();
  if (lessons.length === 0) {
    $('nbPreviewText').value = '';
    $('nbPreviewMeta').textContent = '';
    return;
  }
  const md = lessons.length > 1
    ? buildMultiLessonNotebookPack(lessons, { mode: state.notebookMode })
    : buildNotebookSourceMarkdown(lessons[0], { mode: state.notebookMode });

  $('nbPreviewText').value = md;
  const totalVocab = lessons.reduce((sum, l) => sum + getLessonStudyStats(l).vocabCount, 0);
  const totalUnmastered = lessons.reduce((sum, l) => sum + getLessonStudyStats(l).unmasteredCount, 0);
  $('nbPreviewMeta').textContent = `共 ${lessons.length} 篇 · 待攻克 ${totalUnmastered} 段 · ${totalVocab} 词 · ${md.length.toLocaleString()} 字`;
}

function refreshGeminiPromptPreview() {
  if (!state.currentLesson) return;
  const targetLevel = state.settings?.targetLevel || '六级 / 雅思核心 (CET-6 / IELTS)';
  $('nbGeminiPromptText').value = buildGeminiCoachPrompt(state.currentLesson, {
    mode: state.geminiCoachMode,
    targetLevel,
  });
}

async function openNotebookModal(defaultTab = 'notebook') {
  if (!state.currentLesson) return;
  const s = await getSettings();
  state.settings = s;
  state.lessons = await listLessons();
  state.notebookMode = s.notebookDefaultMode || 'full';

  $('nbTargetUrl').value = s.notebookUrl && s.notebookUrl !== DEFAULT_NOTEBOOK_URL ? s.notebookUrl : '';
  $('nbGeminiUrl').value = s.geminiUrl && s.geminiUrl !== DEFAULT_GEMINI_URL ? s.geminiUrl : '';
  $('nbAutoFill').checked = s.notebookAutoFill !== false;
  $('nbIncludeMulti').checked = false;
  $('nbMultiListWrap').classList.add('hidden');
  state.selectedMultiLessonIds.clear();

  document.querySelectorAll('.nb-mode-card').forEach((btn) =>
    btn.classList.toggle('active', btn.dataset.nbmode === state.notebookMode)
  );
  document.querySelectorAll('.nb-coach-tab').forEach((btn) =>
    btn.classList.toggle('active', btn.dataset.coach === state.geminiCoachMode)
  );

  renderMultiLessonSelector();
  refreshNotebookSyncBadge();
  refreshNotebookPreview();
  refreshGeminiPromptPreview();
  $('nbGemInstructionText').value = buildGeminiGemInstruction(s.targetLevel);

  switchNotebookTab(defaultTab);
  $('notebookModal').classList.remove('hidden');
}

async function sendToBridgeOrFallback(payload, fallbackUrl) {
  if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'SEND_TO_BRIDGE',
        ...payload,
      });
      if (res?.ok) return res;
    } catch {
      // Fallback below
    }
  }
  window.open(fallbackUrl, '_blank', 'noopener,noreferrer');
  return { ok: true, fallback: true };
}

async function handleSendToNotebook() {
  const lessons = getSelectedLessonsForNotebook();
  const content = $('nbPreviewText').value.trim();
  if (!content) return showToast('精读内容为空，请先导入或整理文稿');

  const targetUrl = sanitizeTargetUrl($('nbTargetUrl').value, 'notebook');
  const autoFill = $('nbAutoFill').checked;
  state.settings = await saveSettings({
    notebookUrl: targetUrl,
    notebookDefaultMode: state.notebookMode,
    notebookAutoFill: autoFill,
  });

  await copyTextToClipboard(content);

  const now = Date.now();
  for (const l of lessons) {
    l.notebookSyncedAt = now;
    await saveLesson(l);
  }
  if (state.currentLesson) state.currentLesson.notebookSyncedAt = now;
  state.lessons = await listLessons();
  refreshNotebookSyncBadge();

  const sourceTitle = lessons.length > 1
    ? `EchoNote 合集（${lessons.length} 篇）· ${lessons[0].title || '英语演讲'}`
    : (lessons[0]?.title || 'EchoNote 英语演讲精读');

  const modeLabels = {
    full: '完整双语精读源',
    'weak-spots': '薄弱项强化包',
    'vocab-only': '词汇短语精华卡',
  };

  await sendToBridgeOrFallback(
    {
      target: 'notebook',
      targetUrl,
      sourceTitle,
      modeLabel: modeLabels[state.notebookMode] || '',
      statsText: $('nbPreviewMeta').textContent || '',
      content,
      audioPrompt: buildNotebookAudioPrompt(lessons[0], { language: 'en-focus' }),
      quizPrompt: buildNotebookQuizPrompt(lessons[0]),
      autoFill,
    },
    targetUrl
  );

  $('notebookModal').classList.add('hidden');
  showToast('已打开 Notebook 并触发自动填入（正文已同步复制备用）', 3400);
}

async function handleSendToGemini() {
  const prompt = $('nbGeminiPromptText').value.trim();
  if (!prompt) return showToast('陪练指令为空');

  const targetUrl = sanitizeTargetUrl($('nbGeminiUrl').value, 'gemini');
  state.settings = await saveSettings({ geminiUrl: targetUrl });
  await copyTextToClipboard(prompt);

  const coachLabels = {
    sentences: '造句与写作精批',
    retell: '演讲复述私教',
    debate: '口语对话与辩论',
  };

  await sendToBridgeOrFallback(
    {
      target: 'gemini',
      targetUrl,
      sourceTitle: state.currentLesson?.title || 'EchoNote 英语演讲陪练',
      modeLabel: coachLabels[state.geminiCoachMode] || 'Gemini Pro 陪练',
      statsText: `模式：${coachLabels[state.geminiCoachMode] || '陪练'} · 建议发送前点「+」挂载 Notebook`,
      content: prompt,
      autoFill: state.settings.notebookAutoFill !== false,
    },
    targetUrl
  );

  $('notebookModal').classList.add('hidden');
  showToast('已打开 Gemini Pro 并准备填入陪练指令（已复制备用）', 3400);
}

function openImportModal(tab = 'transcript') {
  document.querySelectorAll('.modal-tab').forEach((b) => b.classList.toggle('active', b.dataset.itab === tab));
  document.querySelectorAll('.itab-pane').forEach((p) => p.classList.toggle('hidden', p.id !== `itab-${tab}`));
  $('videoImportStatus').textContent = '';
  $('importModal').classList.remove('hidden');
}

async function attachLocalVideo(file) {
  if (!file || !state.currentLesson) return;
  $('videoImportStatus').textContent = `正在保存视频「${file.name}」到本地浏览器存储…`;
  try {
    const info = await storeVideoBlob(state.currentLesson.id, file);
    state.currentLesson.hasVideo = true;
    state.currentLesson.videoMime = info.mimeType;
    state.currentLesson.videoSize = info.size;
    state.currentLesson.chunkCount = info.chunkCount;
    state.currentLesson.isSample = false;
    await persistCurrentLesson();
    await loadLessonById(state.currentLesson.id);
    $('importModal').classList.add('hidden');
    showToast(`视频已绑定（${(file.size / 1024 / 1024).toFixed(1)} MB）`);
  } catch (err) {
    $('videoImportStatus').textContent = `保存失败：${err?.message || err}`;
  }
}

async function handleExport(kind) {
  $('exportDropdown').classList.add('hidden');
  const lesson = state.currentLesson;
  if (!lesson) return;

  if (kind === 'notebook-hub') {
    await openNotebookModal('notebook');
    return;
  }

  // Helpful guard when user exports study sheet before running DeepSeek translation/vocab
  const hasZh = (lesson.paragraphs || []).some((p) => Boolean(p.zh));
  const hasCues = (lesson.rawCues || []).length > 0;
  if (['print', 'html', 'md', 'anki', 'srt', 'notebook-md'].includes(kind) && !hasZh && hasCues && !lesson.isSample) {
    const goOrganize = confirm(
      '当前精读稿尚未生成中文翻译与重点词表（导出后右侧词表和中文译文将为空）。\n\n点「确定」先用 AI 整理双语与词表；点「取消」仅导出英文版。'
    );
    if (goOrganize) {
      runDeepSeekOrganize();
      return;
    }
  }

  const base = sanitizeFilename(lesson.title || 'EchoNote');

  if (kind === 'notebook-md') {
    const md = buildNotebookSourceMarkdown(lesson, { mode: 'full' });
    downloadBlob(new Blob([md], { type: 'text/markdown;charset=utf-8' }), `${base}_Notebook精读包.md`);
    showToast('已导出 Notebook 精读包 (.md)，可直接拖入 NotebookLM');
    return;
  }

  if (kind === 'print') {
    window.print();
    return;
  }
  if (kind === 'video') {
    if (!lesson.hasVideo) {
      showToast('当前课程尚未绑定视频');
      return;
    }
    const blob = await getVideoBlob(lesson.id, lesson.videoMime || 'video/webm');
    if (!blob) return showToast('未找到视频数据');
    const ext = (blob.type || '').includes('mp4') ? 'mp4' : 'webm';
    downloadBlob(blob, `${base}.${ext}`);
    return;
  }
  if (kind === 'html') {
    downloadBlob(new Blob([exportStandaloneHtml(lesson)], { type: 'text/html;charset=utf-8' }), `${base}_精读稿.html`);
    showToast('已导出独立 HTML 精读页（可随时打印为 PDF）');
    return;
  }
  if (kind === 'md') {
    downloadBlob(new Blob([exportMarkdown(lesson)], { type: 'text/markdown;charset=utf-8' }), `${base}.md`);
    return;
  }
  if (kind === 'anki') {
    downloadBlob(new Blob([exportAnkiTsv(lesson)], { type: 'text/tab-separated-values;charset=utf-8' }), `${base}_Anki词表.tsv`);
    showToast('已导出 Anki TSV（导入时选择 Tab 分隔，字段：正面 / 释义 / 例句 / 标签）');
    return;
  }
  if (kind === 'srt') {
    downloadBlob(new Blob([exportSrt(lesson, 'bilingual')], { type: 'application/x-subrip;charset=utf-8' }), `${base}.srt`);
    return;
  }
  if (kind === 'json') {
    const safeCopy = { ...lesson };
    downloadBlob(new Blob([JSON.stringify(safeCopy, null, 2)], { type: 'application/json;charset=utf-8' }), `${base}_backup.json`);
  }
}

function setReciteMode(mode) {
  state.reciteMode = mode;
  const pane = $('rightPane');
  pane.classList.remove('mode-hide-zh', 'mode-hide-en', 'mode-cloze');
  if (mode === 'hide-zh') pane.classList.add('mode-hide-zh');
  if (mode === 'hide-en') pane.classList.add('mode-hide-en');
  if (mode === 'cloze') pane.classList.add('mode-cloze');
  document.querySelectorAll('.revealed').forEach((el) => el.classList.remove('revealed'));
  document.querySelectorAll('.recite-tab').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
}

function applySplitRatio(ratio) {
  const clamped = Math.max(0.28, Math.min(0.68, Number(ratio) || 0.45));
  $('leftPane').style.width = `${clamped * 100}%`;
}

// -------------------- Event Wiring --------------------

function bindEvents() {
  // Video native events
  const video = $('videoPlayer');
  video.addEventListener('play', updatePlayButtonUi);
  video.addEventListener('pause', updatePlayButtonUi);
  video.addEventListener('ended', updatePlayButtonUi);
  video.addEventListener('loadedmetadata', async () => {
    if (Number.isFinite(video.duration) && video.duration > 0 && state.currentLesson) {
      if (!state.currentLesson.duration || Math.abs(state.currentLesson.duration - video.duration) > 2) {
        state.currentLesson.duration = Number(video.duration.toFixed(2));
        await persistCurrentLesson();
      }
      renderScrubberTicks();
      syncUiToTime(video.currentTime, false);
    }
  });
  video.addEventListener('timeupdate', () => {
    if (!isPlaying()) syncUiToTime(video.currentTime, false);
  });

  // Playback buttons
  $('btnPlayPause').addEventListener('click', togglePlay);
  $('btnPlaceholderPlay').addEventListener('click', togglePlay);
  $('btnAttachVideoStage').addEventListener('click', () => openImportModal('video'));
  $('btnPrevSent').addEventListener('click', () => stepSentence(-1));
  $('btnNextSent').addEventListener('click', () => stepSentence(1));

  $('btnLoopSent').addEventListener('click', () => {
    state.loopSentence = !state.loopSentence;
    $('btnLoopSent').classList.toggle('active', state.loopSentence);
    showToast(state.loopSentence ? '已开启单句复读' : '已关闭单句复读');
  });

  $('btnAutoPause').addEventListener('click', () => {
    state.autoPause = !state.autoPause;
    state.lastSentencePausedId = null;
    $('btnAutoPause').classList.toggle('active', state.autoPause);
    showToast(state.autoPause ? '已开启句末自动停顿（跟读模式）' : '已关闭句末自动停顿');
  });

  $('btnABLoop').addEventListener('click', () => {
    const t = getCurrentTime();
    if (state.abStart === null) {
      state.abStart = t;
      state.abEnd = null;
      showToast(`已设置起点 A：${formatTime(t)}，再次点击设置 B`);
    } else if (state.abEnd === null) {
      if (t <= state.abStart + 0.4) {
        showToast('终点 B 需要晚于起点 A');
        return;
      }
      state.abEnd = t;
      seekTo(state.abStart, true);
      showToast(`A-B 复读已开启：${formatTime(state.abStart)} – ${formatTime(state.abEnd)}`);
    } else {
      state.abStart = null;
      state.abEnd = null;
      showToast('已清除 A-B 复读');
    }
    updateAbUi();
  });

  $('speedSelect').addEventListener('change', (e) => {
    state.playbackRate = Number(e.target.value) || 1;
    video.playbackRate = state.playbackRate;
  });

  $('btnSubMode').addEventListener('click', () => {
    state.subModeIdx = (state.subModeIdx + 1) % SUB_MODES.length;
    const mode = SUB_MODES[state.subModeIdx];
    $('btnSubMode').textContent = mode.label;
    $('btnSubMode').classList.toggle('active', mode.id !== 'off');
    syncUiToTime(getCurrentTime(), false);
  });

  // Scrubber seeking
  const scrub = $('scrubberWrap');
  let scrubbing = false;
  const scrubFromEvent = (e) => {
    const rect = scrub.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekTo(frac * getEffectiveDuration(), false);
  };
  scrub.addEventListener('mousedown', (e) => {
    scrubbing = true;
    scrubFromEvent(e);
  });
  window.addEventListener('mousemove', (e) => {
    if (scrubbing) scrubFromEvent(e);
  });
  window.addEventListener('mouseup', () => {
    scrubbing = false;
  });

  // Draggable splitter
  const handle = $('splitHandle');
  let draggingSplit = false;
  handle.addEventListener('mousedown', () => {
    draggingSplit = true;
    handle.classList.add('dragging');
    document.body.style.userSelect = 'none';
  });
  window.addEventListener('mousemove', (e) => {
    if (!draggingSplit) return;
    applySplitRatio(e.clientX / window.innerWidth);
  });
  window.addEventListener('mouseup', async () => {
    if (!draggingSplit) return;
    draggingSplit = false;
    handle.classList.remove('dragging');
    document.body.style.userSelect = '';
    const ratio = $('leftPane').getBoundingClientRect().width / window.innerWidth;
    await saveSettings({ splitRatio: ratio });
  });

  // Topbar actions
  $('lessonTitleInput').addEventListener('change', async (e) => {
    if (!state.currentLesson) return;
    state.currentLesson.title = e.target.value.trim() || '未命名演讲';
    $('printTitle').textContent = state.currentLesson.title;
    $('stageTitle').textContent = state.currentLesson.title;
    await persistCurrentLesson();
    showToast('标题已更新');
  });

  $('btnOpenLibrary').addEventListener('click', openLibraryModal);
  $('librarySearch').addEventListener('input', (e) => renderLibraryList(e.target.value));
  $('btnNewBlankLesson').addEventListener('click', () => {
    $('libraryModal').classList.add('hidden');
    openImportModal('transcript');
  });

  $('btnOrganize').addEventListener('click', runDeepSeekOrganize);
  $('btnCancelOrganize').addEventListener('click', () => state.organizeAbort?.abort());
  $('btnNotebookHub').addEventListener('click', () => openNotebookModal('notebook'));

  $('btnImport').addEventListener('click', () => openImportModal('transcript'));
  $('btnSettings').addEventListener('click', openSettingsModal);

  // Notebook & Gemini Pro Hub modal bindings
  document.querySelectorAll('.nb-tab').forEach((tab) => {
    tab.addEventListener('click', () => switchNotebookTab(tab.dataset.nbtab));
  });

  document.querySelectorAll('.nb-mode-card').forEach((card) => {
    card.addEventListener('click', () => {
      state.notebookMode = card.dataset.nbmode;
      document.querySelectorAll('.nb-mode-card').forEach((c) =>
        c.classList.toggle('active', c === card)
      );
      refreshNotebookPreview();
    });
  });

  $('nbIncludeMulti').addEventListener('change', (e) => {
    $('nbMultiListWrap').classList.toggle('hidden', !e.target.checked);
    refreshNotebookPreview();
  });

  $('btnSendNotebook').addEventListener('click', handleSendToNotebook);

  $('btnDownloadNotebookMd').addEventListener('click', async () => {
    const md = $('nbPreviewText').value.trim();
    if (!md) return showToast('没有可导出的内容');
    const base = sanitizeFilename(state.currentLesson?.title || 'EchoNote');
    const suffix = state.notebookMode === 'weak-spots' ? '_薄弱项' : state.notebookMode === 'vocab-only' ? '_词表精华' : '_Notebook精读包';
    downloadBlob(new Blob([md], { type: 'text/markdown;charset=utf-8' }), `${base}${suffix}.md`);
    showToast('已下载 Markdown 精读包，可直接拖进 NotebookLM');
  });

  $('btnCopyNotebookMd').addEventListener('click', async () => {
    const md = $('nbPreviewText').value.trim();
    if (!md) return showToast('没有可复制的内容');
    await copyTextToClipboard(md);
    showToast('已复制精读包正文，可在 Notebook 点「添加来源 → 复制的文字」粘贴');
  });

  $('btnCopyAudioEn').addEventListener('click', async () => {
    await copyTextToClipboard(buildNotebookAudioPrompt(state.currentLesson, { language: 'en-focus' }));
    showToast('已复制英文 Audio Overview 播客精讲指令');
  });

  $('btnCopyAudioZh').addEventListener('click', async () => {
    await copyTextToClipboard(buildNotebookAudioPrompt(state.currentLesson, { language: 'bilingual' }));
    showToast('已复制中英双语播客复盘指令');
  });

  $('btnCopyNbQuiz').addEventListener('click', async () => {
    await copyTextToClipboard(buildNotebookQuizPrompt(state.currentLesson));
    showToast('已复制针对性测验/闪卡指令');
  });

  $('btnCopyNbRetell').addEventListener('click', async () => {
    await copyTextToClipboard(buildNotebookRetellPrompt(state.currentLesson));
    showToast('已复制 3 分钟英文复述提纲指令');
  });

  document.querySelectorAll('.nb-coach-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.geminiCoachMode = btn.dataset.coach;
      document.querySelectorAll('.nb-coach-tab').forEach((b) =>
        b.classList.toggle('active', b === btn)
      );
      refreshGeminiPromptPreview();
    });
  });

  $('btnSendGemini').addEventListener('click', handleSendToGemini);

  $('btnCopyGeminiPrompt').addEventListener('click', async () => {
    const text = $('nbGeminiPromptText').value.trim();
    if (!text) return;
    await copyTextToClipboard(text);
    showToast('已复制 Gemini Pro 陪练指令');
  });

  $('btnCopyGemInstruction').addEventListener('click', async () => {
    const text = $('nbGemInstructionText').value.trim();
    if (!text) return;
    await copyTextToClipboard(text);
    showToast('已复制专属英语私教 Gem 系统指令');
  });

  $('btnExportMenu').addEventListener('click', (e) => {
    e.stopPropagation();
    $('exportDropdown').classList.toggle('hidden');
  });
  document.querySelectorAll('#exportDropdown button[data-export]').forEach((btn) => {
    btn.addEventListener('click', () => handleExport(btn.dataset.export));
  });
  document.addEventListener('click', () => $('exportDropdown').classList.add('hidden'));

  // Recitation modes & script tools
  document.querySelectorAll('.recite-tab').forEach((tab) => {
    tab.addEventListener('click', () => setReciteMode(tab.dataset.mode));
  });

  $('btnToggleVocabCol').addEventListener('click', () => {
    state.showVocabCol = !state.showVocabCol;
    $('rightPane').classList.toggle('hide-vocab', !state.showVocabCol);
    $('btnToggleVocabCol').classList.toggle('active', state.showVocabCol);
  });

  $('btnFontDec').addEventListener('click', () => {
    state.scriptScale = Math.max(0.82, Number((state.scriptScale - 0.08).toFixed(2)));
    document.documentElement.style.setProperty('--script-scale', String(state.scriptScale));
  });

  $('btnFontInc').addEventListener('click', () => {
    state.scriptScale = Math.min(1.4, Number((state.scriptScale + 0.08).toFixed(2)));
    document.documentElement.style.setProperty('--script-scale', String(state.scriptScale));
  });

  $('btnAutoScroll').addEventListener('click', () => {
    state.autoScroll = !state.autoScroll;
    $('btnAutoScroll').classList.toggle('active', state.autoScroll);
  });

  // Selection popover for adding vocab
  $('scriptScroll').addEventListener('mouseup', () => setTimeout(handleScriptSelection, 10));
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('#selectionPopover')) hideSelectionPopover();
  });

  $('btnPopLookup').addEventListener('click', async () => {
    const sel = state.pendingSelection;
    hideSelectionPopover();
    if (!sel) return;
    const settings = await getSettings();
    if (!settings.apiKey) {
      $('vmTerm').value = sel.term;
      $('vmKind').value = sel.term.includes(' ') ? 'phrase' : 'word';
      $('vmPhonetic').value = '';
      $('vmPos').value = sel.term.includes(' ') ? 'phr.' : '';
      $('vmMeaning').value = '';
      $('vocabModal').classList.remove('hidden');
      showToast('未配置 DeepSeek Key，已为你打开手动词卡');
      return;
    }
    showToast(`DeepSeek 正在解析「${sel.term}」…`);
    try {
      const entry = await lookupWordWithDeepSeek({
        term: sel.term,
        contextSentence: sel.contextSentence,
        settings,
      });
      await addVocabToParagraph(sel.paraId, { ...entry, userAdded: true });
    } catch (err) {
      showToast(`查词失败：${err?.message || err}`);
    }
  });

  $('btnPopManual').addEventListener('click', () => {
    const sel = state.pendingSelection;
    hideSelectionPopover();
    if (!sel) return;
    $('vmTerm').value = sel.term;
    $('vmKind').value = sel.term.includes(' ') ? 'phrase' : 'word';
    $('vmPhonetic').value = '';
    $('vmPos').value = sel.term.includes(' ') ? 'phr.' : '';
    $('vmMeaning').value = '';
    $('vocabModal').classList.remove('hidden');
  });

  $('btnSaveVocab').addEventListener('click', async () => {
    const term = $('vmTerm').value.trim();
    const meaning = $('vmMeaning').value.trim();
    if (!term || !meaning) {
      showToast('请填写单词/短语及中文释义');
      return;
    }
    const paraId = state.pendingSelection?.paraId || state.currentLesson?.paragraphs?.[0]?.id;
    await addVocabToParagraph(paraId, {
      term,
      kind: $('vmKind').value,
      phonetic: $('vmPhonetic').value.trim(),
      pos: $('vmPos').value.trim(),
      meaning,
      userAdded: true,
    });
    $('vocabModal').classList.add('hidden');
  });

  // Modal close buttons
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => $(btn.dataset.close).classList.add('hidden'));
  });
  document.querySelectorAll('.modal-backdrop').forEach((bd) => {
    bd.addEventListener('click', (e) => {
      if (e.target === bd) bd.classList.add('hidden');
    });
  });

  // Settings modal handlers
  $('btnPresetDeepSeek').addEventListener('click', () => {
    $('setBaseUrl').value = AI_PROVIDER_PRESETS.deepseek.baseUrl;
    $('setModel').value = AI_PROVIDER_PRESETS.deepseek.model;
    showToast('已填入 DeepSeek 官方接口预设');
  });

  $('btnPresetGeminiApi').addEventListener('click', () => {
    $('setBaseUrl').value = AI_PROVIDER_PRESETS.gemini.baseUrl;
    $('setModel').value = AI_PROVIDER_PRESETS.gemini.model;
    showToast('已填入 Gemini API (AI Studio) 预设，请填 AI Studio API Key');
  });

  $('btnToggleKey').addEventListener('click', () => {
    const inp = $('setApiKey');
    const isPwd = inp.type === 'password';
    inp.type = isPwd ? 'text' : 'password';
    $('btnToggleKey').textContent = isPwd ? '隐藏' : '显示';
  });

  $('btnTestApi').addEventListener('click', async () => {
    const box = $('testApiResult');
    box.className = 'api-test-result';
    box.textContent = '正在测试连接…';
    box.classList.remove('hidden');
    try {
      const res = await testDeepSeekConnection({
        apiKey: $('setApiKey').value.trim(),
        baseUrl: $('setBaseUrl').value.trim() || 'https://api.deepseek.com',
        model: $('setModel').value.trim() || 'deepseek-chat',
      });
      box.classList.add('ok');
      box.textContent = `连接成功！模型响应：“${res.greeting}”`;
    } catch (err) {
      box.classList.add('err');
      box.textContent = `连接失败：${err?.message || err}`;
    }
  });

  $('btnSaveSettings').addEventListener('click', async () => {
    state.settings = await saveSettings({
      apiKey: $('setApiKey').value,
      baseUrl: $('setBaseUrl').value,
      model: $('setModel').value,
      targetLevel: $('setTargetLevel').value,
      maxVocabPerParagraph: Number($('setMaxVocab').value) || 5,
      notebookUrl: $('setNotebookUrl').value,
      geminiUrl: $('setGeminiUrl').value,
      autoOpenViewer: $('setAutoOpen').checked,
      autoOrganizeAfterStop: $('setAutoOrganize').checked,
      notebookAutoFill: $('setNotebookAutoFill').checked,
    });
    $('settingsModal').classList.add('hidden');
    await updateNoticeBar();
    showToast('设置已保存');
  });

  // Import modal handlers
  document.querySelectorAll('.modal-tab').forEach((tab) => {
    tab.addEventListener('click', () => openImportModal(tab.dataset.itab));
  });

  $('impSubFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    $('impText').value = await file.text();
    if (!$('impTitle').value.trim()) {
      $('impTitle').value = file.name.replace(/\.(srt|vtt|txt|json)$/i, '');
    }
  });

  $('btnImpReplace').addEventListener('click', async () => {
    const text = $('impText').value.trim();
    if (!text) return showToast('请先粘贴字幕或文稿');
    const cues = parseAnyTranscript(text, state.currentLesson?.duration || 0);
    if (cues.length === 0) return showToast('未能解析出有效句子');
    state.currentLesson.rawCues = cues;
    state.currentLesson.paragraphs = buildUntranslatedParagraphs(cues, 5);
    state.currentLesson.status = 'raw';
    state.currentLesson.isSample = false;
    await persistCurrentLesson();
    renderScript();
    renderScrubberTicks();
    updateNoticeBar();
    $('importModal').classList.add('hidden');
    showToast(`已导入 ${cues.length} 条英文字幕，点击「DeepSeek 整理」生成双语与词表`);
  });

  $('btnImpCreateNew').addEventListener('click', async () => {
    const text = $('impText').value.trim();
    if (!text) return showToast('请先粘贴字幕或文稿');
    const cues = parseAnyTranscript(text, 0);
    if (cues.length === 0) return showToast('未能解析出有效句子');
    const id = `lesson_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const lesson = {
      id,
      title: $('impTitle').value.trim() || '导入的英语演讲',
      channel: '手动导入',
      sourceUrl: '',
      duration: cues[cues.length - 1].end || 0,
      hasVideo: false,
      status: 'raw',
      captionSource: 'manual',
      rawCues: cues,
      paragraphs: buildUntranslatedParagraphs(cues, 5),
      masteredIds: [],
    };
    await saveLesson(lesson);
    await ensureInitialLessons();
    await loadLessonById(id);
    $('importModal').classList.add('hidden');
    showToast(`已创建新课程（${cues.length} 条字幕）`);
  });

  const videoDrop = $('videoDropzone');
  $('impVideoFile').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (f) attachLocalVideo(f);
  });
  videoDrop.addEventListener('dragover', (e) => e.preventDefault());
  videoDrop.addEventListener('drop', (e) => {
    e.preventDefault();
    const f = e.dataTransfer?.files?.[0];
    if (f) attachLocalVideo(f);
  });

  $('impJsonFile').addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (!data?.paragraphs) throw new Error('JSON 缺少 paragraphs 字段');
      data.id = `lesson_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      data.hasVideo = false;
      data.isSample = false;
      await saveLesson(data);
      await ensureInitialLessons();
      await loadLessonById(data.id);
      $('importModal').classList.add('hidden');
      showToast('JSON 课程备份已恢复（如需画面请重新绑定视频）');
    } catch (err) {
      showToast(`导入备份失败：${err?.message || err}`);
    }
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.code === 'Space') {
      e.preventDefault();
      togglePlay();
    } else if (e.code === 'ArrowLeft') {
      e.preventDefault();
      stepSentence(-1);
    } else if (e.code === 'ArrowRight') {
      e.preventDefault();
      stepSentence(1);
    } else if (e.key.toLowerCase() === 'r') {
      $('btnLoopSent').click();
    } else if (e.key.toLowerCase() === 'b') {
      setReciteMode(state.reciteMode === 'hide-zh' ? 'bilingual' : 'hide-zh');
    } else if (e.key.toLowerCase() === 'e') {
      setReciteMode(state.reciteMode === 'hide-en' ? 'bilingual' : 'hide-en');
    } else if (e.key.toLowerCase() === 'c') {
      setReciteMode(state.reciteMode === 'cloze' ? 'bilingual' : 'cloze');
    } else if (e.key.toLowerCase() === 's') {
      $('btnSubMode').click();
    }
  });
}

// -------------------- Boot --------------------

async function init() {
  state.settings = await getSettings();
  applySplitRatio(state.settings.splitRatio || 0.45);
  bindEvents();

  const all = await ensureInitialLessons();
  const params = new URLSearchParams(location.search);
  const requestedId = params.get('lesson');
  const targetId = requestedId && all.some((l) => l.id === requestedId)
    ? requestedId
    : (all[0]?.id || SAMPLE_LESSON_ID);

  await loadLessonById(targetId);

  if (params.get('openSettings') === '1') {
    await openSettingsModal();
  }
  if (params.get('autoOrganize') === '1') {
    setTimeout(runDeepSeekOrganize, 450);
  }

  state.rafId = requestAnimationFrame(animationTick);
}

init();
