// Persistent settings helper (works in Chrome Extension & local preview fallback)

import {
  DEFAULT_NOTEBOOK_URL,
  DEFAULT_GEMINI_URL,
  sanitizeTargetUrl,
} from './notebook.js';

export const AI_PROVIDER_PRESETS = {
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini API (AI Studio OpenAI 兼容)',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash',
  },
};

export const DEFAULT_SETTINGS = {
  apiKey: '',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  targetLevel: '六级 / 雅思核心 (CET-6 / IELTS)',
  maxVocabPerParagraph: 5,
  recordingQuality: '720p', // '720p' | '1080p'
  audioLoopback: true,
  autoOpenViewer: true,
  autoOrganizeAfterStop: false,
  splitRatio: 0.45,
  // Notebook (NotebookLM) & Gemini Pro workflow settings
  notebookUrl: DEFAULT_NOTEBOOK_URL,
  geminiUrl: DEFAULT_GEMINI_URL,
  notebookDefaultMode: 'full', // 'full' | 'weak-spots' | 'vocab-only'
  notebookAutoFill: true,
};

const STORAGE_KEY = 'echonote_settings_v1';

function hasChromeStorage() {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage && chrome.storage.local);
}

export async function getSettings() {
  if (hasChromeStorage()) {
    const res = await chrome.storage.local.get(STORAGE_KEY);
    return { ...DEFAULT_SETTINGS, ...(res[STORAGE_KEY] || {}) };
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return { ...DEFAULT_SETTINGS, ...(raw ? JSON.parse(raw) : {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  // Normalize base URL (no trailing slash)
  if (typeof next.baseUrl === 'string') {
    next.baseUrl = next.baseUrl.trim().replace(/\/+$/, '') || DEFAULT_SETTINGS.baseUrl;
  }
  if (typeof next.apiKey === 'string') {
    next.apiKey = next.apiKey.trim();
  }
  if (typeof next.model === 'string') {
    next.model = next.model.trim() || DEFAULT_SETTINGS.model;
  }
  next.maxVocabPerParagraph = Math.max(2, Math.min(10, Number(next.maxVocabPerParagraph) || 5));
  next.splitRatio = Math.max(0.28, Math.min(0.68, Number(next.splitRatio) || 0.45));
  next.notebookUrl = sanitizeTargetUrl(next.notebookUrl, 'notebook');
  next.geminiUrl = sanitizeTargetUrl(next.geminiUrl, 'gemini');
  if (!['full', 'weak-spots', 'vocab-only'].includes(next.notebookDefaultMode)) {
    next.notebookDefaultMode = DEFAULT_SETTINGS.notebookDefaultMode;
  }
  next.notebookAutoFill = next.notebookAutoFill !== false;

  if (hasChromeStorage()) {
    await chrome.storage.local.set({ [STORAGE_KEY]: next });
  } else {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  }
  return next;
}

export function normalizeEndpoint(baseUrl) {
  const clean = (baseUrl || DEFAULT_SETTINGS.baseUrl).trim().replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/chat/completions`;
  return `${clean}/chat/completions`;
}

export function isCustomHost(baseUrl) {
  try {
    const u = new URL(normalizeEndpoint(baseUrl));
    return u.origin !== 'https://api.deepseek.com';
  } catch {
    return false;
  }
}

export async function ensureHostPermission(baseUrl) {
  if (typeof chrome === 'undefined' || !chrome.permissions) return true;
  if (!isCustomHost(baseUrl)) return true;
  const u = new URL(normalizeEndpoint(baseUrl));
  const originPattern = `${u.origin}/*`;
  const has = await chrome.permissions.contains({ origins: [originPattern] });
  if (has) return true;
  return chrome.permissions.request({ origins: [originPattern] });
}
