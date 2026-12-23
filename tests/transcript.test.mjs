import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatTime,
  parseYouTubeJson3,
  parseVttOrSrt,
  parsePlainTextTranscript,
  dedupeAndMergeCues,
  shiftCuesForRecording,
  chunkCuesForDeepSeek,
  alignDeepSeekChunk,
  buildUntranslatedParagraphs,
  sanitizeFilename,
  tokenizeHighlightedSegments,
  exportMarkdown,
  exportSrt,
  exportAnkiTsv,
  exportStandaloneHtml,
} from '../lib/transcript.js';
import { patchWebmDuration } from '../lib/db.js';
import { createSampleLesson } from '../lib/sample-lesson.js';

test('formatTime handles seconds, minutes, hours', () => {
  assert.equal(formatTime(0), '00:00');
  assert.equal(formatTime(75.4), '01:15');
  assert.equal(formatTime(3661), '1:01:01');
  assert.equal(formatTime(12.345, true), '00:12.345');
});

test('parseYouTubeJson3 extracts speech cues and strips noise tags', () => {
  const sample = {
    events: [
      { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: '[Music]' }] },
      { tStartMs: 2000, dDurationMs: 3200, segs: [{ utf8: 'Hello ' }, { utf8: 'everyone.' }] },
      { tStartMs: 5200, dDurationMs: 2800, segs: [{ utf8: '[Applause] Welcome back!' }] },
    ],
  };
  const cues = parseYouTubeJson3(sample);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, 'Hello everyone.');
  assert.equal(cues[0].start, 2);
  assert.equal(cues[1].text, 'Welcome back!');
});

test('parseVttOrSrt parses both WebVTT and SRT cleanly', () => {
  const vtt = `WEBVTT

00:00:01.000 --> 00:00:03.500
My 12-year-old self wouldn't
just find this <i>incomprehensible</i>.

00:00:04.000 --> 00:00:06.200
It was unknowable.`;
  const resVtt = parseVttOrSrt(vtt);
  assert.equal(resVtt.length, 2);
  assert.equal(resVtt[0].text, "My 12-year-old self wouldn't just find this incomprehensible.");
  assert.equal(resVtt[1].start, 4);

  const srt = `1\r\n00:01:02,100 --> 00:01:05,300\r\nWalk around with smartphones.\r\n\r\n2\r\n00:01:05,400 --> 00:01:08,000\r\nSimple test.`;
  const resSrt = parseVttOrSrt(srt);
  assert.equal(resSrt.length, 2);
  assert.equal(resSrt[0].start, 62.1);
  assert.equal(resSrt[1].text, 'Simple test.');
});

test('parsePlainTextTranscript handles timestamped lines and plain prose', () => {
  const stamped = parsePlainTextTranscript('[00:10] First line.\n[00:25] Second line.', 40);
  assert.equal(stamped.length, 2);
  assert.equal(stamped[0].start, 10);
  assert.equal(stamped[0].end, 25);
  assert.equal(stamped[1].end, 40);

  const prose = parsePlainTextTranscript('I tell you the story today. It was unknowable.', 10);
  assert.equal(prose.length, 2);
  assert.equal(prose[0].start, 0);
  assert.ok(prose[1].end >= 9.9);
});

test('dedupeAndMergeCues collapses rolling auto-captions and trims overlaps', () => {
  const raw = [
    { start: 0, end: 1.5, text: 'we did not have' },
    { start: 0.9, end: 2.5, text: 'we did not have podcasts' },
    { start: 2.6, end: 4.0, text: 'not have podcasts when I graduated' },
    { start: 4.0, end: 5.0, text: 'not have podcasts when I graduated' },
  ];
  const merged = dedupeAndMergeCues(raw);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].text, 'we did not have podcasts');
  assert.equal(merged[1].text, 'when I graduated');
});

test('shiftCuesForRecording aligns cues relative to recording start offset', () => {
  const full = [
    { start: 0, end: 5, text: 'Intro before rec' },
    { start: 10, end: 15, text: 'First recorded cue' },
    { start: 15, end: 22, text: 'Second cue' },
    { start: 30, end: 35, text: 'After stop' },
  ];
  const shifted = shiftCuesForRecording(full, 10, 12);
  assert.equal(shifted.length, 2);
  assert.equal(shifted[0].start, 0);
  assert.equal(shifted[0].end, 5);
  assert.equal(shifted[1].start, 5);
  assert.equal(shifted[1].end, 12);
});

