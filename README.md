# EchoNote · 演讲录屏双语精听与背诵 Chrome 插件

一款零构建依赖的 **Chrome 扩展（Manifest V3）**：一键录制 YouTube / TED / Bilibili 等英语演讲视频与音频，自动抓取时间轴英文字幕，接入 **DeepSeek / OpenAI 兼容 API** 整理成「**左侧演讲视频 + 右侧羊皮纸双语文稿与边栏音标词表**」的本地离线学习工作台，并深度打通 **Google Notebook（原 NotebookLM）与 Gemini Pro**，构建「精听跟读输入 → Notebook 多模态复习 → Gemini Pro 实战陪练」完整闭环。

---

## 这个项目解决什么问题？

看 YouTube TED 等英语演讲提升听说能力时，传统做法往往要在播放器、字幕下载、查词软件、笔记软件之间来回切换。**EchoNote** 把整条链路收进一个浏览器扩展中：

1. **录屏留档**：边看边把演讲者画面与声音录下来，离线保存在浏览器本地，随时反复回看。
2. **时间轴字幕抓取**：自动提取演讲者的英文原声字幕与精确时间戳，合并断句。
3. **AI 精读整理（DeepSeek / Gemini API 等 OpenAI 兼容接口）**：自动校对标点分段、生成地道中文译文，并按目标难度提取核心单词（绿色高亮）与地道短语（蓝色高亮）+ 国际音标 + 词性释义。
4. **左视频右文稿背诵工作台**：点击右侧任意句子即可跳播对应视频片段，支持单句复读、句末停顿跟读、A-B 区间循环，以及遮盖中文、遮盖英文、挖空高亮词等背诵模式。
5. **一键打通 Google Notebook（NotebookLM）与 Gemini Pro**：
   - **智能知识源打包**：支持「完整双语精读源」「仅未背熟薄弱项强化包」「跨篇词汇短语精华卡」三种模式，自动置顶你划词收藏的难点表达与原句例句，支持多课合并导入。
   - **页面级自动桥接浮条**：点击「一键发送到 Notebook / Gemini Pro」后自动复用或打开你绑定的专属笔记本 / Gem，在目标页自动定位「添加来源 → 复制的文字」或 Gemini 对话框并填入内容（支持一键复制 Audio Overview 播客指令、闪卡测验指令与专属私教 Gem 模板）。

---

## 核心部分是如何实现的？

### 1. 整体架构（Chrome Manifest V3 零构建 ESM）

```text
ted-shadow-recorder/
├── manifest.json              # MV3 配置（tabCapture / offscreen / scripting / storage / unlimitedStorage）
├── background.js              # Service Worker：录制状态机、Offscreen 调度、三层字幕提取与偏移对齐
├── offscreen.html / .js       # 后台离屏录制页：持有 MediaStream / MediaRecorder、声音环回、分片写库
├── content/
│   ├── caption-capture.js     # 内容脚本：识别视频元数据、抓取网页文稿面板、实时监听画面 CC 字幕
│   └── notebook-bridge.js     # NotebookLM & Gemini 页面桥接浮条（Shadow DOM 隔离，仅联动触发时激活）
├── lib/
│   ├── db.js                  # IndexedDB 封装 + 纯 JS WebM EBML Duration 时长头修补器
│   ├── transcript.js          # JSON3/SRT/VTT 解析、滚动字幕去重、句界分段、安全高亮分词、多格式导出
│   ├── notebook.js            # Notebook 精读包/薄弱项/多课合并打包器 + Studio 播客/测验与 Gemini 陪练 Prompt
│   ├── deepseek.js            # OpenAI 兼容 API 客户端（DeepSeek / Gemini AI Studio 分块整理、词句对齐、查词）
│   ├── settings.js            # chrome.storage.local 设置管理（API 预设 + 默认 Notebook/Gem 链接）
│   └── sample-lesson.js       # 内置排版演示课程
├── popup/                     # 扩展弹窗：录制控制 + 在 Notebook/Gemini 页自动显示「一键绑定默认目标」卡片
├── viewer/                    # 双栏学习台 + 「Notebook & Gemini Pro 联动中心」弹窗
└── tests/                     # Node 原生单元测试（transcript.test.mjs + notebook.test.mjs）
```

