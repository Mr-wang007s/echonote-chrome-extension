// DeepSeek API (OpenAI-compatible) client for bilingual organization, IPA & vocab extraction.

import { normalizeEndpoint, ensureHostPermission } from './settings.js';
import {
  chunkCuesForDeepSeek,
  alignDeepSeekChunk,
  parseLooseJson,
  dedupeAndMergeCues,
} from './transcript.js';

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getProviderLabel(settings) {
  const url = String(settings?.baseUrl || '').toLowerCase();
  if (url.includes('googleapis.com')) return 'Gemini API';
  if (url.includes('deepseek.com') || !url) return 'DeepSeek';
  return 'AI 接口';
}

async function callChatCompletion({ settings, messages, temperature = 0.25, jsonMode = true, signal }) {
  const provider = getProviderLabel(settings);
  if (!settings?.apiKey) {
    throw new Error(`请先在设置中填写 ${provider} API Key`);
  }
  const permitted = await ensureHostPermission(settings.baseUrl);
  if (!permitted) {
    throw new Error('未授予自定义 API 域名访问权限');
  }
  const endpoint = normalizeEndpoint(settings.baseUrl);
  const body = {
    model: settings.model || 'deepseek-chat',
    messages,
    temperature,
  };
  if (jsonMode) {
    body.response_format = { type: 'json_object' };
  }

  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${settings.apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      });

      if (resp.status === 429 || resp.status >= 500) {
        const errText = await resp.text().catch(() => '');
        const retryAfterSec = Number(resp.headers.get('retry-after'));
        const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(6000, Math.max(800, retryAfterSec * 1000))
          : 1000 * Math.pow(2, attempt);
        lastErr = new Error(`${provider} 接口暂时繁忙 (${resp.status}): ${errText.slice(0, 160)}`);
        await sleep(delayMs);
        continue;
      }

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        if (resp.status === 401 || resp.status === 403) {
          throw new Error(`${provider} API Key 无效或无权限 (${resp.status})`);
        }
        if (resp.status === 402) {
          throw new Error(`${provider} 账户余额不足 (402)`);
        }
        throw new Error(`${provider} 请求失败 (${resp.status}): ${errText.slice(0, 220)}`);
      }

      const data = await resp.json();
      const content = data?.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error(`${provider} 返回为空，请重试`);
      }
      return content;
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      lastErr = err;
      // Don't retry auth/billing errors
      if (/401|402|403/.test(String(err?.message))) throw err;
      if (attempt < 2) await sleep(800 * (attempt + 1));
    }
  }
  throw lastErr || new Error(`${provider} 请求失败`);
}

export async function testDeepSeekConnection(settings) {
  const content = await callChatCompletion({
    settings,
    jsonMode: true,
    temperature: 0,
    messages: [
      { role: 'system', content: 'Return JSON only: {"ok": true, "greeting": "..."}' },
      { role: 'user', content: 'Test connection. Reply with ok=true and a 3-word English encouragement.' },
    ],
  });
  const parsed = parseLooseJson(content);
  return { ok: Boolean(parsed?.ok), greeting: parsed?.greeting || 'Connected!' };
}

function buildOrganizeSystemPrompt(targetLevel, maxVocab) {
  return `你是一位经验丰富的英语精听精读编辑（风格参考经典 TED 双语精读排版）。
你的任务是把一段带编号的英语演讲字幕整理成适合「左侧视频 + 右侧双语文稿与边栏词表」反复学习背诵的结构化 JSON。

规则：
1. 校对并恢复自然流畅的英文标点、大小写与语义完整的段落分隔（每段 3～5 句，绝不能在逗号或半句话处截断分段）。保留演讲者真实的表达习惯（如 TED 口语中的自然转折），不要随意删改核心句意。
2. 为每句和每段提供地道、准确、顺口适合中文母语者精读背诵的中文翻译（每段 zh 与该段各句 zh 衔接一致；专业术语如 AI agent 译为“AI 智能体”，engagement 译为“互动率/用户黏性”）。
3. 每句必须标出对应的原始字幕编号范围 startCueId 和 endCueId（整数，来自输入的 [id]），以便点击句子精确跳转到视频时间点。
4. 为每段精选 ${maxVocab} 个最值得背诵的高价值语言点放进 vocab 数组（单词与地道短语尽量均衡搭配，例如 envision / aligned to / incentives / at play / emergence / distraction 这类演讲高频表达）：
   - kind 为 "word"（重点单词，正文将用绿色高亮）或 "phrase"（地道短语/固定搭配，正文将用蓝色高亮）。
   - term 必须与该段英文 en 中的原始写法**完全一致**（便于精确高亮匹配，例如 "at play" 而不是 "be at play in something"）。
   - 难易度面向：${targetLevel}。
   - phonetic 提供准确的国际音标（如 /ˌɪnkɒmprɪˈhensəb(ə)l/），短语可给核心连读或标准音标。
   - pos 提供简洁词性（如 adj. / n. / v. / phr.）。
   - meaning 提供结合上下文的简明中文释义（1～2 个常见意思，用逗号或分号分隔）。
5. 严格只输出合法 JSON 对象，格式如下：
{
  "paragraphs": [
    {
      "en": "完整英文段落",
      "zh": "完整中文段落",
      "sentences": [
        { "en": "英文单句", "zh": "对应中文译文", "startCueId": 0, "endCueId": 2 }
      ],
      "vocab": [
        { "term": "incomprehensible", "kind": "word", "phonetic": "/ˌɪnkɒmprɪˈhensəb(ə)l/", "pos": "adj.", "meaning": "费解的；难以理解的" },
        { "term": "walk around", "kind": "phrase", "phonetic": "/wɔːk əˈraʊnd/", "pos": "phr.", "meaning": "四处走动；绕走" }
      ]
    }
  ]
}`;
}

