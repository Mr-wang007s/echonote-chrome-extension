// Pure ESM helpers for Google Notebook (NotebookLM) & Gemini Pro learning workflows.
// Safe to import in Chrome extension pages AND Node unit tests.

import { formatTime } from './transcript.js';

export const DEFAULT_NOTEBOOK_URL = 'https://notebooklm.google.com/';
export const DEFAULT_GEMINI_URL = 'https://gemini.google.com/app';

export function isNotebookUrl(url) {
  try {
    const u = new URL(String(url || '').trim());
    return (
      u.protocol === 'https:' &&
      (u.hostname === 'notebooklm.google.com' || u.hostname === 'notebook.google')
    );
  } catch {
    return false;
  }
}

export function isSpecificNotebookUrl(url) {
  if (!isNotebookUrl(url)) return false;
  try {
    const u = new URL(String(url).trim());
    return /\/notebook\/[^/?#]+/i.test(u.pathname);
  } catch {
    return false;
  }
}

export function isGeminiUrl(url) {
  try {
    const u = new URL(String(url || '').trim());
    return u.protocol === 'https:' && u.hostname === 'gemini.google.com';
  } catch {
    return false;
  }
}

export function isGeminiGemUrl(url) {
  if (!isGeminiUrl(url)) return false;
  try {
    const u = new URL(String(url).trim());
    return /\/gem\/[^/?#]+/i.test(u.pathname);
  } catch {
    return false;
  }
}

export function sanitizeTargetUrl(url, kind = 'notebook') {
  const fallback = kind === 'gemini' ? DEFAULT_GEMINI_URL : DEFAULT_NOTEBOOK_URL;
  const raw = String(url || '').trim();
  if (!raw) return fallback;
  const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  if (kind === 'gemini') {
    return isGeminiUrl(candidate) ? candidate : fallback;
  }
  return isNotebookUrl(candidate) ? candidate : fallback;
}

function findContextSentence(para, term) {
  const needle = String(term || '').trim().toLowerCase();
  if (!needle) return null;
  const sents = Array.isArray(para?.sentences) ? para.sentences : [];
  const exact = sents.find((s) => String(s?.en || '').toLowerCase().includes(needle));
  if (exact) return exact;
  if (para?.en) {
    return { en: para.en, zh: para.zh || '', start: para.start || 0 };
  }
  return null;
}

/**
 * Extracts deduplicated vocabulary entries across a lesson, preserving user-added priority
 * and attaching the original speech example sentence + timestamp.
 */
export function extractLessonVocab(lesson) {
  const map = new Map();
  const mastered = new Set(lesson?.masteredIds || []);

  for (const [pIdx, para] of (lesson?.paragraphs || []).entries()) {
    const inUnmastered = !mastered.has(para.id);
    for (const v of para.vocab || []) {
      const term = String(v?.term || '').trim();
      if (!term) continue;
      const key = term.toLowerCase();
      const ctx = findContextSentence(para, term);
      const existing = map.get(key);
      if (existing) {
        existing.userAdded = existing.userAdded || Boolean(v.userAdded);
        existing.inUnmastered = existing.inUnmastered || inUnmastered;
        if (!existing.phonetic && v.phonetic) existing.phonetic = String(v.phonetic).trim();
        if (!existing.meaning && v.meaning) existing.meaning = String(v.meaning).trim();
        continue;
      }
      map.set(key, {
        term,
        kind: v.kind === 'phrase' || term.includes(' ') ? 'phrase' : 'word',
        phonetic: String(v.phonetic || '').trim(),
        pos: String(v.pos || (v.kind === 'phrase' ? 'phr.' : '')).trim(),
        meaning: String(v.meaning || '').trim(),
        userAdded: Boolean(v.userAdded),
        inUnmastered,
        paragraphIndex: pIdx + 1,
        timestamp: ctx ? formatTime(ctx.start) : formatTime(para.start),
        exampleEn: String(ctx?.en || '').trim(),
        exampleZh: String(ctx?.zh || '').trim(),
      });
    }
  }

  // Prioritize user-collected items, then phrases, then words in original appearance order
  return Array.from(map.values()).sort((a, b) => {
    if (a.userAdded !== b.userAdded) return a.userAdded ? -1 : 1;
    if (a.kind !== b.kind) return a.kind === 'phrase' ? -1 : 1;
    return a.paragraphIndex - b.paragraphIndex;
  });
}

export function getLessonStudyStats(lesson) {
  const paras = Array.isArray(lesson?.paragraphs) ? lesson.paragraphs : [];
  const masteredSet = new Set(lesson?.masteredIds || []);
  const masteredCount = paras.filter((p) => masteredSet.has(p.id)).length;
  const unmasteredCount = Math.max(0, paras.length - masteredCount);
  const vocab = extractLessonVocab(lesson);
  const phraseCount = vocab.filter((v) => v.kind === 'phrase').length;
  const wordCount = vocab.filter((v) => v.kind !== 'phrase').length;
  const userAddedCount = vocab.filter((v) => v.userAdded).length;
  const hasTranslation = paras.some((p) => Boolean(p.zh));

  return {
    paragraphCount: paras.length,
    masteredCount,
    unmasteredCount,
    vocabCount: vocab.length,
    phraseCount,
    wordCount,
    userAddedCount,
    hasTranslation,
  };
}

function formatVocabBullet(v, includeExample = true) {
  const badges = [];
  if (v.userAdded) badges.push('★划词收藏');
  badges.push(v.kind === 'phrase' ? '地道短语' : '核心词汇');
  const ipa = v.phonetic ? ` \`${v.phonetic}\`` : '';
  const pos = v.pos ? ` *${v.pos}*` : '';
  const head = `- [${badges.join('·')}] **${v.term}**${ipa}${pos}：${v.meaning || '（待补充）'} *(§${v.paragraphIndex} · ${v.timestamp})*`;
  if (!includeExample || !v.exampleEn) return head;
  const exZh = v.exampleZh ? `\n  - 译文：${v.exampleZh}` : '';
  return `${head}\n  - 例句：${v.exampleEn}${exZh}`;
}

/**
 * Generates a NotebookLM-optimized Markdown study source for a single EchoNote lesson.
 *
 * Modes:
 * - "full": Complete study pack (metadata + prioritized glossary + weak-spot index + bilingual script)
 * - "weak-spots": Only unmastered paragraphs + prioritized glossary (ideal for targeted Quizzes / Flashcards)
 * - "vocab-only": Clean glossary with speech context sentences (ideal for long-term phrase banks)
 */
export function buildNotebookSourceMarkdown(lesson, options = {}) {
  const mode = options.mode || 'full';
  const includeSourceUrl = options.includeSourceUrl !== false;
  const includeAiGuidance = options.includeAiGuidance !== false;

  const title = lesson?.title || 'Untitled English Talk';
  const paras = Array.isArray(lesson?.paragraphs) ? lesson.paragraphs : [];
  const masteredSet = new Set(lesson?.masteredIds || []);
  const stats = getLessonStudyStats(lesson);
  const vocab = extractLessonVocab(lesson);
  const unmasteredParas = paras
    .map((p, idx) => ({ para: p, num: idx + 1 }))
    .filter(({ para }) => !masteredSet.has(para.id));

  const modeLabelMap = {
    full: '完整双语精读源',
    'weak-spots': '薄弱项强化包（未背熟段落 + 重点词表）',
    'vocab-only': '高频词汇与例句精华卡',
  };

  const lines = [];
  lines.push(`# ${title}`);
  lines.push('');
  lines.push(`> 学习来源：EchoNote 演讲精听工作台 · ${modeLabelMap[mode] || modeLabelMap.full}`);
  if (lesson?.channel) lines.push(`> 频道 / 演讲者：${lesson.channel}`);
  if (includeSourceUrl && lesson?.sourceUrl) lines.push(`> 原视频链接：${lesson.sourceUrl}`);
  if (lesson?.duration) lines.push(`> 视频时长：${formatTime(lesson.duration)}`);
  lines.push(
    `> 学习进度：已背熟 ${stats.masteredCount}/${stats.paragraphCount} 段 · 收录 ${stats.phraseCount} 条地道短语 / ${stats.wordCount} 个核心词${stats.userAddedCount > 0 ? `（含 ${stats.userAddedCount} 条手动划词收藏）` : ''}`
  );
  lines.push('');

  if (includeAiGuidance) {
    lines.push('## 给 Notebook AI 的学习说明');
    lines.push(
      '- 这是一份英语演讲精听与跟读笔记。生成 **Audio Overview（播客精讲）、Flashcards（闪卡）、Quizzes（测验）或 Mind Map（思维导图）** 时，请优先围绕下文「重点表达总表」与标注为「待攻克/未背熟」的段落出题与复盘。'
    );
    lines.push(
      '- 标有 `★划词收藏` 的词汇/短语是学习者在精听时亲自标记的难点，请在复习问答和例句替换中重点巩固。'
    );
    lines.push('');
  }

  // Prioritized Glossary Section
  const phrases = vocab.filter((v) => v.kind === 'phrase');
  const words = vocab.filter((v) => v.kind !== 'phrase');
  if (vocab.length > 0) {
    lines.push('## 核心词汇与地道短语总表');
    lines.push('');
    if (phrases.length > 0) {
      lines.push(`### 地道短语与固定搭配（${phrases.length}）`);
      for (const v of phrases) {
        lines.push(formatVocabBullet(v, mode === 'vocab-only' || v.userAdded));
      }
      lines.push('');
    }
    if (words.length > 0) {
      lines.push(`### 核心高频单词（${words.length}）`);
      for (const v of words) {
        lines.push(formatVocabBullet(v, mode === 'vocab-only' || v.userAdded));
      }
      lines.push('');
    }
  } else if (mode === 'vocab-only') {
    lines.push('## 核心词汇与地道短语总表');
    lines.push('');
    lines.push('（当前课程尚未整理词表，请先在 EchoNote 中点击「AI 整理」或划词添加词卡。）');
    lines.push('');
  }

  if (mode === 'vocab-only') {
    return lines.join('\n').trim() + '\n';
  }

  // Decide which paragraphs to include
  let targetParas = paras.map((p, idx) => ({ para: p, num: idx + 1 }));
  if (mode === 'weak-spots') {
    if (unmasteredParas.length > 0) {
      targetParas = unmasteredParas;
      lines.push(`## 待攻克段落精读（共 ${unmasteredParas.length}/${paras.length} 段尚未背熟）`);
      lines.push('');
    } else {
      lines.push('## 全篇复盘（你已将所有段落标为已背熟，以下保留全篇用于高阶复述与变体表达）');
      lines.push('');
    }
  } else {
    if (unmasteredParas.length > 0 && masteredSet.size > 0) {
      const nums = unmasteredParas.map((x) => `§${x.num}`).join('、');
      lines.push(`> 待巩固薄弱段落：${nums}`);
      lines.push('');
    }
    lines.push('## 双语精读正文');
    lines.push('');
  }

  for (const { para, num } of targetParas) {
    const statusTag = masteredSet.has(para.id) ? '✓ 已背熟' : '○ 待攻克';
    lines.push(`### 第 ${num} 段 · ${formatTime(para.start)} – ${formatTime(para.end)}（${statusTag}）`);
    lines.push('');
    lines.push(para.en || '');
    lines.push('');
    if (para.zh) {
      lines.push(para.zh);
      lines.push('');
    }
    if (Array.isArray(para.vocab) && para.vocab.length > 0) {
      const inlineVocab = para.vocab
        .map((v) => {
          const star = v.userAdded ? '★' : '';
          const ipa = v.phonetic ? ` ${v.phonetic}` : '';
          return `**${star}${v.term}**${ipa}（${v.pos ? `${v.pos} ` : ''}${v.meaning}）`;
        })
        .join('；');
      lines.push(`> 本段重点：${inlineVocab}`);
      lines.push('');
    }
  }

  return lines.join('\n').trim() + '\n';
}

/**
 * Merges multiple EchoNote lessons into a single cohesive Notebook source document
 * (great for cross-talk thematic review, Flashcards, and Audio Overviews).
 */
export function buildMultiLessonNotebookPack(lessons, options = {}) {
  const list = (Array.isArray(lessons) ? lessons : []).filter(Boolean);
  if (list.length === 0) return '';
  if (list.length === 1) return buildNotebookSourceMarkdown(list[0], options);

  const mode = options.mode || 'vocab-only';
  const totalVocab = list.reduce((sum, l) => sum + extractLessonVocab(l).length, 0);

  const lines = [];
  lines.push(`# EchoNote 多课合集 · 英语演讲学习库（共 ${list.length} 篇）`);
  lines.push('');
  lines.push(`> 合集模式：${mode === 'vocab-only' ? '跨篇词汇与例句库' : mode === 'weak-spots' ? '跨篇薄弱项合集' : '跨篇完整精读合集'} · 累计 ${totalVocab} 条重点表达`);
  lines.push('');
  lines.push('## 收录演讲目录');
  list.forEach((l, i) => {
    const st = getLessonStudyStats(l);
    lines.push(`${i + 1}. **${l.title || '未命名演讲'}**（已背 ${st.masteredCount}/${st.paragraphCount} 段 · ${st.vocabCount} 词）`);
  });
  lines.push('');
  lines.push('---');
  lines.push('');

  for (const [idx, lesson] of list.entries()) {
    const body = buildNotebookSourceMarkdown(lesson, {
      ...options,
      includeAiGuidance: idx === 0,
    });
    // Demote single-lesson headings by 1 level so the multi-lesson outline stays clean
    const demoted = body.replace(/^(#{1,5})\s/gm, '#$1 ');
    lines.push(demoted.trim());
    lines.push('');
    if (idx < list.length - 1) {
      lines.push('---');
      lines.push('');
    }
  }

  return lines.join('\n').trim() + '\n';
}

function pickTopTerms(lesson, limit = 12) {
  return extractLessonVocab(lesson)
    .slice(0, limit)
    .map((v) => v.term);
}

/**
 * Generates a ready-to-paste customization prompt for Notebook's Audio Overview.
 */
export function buildNotebookAudioPrompt(lesson, options = {}) {
  const langStyle = options.language || 'en-focus'; // 'en-focus' | 'bilingual'
  const title = lesson?.title || 'this English talk';
  const topTerms = pickTopTerms(lesson, 12);
  const termsLine = topTerms.length > 0 ? topTerms.join(', ') : '(the key vocabulary & phrases listed in the source)';

  if (langStyle === 'bilingual') {
    return `请围绕《${title}》这份演讲精读笔记做一期中英结合的播客复盘：
1. 用自然口语提炼演讲者的 3 个核心观点与金句结构。
2. 刻意挑选并拆解文档词表里的这些高频表达：${termsLine}，每个给出真实职场或生活场景的英文造句示范。
3. 针对文档中标注为「待攻克」的段落做慢速重点复盘，帮助我在通勤时加深记忆。`;
  }

  return `Focus this Audio Overview on helping an English learner internalize the talk "${title}" from the uploaded EchoNote study sheet:
1. Discuss the speaker's core arguments and rhetorical structure in natural, clear American English (moderate speaking pace).
2. Actively weave these target phrases/words into your conversation and briefly explain their nuances in context: ${termsLine}.
3. Give special attention to any sections marked as "待攻克" (unmastered) and finish with 2 quick reflection questions the listener can answer out loud.`;
}

/**
 * Generates a Notebook chat prompt for targeted Quiz & Flashcard practice.
 */
export function buildNotebookQuizPrompt(lesson) {
  const title = lesson?.title || '本篇演讲';
  const topTerms = pickTopTerms(lesson, 10);
  const focusStr = topTerms.length > 0 ? `优先覆盖：${topTerms.join('、')}。` : '';

  return `请严格基于《${title}》这份 EchoNote 精读来源，为我出 1 套针对性小测验（共 8 题，先只出题，等我作答后再逐题解析）：
- 第 1～3 题：语境选词填空（考查文档词表里的地道短语/词汇，${focusStr}）
- 第 4～6 题：中译英地道改写（基于「待攻克」段落的句型，要求用上原演讲的高级表达）
- 第 7～8 题：核心观点理解与同义替换题（帮我跳出死记硬背，真正灵活迁移）`;
}

/**
 * Generates a Notebook chat prompt for Mind Map / Speech Retelling preparation.
 */
export function buildNotebookRetellPrompt(lesson) {
  const title = lesson?.title || '本篇演讲';
  return `请基于《${title}》这份 EchoNote 来源，帮我整理一份「3 分钟英文复述（Retelling）提纲」：
1. 用 4～5 个递进节点梳理演讲者的论证逻辑链（每节点给 1 个英文关键词提示 + 1 个过渡连接词）。
2. 每个节点下挂 2～3 个建议我在复述时顺带用上的原文短语（来自词表）。
3. 最后附 1 份 120 词左右的英文示范复述稿，方便我先模仿再脱稿输出。`;
}

/**
 * Generates a structured English coach prompt ready to paste/inject into Gemini Pro.
 * Modes: 'sentences' | 'retell' | 'debate'
 */
export function buildGeminiCoachPrompt(lesson, options = {}) {
  const mode = options.mode || 'sentences';
  const targetLevel = options.targetLevel || '六级 / 雅思核心 (CET-6 / IELTS)';
  const title = lesson?.title || 'Untitled English Talk';
  const vocab = extractLessonVocab(lesson).slice(0, 10);
  const stats = getLessonStudyStats(lesson);
  const masteredSet = new Set(lesson?.masteredIds || []);
  const sampleWeakParas = (lesson?.paragraphs || [])
    .filter((p) => !masteredSet.has(p.id))
    .slice(0, 2)
    .map((p) => p.en)
    .filter(Boolean);

  const vocabBlock = vocab.length > 0
    ? vocab
      .map((v, i) => `${i + 1}. ${v.term}${v.phonetic ? ` ${v.phonetic}` : ''} — ${v.meaning}${v.userAdded ? ' [我亲自收藏]' : ''}`)
      .join('\n')
    : '（暂未提取词表，请直接围绕下方演讲片段中的地道表达出题）';

  const excerptBlock = sampleWeakParas.length > 0
    ? `\n【我目前尚未背熟的演讲原段节选】\n${sampleWeakParas.join('\n\n')}\n`
    : '';

  if (mode === 'retell') {
    return `你现在是我的专属英语演讲复述私教（目标水平：${targetLevel}）。我刚刚用 EchoNote 精听了演讲《${title}》（当前背诵进度 ${stats.masteredCount}/${stats.paragraphCount} 段）。

【我想刻意练习运用的核心表达】
${vocabBlock}
${excerptBlock}
请按以下节奏带我练「脱稿复述（Retelling）」：
1. 先只给我 1 个简短的中文提示段落（2～3 句），并指定 2 个上述列表里的英文表达，请我用自己的英文复述出来。
2. 等我回复后，从「地道程度、语法自然度、演讲节奏感」三方面简短点评，并给出一个更像 TED 演讲者的升级改写版。
3. 一次只出 1 轮，不要一次把所有题都抛出来。现在开始第 1 轮！`;
  }

  if (mode === 'debate') {
    return `Act as my friendly, sharp English speaking partner (target level: ${targetLevel}). I just finished shadowing the speech "${title}" in EchoNote.

Target expressions I want to practice using naturally in our conversation:
${vocabBlock}
${excerptBlock}
Rules for our session:
1. Start with ONE thought-provoking open question related to the talk's theme (2-3 sentences max) so I can reply in English (or by voice).
2. After each reply, first respond naturally to my ideas, then add a brief "Coach's Corner" showing: (a) 1-2 natural upgrades for my phrasing, and (b) how I could weave in one of my target expressions above.
3. Keep each turn concise and interactive. Start with your first question now!`;
  }

  // Default: 'sentences' (造句与写作精批)
  return `你现在是我的英语表达输出教练（目标水平：${targetLevel}）。我刚刚通过 EchoNote 精听跟读了《${title}》，现在想把学到的表达真正用进自己的口语和写作里。

【本课我想攻克的重点词汇/短语】
${vocabBlock}
${excerptBlock}
请这样带我互动练习：
1. 每次只从中挑选 2 个表达，为我设计一个具体的职场/生活/观点表达微场景（中文描述即可），让我写 2～3 句英文回应。
2. 我提交后，请给出：① 语法与搭配纠错 ② 为什么这样用更地道 ③ 一版母语者自然改写。
3. 练完 1 组再进入下一组，保持轻松高频的对话节奏。现在请出第 1 组练习！`;
}

/**
 * Reusable system instruction the user can paste once when creating a custom Gem in Gemini Pro.
 */
export function buildGeminiGemInstruction(targetLevel = '六级 / 雅思核心 (CET-6 / IELTS)') {
  return `你是我的「EchoNote 英语演讲精听与输出私教」（目标水平：${targetLevel}）。

你的核心职责是帮我把在 EchoNote 里精听、跟读过的 TED/YouTube 英语演讲，真正转化成我自己的口语和书面表达能力。如果我在对话中挂载了我的 Gemini Notebook（里面存着我的 EchoNote 精读笔记和生词表），请优先检索里面的词表与「待攻克」段落来出题。

互动原则：
1. 每次只推进 1 轮小练习（造句 / 复述 / 观点追问），回复精炼，不要一次输出长篇大论。
2. 优先训练我主动使用词表里标有「★划词收藏」或「地道短语」的表达，而不仅仅背孤立单词。
3. 我每用英文回复一次，都按固定小卡片反馈：
   - 【自然回应】先像真实对话者一样回应我的观点（英文 1～2 句）
   - 【地道升级】指出 1～2 处中式表达或搭配问题，给出更自然的母语者写法
   - 【短语复用示范】示范如何把本次演讲里的 1 个重点短语无缝嵌进我刚才的话里
4. 如果我开启了语音对话，自动切换为全英文简洁口语节奏，等我说完再温和纠偏。`;
}