### 2. MV3 标签页录屏、声音环回与 WebM 时长修补

- **为什么需要 `offscreen.html`？**
  Chrome MV3 的 Service Worker 没有 DOM 环境，无法持有 `MediaStream` 或 `MediaRecorder`。点击弹窗「开始录屏」时，`popup.js` 在用户手势上下文中调用 `chrome.tabCapture.getMediaStreamId`，再交由后台创建的 `offscreen.js` 调用 `navigator.mediaDevices.getUserMedia` 获取音视频流并录制（`VP9/VP8 + Opus` WebM）。
- **声音环回（AudioContext Loopback）**：
  `tabCapture` 默认会将被录制标签页的扬声器声音静音。`offscreen.js` 通过 `AudioContext.createMediaStreamSource(stream)` 连接到 `audioCtx.destination`，保证录制期间你依然能正常听见演讲者声音。
- **分片直写 IndexedDB**：
  `MediaRecorder` 每 2 秒产出一个分片（`ondataavailable`），由 `offscreen.js` 直接写入扩展同源的 IndexedDB `video_chunks` 表，避免长视频通过消息传递或整块内存拼接导致崩溃。
- **纯 JS 修补 WebM `Duration` 头（`lib/db.js` -> `patchWebmDuration`）**：
  Chrome `MediaRecorder` 生成的 WebM 默认缺少 EBML `Duration` 元数据，会导致 `<video>` 总时长显示 `Infinity` 且无法自由拖动进度条。录制结束时，`offscreen.js` 只读取第 0 个分片的前 64KB，在 EBML `Segment -> Info` 中就地写入或插入 `Duration`（`float64`），让录下的视频开箱即可精确拖动和单句跳转。

### 3. 三层英文字幕抓取与时间轴对齐

不同视频站点的字幕加载机制不同，`background.js` 与 `caption-capture.js` 采用三层兜底策略：

1. **Layer 1（页面 MAIN 世界提取完整轨道）**：在 YouTube 中读取 `#movie_player.getPlayerResponse()` / `ytInitialPlayerResponse` 的 `captionTracks`（优先人工英文轨，其次自动生成轨），拉取 `fmt=json3` 完整时间轴；在 TED / 通用 HTML5 视频中读取 `<track>` / `__NEXT_DATA__`。
2. **Layer 2（页面文稿面板 DOM 抓取）**：读取页面已渲染的逐句文稿节点（如 `ytd-transcript-segment-renderer`）。
3. **Layer 3（录屏期间实时 CC 字幕监听）**：开启 `MutationObserver` + 轮询监听 `.ytp-caption-segment` 等画面字幕节点。针对自动字幕常见的“逐词滚动拼接”重复行，`dedupeAndMergeCues()` 会通过前后缀比对和词级重叠裁剪去重。
4. **起始偏移与句子边界合并**：如果从视频中途开始录屏，`shiftCuesForRecording()` 会按录屏开始时的 `video.currentTime` 平移所有字幕时间轴；`buildUntranslatedParagraphs()` 会按 `.?!` 句子边界（保护 `Dr.`、`U.S.` 等缩写）把零散字幕条合并成完整句子与段落。

### 4. DeepSeek API 分块精读整理与精确跳播对齐

- **JSON Mode 分块处理（`lib/deepseek.js`）**：长演讲会按约 360 词 / 36 条字幕在句末自动切块，逐块请求 DeepSeek `/chat/completions`（支持自定义兼容 OpenAI 格式的 Base URL 与模型名），每完成一块即时增量保存进 IndexedDB。
- **编号锚定时间戳（`alignDeepSeekChunk`）**：传给 DeepSeek 的每条原始字幕都带全局 `[cueId]`，要求模型在输出句子时返回 `startCueId` 与 `endCueId`。即使 DeepSeek 校对了标点和大小写，依然能精确映射回视频秒数（若模型偶发漏掉编号，则自动按词数比例插值兜底）。
- **XSS 安全高亮与弯引号兼容（`lib/transcript.js`）**：`tokenizeHighlightedSegments()` 按最长短语优先、严格词边界、兼容弯直引号（`’` 与 `'`）把正文拆分成纯文本与词卡节点，使用 DOM API 安全渲染绿色单词与蓝色短语 `<mark>`，绝不直接拼接 `innerHTML`。

