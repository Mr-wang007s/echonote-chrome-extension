// Content Script Bridge for Google Notebook (NotebookLM) & Gemini Pro.
// Stays completely dormant (0 DOM nodes) during normal browsing; activates only when
// triggered by EchoNote via a fresh handoff payload in chrome.storage.local or runtime message.

(() => {
  if (window.__echonoteNotebookBridgeLoaded) return;
  window.__echonoteNotebookBridgeLoaded = true;

  const HANDOFF_KEY = 'echonote_bridge_handoff';
  const HANDOFF_TTL_MS = 20 * 60 * 1000;
  const HOST_ID = 'echonote-bridge-host';

  let activeHandoff = null;
  let shadowRoot = null;
  let uiRefs = null;
  let urlWatchTimer = null;
  let lastObservedUrl = location.href;
  let autoFilledForUrl = '';
  let isFilling = false;

  const host = location.hostname;
  const isNotebookSite = host === 'notebooklm.google.com' || host === 'notebook.google';
  const isGeminiSite = host === 'gemini.google.com';

  if (!isNotebookSite && !isGeminiSite) return;

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function isInSpecificNotebook() {
    return isNotebookSite && /\/notebook\/[^/?#]+/i.test(location.pathname);
  }

  function isInGeminiGem() {
    return isGeminiSite && /\/gem\/[^/?#]+/i.test(location.pathname);
  }

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 4 && rect.height > 4;
  }

  function normText(el) {
    return String(el?.innerText || el?.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function ariaText(el) {
    return String(
      el?.getAttribute?.('aria-label') ||
      el?.getAttribute?.('mattooltip') ||
      el?.getAttribute?.('title') ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        ta.style.pointerEvents = 'none';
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

  function setNativeTextareaValue(el, value) {
    const proto = el.tagName === 'TEXTAREA'
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    el.focus();
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function pulseHighlight(el) {
    if (!el) return;
    const prevOutline = el.style.outline;
    const prevOffset = el.style.outlineOffset;
    const prevShadow = el.style.boxShadow;
    el.style.outline = '2.5px solid #22c55e';
    el.style.outlineOffset = '2px';
    el.style.boxShadow = '0 0 0 6px rgba(34, 197, 94, 0.28)';
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => {
      el.style.outline = prevOutline;
      el.style.outlineOffset = prevOffset;
      el.style.boxShadow = prevShadow;
    }, 5500);
  }

  // -------------------- NotebookLM DOM Automation --------------------

  function findDialogContainers() {
    const selectors = [
      'mat-dialog-container',
      '[role="dialog"]',
      '.cdk-overlay-pane',
    ];
    const found = [];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisible(el) && !el.closest(`#${HOST_ID}`)) {
          found.push(el);
        }
      }
    }
    return found;
  }

  function findPasteTextarea() {
    const dialogs = findDialogContainers();
    const roots = dialogs.length > 0 ? dialogs : [document];
    const candidates = [];
    for (const root of roots) {
      for (const ta of root.querySelectorAll('textarea')) {
        if (!isVisible(ta)) continue;
        // Skip the bottom chat query box when searching outside dialogs
        const placeholder = String(ta.placeholder || ta.getAttribute('aria-label') || '').toLowerCase();
        if (dialogs.length === 0 && /ask|start typing|输入问题|提问|询问/.test(placeholder)) {
          continue;
        }
        const rect = ta.getBoundingClientRect();
        candidates.push({ el: ta, score: rect.width * rect.height + (dialogs.length > 0 ? 50000 : 0) });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0]?.el || null;
  }

  function findAddSourceTrigger() {
    const exactRe = /^(?:add\s*sources?|add|添加来源|添加源|新增来源|新增來源|\+\s*add(?:\s*sources?)?|\+\s*添加(?:来源)?)$/i;
    const partialRe = /(?:add\s*sources?|添加来源|新增来源|新增來源)/i;
    const els = Array.from(document.querySelectorAll('button, [role="button"]')).filter(
      (el) => isVisible(el) && !el.closest(`#${HOST_ID}`) && !el.closest('[role="dialog"], mat-dialog-container')
    );

    const exact = els.find((el) => {
      const t = normText(el).replace(/^add\s+/i, (m) => m);
      const a = ariaText(el);
      // Material icons often prepend "add" text inside the button (e.g. "add add sources")
      const cleaned = t.replace(/^(?:add|add_circle|upload_file)\s+/i, '').trim();
      return exactRe.test(t) || exactRe.test(cleaned) || exactRe.test(a);
    });
    if (exact) return exact;

    return els.find((el) => partialRe.test(normText(el)) || partialRe.test(ariaText(el))) || null;
  }

  function findCopiedTextOption() {
    const matchRe = /(?:copied\s*text|paste\s*text|复制的文字|复制文本|粘贴文字|粘贴文本|已复制的文字|複製的文字|貼上的文字)/i;
    const dialogs = findDialogContainers();
    const roots = dialogs.length > 0 ? dialogs : [document];
    const selector = 'button, [role="button"], [role="option"], mat-chip, .mat-mdc-chip, a, div[tabindex="0"], span[tabindex="0"]';

    for (const root of roots) {
      const candidates = Array.from(root.querySelectorAll(selector)).filter(
        (el) => isVisible(el) && !el.closest(`#${HOST_ID}`)
      );
      // Prefer smallest matching clickable element so we click the actual chip/card instead of a wrapper
      const hits = candidates
        .filter((el) => {
          const t = normText(el);
          const a = ariaText(el);
          return (t.length <= 80 && matchRe.test(t)) || matchRe.test(a);
        })
        .sort((a, b) => normText(a).length - normText(b).length);
      if (hits.length > 0) return hits[0];
    }
    return null;
  }

  function findInsertButton() {
    const insertRe = /^(?:insert|add|save|submit|插入|添加|导入|匯入|儲存|保存)$/i;
    const dialogs = findDialogContainers();
    for (const root of dialogs) {
      const btns = Array.from(root.querySelectorAll('button, [role="button"]')).filter(isVisible);
      const hit = btns.find((b) => {
        const t = normText(b).replace(/^(?:check|add)\s+/i, '').trim();
        return insertRe.test(t) || insertRe.test(ariaText(b));
      });
      if (hit) return hit;
    }
    return null;
  }

  async function waitForFinder(finder, timeoutMs = 2600, intervalMs = 140) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = finder();
      if (found) return found;
      await sleep(intervalMs);
    }
    return null;
  }

  async function tryFillNotebookSource(handoff) {
    if (!isNotebookSite || !handoff?.content || isFilling) return false;
    if (!isInSpecificNotebook()) {
      setStatus('请先点开或新建一个笔记本，进入后点击「⚡ 自动填入来源」即可导入。', 'info');
      return false;
    }

    isFilling = true;
    setStatus('正在定位 NotebookLM「添加来源 → 复制的文字」…', 'info');

    try {
      // 1) Check if paste-text textarea is already visible
      let textarea = findPasteTextarea();

      // 2) If not, check if "Copied text" option is already visible; else click "Add source" first
      if (!textarea) {
        let copiedBtn = findCopiedTextOption();
        if (!copiedBtn) {
          const addBtn = await waitForFinder(findAddSourceTrigger, 2800);
          if (addBtn) {
            addBtn.click();
            copiedBtn = await waitForFinder(findCopiedTextOption, 2600);
          }
        }
        if (copiedBtn) {
          copiedBtn.click();
          textarea = await waitForFinder(findPasteTextarea, 2600);
        }
      }

      if (!textarea) {
        await copyToClipboard(handoff.content);
        setStatus(
          '未自动定位到粘贴框（页面结构可能已更新）。精读正文已复制到剪贴板，请手动点「添加来源 → 复制的文字」后按 Cmd/Ctrl+V 粘贴。',
          'warn'
        );
        return false;
      }

      // Fill optional title input inside the same dialog if present
      const dialog = textarea.closest('mat-dialog-container, [role="dialog"], .cdk-overlay-pane');
      if (dialog && handoff.sourceTitle) {
        const titleInput = Array.from(dialog.querySelectorAll('input[type="text"], input:not([type])'))
          .find((inp) => isVisible(inp) && !inp.disabled && !inp.readOnly);
        if (titleInput && !titleInput.value.trim()) {
          setNativeTextareaValue(titleInput, handoff.sourceTitle);
        }
      }

      setNativeTextareaValue(textarea, handoff.content);
      await copyToClipboard(handoff.content);
      await sleep(180);

      const insertBtn = findInsertButton();
      if (insertBtn) {
        pulseHighlight(insertBtn);
        setStatus('✅ 已自动填入精读内容！确认无误后点击高亮的「插入」按钮即可完成导入。', 'ok');
      } else {
        setStatus('✅ 已自动填入精读内容！请点击弹窗底部的「插入 / Insert」完成导入。', 'ok');
      }
      return true;
    } catch {
      await copyToClipboard(handoff.content);
      setStatus('自动填入遇到页面限制，内容已复制到剪贴板，请直接粘贴导入。', 'warn');
      return false;
    } finally {
      isFilling = false;
    }
  }

  // -------------------- Gemini Pro DOM Automation --------------------

  function findGeminiComposer() {
    const selectors = [
      'rich-textarea .ql-editor[contenteditable="true"]',
      '.ql-editor[contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      'textarea[placeholder]',
      'textarea',
    ];
    for (const sel of selectors) {
      const el = Array.from(document.querySelectorAll(sel)).find(
        (node) => isVisible(node) && !node.closest(`#${HOST_ID}`)
      );
      if (el) return el;
    }
    return null;
  }

  async function tryFillGeminiComposer(handoff) {
    if (!isGeminiSite || !handoff?.content || isFilling) return false;
    isFilling = true;
    setStatus('正在定位 Gemini 对话输入框…', 'info');

    try {
      const editor = await waitForFinder(findGeminiComposer, 3500);
      if (!editor) {
        await copyToClipboard(handoff.content);
        setStatus('未定位到输入框，陪练指令已复制到剪贴板，请直接在对话框按 Cmd/Ctrl+V 粘贴。', 'warn');
        return false;
      }

      editor.focus();
      if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
        setNativeTextareaValue(editor, handoff.content);
      } else {
        // Select any existing content and replace safely
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        sel.removeAllRanges();
        sel.addRange(range);

        let inserted = false;
        try {
          inserted = document.execCommand('insertText', false, handoff.content);
        } catch {
          inserted = false;
        }
        if (!inserted || !editor.textContent.trim()) {
          editor.textContent = '';
          const lines = handoff.content.split('\n');
          for (const line of lines) {
            const p = document.createElement('p');
            p.textContent = line || '\u200B';
            editor.appendChild(p);
          }
          editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: handoff.content }));
        }
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      }

      await copyToClipboard(handoff.content);
      setStatus('✅ 陪练指令已填入输入框！发送前可先点「+」挂载你的 Notebook，再回车发送。', 'ok');
      return true;
    } catch {
      await copyToClipboard(handoff.content);
      setStatus('陪练指令已复制到剪贴板，请在输入框中按 Cmd/Ctrl+V 粘贴。', 'warn');
      return false;
    } finally {
      isFilling = false;
    }
  }

  // -------------------- Floating Bridge UI (Shadow DOM) --------------------

  function setStatus(text, tone = 'info') {
    if (!uiRefs?.status) return;
    uiRefs.status.textContent = text;
    uiRefs.status.dataset.tone = tone;
  }

  function updatePinButtonVisibility() {
    if (!uiRefs?.btnPin || !activeHandoff) return;
    const saved = String(activeHandoff.defaultSavedUrl || '').replace(/\/+$/, '');
    const current = location.href.split('#')[0].replace(/\/+$/, '');

    if (isNotebookSite && isInSpecificNotebook()) {
      uiRefs.btnPin.classList.remove('hidden');
      const isSame = saved && current.startsWith(saved);
      uiRefs.btnPin.textContent = isSame ? '✓ 已是默认笔记本' : '📌 设为默认笔记本';
      uiRefs.btnPin.disabled = Boolean(isSame);
    } else if (isGeminiSite && isInGeminiGem()) {
      uiRefs.btnPin.classList.remove('hidden');
      const isSame = saved && current.startsWith(saved);
      uiRefs.btnPin.textContent = isSame ? '✓ 已是默认 Gem' : '📌 设为默认 Gem';
      uiRefs.btnPin.disabled = Boolean(isSame);
    } else {
      uiRefs.btnPin.classList.add('hidden');
    }

    if (isNotebookSite && uiRefs.btnPrimary) {
      if (isInSpecificNotebook()) {
        uiRefs.btnPrimary.disabled = false;
        uiRefs.btnPrimary.textContent = '⚡ 自动填入「复制的文字」';
      } else {
        uiRefs.btnPrimary.disabled = true;
        uiRefs.btnPrimary.textContent = '请先进入或新建一个笔记本…';
      }
    }
  }

  function mountFloatingBar(handoff) {
    activeHandoff = handoff;
    let hostEl = document.getElementById(HOST_ID);
    if (!hostEl) {
      hostEl = document.createElement('div');
      hostEl.id = HOST_ID;
      hostEl.style.all = 'initial';
      hostEl.style.position = 'fixed';
      hostEl.style.right = '18px';
      hostEl.style.bottom = '18px';
      hostEl.style.zIndex = '2147483646';
      document.documentElement.appendChild(hostEl);
      shadowRoot = hostEl.attachShadow({ mode: 'open' });

      const style = document.createElement('style');
      style.textContent = `
        :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; }
        .card {
          width: 348px;
          max-width: calc(100vw - 28px);
          background: #17342b;
          color: #f6efe2;
          border: 1px solid rgba(203, 230, 190, 0.32);
          border-radius: 13px;
          box-shadow: 0 18px 42px rgba(8, 16, 12, 0.42);
          overflow: hidden;
        }
        .hdr {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 10px 12px;
          background: rgba(0, 0, 0, 0.16);
          border-bottom: 1px solid rgba(246, 239, 226, 0.12);
        }
        .brand {
          display: flex;
          align-items: center;
          gap: 7px;
          font-size: 12.5px;
          font-weight: 700;
          letter-spacing: 0.01em;
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #cbe6be;
          box-shadow: 0 0 0 3px rgba(203, 230, 190, 0.24);
        }
        .close {
          border: none;
          background: transparent;
          color: rgba(246, 239, 226, 0.72);
          font-size: 18px;
          line-height: 1;
          cursor: pointer;
          padding: 0 4px;
        }
        .close:hover { color: #fff; }
        .body {
          padding: 11px 12px 12px;
          display: flex;
          flex-direction: column;
          gap: 9px;
        }
        .title {
          font-size: 13px;
          font-weight: 600;
          line-height: 1.38;
          color: #fffaf0;
          display: -webkit-box;
          -webkit-line-clamp: 2;
          -webkit-box-orient: vertical;
          overflow: hidden;
        }
        .meta {
          font-size: 11px;
          color: rgba(246, 239, 226, 0.74);
        }
        .status {
          font-size: 11.5px;
          line-height: 1.48;
          padding: 7px 9px;
          border-radius: 8px;
          background: rgba(255, 255, 255, 0.08);
          color: #f6efe2;
          border: 1px solid rgba(255, 255, 255, 0.1);
        }
        .status[data-tone="ok"] {
          background: rgba(203, 230, 190, 0.18);
          border-color: rgba(203, 230, 190, 0.42);
          color: #dff5d4;
        }
        .status[data-tone="warn"] {
          background: rgba(245, 200, 118, 0.18);
          border-color: rgba(245, 200, 118, 0.42);
          color: #fde8be;
        }
        .primary {
          width: 100%;
          border: none;
          border-radius: 8px;
          padding: 9px 11px;
          background: #cbe6be;
          color: #142d18;
          font-size: 12.5px;
          font-weight: 700;
          cursor: pointer;
          transition: background 0.12s ease, opacity 0.12s ease;
        }
        .primary:hover:not(:disabled) { background: #badba9; }
        .primary:disabled { opacity: 0.58; cursor: not-allowed; }
        .row {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
        }
        .btn {
          flex: 1 1 auto;
          border: 1px solid rgba(246, 239, 226, 0.22);
          background: rgba(255, 255, 255, 0.08);
          color: #f6efe2;
          border-radius: 7px;
          padding: 6px 8px;
          font-size: 11.5px;
          cursor: pointer;
          white-space: nowrap;
        }
        .btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.16); }
        .btn:disabled { opacity: 0.65; cursor: default; }
        .hidden { display: none !important; }
      `;

      const card = document.createElement('div');
      card.className = 'card';

      const hdr = document.createElement('div');
      hdr.className = 'hdr';
      const brand = document.createElement('div');
      brand.className = 'brand';
      const dot = document.createElement('span');
      dot.className = 'dot';
      const brandText = document.createElement('span');
      brand.append(dot, brandText);

      const closeBtn = document.createElement('button');
      closeBtn.className = 'close';
      closeBtn.title = '关闭同步浮条';
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', dismissFloatingBar);
      hdr.append(brand, closeBtn);

      const body = document.createElement('div');
      body.className = 'body';

      const titleEl = document.createElement('div');
      titleEl.className = 'title';
      const metaEl = document.createElement('div');
      metaEl.className = 'meta';
      const statusEl = document.createElement('div');
      statusEl.className = 'status';

      const btnPrimary = document.createElement('button');
      btnPrimary.className = 'primary';

      const row = document.createElement('div');
      row.className = 'row';

      const btnCopyMain = document.createElement('button');
      btnCopyMain.className = 'btn';
      btnCopyMain.textContent = isNotebookSite ? '📋 复制正文' : '📋 复制指令';
      btnCopyMain.addEventListener('click', async () => {
        if (!activeHandoff?.content) return;
        await copyToClipboard(activeHandoff.content);
        setStatus('已复制到剪贴板，直接按 Cmd/Ctrl+V 粘贴即可。', 'ok');
      });

      const btnCopyAudio = document.createElement('button');
      btnCopyAudio.className = 'btn';
      btnCopyAudio.textContent = '🎙 复制播客指令';
      btnCopyAudio.addEventListener('click', async () => {
        if (!activeHandoff?.audioPrompt) return;
        await copyToClipboard(activeHandoff.audioPrompt);
        setStatus('已复制 Audio Overview 播客精讲定制指令！点右侧 Studio → 音频概览自定义即可粘贴。', 'ok');
      });

      const btnCopyQuiz = document.createElement('button');
      btnCopyQuiz.className = 'btn';
      btnCopyQuiz.textContent = '🧠 复制测验指令';
      btnCopyQuiz.addEventListener('click', async () => {
        if (!activeHandoff?.quizPrompt) return;
        await copyToClipboard(activeHandoff.quizPrompt);
        setStatus('已复制针对性测验指令！粘贴到 Notebook 对话框即可开考。', 'ok');
      });

      const btnPin = document.createElement('button');
      btnPin.className = 'btn hidden';
      btnPin.addEventListener('click', async () => {
        const cleanUrl = location.href.split('#')[0];
        const target = isNotebookSite ? 'notebook' : 'gemini';
        try {
          const res = await chrome.runtime.sendMessage({
            type: 'SAVE_BRIDGE_TARGET',
            target,
            url: cleanUrl,
          });
          if (res?.ok) {
            activeHandoff.defaultSavedUrl = cleanUrl;
            updatePinButtonVisibility();
            setStatus(
              isNotebookSite
                ? '📌 已将此笔记本设为默认！以后在 EchoNote 点「发送到 Notebook」将直达这里。'
                : '📌 已将此 Gem 设为默认陪练地址！',
              'ok'
            );
          }
        } catch {
          setStatus('保存失败，请在 EchoNote 设置中粘贴此链接。', 'warn');
        }
      });

      row.append(btnCopyMain, btnCopyAudio, btnCopyQuiz, btnPin);
      body.append(titleEl, metaEl, statusEl, btnPrimary, row);
      card.append(hdr, body);
      shadowRoot.append(style, card);

      uiRefs = {
        brandText,
        titleEl,
        metaEl,
        status: statusEl,
        btnPrimary,
        btnCopyAudio,
        btnCopyQuiz,
        btnPin,
      };
    }

    // Populate dynamic content safely via textContent
    uiRefs.brandText.textContent = isNotebookSite
      ? 'EchoNote × Notebook 联动'
      : 'EchoNote × Gemini Pro 陪练';
    uiRefs.titleEl.textContent = handoff.sourceTitle || 'EchoNote 英语精读笔记';
    uiRefs.metaEl.textContent = handoff.statsText || handoff.modeLabel || '';

    uiRefs.btnCopyAudio.classList.toggle('hidden', !isNotebookSite || !handoff.audioPrompt);
    uiRefs.btnCopyQuiz.classList.toggle('hidden', !isNotebookSite || !handoff.quizPrompt);

    uiRefs.btnPrimary.onclick = () => {
      if (isNotebookSite) tryFillNotebookSource(activeHandoff);
      else tryFillGeminiComposer(activeHandoff);
    };

    if (isGeminiSite) {
      uiRefs.btnPrimary.disabled = false;
      uiRefs.btnPrimary.textContent = '⚡ 自动填入对话框';
    }

    updatePinButtonVisibility();
    startUrlWatcher();

    // Auto-attempt fill once per URL when enabled
    if (handoff.autoFill !== false) {
      if (isNotebookSite && isInSpecificNotebook() && autoFilledForUrl !== location.href) {
        autoFilledForUrl = location.href;
        setTimeout(() => tryFillNotebookSource(handoff), 650);
      } else if (isNotebookSite && !isInSpecificNotebook()) {
        setStatus('请先点开或新建一个英语学习笔记本，进入后可一键自动填入来源。', 'info');
      } else if (isGeminiSite && autoFilledForUrl !== location.href) {
        autoFilledForUrl = location.href;
        setTimeout(() => tryFillGeminiComposer(handoff), 750);
      }
    } else {
      setStatus('精读内容已准备就绪，点击上方按钮自动填入，或直接粘贴导入。', 'info');
    }
  }

  function startUrlWatcher() {
    if (urlWatchTimer) return;
    lastObservedUrl = location.href;
    urlWatchTimer = setInterval(() => {
      if (!activeHandoff) {
        stopUrlWatcher();
        return;
      }
      if (location.href !== lastObservedUrl) {
        lastObservedUrl = location.href;
        updatePinButtonVisibility();
        if (
          isNotebookSite &&
          isInSpecificNotebook() &&
          activeHandoff.autoFill !== false &&
          autoFilledForUrl !== location.href
        ) {
          autoFilledForUrl = location.href;
          setTimeout(() => tryFillNotebookSource(activeHandoff), 900);
        }
      }
    }, 800);
  }

  function stopUrlWatcher() {
    if (urlWatchTimer) {
      clearInterval(urlWatchTimer);
      urlWatchTimer = null;
    }
  }

  function dismissFloatingBar() {
    stopUrlWatcher();
    activeHandoff = null;
    const hostEl = document.getElementById(HOST_ID);
    if (hostEl) hostEl.remove();
    shadowRoot = null;
    uiRefs = null;
    chrome.runtime.sendMessage({ type: 'CLEAR_BRIDGE_HANDOFF' }).catch(() => {});
  }

  function handoffMatchesCurrentSite(handoff) {
    if (!handoff || !handoff.content) return false;
    const age = Date.now() - Number(handoff.createdAt || 0);
    if (age < 0 || age > HANDOFF_TTL_MS) return false;
    if (handoff.target === 'notebook' && isNotebookSite) return true;
    if (handoff.target === 'gemini' && isGeminiSite) return true;
    return false;
  }

  // Listen for direct activation from background worker (when reusing an already-open tab)
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'ECHONOTE_BRIDGE_SHOW' && handoffMatchesCurrentSite(msg.handoff)) {
      autoFilledForUrl = ''; // allow fresh fill on explicit re-trigger
      mountFloatingBar(msg.handoff);
      sendResponse({ ok: true });
      return true;
    }
    return false;
  });

  // Check if a fresh handoff is waiting on page load (handles new tabs & redirects)
  (async () => {
    try {
      const res = await chrome.storage.local.get(HANDOFF_KEY);
      const handoff = res?.[HANDOFF_KEY];
      if (handoffMatchesCurrentSite(handoff)) {
        mountFloatingBar(handoff);
      }
    } catch {
      // Ignore storage access errors
    }
  })();
})();
