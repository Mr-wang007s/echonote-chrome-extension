// Built-in sample lesson so users can explore the exact split-screen layout & recitation tools immediately.

export const SAMPLE_LESSON_ID = 'sample_ted_future_self';

export function createSampleLesson() {
  const paragraphs = [
    {
      id: 'p0',
      start: 0,
      end: 24.5,
      en: "I tell you the story today, because four decades later, I don't really consider myself a soccer fan anymore. Today, my sports fandom is tuned to another kind of football. Now my 12-year-old self wouldn't just find this incomprehensible. My 12-year-old self would see this as a betrayal.",
      zh: '我今天给你们讲这个故事，是因为四十年后，我已经不再是一个足球粉丝了。如今，我的体育兴趣已经转向了另一种足球（美式足球）。12 岁的我不仅会觉得无法理解。12 岁的我会把这视作背叛。',
      sentences: [
        {
          id: 'p0_s0',
          start: 0,
          end: 8.6,
          en: "I tell you the story today, because four decades later, I don't really consider myself a soccer fan anymore.",
          zh: '我今天给你们讲这个故事，是因为四十年后，我已经不再是一个足球粉丝了。',
        },
        {
          id: 'p0_s1',
          start: 8.6,
          end: 13.8,
          en: 'Today, my sports fandom is tuned to another kind of football.',
          zh: '如今，我的体育兴趣已经转向了另一种足球（美式足球）。',
        },
        {
          id: 'p0_s2',
          start: 13.8,
          end: 19.6,
          en: "Now my 12-year-old self wouldn't just find this incomprehensible.",
          zh: '12 岁的我不仅会觉得无法理解。',
        },
        {
          id: 'p0_s3',
          start: 19.6,
          end: 24.5,
          en: 'My 12-year-old self would see this as a betrayal.',
          zh: '12 岁的我会把这视作背叛。',
        },
      ],
      vocab: [
        {
          term: 'incomprehensible',
          kind: 'word',
          phonetic: '/ɪnˌkɒmprɪˈhensəb(ə)l/',
          pos: 'adj.',
          meaning: '费解的；难以理解的',
        },
        {
          term: 'betrayal',
          kind: 'word',
          phonetic: '/bɪˈtreɪəl/',
          pos: 'n.',
          meaning: '背叛，出卖',
        },
      ],
    },
    {
      id: 'p1',
      start: 24.5,
      end: 58.0,
      en: 'Now you might say we all change from the time we are 12, so let me fast-forward a decade. When I was 22, I was a freshly minted electronics engineer in southern India. I had no idea that three decades later, I would be living in the United States, that I would be a journalist, and that I would be the host of a podcast called "Hidden Brain." It\'s a show about human behavior and how to apply psychological science to our lives. Now we didn\'t have podcasts when I graduated from college. We didn\'t walk around with smartphones in our pockets. So my future was not just unknown; it was unknowable.',
      zh: '你可能会说，我们都和 12 岁的时候不一样了。那让我快进个十年。我 22 岁的时候，是印度南部一名刚毕业的电子工程师。我根本不知道三十年后，我会住在美国，成为一位记者，并成为播客《隐秘的大脑》的主持人。这是一个有关人类行为和如何把心理学应用到生活中的播客。我们毕业的那时候，我们都还没有播客。手机也还没有普及。所以我的未来不仅仅是未知，而是“不可知”。',
      sentences: [
        {
          id: 'p1_s0',
          start: 24.5,
          end: 30.2,
          en: 'Now you might say we all change from the time we are 12, so let me fast-forward a decade.',
          zh: '你可能会说，我们都和 12 岁的时候不一样了。那让我快进个十年。',
        },
        {
          id: 'p1_s1',
          start: 30.2,
          end: 35.4,
          en: 'When I was 22, I was a freshly minted electronics engineer in southern India.',
          zh: '我 22 岁的时候，是印度南部一名刚毕业的电子工程师。',
        },
        {
          id: 'p1_s2',
          start: 35.4,
          end: 44.2,
          en: 'I had no idea that three decades later, I would be living in the United States, that I would be a journalist, and that I would be the host of a podcast called "Hidden Brain."',
          zh: '我根本不知道三十年后，我会住在美国，成为一位记者，并成为播客《隐秘的大脑》的主持人。',
        },
        {
          id: 'p1_s3',
          start: 44.2,
          end: 48.6,
          en: "It's a show about human behavior and how to apply psychological science to our lives.",
          zh: '这是一个有关人类行为和如何把心理学应用到生活中的播客。',
        },
        {
          id: 'p1_s4',
          start: 48.6,
          end: 51.5,
          en: "Now we didn't have podcasts when I graduated from college.",
          zh: '我们毕业的那时候，我们都还没有播客。',
        },
        {
          id: 'p1_s5',
          start: 51.5,
          end: 54.6,
          en: "We didn't walk around with smartphones in our pockets.",
          zh: '我们也没有口袋里装着智能手机四处走动。',
        },
        {
          id: 'p1_s6',
          start: 54.6,
          end: 58.0,
          en: 'So my future was not just unknown; it was unknowable.',
          zh: '所以我的未来不仅仅是未知，而是“不可知”。',
        },
      ],
      vocab: [
        {
          term: 'journalist',
          kind: 'word',
          phonetic: '/ˈdʒɜːnəlɪst/',
          pos: 'n.',
          meaning: '新闻工作者，新闻记者',
        },
        {
          term: 'podcast',
          kind: 'word',
          phonetic: '/ˈpɒdkɑːst/',
          pos: 'n.',
          meaning: '播客',
        },
        {
          term: 'walk around',
          kind: 'phrase',
          phonetic: '/wɔːk əˈraʊnd/',
          pos: 'phr.',
          meaning: '四处走动；绕走',
        },
      ],
    },
  ];

  const rawCues = paragraphs.flatMap((p) =>
    p.sentences.map((s) => ({ start: s.start, end: s.end, text: s.en }))
  );

  return {
    id: SAMPLE_LESSON_ID,
    isSample: true,
    title: '你其实不知道未来的自己想要什么（示例片段）',
    channel: 'TED 演讲精选 · 示例课程',
    sourceUrl: 'https://www.ted.com/',
    duration: 58,
    hasVideo: false,
    videoMime: '',
    videoSize: 0,
    status: 'organized',
    captionSource: 'sample',
    rawCues,
    paragraphs,
    masteredIds: [],
    createdAt: Date.now() - 1000,
    updatedAt: Date.now() - 1000,
  };
}