test('chunkCuesForDeepSeek & alignDeepSeekChunk preserve exact cue timestamps', () => {
  const cues = Array.from({ length: 12 }, (_, i) => ({
    start: i * 3,
    end: i * 3 + 2.8,
    text: `Sentence number ${i} ends cleanly.`,
  }));
  const chunks = chunkCuesForDeepSeek(cues, { maxWords: 20, maxCues: 5 });
  assert.ok(chunks.length >= 3);
  assert.equal(chunks[0][0].cueId, 0);

  const mockReply = `\`\`\`json
  {
    "paragraphs": [
      {
        "en": "Sentence number 0 ends cleanly. Sentence number 1 ends cleanly.",
        "zh": "第0句结束。第1句结束。",
        "sentences": [
          { "en": "Sentence number 0 ends cleanly.", "zh": "第0句结束。", "startCueId": 0, "endCueId": 0 },
          { "en": "Sentence number 1 ends cleanly.", "zh": "第1句结束。" }
        ],
        "vocab": [
          { "term": "cleanly", "kind": "word", "phonetic": "/ˈkliːnli/", "pos": "adv.", "meaning": "利落地" }
        ]
      }
    ]
  }
  \`\`\``;
  const aligned = alignDeepSeekChunk(mockReply, chunks[0], 0);
  assert.equal(aligned.length, 1);
  assert.equal(aligned[0].sentences[0].start, 0);
  assert.equal(aligned[0].sentences[0].end, 2.8);
  assert.ok(aligned[0].sentences[1].start >= 0);
  assert.equal(aligned[0].vocab[0].term, 'cleanly');
});

test('tokenizeHighlightedSegments matches longest phrases first with strict word boundaries', () => {
  const vocab = [
    { term: 'walk', kind: 'word', meaning: '走' },
    { term: 'walk around', kind: 'phrase', meaning: '四处走动' },
    { term: 'pod', kind: 'word', meaning: '豆荚' },
  ];
  const segs = tokenizeHighlightedSegments("We didn't walk around with podcasts.", vocab);
  const hits = segs.filter((s) => s.vocab).map((s) => ({ text: s.text, kind: s.vocab.kind }));
  assert.deepEqual(hits, [{ text: 'walk around', kind: 'phrase' }]);
});

test('exporters escape HTML and generate valid Markdown, SRT, and Anki TSV', () => {
  const lesson = createSampleLesson();
  lesson.title = 'Test <Script> & "Quotes"';
  const html = exportStandaloneHtml(lesson);
  assert.ok(!html.includes('<Script>'));
  assert.ok(html.includes('&lt;Script&gt;'));
  assert.ok(html.includes('hl-word'));
  assert.ok(html.includes('hl-phrase'));

  const md = exportMarkdown(lesson);
  assert.ok(md.includes('incomprehensible'));
  assert.ok(md.includes('walk around'));

  const srt = exportSrt(lesson, 'bilingual');
  assert.ok(srt.includes('00:00:00,000 --> 00:00:08,600'));

  const tsv = exportAnkiTsv(lesson);
  assert.equal(tsv.split('\n').length, 5);
  assert.ok(tsv.includes('incomprehensible'));
});

