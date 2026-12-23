// Pure ESM transcript, subtitle parsing, alignment, highlighting, and export helpers.
// Safe to import in browser extension AND Node unit tests.

export function formatTime(seconds, showMs = false) {
  const s = Math.max(0, Number.isFinite(Number(seconds)) ? Number(seconds) : 0);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = Math.floor(s % 60);
  const ms = Math.floor((s - Math.floor(s)) * 1000);
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const core = hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
  return showMs ? `${core}.${pad(ms, 3)}` : core;
}

export function formatSrtTime(seconds) {
  const s = Math.max(0, Number.isFinite(Number(seconds)) ? Number(seconds) : 0);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = Math.floor(s % 60);
  const ms = Math.round((s - Math.floor(s)) * 1000);
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${pad(hrs)}:${pad(mins)}:${pad(secs)},${pad(ms, 3)}`;
}

export function cleanCaptionText(text) {
  return String(text || '')
    .replace(/<\/?(?:i|b|u|em|strong|font|c|span|v|ruby|rt)\b[^>]*>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\u200b/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.!?;:])/g, '$1')
    .trim();
}

export function isNoiseCaption(text) {
  const t = cleanCaptionText(text);
  if (!t) return true;
  // Stage descriptions like [Music], (Applause), ♪ ♪
  if (/^[\[\(（【][^\]\)）】]{1,24}[\]\)）】]$/.test(t)) return true;
  if (/^[♪♫\s\-–—]+$/.test(t)) return true;
  return false;
}

export function stripInlineNoise(text) {
  return cleanCaptionText(text)
    .replace(/\[(Music|Applause|Laughter|Cheering|Silence|Sighs|音乐|掌声|笑声)\]/gi, ' ')
    .replace(/[♪♫]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Parses YouTube timedtext JSON3 response into timestamped cues.
 */
export function parseYouTubeJson3(json) {
  const events = Array.isArray(json?.events) ? json.events : [];
  const cues = [];
  for (const ev of events) {
    if (!Array.isArray(ev.segs) || ev.segs.length === 0) continue;
    const raw = ev.segs.map((s) => s.utf8 || '').join('');
    const text = stripInlineNoise(raw);
    if (!text || isNoiseCaption(text)) continue;
    const start = Math.max(0, (Number(ev.tStartMs) || 0) / 1000);
    const dur = Math.max(0.4, (Number(ev.dDurationMs) || 2000) / 1000);
    cues.push({ start, end: start + dur, text });
  }
  return dedupeAndMergeCues(cues);
}

function parseTimestampToken(token) {
  const clean = token.trim().replace(',', '.');
  const parts = clean.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

/**
 * Parses SRT or WebVTT subtitles into timestamped cues.
 */
export function parseVttOrSrt(input) {
  const normalized = String(input || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues = [];
  const timeRe = /(\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3}\s*-->\s*(\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3}/;

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    if (/^(WEBVTT|NOTE|STYLE|REGION)\b/i.test(lines[0])) continue;

    const timeIdx = lines.findIndex((l) => timeRe.test(l));
    if (timeIdx === -1) continue;
    const match = lines[timeIdx].match(
      /((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3})/
    );
    if (!match) continue;
    const start = parseTimestampToken(match[1]);
    const end = Math.max(start + 0.3, parseTimestampToken(match[2]));
    const body = stripInlineNoise(lines.slice(timeIdx + 1).join(' '));
    if (!body || isNoiseCaption(body)) continue;
    cues.push({ start, end, text: body });
  }
  return dedupeAndMergeCues(cues);
}

/**
 * Parses plain pasted English text (with optional [mm:ss] timestamps per line) into cues.
 */
export function parsePlainTextTranscript(input, totalDurationSec = 0) {
  const rawLines = String(input || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  if (rawLines.length === 0) return [];

  // Check if lines carry inline timestamps like "01:23 Hello..." or "[01:23] Hello..."
  const stampedRe = /^[\[\(]?((?:\d{1,2}:)?\d{2}:\d{2})[\]\)]?\s+(.+)$/;
  const stampedCount = rawLines.filter((l) => stampedRe.test(l)).length;
  if (stampedCount >= Math.max(1, rawLines.length * 0.5)) {
    const cues = [];
    for (const line of rawLines) {
      const m = line.match(stampedRe);
      if (m) {
        cues.push({ start: parseTimestampToken(`${m[1]}.000`), end: 0, text: stripInlineNoise(m[2]) });
      } else if (cues.length > 0) {
        cues[cues.length - 1].text = `${cues[cues.length - 1].text} ${stripInlineNoise(line)}`.trim();
      }
    }
    for (let i = 0; i < cues.length; i++) {
      const next = cues[i + 1];
      if (next) cues[i].end = Math.max(cues[i].start + 1.0, next.start);
      else if (totalDurationSec > cues[i].start) cues[i].end = totalDurationSec;
      else cues[i].end = cues[i].start + Math.max(2.5, countWords(cues[i].text) * 0.42);
    }
    return dedupeAndMergeCues(cues);
  }

  // Split into sentences for even duration allocation
  const joined = rawLines.join(' ').replace(/\s{2,}/g, ' ').trim();
  const sentences = joined
    .split(/(?<=[.!?])\s+(?=[A-Z"“'(\d])/)
    .map((s) => s.trim())
    .filter(Boolean);

  const units = sentences.length > 0 ? sentences : [joined];
  const wordCounts = units.map((u) => Math.max(1, countWords(u)));
  const totalWords = wordCounts.reduce((a, b) => a + b, 0);
  const estDuration = totalDurationSec > 2 ? totalDurationSec : Math.max(6, totalWords * 0.42);

  let cursor = 0;
  return units.map((text, idx) => {
    const span = (wordCounts[idx] / totalWords) * estDuration;
    const start = Number(cursor.toFixed(2));
    cursor += span;
    const end = Number(cursor.toFixed(2));
    return { start, end: Math.max(start + 0.8, end), text };
  });
}

export function parseAnyTranscript(input, totalDurationSec = 0) {
  const trimmed = String(input || '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{') && trimmed.includes('"events"')) {
    try {
      return parseYouTubeJson3(JSON.parse(trimmed));
    } catch {
      // fall through
    }
  }
  if (/-->/.test(trimmed)) {
    return parseVttOrSrt(trimmed);
  }
  return parsePlainTextTranscript(trimmed, totalDurationSec);
}

/**
 * Deduplicates overlapping rolling YouTube auto-captions and live caption observer frames.
 */
export function dedupeAndMergeCues(rawCues) {
  const sorted = (rawCues || [])
    .map((c) => ({
      start: Math.max(0, Number(c.start) || 0),
      end: Math.max(0, Number(c.end) || 0),
      text: stripInlineNoise(c.text),
    }))
    .filter((c) => c.text && !isNoiseCaption(c.text))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const result = [];
  let lastRawNorm = '';
  for (const cue of sorted) {
    const norm = (s) => s.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ').trim();
    const curNorm = norm(cue.text);
    if (!curNorm) continue;

    const prev = result[result.length - 1];
    if (!prev) {
      result.push({
        start: Number(cue.start.toFixed(2)),
        end: Number(Math.max(cue.start + 0.5, cue.end).toFixed(2)),
        text: cue.text,
      });
      lastRawNorm = curNorm;
      continue;
    }

    const prevNorm = norm(prev.text);
    const closeInTime = cue.start - prev.end < 1.8 || cue.start <= prev.end + 0.2;

    // Identical cue repeat (compare against both trimmed prev and raw untrimmed prev frame)
    if ((curNorm === prevNorm || curNorm === lastRawNorm) && cue.start - prev.start < 8) {
      prev.end = Number(Math.max(prev.end, cue.end).toFixed(2));
      continue;
    }

    // Current cue extends previous cue (typical live rolling caption growth)
    if (closeInTime && curNorm.startsWith(prevNorm) && curNorm.length > prevNorm.length) {
      prev.text = cue.text;
      prev.end = Number(Math.max(prev.end, cue.end).toFixed(2));
      lastRawNorm = curNorm;
      continue;
    }

    // Current cue is already contained at the tail of previous cue
    if (closeInTime && (prevNorm.endsWith(curNorm) || lastRawNorm.endsWith(curNorm))) {
      prev.end = Number(Math.max(prev.end, cue.end).toFixed(2));
      continue;
    }

    // Word-level overlap trimming (e.g. prev: "a b c d", cue: "c d e f" -> "e f")
    const originalCurNorm = curNorm;
    let nextText = cue.text;
    if (closeInTime) {
      const prevWords = prev.text.split(/\s+/);
      const curWords = cue.text.split(/\s+/);
      const maxOverlap = Math.min(prevWords.length, curWords.length, 10);
      let overlap = 0;
      for (let len = maxOverlap; len >= 2; len--) {
        const tail = norm(prevWords.slice(-len).join(' '));
        const head = norm(curWords.slice(0, len).join(' '));
        if (tail && tail === head) {
          overlap = len;
          break;
        }
      }
      if (overlap > 0) {
        const trimmedText = curWords.slice(overlap).join(' ').trim();
        if (!trimmedText) {
          prev.end = Number(Math.max(prev.end, cue.end).toFixed(2));
          lastRawNorm = originalCurNorm;
          continue;
        }
        nextText = trimmedText;
      }
    }

    // Prevent harsh negative durations or overlap inversions
    const start = Number(cue.start.toFixed(2));
    const end = Number(Math.max(start + 0.45, cue.end).toFixed(2));
    if (prev.end > start && start > prev.start + 0.25) {
      prev.end = start;
    }
    result.push({ start, end, text: nextText });
    lastRawNorm = originalCurNorm;
  }
  return result;
}

/**
 * Aligns full-video cues to a recording that started at `offsetSec` and lasted `durationSec`.
 */
export function shiftCuesForRecording(cues, offsetSec = 0, durationSec = 0) {
  const offset = Math.max(0, Number(offsetSec) || 0);
  const maxEnd = durationSec > 0 ? durationSec + 2.0 : Infinity;
  return (cues || [])
    .filter((c) => c.end > offset + 0.1 && c.start < offset + maxEnd)
    .map((c) => {
      const start = Math.max(0, Number((c.start - offset).toFixed(2)));
      const end = Math.min(
        durationSec > 0 ? durationSec : c.end - offset,
        Math.max(start + 0.4, Number((c.end - offset).toFixed(2)))
      );
      return { start, end: Number(end.toFixed(2)), text: c.text };
    });
}

export function countWords(text) {
  const m = String(text || '').trim().match(/[A-Za-z0-9'’-]+/g);
  return m ? m.length : 0;
}

/**
 * Chunks cues cleanly into LLM-friendly blocks preserving global cue indices.
 */
export function chunkCuesForDeepSeek(cues, { maxWords = 380, maxCues = 40 } = {}) {
  if (!Array.isArray(cues) || cues.length === 0) return [];
  const indexed = cues.map((c, idx) => ({ ...c, cueId: idx }));
  const chunks = [];
  let cur = [];
  let words = 0;

  for (let i = 0; i < indexed.length; i++) {
    const item = indexed[i];
    const w = countWords(item.text);
    const shouldSplit =
      cur.length >= maxCues ||
      (cur.length > 0 && words + w > maxWords && /[.?!。？！"”']$/.test(cur[cur.length - 1].text)) ||
      (cur.length > 0 && words + w > maxWords * 1.35);

    if (shouldSplit) {
      chunks.push(cur);
      cur = [];
      words = 0;
    }
    cur.push(item);
    words += w;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

/**
 * Safely extracts JSON object even if wrapped in markdown fences.
 */
export function parseLooseJson(text) {
  const raw = String(text || '').trim();
  try {
    return JSON.parse(raw);
  } catch {
    // Strip markdown code fence
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      return JSON.parse(fenced[1].trim());
    }
    const first = raw.indexOf('{');
    const last = raw.lastIndexOf('}');
    if (first >= 0 && last > first) {
      return JSON.parse(raw.slice(first, last + 1));
    }
    throw new Error('模型返回内容不是合法 JSON');
  }
}

/**
 * Normalizes & timestamp-aligns DeepSeek output for a chunk against its real cue timestamps.
 */
export function alignDeepSeekChunk(rawJson, chunkCues, paragraphOffset = 0) {
  const parsed = typeof rawJson === 'string' ? parseLooseJson(rawJson) : rawJson;
  const rawParagraphs = Array.isArray(parsed?.paragraphs) ? parsed.paragraphs : [];
  if (rawParagraphs.length === 0) {
    throw new Error('DeepSeek 返回缺少 paragraphs 数组');
  }

  const cueMap = new Map(chunkCues.map((c) => [c.cueId, c]));
  const firstCue = chunkCues[0];
  const lastCue = chunkCues[chunkCues.length - 1];
  const minTime = firstCue ? firstCue.start : 0;
  const maxTime = lastCue ? Math.max(minTime + 1, lastCue.end) : 10;
  const totalSpan = Math.max(1, maxTime - minTime);

  // First pass: calculate total sentence weight for proportional fallback
  const flatWeights = rawParagraphs.map((p) => {
    const sents = Array.isArray(p.sentences) && p.sentences.length > 0
      ? p.sentences
      : [{ en: String(p.en || ''), zh: String(p.zh || '') }];
    return sents.reduce((sum, s) => sum + Math.max(1, countWords(s.en)), 0);
  });
  const totalWeight = Math.max(1, flatWeights.reduce((a, b) => a + b, 0));

  let propCursor = minTime;

  return rawParagraphs.map((p, pIdx) => {
    const rawSents = Array.isArray(p.sentences) && p.sentences.length > 0
      ? p.sentences
      : [{ en: String(p.en || ''), zh: String(p.zh || ''), startCueId: p.startCueId, endCueId: p.endCueId }];

    const sentences = rawSents
      .map((s, sIdx) => {
        const en = String(s.en || '').trim();
        const zh = String(s.zh || '').trim();
        if (!en && !zh) return null;

        const w = Math.max(1, countWords(en));
        const fallbackStart = propCursor;
        const fallbackEnd = Math.min(maxTime, propCursor + (w / totalWeight) * totalSpan);
        propCursor = fallbackEnd;

        const sId = Number.isInteger(Number(s.startCueId)) ? Number(s.startCueId) : null;
        const eId = Number.isInteger(Number(s.endCueId)) ? Number(s.endCueId) : sId;
        const startCue = sId !== null ? cueMap.get(sId) : null;
        const endCue = eId !== null ? cueMap.get(eId) : startCue;

        const start = startCue ? startCue.start : fallbackStart;
        const end = endCue ? Math.max(start + 0.5, endCue.end) : Math.max(start + 0.5, fallbackEnd);

        return {
          id: `p${paragraphOffset + pIdx}_s${sIdx}`,
          en,
          zh,
          start: Number(start.toFixed(2)),
          end: Number(end.toFixed(2)),
        };
      })
      .filter(Boolean);

    const pStart = sentences.length > 0 ? sentences[0].start : minTime;
    const pEnd = sentences.length > 0 ? sentences[sentences.length - 1].end : maxTime;

    // Normalize vocab items (green words + blue phrases)
    const seenTerms = new Set();
    const vocab = (Array.isArray(p.vocab) ? p.vocab : [])
      .map((v) => {
        const term = String(v?.term || v?.word || '').trim();
        if (!term) return null;
        const key = term.toLowerCase();
        if (seenTerms.has(key)) return null;
        seenTerms.add(key);
        const inferredKind = term.includes(' ') ? 'phrase' : 'word';
        const kind = v?.kind === 'phrase' || v?.kind === 'word' ? v.kind : inferredKind;
        return {
          term,
          kind,
          phonetic: String(v?.phonetic || v?.ipa || '').trim(),
          pos: String(v?.pos || (kind === 'phrase' ? 'phr.' : '')).trim(),
          meaning: String(v?.meaning || v?.zh || '').trim(),
        };
      })
      .filter((v) => v && v.meaning);

    return {
      id: `p${paragraphOffset + pIdx}`,
      start: Number(pStart.toFixed(2)),
      end: Number(Math.max(pStart + 0.5, pEnd).toFixed(2)),
      en: String(p.en || sentences.map((s) => s.en).join(' ')).trim(),
      zh: String(p.zh || sentences.map((s) => s.zh).join('')).trim(),
      sentences,
      vocab,
    };
  });
}

/**
 * Groups raw caption cues into sentence-aware, readable paragraphs BEFORE DeepSeek runs.
 * Preserves exact cue start/end timestamps per sentence so playback, click-to-seek,
 * single-sentence loop (R), and auto-pause align to complete thoughts instead of mid-phrase cuts.
 */
export function buildUntranslatedParagraphs(cues, options = {}) {
  // Support legacy numeric signature buildUntranslatedParagraphs(cues, 5)
  const opts = typeof options === 'number'
    ? { maxSentencesPerParagraph: 4, maxWordsPerParagraph: 95 }
    : options;
  const maxSents = opts.maxSentencesPerParagraph || 4;
  const maxWords = opts.maxWordsPerParagraph || 95;
  const softMaxWordsSingleSent = 55;

  const list = dedupeAndMergeCues(cues);
  if (list.length === 0) return [];

  const abbrevRe = /\b(?:Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|vs|etc|e\.g|i\.e|U\.S|U\.K|No|Fig|Inc|Ltd)\.$/i;
  const sentEndRe = /([.?!]["”’')\]】]*)\s+/g;

  // Step 1: Split cues that contain multiple sentences into atomic timed pieces,
  // while keeping mid-sentence cue text tagged with its original start/end.
  const pieces = [];
  for (const cue of list) {
    const text = cue.text.trim();
    if (!text) continue;
    const totalW = Math.max(1, countWords(text));
    const span = Math.max(0.4, cue.end - cue.start);

    const splits = [];
    let last = 0;
    sentEndRe.lastIndex = 0;
    let m;
    while ((m = sentEndRe.exec(text)) !== null) {
      const endPos = m.index + m[1].length;
      const head = text.slice(last, endPos).trim();
      if (head && !abbrevRe.test(head)) {
        splits.push(head);
        last = m.index + m[0].length;
      }
    }
    const tail = text.slice(last).trim();
    if (tail) splits.push(tail);

    if (splits.length <= 1) {
      pieces.push({ start: cue.start, end: cue.end, text });
    } else {
      let cursor = cue.start;
      for (const seg of splits) {
        const w = Math.max(1, countWords(seg));
        const dur = (w / totalW) * span;
        const pStart = Number(cursor.toFixed(2));
        cursor += dur;
        const pEnd = Number(Math.max(pStart + 0.4, Math.min(cue.end, cursor)).toFixed(2));
        pieces.push({ start: pStart, end: pEnd, text: seg });
      }
    }
  }

  // Step 2: Merge pieces into complete sentences ending at ., ?, or !
  const sentences = [];
  let buf = [];
  const flushBuf = () => {
    if (buf.length === 0) return;
    const mergedText = buf.map((x) => x.text).join(' ').replace(/\s{2,}/g, ' ').trim();
    if (mergedText) {
      sentences.push({
        start: buf[0].start,
        end: Math.max(buf[0].start + 0.45, buf[buf.length - 1].end),
        en: mergedText,
        zh: '',
      });
    }
    buf = [];
  };

  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    buf.push(piece);
    const endsSentence = /[.?!]["”’')\]】]*$/.test(piece.text) && !abbrevRe.test(piece.text);
    const bufWords = buf.reduce((s, x) => s + countWords(x.text), 0);
    const nextPause = i < pieces.length - 1 ? pieces[i + 1].start - piece.end : 0;

    if (endsSentence || nextPause >= 2.2 || (bufWords >= softMaxWordsSingleSent && /[,;:—–]$/.test(piece.text))) {
      flushBuf();
    }
  }
  flushBuf();

  // Step 3: Group complete sentences into balanced paragraphs
  const paragraphs = [];
  let pSents = [];
  let pWords = 0;

  const flushPara = () => {
    if (pSents.length === 0) return;
    const pIdx = paragraphs.length;
    const indexedSents = pSents.map((s, sIdx) => ({
      id: `p${pIdx}_s${sIdx}`,
      en: s.en,
      zh: '',
      start: Number(s.start.toFixed(2)),
      end: Number(s.end.toFixed(2)),
    }));
    paragraphs.push({
      id: `p${pIdx}`,
      start: indexedSents[0].start,
      end: indexedSents[indexedSents.length - 1].end,
      en: indexedSents.map((s) => s.en).join(' '),
      zh: '',
      sentences: indexedSents,
      vocab: [],
    });
    pSents = [];
    pWords = 0;
  };

  for (let i = 0; i < sentences.length; i++) {
    const s = sentences[i];
    const w = countWords(s.en);
    const gapFromPrev = pSents.length > 0 ? s.start - pSents[pSents.length - 1].end : 0;
    const shouldBreak =
      pSents.length > 0 &&
      (pSents.length >= maxSents || pWords + w > maxWords || gapFromPrev >= 3.2);
    if (shouldBreak) flushPara();
    pSents.push(s);
    pWords += w;
  }
  flushPara();

  // Step 4: Merge tiny trailing orphan fragment (< 14 words, no terminal sentence punctuation) into previous paragraph
  if (paragraphs.length >= 2) {
    const last = paragraphs[paragraphs.length - 1];
    const prev = paragraphs[paragraphs.length - 2];
    const lastWords = countWords(last.en);
    const prevWords = countWords(prev.en);
    if (lastWords < 14 && prevWords < 120) {
      const pIdx = paragraphs.length - 2;
      const mergedSents = [...prev.sentences, ...last.sentences].map((s, sIdx) => ({
        ...s,
        id: `p${pIdx}_s${sIdx}`,
      }));
      prev.sentences = mergedSents;
      prev.en = mergedSents.map((s) => s.en).join(' ');
      prev.end = mergedSents[mergedSents.length - 1].end;
      paragraphs.pop();
    }
  }

  return paragraphs;
}

export function sanitizeFilename(name, maxLen = 64) {
  const cleaned = String(name || 'EchoNote')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return 'EchoNote';
  if (cleaned.length <= maxLen) return cleaned;
  const sliced = cleaned.slice(0, maxLen);
  const lastSep = sliced.lastIndexOf('_');
  return (lastSep > maxLen * 0.55 ? sliced.slice(0, lastSep) : sliced).replace(/_+$/g, '');
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildFlexibleTermPattern(term) {
  // Match straight or curly apostrophes interchangeably (we're == we’re) and hyphen/space flexibility
  return escapeRegExp(term.trim()).replace(/['’]/g, "['’]");
}

/**
 * Splits English text safely into plain & vocab-highlighted segments (longest match first, no overlaps).
 */
export function tokenizeHighlightedSegments(text, vocabList) {
  const source = String(text || '');
  if (!source || !Array.isArray(vocabList) || vocabList.length === 0) {
    return [{ text: source, vocab: null }];
  }

  const normalizeKey = (s) => s.trim().toLowerCase().replace(/’/g, "'");
  const sorted = [...vocabList]
    .filter((v) => v && v.term && v.term.trim())
    .sort((a, b) => b.term.length - a.term.length);

  if (sorted.length === 0) return [{ text: source, vocab: null }];

  const mapByLower = new Map(sorted.map((v) => [normalizeKey(v.term), v]));
  const patternParts = sorted.map((v) => {
    const flex = buildFlexibleTermPattern(v.term);
    return `(?<![A-Za-z0-9'’])${flex}(?![A-Za-z0-9'’])`;
  });

  const re = new RegExp(`(${patternParts.join('|')})`, 'gi');
  const parts = [];
  let lastIndex = 0;
  let match;
  while ((match = re.exec(source)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ text: source.slice(lastIndex, match.index), vocab: null });
    }
    const matched = match[0];
    parts.push({ text: matched, vocab: mapByLower.get(normalizeKey(matched)) || null });
    lastIndex = match.index + matched.length;
  }
  if (lastIndex < source.length) {
    parts.push({ text: source.slice(lastIndex), vocab: null });
  }
  return parts;
}

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// -----------------------------------------------------------------------------
// Exporters: Markdown, SRT, Anki TSV, Standalone Printable HTML
// -----------------------------------------------------------------------------

export function exportMarkdown(lesson) {
  const lines = [];
  lines.push(`# ${lesson.title || 'Untitled Talk'}`);
  if (lesson.channel) lines.push(`> 来源：${lesson.channel}`);
  if (lesson.sourceUrl) lines.push(`> 链接：${lesson.sourceUrl}`);
  if (lesson.duration) lines.push(`> 时长：${formatTime(lesson.duration)}`);
  lines.push('');

  for (const [i, p] of (lesson.paragraphs || []).entries()) {
    lines.push(`## 第 ${i + 1} 段 · ${formatTime(p.start)} – ${formatTime(p.end)}`);
    lines.push('');
    lines.push(p.en || '');
    lines.push('');
    if (p.zh) {
      lines.push(p.zh);
      lines.push('');
    }
    if (Array.isArray(p.vocab) && p.vocab.length > 0) {
      lines.push('**核心词汇与短语：**');
      for (const v of p.vocab) {
        const tag = v.kind === 'phrase' ? '短语' : '词汇';
        const ipa = v.phonetic ? ` \`${v.phonetic}\`` : '';
        const pos = v.pos ? ` *${v.pos}*` : '';
        lines.push(`- [${tag}] **${v.term}**${ipa}${pos} ${v.meaning}`);
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

export function exportSrt(lesson, mode = 'bilingual') {
  const blocks = [];
  let idx = 1;
  for (const p of lesson.paragraphs || []) {
    const sents = Array.isArray(p.sentences) && p.sentences.length > 0
      ? p.sentences
      : [{ en: p.en, zh: p.zh, start: p.start, end: p.end }];
    for (const s of sents) {
      const start = formatSrtTime(s.start);
      const end = formatSrtTime(Math.max(s.start + 0.5, s.end));
      let body = '';
      if (mode === 'en') body = s.en || '';
      else if (mode === 'zh') body = s.zh || s.en || '';
      else body = [s.en, s.zh].filter(Boolean).join('\n');
      blocks.push(`${idx}\n${start} --> ${end}\n${body}`);
      idx += 1;
    }
  }
  return blocks.join('\n\n') + '\n';
}

export function exportAnkiTsv(lesson) {
  const clean = (s) => String(s || '').replace(/\t|\r|\n/g, ' ').trim();
  const rows = [];
  const seen = new Set();
  for (const p of lesson.paragraphs || []) {
    for (const v of p.vocab || []) {
      const key = v.term.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const context = (p.sentences || []).find((s) =>
        (s.en || '').toLowerCase().includes(key)
      );
      const front = `${clean(v.term)}${v.phonetic ? ` [${clean(v.phonetic)}]` : ''}`;
      const back = `${clean(v.pos)} ${clean(v.meaning)}`.trim();
      const example = context ? `${clean(context.en)}<br>${clean(context.zh)}` : clean(p.en);
      rows.push(`${front}\t${back}\t${example}\t${clean(lesson.title || 'EchoNote')}`);
    }
  }
  return rows.join('\n');
}

export function exportStandaloneHtml(lesson) {
  const hasAnyVocab = (lesson.paragraphs || []).some((p) => Array.isArray(p.vocab) && p.vocab.length > 0);
  const hasAnyZh = (lesson.paragraphs || []).some((p) => Boolean(p.zh));
  const wordCount = (lesson.paragraphs || []).reduce((n, p) => n + (p.vocab || []).filter((v) => v.kind !== 'phrase').length, 0);
  const phraseCount = (lesson.paragraphs || []).reduce((n, p) => n + (p.vocab || []).filter((v) => v.kind === 'phrase').length, 0);

  const paragraphsHtml = (lesson.paragraphs || [])
    .map((p, idx) => {
      const segs = tokenizeHighlightedSegments(p.en || '', p.vocab || [])
        .map((seg) => {
          if (!seg.vocab) return escapeHtml(seg.text);
          const cls = seg.vocab.kind === 'phrase' ? 'hl-phrase' : 'hl-word';
          return `<mark class="${cls}">${escapeHtml(seg.text)}</mark>`;
        })
        .join('');
      const vocabHtml = (p.vocab || [])
        .map((v) => {
          const cls = v.kind === 'phrase' ? 'hl-phrase' : 'hl-word';
          return `<div class="vocab-item">
            <span class="vocab-badge ${cls}">${escapeHtml(v.term)}</span>
            ${v.phonetic ? `<div class="vocab-ipa">${escapeHtml(v.phonetic)}</div>` : ''}
            <div class="vocab-mean">${v.pos ? `<em>${escapeHtml(v.pos)}</em> ` : ''}${escapeHtml(v.meaning)}</div>
          </div>`;
        })
        .join('');
      const rowCls = hasAnyVocab ? 'para-row' : 'para-row no-vocab';
      const asideHtml = hasAnyVocab ? `<aside class="para-vocab">${vocabHtml}</aside>` : '';
      return `<section class="${rowCls}">
        <div class="para-main">
          <div class="para-meta">§${idx + 1} · ${formatTime(p.start)} – ${formatTime(p.end)}</div>
          <p class="en">${segs}</p>
          ${p.zh ? `<p class="zh">${escapeHtml(p.zh)}</p>` : ''}
        </div>
        ${asideHtml}
      </section>`;
    })
    .join('\n');

  const safeHref = /^https?:\/\//i.test(String(lesson.sourceUrl || '')) ? lesson.sourceUrl : '';
  const metaParts = [
    lesson.channel ? escapeHtml(lesson.channel) : '',
    lesson.duration ? formatTime(lesson.duration) : '',
    safeHref ? `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">原视频链接 ↗</a>` : '',
  ].filter(Boolean).join(' · ');

  const legendHtml = hasAnyVocab
    ? `<div class="legend"><span class="vocab-badge hl-word">重点单词 ${wordCount}</span> <span class="vocab-badge hl-phrase">地道短语 ${phraseCount}</span></div>`
    : `<div class="notice-inline">当前精读稿仅含英文原文（在插件中点击「DeepSeek 整理」后重新导出，即可生成中文翻译、音标与绿色/蓝色词表）。</div>`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(lesson.title || 'EchoNote 演讲精读稿')}</title>
<style>
  body { margin: 0; background: #efe6d5; color: #1f1b16; font-family: Georgia, "Songti SC", "Noto Serif SC", serif; }
  .toolbar { position: sticky; top: 0; z-index: 10; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; max-width: 920px; margin: 16px auto 0; padding: 9px 14px; background: #17342b; color: #f6efe2; border-radius: 9px; font-family: system-ui, -apple-system, sans-serif; font-size: 12.5px; box-shadow: 0 6px 18px rgba(20,30,24,.16); }
  .tb-group { display: flex; gap: 6px; flex-wrap: wrap; }
  .tb-btn { border: 1px solid rgba(246,239,226,.24); background: rgba(255,255,255,.08); color: #f6efe2; padding: 4px 10px; border-radius: 5px; cursor: pointer; font-size: 12px; }
  .tb-btn.active { background: #cbe6be; color: #17342b; border-color: #cbe6be; font-weight: 600; }
  .sheet { max-width: 920px; margin: 14px auto 36px; padding: 36px 44px; background: #f8f2e6; border: 1px solid #d9ccb6; border-radius: 4px; box-shadow: 0 12px 36px rgba(40,30,15,.08); }
  header { border-bottom: 2px solid #2b241c; padding-bottom: 14px; margin-bottom: 20px; }
  h1 { margin: 0 0 8px; font-size: 24px; line-height: 1.3; }
  .meta { font-size: 13px; color: #6c5f4e; font-family: system-ui, sans-serif; }
  .meta a { color: #1e5640; text-decoration: none; }
  .meta a:hover { text-decoration: underline; }
  .legend { margin-top: 10px; display: flex; gap: 8px; flex-wrap: wrap; font-family: system-ui, sans-serif; font-size: 11.5px; }
  .notice-inline { margin-top: 10px; padding: 8px 11px; border-radius: 6px; background: #f5e5c7; color: #6a4011; font-family: system-ui, sans-serif; font-size: 12px; }
  .para-row { display: grid; grid-template-columns: 1fr 206px; gap: 22px; padding: 16px 0; border-bottom: 1px solid rgba(110,92,68,.18); break-inside: avoid; }
  .para-row.no-vocab { grid-template-columns: 1fr; }
  .para-row:last-child { border-bottom: none; }
  .para-meta { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 11px; color: #8c7b64; margin-bottom: 6px; letter-spacing: .04em; }
  .en { margin: 0 0 10px; font-size: 17px; line-height: 1.66; color: #1d1914; }
  .zh { margin: 0; font-size: 14.5px; line-height: 1.72; color: #473f34; cursor: pointer; }
  .para-vocab { border-left: 1px solid rgba(110,92,68,.24); padding-left: 16px; display: flex; flex-direction: column; gap: 12px; }
  .vocab-badge { display: inline-block; padding: 1px 6px; border-radius: 3px; font-weight: 600; font-size: 12.5px; line-height: 1.35; }
  .hl-word { background: #cbe6be; color: #1d2c19; padding: 0 2px; border-radius: 3px; }
  .hl-phrase { background: #c9e2f5; color: #172a3a; padding: 0 2px; border-radius: 3px; }
  .vocab-ipa { font-family: system-ui, sans-serif; font-size: 11.5px; color: #6b6154; margin-top: 2px; }
  .vocab-mean { font-size: 12.5px; color: #2f2820; margin-top: 2px; line-height: 1.45; }
  .vocab-mean em { color: #5c4e3e; }
  body.mode-hide-zh .zh:not(.rev) { filter: blur(5px); user-select: none; }
  body.mode-hide-en .en:not(.rev) { filter: blur(5px); user-select: none; cursor: pointer; }
  body.mode-cloze mark:not(.rev) { color: transparent !important; background: #dfd3bc !important; border-bottom: 1.5px solid #8a755b; cursor: pointer; user-select: none; }
  @media (max-width: 720px) {
    .sheet { padding: 22px 18px; margin: 10px; }
    .para-row { grid-template-columns: 1fr; }
    .para-vocab { border-left: none; border-top: 1px dashed rgba(110,92,68,.24); padding-left: 0; padding-top: 10px; flex-direction: row; flex-wrap: wrap; }
  }
  @media print {
    body { background: #fff; }
    .toolbar, .notice-inline { display: none !important; }
    .sheet { margin: 0; border: none; box-shadow: none; max-width: none; padding: 14px 18px; }
    .zh, .en, mark { filter: none !important; color: inherit !important; }
  }
</style>
</head>
<body>
  <div class="toolbar">
    <div class="tb-group">
      <button class="tb-btn active" data-m="bilingual">双语对照</button>
      ${hasAnyZh ? '<button class="tb-btn" data-m="hide-zh">遮盖中文</button>' : ''}
      <button class="tb-btn" data-m="hide-en">遮盖英文</button>
      ${hasAnyVocab ? '<button class="tb-btn" data-m="cloze">挖空高亮词</button>' : ''}
    </div>
    <button class="tb-btn" onclick="window.print()">打印 / 保存 PDF</button>
  </div>
  <main class="sheet">
    <header>
      <h1>${escapeHtml(lesson.title || 'EchoNote 演讲精读稿')}</h1>
      <div class="meta">${metaParts}</div>
      ${legendHtml}
    </header>
    ${paragraphsHtml}
  </main>
  <script>
    document.querySelectorAll('[data-m]').forEach(function(btn){
      btn.addEventListener('click', function(){
        document.body.className = btn.dataset.m === 'bilingual' ? '' : 'mode-' + btn.dataset.m;
        document.querySelectorAll('[data-m]').forEach(function(b){ b.classList.toggle('active', b === btn); });
        document.querySelectorAll('.rev').forEach(function(el){ el.classList.remove('rev'); });
      });
    });
    document.addEventListener('click', function(e){
      var zh = e.target.closest('.zh');
      if (zh && document.body.classList.contains('mode-hide-zh')) zh.classList.toggle('rev');
      var en = e.target.closest('.en');
      if (en && document.body.classList.contains('mode-hide-en')) en.classList.toggle('rev');
      if (e.target.tagName === 'MARK' && document.body.classList.contains('mode-cloze')) e.target.classList.toggle('rev');
    });
  </script>
</body>
</html>`;
}
