import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_NOTEBOOK_URL,
  DEFAULT_GEMINI_URL,
  isNotebookUrl,
  isSpecificNotebookUrl,
  isGeminiUrl,
  isGeminiGemUrl,
  sanitizeTargetUrl,
  extractLessonVocab,
  getLessonStudyStats,
  buildNotebookSourceMarkdown,
  buildMultiLessonNotebookPack,
  buildNotebookAudioPrompt,
  buildNotebookQuizPrompt,
  buildNotebookRetellPrompt,
  buildGeminiCoachPrompt,
  buildGeminiGemInstruction,
} from '../lib/notebook.js';
import { normalizeEndpoint, AI_PROVIDER_PRESETS } from '../lib/settings.js';
import { createSampleLesson } from '../lib/sample-lesson.js';

test('URL validators and sanitizers recognize NotebookLM, notebook.google, and Gemini Gems', () => {
  assert.equal(isNotebookUrl('https://notebooklm.google.com/'), true);
  assert.equal(isNotebookUrl('https://notebooklm.google.com/notebook/abc-123'), true);
  assert.equal(isNotebookUrl('https://notebook.google/notebook/xyz'), true);
  assert.equal(isNotebookUrl('https://evil.example.com/notebook/abc'), false);

  assert.equal(isSpecificNotebookUrl('https://notebooklm.google.com/'), false);
  assert.equal(isSpecificNotebookUrl('https://notebooklm.google.com/notebook/abc-123'), true);

  assert.equal(isGeminiUrl('https://gemini.google.com/app'), true);
  assert.equal(isGeminiGemUrl('https://gemini.google.com/gem/my-coach-123'), true);
  assert.equal(isGeminiGemUrl('https://gemini.google.com/app'), false);

  assert.equal(
    sanitizeTargetUrl('notebooklm.google.com/notebook/abc-123', 'notebook'),
    'https://notebooklm.google.com/notebook/abc-123'
  );
  assert.equal(sanitizeTargetUrl('https://evil.com', 'notebook'), DEFAULT_NOTEBOOK_URL);
  assert.equal(sanitizeTargetUrl('javascript:alert(1)', 'gemini'), DEFAULT_GEMINI_URL);
  assert.equal(
    sanitizeTargetUrl('https://gemini.google.com/gem/coach-1', 'gemini'),
    'https://gemini.google.com/gem/coach-1'
  );
});

test('extractLessonVocab deduplicates terms, attaches examples, and prioritizes userAdded phrases', () => {
  const lesson = createSampleLesson();
  lesson.paragraphs[1].vocab.push({
    term: 'take for granted',
    kind: 'phrase',
    phonetic: '/teɪk fər ˈɡræntɪd/',
    pos: 'phr.',
    meaning: '认为理所当然',
    userAdded: true,
  });
  // Duplicate term with different casing should merge rather than duplicate
  lesson.paragraphs[1].vocab.push({
    term: 'Walk Around',
    kind: 'phrase',
    phonetic: '',
    pos: 'phr.',
    meaning: '四处走动',
    userAdded: true,
  });

  const vocab = extractLessonVocab(lesson);
  assert.equal(vocab[0].userAdded, true);
  const walkItems = vocab.filter((v) => v.term.toLowerCase() === 'walk around');
  assert.equal(walkItems.length, 1);
  assert.equal(walkItems[0].userAdded, true);
  assert.ok(walkItems[0].exampleEn.toLowerCase().includes('walk around'));

  const stats = getLessonStudyStats(lesson);
  assert.equal(stats.paragraphCount, 2);
  assert.equal(stats.userAddedCount, 2);
  assert.equal(stats.hasTranslation, true);
});