test('patchWebmDuration inserts Duration element inside Segment Info on unknown-size WebM', async () => {
  // Minimal synthetic WebM header: EBML (id 1A45DFA3, size 1) + Segment (18538067, unknown size) + Info (1549A966, size 5, TimecodeScale=1000000)
  const raw = new Uint8Array([
    0x1a, 0x45, 0xdf, 0xa3, 0x81, 0x00,
    0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0x15, 0x49, 0xa9, 0x66, 0x86, // Info, size 6
    0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40, // TimecodeScale 1,000,000 ns (1ms)
    0x1f, 0x43, 0xb6, 0x75, // fake Cluster marker right after Info
  ]);
  // Fix Info size byte to 7 (exact size of TimecodeScale element)
  raw[22] = 0x87;
  const inputBlob = new Blob([raw], { type: 'video/webm' });
  const patched = await patchWebmDuration(inputBlob, 58000);
  assert.equal(patched.size, inputBlob.size + 11);

  const out = new Uint8Array(await patched.arrayBuffer());
  assert.equal(out[22], 0x80 | (7 + 11)); // Info size bumped cleanly
  assert.equal(out[30], 0x44);
  assert.equal(out[31], 0x89);
  assert.equal(out[32], 0x88);
  const durMs = new DataView(out.buffer).getFloat64(33, false);
  assert.equal(durMs, 58000);
  // Ensure trailing Cluster marker remained untouched right after Duration element
  assert.deepEqual(Array.from(out.slice(41, 45)), [0x1f, 0x43, 0xb6, 0x75]);
});

test('buildUntranslatedParagraphs merges mid-sentence TED cues and orphan stubs cleanly', () => {
  const cues = [
    { start: 0, end: 12, text: 'Sixteen years ago, when we created Siri, we envisioned a personal AI. Siri worked only for you. It never tried to sell you anything,' },
    { start: 12, end: 24, text: "and it could be trusted for your benefit. And it still does. Now today, we're hearing about a whole new wave of AI agents" },
    { start: 24, end: 42, text: 'that promise to do wonderful things. What does it mean to be aligned to your needs?' },
    { start: 42, end: 52, text: 'Well remember what we learned from social media.' },
    { start: 52, end: 64, text: 'E-commerce is driven by advertising, such as Google and Dr. Smith,' },
    { start: 64, end: 70, text: 'is to attract users and offer them distractions,' },
  ];
  const paras = buildUntranslatedParagraphs(cues);
  assert.ok(paras.length >= 2);
  // Every paragraph before the last must end cleanly at a sentence boundary (no comma / mid-clause cut!)
  for (let i = 0; i < paras.length - 1; i++) {
    assert.match(paras[i].en, /[.?!]$/, `Paragraph ${i} ended mid-sentence: ${paras[i].en}`);
  }
  // Orphan trailing 8-word fragment merged into previous paragraph
  assert.ok(paras[paras.length - 1].en.includes('offer them distractions,'));
  assert.ok(paras[paras.length - 1].en.includes('Dr. Smith'));
});

test('sanitizeFilename removes triple underscores and avoids mid-word truncation', () => {
  const name = sanitizeFilename('How AI Agents Could Change Online Shopping | Tom Gruber | TED', 64);
  assert.ok(!name.includes('___'));
  assert.ok(!name.endsWith('_'));
  assert.equal(name, 'How_AI_Agents_Could_Change_Online_Shopping_Tom_Gruber_TED');
});

test('tokenizeHighlightedSegments matches curly and straight apostrophes interchangeably', () => {
  const vocab = [{ term: "we're", kind: 'phrase', meaning: '我们正在' }];
  const segs = tokenizeHighlightedSegments('Well today we’re seeing new AI agents.', vocab);
  const hits = segs.filter((s) => s.vocab).map((s) => s.text);
  assert.deepEqual(hits, ['we’re']);
});

test('exportStandaloneHtml collapses blank vocab margin and adds interactive recitation bar', () => {
  const rawLesson = {
    title: 'How AI Agents Could Change Online Shopping | Tom Gruber | TED',
    channel: 'TED',
    sourceUrl: 'https://www.youtube.com/watch?v=U4C3aJNQ1wI',
    duration: 117,
    paragraphs: [
      { id: 'p0', start: 0, end: 12, en: 'Sixteen years ago, we created Siri.', zh: '', sentences: [], vocab: [] },
    ],
  };
  const html = exportStandaloneHtml(rawLesson);
  assert.ok(html.includes('para-row no-vocab'));
  assert.ok(!html.includes('<aside class="para-vocab">'));
  assert.ok(html.includes('href="https://www.youtube.com/watch?v=U4C3aJNQ1wI"'));
  assert.ok(html.includes('data-m="hide-en"'));
  assert.ok(html.includes('DeepSeek 整理'));
});