---

## 安装与使用

### 1. 加载 Chrome 插件（无需编译）

1. 打开 Chrome 地址栏，输入 `chrome://extensions/` 并回车。
2. 开启右上角 **「开发者模式」**。
3. 点击左上角 **「加载已解压的扩展程序」**，选择本仓库根目录（包含 `manifest.json` 的目录）。
4. 将工具栏中的 **EchoNote** 固定显示。

### 2. 配置 DeepSeek API & 开始学习

1. 点击 **EchoNote** 图标 → 右上角 **「设置 API Key」** → 填入你的 DeepSeek API Key（`sk-...`，仅保存在本机 `chrome.storage.local`），点击 **「测试连接」** 并保存。
2. 打开任意 YouTube / TED 英语演讲视频（建议保持 **1× 倍速** 并开启 **CC 英文字幕**），点击插件图标：
   - 可勾选 **「录完自动 DeepSeek 整理」**。
   - 点击 **「开始录屏 + 抓取字幕」**，演讲结束后点 **「停止并打开学习台」**。
3. 在双栏学习台反复精听背诵：
   - **快捷键**：`Space` 播放/暂停 · `←`/`→` 上/下一句 · `R` 单句复读 · `B` 遮盖中文 · `E` 遮盖英文 · `C` 挖空高亮词 · `S` 切换画面字幕。
   - **自定义词卡**：在右侧英文段落划选任意单词或短语，即可调用 AI 释义并加入该段边栏词表（自动标记为 `★划词收藏`，同步到 Notebook 时会置顶强化）。
   - **导出**：支持下载录制视频 (`.webm`)、打印 / 保存 PDF、独立可交互 HTML 精读页、Markdown 笔记、Notebook 精读包 (`.md`)、Anki 词表 (`.tsv`)、双语字幕 (`.srt`) 和 JSON 备份。

### 3. 联动 Google Notebook（NotebookLM）与 Gemini Pro

1. **绑定默认学习笔记本（只需 1 秒）**：在 Chrome 打开你的 Google Notebook 英语笔记本页面，点击浏览器右上角 **EchoNote 图标 →「📌 设为 EchoNote 默认同步笔记本」**。
2. **一键同步精读知识源**：在双栏学习台点击右上角 **「◈ Notebook 联动」**：
   - 选择 **完整精读源**、**薄弱项强化包（仅未背熟段落）** 或 **词汇短语精华卡**（支持勾选多篇课程合并同步）。
   - 点击 **「⚡ 一键发送到 Notebook」**，扩展会自动切换到你的笔记本页面并弹出 EchoNote 同步浮条，自动点击「添加来源 → 复制的文字」并填入精读正文（你只需确认并点「插入」）。
   - 随后点浮条或弹窗里的 **「🎙 复制播客指令」 / 「🧠 复制测验指令」**，即可让 Notebook Studio 围绕你的生词与薄弱段生成 Audio Overview 双人播客或闪卡测验。
3. **一键去 Gemini Pro 实战陪练**：
   - 切到弹窗的 **「3. 专属私教 Gem 模板」**，复制系统指令在 Gemini Pro 中新建一个专属英语私教 Gem，并在该 Gem 页面点 EchoNote 图标绑定为默认。
   - 学完每篇演讲后，在 **「2. Gemini Pro 实战陪练」** 选择「造句精批 / 演讲复述 / 观点辩论」，点击 **「✦ 一键发送到 Gemini Pro」** 即可自动填入指令（发送前点输入框 `+` 挂载你的 Notebook 效果更佳）。

> **小提示**：Gemini Pro 消费者订阅（用于 Notebook & Gemini 网页端）与 Google AI Studio 开发者 API 是两套独立计费体系。日常推荐在 EchoNote 中继续使用低成本的 DeepSeek API 做字幕整理，同时用「Notebook 联动」充分发挥 Gemini Pro 与 Notebook 的高额度优势。

---

## 本地测试

```bash
node --test tests/*.test.mjs
```