test('buildNotebookSourceMarkdown supports full, weak-spots, and vocab-only modes', () => {
  const lesson = createSampleLesson();
  lesson.masteredIds = [lesson.paragraphs[0].id]; // mark paragraph 1 as mastered, keep paragraph 2 unmastered
  lesson.paragraphs[1].vocab[0].userAdded = true;

  const fullMd = buildNotebookSourceMarkdown(lesson, { mode: 'full' });
  assert.ok(fullMd.includes(`# ${lesson.title}`));
  assert.ok(fullMd.includes('## 核心词汇与地道短语总表'));
  assert.ok(fullMd.includes('★划词收藏'));
  assert.ok(fullMd.includes('待巩固薄弱段落：§2'));
  assert.ok(fullMd.includes('✓ 已背熟'));
  assert.ok(fullMd.includes('○ 待攻克'));

  const weakMd = buildNotebookSourceMarkdown(lesson, { mode: 'weak-spots' });
  assert.ok(weakMd.includes('待攻克段落精读（共 1/2 段尚未背熟）'));
  assert.ok(!weakMd.includes('### 第 1 段'));
  assert.ok(weakMd.includes('### 第 2 段'));

  const vocabMd = buildNotebookSourceMarkdown(lesson, { mode: 'vocab-only' });
  assert.ok(vocabMd.includes('高频词汇与例句精华卡'));
  assert.ok(vocabMd.includes('例句：'));
  assert.ok(!vocabMd.includes('## 双语精读正文'));
});

test('buildNotebookSourceMarkdown handles all-mastered lessons gracefully in weak-spots mode', () => {
  const lesson = createSampleLesson();
  lesson.masteredIds = lesson.paragraphs.map((p) => p.id);
  const weakMd = buildNotebookSourceMarkdown(lesson, { mode: 'weak-spots' });
  assert.ok(weakMd.includes('你已将所有段落标为已背熟'));
  assert.ok(weakMd.includes('### 第 1 段'));
  assert.ok(weakMd.includes('### 第 2 段'));
});

test('buildMultiLessonNotebookPack merges multiple talks with clean heading hierarchy', () => {
  const l1 = createSampleLesson();
  const l2 = createSampleLesson();
  l2.id = 'lesson_second';
  l2.title = 'How AI Agents Could Change Shopping';

  const merged = buildMultiLessonNotebookPack([l1, l2], { mode: 'vocab-only' });
  assert.ok(merged.includes('共 2 篇'));
  assert.ok(merged.includes(`1. **${l1.title}**`));
  assert.ok(merged.includes('2. **How AI Agents Could Change Shopping**'));
  assert.ok(merged.includes(`## ${l1.title}`));
  assert.ok(merged.includes('## How AI Agents Could Change Shopping'));
});

test('Prompt generators produce actionable Notebook Studio & Gemini Pro coach prompts', () => {
  const lesson = createSampleLesson();
  const audioEn = buildNotebookAudioPrompt(lesson, { language: 'en-focus' });
  assert.ok(audioEn.includes('Audio Overview'));
  assert.ok(audioEn.includes('walk around'));

  const audioZh = buildNotebookAudioPrompt(lesson, { language: 'bilingual' });
  assert.ok(audioZh.includes('播客复盘'));
  assert.ok(audioZh.includes('incomprehensible'));

  const quiz = buildNotebookQuizPrompt(lesson);
  assert.ok(quiz.includes('小测验'));
  assert.ok(quiz.includes('walk around'));

  const retell = buildNotebookRetellPrompt(lesson);
  assert.ok(retell.includes('3 分钟英文复述'));

  const coachSent = buildGeminiCoachPrompt(lesson, { mode: 'sentences' });
  assert.ok(coachSent.includes('造句') || coachSent.includes('微场景'));
  assert.ok(coachSent.includes('walk around'));

  const coachRetell = buildGeminiCoachPrompt(lesson, { mode: 'retell' });
  assert.ok(coachRetell.includes('脱稿复述'));

  const coachDebate = buildGeminiCoachPrompt(lesson, { mode: 'debate' });
  assert.ok(coachDebate.includes("Coach's Corner"));

  const gemSys = buildGeminiGemInstruction('雅思 7.5+');
  assert.ok(gemSys.includes('雅思 7.5+'));
  assert.ok(gemSys.includes('Gemini Notebook'));
});

test('Gemini OpenAI-compatible preset normalizes to official chat/completions endpoint', () => {
  const ep = normalizeEndpoint(AI_PROVIDER_PRESETS.gemini.baseUrl);
  assert.equal(ep, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(normalizeEndpoint(AI_PROVIDER_PRESETS.deepseek.baseUrl), 'https://api.deepseek.com/chat/completions');
});
