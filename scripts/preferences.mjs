import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PREFERENCES_FILE = 'preferences.json';

const KNOWN_LANGUAGES = new Map([
  ['auto', { code: 'auto', label: 'auto (follow prompt/session language)', promptName: null }],
  ['en', { code: 'en', label: 'en (English)', promptName: 'English' }],
  ['zh-CN', { code: 'zh-CN', label: 'zh-CN (简体中文)', promptName: 'Simplified Chinese (zh-CN)' }],
  ['zh-TW', { code: 'zh-TW', label: 'zh-TW (繁體中文)', promptName: 'Traditional Chinese (zh-TW)' }],
  ['ja', { code: 'ja', label: 'ja (日本語)', promptName: 'Japanese' }],
  ['ko', { code: 'ko', label: 'ko (한국어)', promptName: 'Korean' }],
]);

const LANGUAGE_ALIASES = new Map([
  ['auto', 'auto'],
  ['default', 'auto'],
  ['自动', 'auto'],
  ['自動', 'auto'],
  ['en', 'en'],
  ['en-us', 'en'],
  ['en-gb', 'en'],
  ['english', 'en'],
  ['英文', 'en'],
  ['英语', 'en'],
  ['英語', 'en'],
  ['zh', 'zh-CN'],
  ['zh-cn', 'zh-CN'],
  ['zh_cn', 'zh-CN'],
  ['zh-hans', 'zh-CN'],
  ['chinese', 'zh-CN'],
  ['simplified chinese', 'zh-CN'],
  ['中文', 'zh-CN'],
  ['简体中文', 'zh-CN'],
  ['zh-tw', 'zh-TW'],
  ['zh_tw', 'zh-TW'],
  ['zh-hant', 'zh-TW'],
  ['traditional chinese', 'zh-TW'],
  ['繁體中文', 'zh-TW'],
  ['繁体中文', 'zh-TW'],
  ['ja', 'ja'],
  ['jp', 'ja'],
  ['japanese', 'ja'],
  ['日文', 'ja'],
  ['日语', 'ja'],
  ['日本語', 'ja'],
  ['ko', 'ko'],
  ['kr', 'ko'],
  ['korean', 'ko'],
  ['韩文', 'ko'],
  ['韩语', 'ko'],
  ['한국어', 'ko'],
]);

export function resolvePluginDataDir(fallbackDir = null) {
  return process.env.PLUGIN_DATA || fallbackDir || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'codex-review-data');
}

export function normalizeLanguage(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Pass a nonempty language value (for example: auto, en, zh-CN).');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) {
    throw new Error('Pass a valid single-line language value (for example: auto, en, zh-CN).');
  }
  const alias = LANGUAGE_ALIASES.get(trimmed.toLowerCase());
  return alias ?? trimmed;
}

export function describeLanguage(code) {
  const known = KNOWN_LANGUAGES.get(code);
  if (known) return known;
  return { code, label: code, promptName: code };
}

export function loadPreferences(dataDir) {
  const file = path.join(dataDir, PREFERENCES_FILE);
  if (!fs.existsSync(file)) {
    return { outputLanguage: 'auto', configured: false };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof parsed?.outputLanguage === 'string' && parsed.outputLanguage.trim()) {
      return { outputLanguage: normalizeLanguage(parsed.outputLanguage), configured: true };
    }
  } catch {
    // Fall back to default preferences on corrupt file.
  }
  return { outputLanguage: 'auto', configured: false };
}

export function saveOutputLanguage(dataDir, rawLanguage) {
  const code = normalizeLanguage(rawLanguage);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, PREFERENCES_FILE);
  let existing = {};
  if (fs.existsSync(file)) {
    try { existing = JSON.parse(fs.readFileSync(file, 'utf8')) ?? {}; } catch { existing = {}; }
  }
  const next = { ...existing, outputLanguage: code };
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return { outputLanguage: code, configured: true };
}

export function buildLanguageInstruction(code) {
  const info = describeLanguage(code);
  if (!info.promptName) return null;
  return `Output language requirement: Respond in ${info.promptName}. Keep code identifiers, file paths, severity tags, and CLI commands intact.`;
}

export function appendLanguageMarker(output, code) {
  const info = describeLanguage(code);
  if (!info.promptName) return output;
  const trimmed = output.endsWith('\n') ? output : `${output}\n`;
  return `${trimmed}\n[codex-output-language: ${info.promptName}]\n`;
}