/**
 * Organizes raw timestamped cues into bilingual paragraphs + vocab cards using chunked DeepSeek calls.
 */
export async function organizeTranscriptWithDeepSeek({
  rawCues,
  title = '',
  settings,
  onProgress,
  signal,
}) {
  const cleanCues = dedupeAndMergeCues(rawCues);
  if (cleanCues.length === 0) {
    throw new Error('没有检测到可整理的英文字幕，请先开启 CC 字幕录制或手动粘贴文稿');
  }
  const chunks = chunkCuesForDeepSeek(cleanCues, { maxWords: 360, maxCues: 36 });
  const maxVocab = settings?.maxVocabPerParagraph || 5;
  const targetLevel = settings?.targetLevel || '六级 / 雅思核心 (CET-6 / IELTS)';
  const sysPrompt = buildOrganizeSystemPrompt(targetLevel, maxVocab);

  const allParagraphs = [];
  for (let i = 0; i < chunks.length; i++) {
    if (signal?.aborted) throw new DOMException('已取消整理', 'AbortError');
    const chunk = chunks[i];
    onProgress?.({
      current: i + 1,
      total: chunks.length,
      message: `DeepSeek 正在整理第 ${i + 1} / ${chunks.length} 段文稿与词表…`,
      paragraphsSoFar: allParagraphs.slice(),
    });

    const formattedCues = chunk.map((c) => `[${c.cueId}] ${c.text}`).join('\n');
    const userMsg = `演讲标题：${title || 'TED / English Talk'}
当前片段：第 ${i + 1}/${chunks.length} 部分
带编号的原始英文字幕：
${formattedCues}`;

    const content = await callChatCompletion({
      settings,
      jsonMode: true,
      temperature: 0.25,
      signal,
      messages: [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: userMsg },
      ],
    });

    const aligned = alignDeepSeekChunk(content, chunk, allParagraphs.length);
    allParagraphs.push(...aligned);

    onProgress?.({
      current: i + 1,
      total: chunks.length,
      message: `已完成第 ${i + 1} / ${chunks.length} 段`,
      paragraphsSoFar: allParagraphs.slice(),
    });
  }

  return allParagraphs;
}

/**
 * Explains a user-selected word or phrase in context via DeepSeek for quick glossary addition.
 */
export async function lookupWordWithDeepSeek({ term, contextSentence = '', settings }) {
  const cleanTerm = String(term || '').trim();
  if (!cleanTerm) throw new Error('请选择要查询的单词或短语');
  const content = await callChatCompletion({
    settings,
    jsonMode: true,
    temperature: 0.15,
    messages: [
      {
        role: 'system',
        content: `你是英语词典助手。只输出合法 JSON：
{"term":"原词或短语","kind":"word 或 phrase","phonetic":"/国际音标/","pos":"adj./n./v./phr.","meaning":"结合例句的简洁中文释义"}`,
      },
      {
        role: 'user',
        content: `词/短语：${cleanTerm}\n所在例句：${contextSentence || '(无上下文)'}`,
      },
    ],
  });
  const parsed = parseLooseJson(content);
  const kind = parsed?.kind === 'phrase' || cleanTerm.includes(' ') ? 'phrase' : 'word';
  return {
    term: cleanTerm,
    kind,
    phonetic: String(parsed?.phonetic || '').trim(),
    pos: String(parsed?.pos || (kind === 'phrase' ? 'phr.' : '')).trim(),
    meaning: String(parsed?.meaning || '').trim() || '（待补充释义）',
  };
}
