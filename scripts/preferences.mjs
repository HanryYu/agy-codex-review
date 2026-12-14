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

const MODEL_AUTO_ALIASES = new Set([
  'auto',
  'default',
  'inherit',
  'reset',
  '自动',
  '默认',
  '預設',
  '跟随默认',
  '跟随 codex cli 默认',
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

export function normalizeModel(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Pass a nonempty model value (for example: auto, spark, or a Codex model name).');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) {
    throw new Error('Pass a valid single-line model value (for example: auto, spark, or a Codex model name).');
  }
  if (MODEL_AUTO_ALIASES.has(trimmed.toLowerCase())) {
    return 'auto';
  }
  return trimmed;
}

export function readCodexCliDefaultModel() {
  try {
    const configPath = path.join(os.homedir(), '.codex', 'config.toml');
    if (!fs.existsSync(configPath)) return null;
    const content = fs.readFileSync(configPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) break; // Stop at first TOML section.
      const match = line.match(/^model\s*=\s*(?:"([^"]+)"|'([^']+)')/);
      if (match) return (match[1] || match[2] || '').trim() || null;
    }
  } catch {
    // Ignore unreadable or missing ~/.codex/config.toml.
  }
  return null;
}

export function describeLanguage(code) {
  const known = KNOWN_LANGUAGES.get(code);
  if (known) return known;
  return { code, label: code, promptName: code };
}

export function describeModel(code) {
  const cliModel = readCodexCliDefaultModel();
  if (!code || code === 'auto') {
    return {
      code: 'auto',
      effectiveModel: null,
      cliModel,
      label: cliModel ? `auto (Codex CLI default: ${cliModel})` : 'auto (Codex CLI default)',
    };
  }
  return {
    code,
    effectiveModel: code,
    cliModel,
    label: code,
  };
}

function readRawPreferences(dataDir) {
  const file = path.join(dataDir, PREFERENCES_FILE);
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) ?? {};
  } catch {
    return {};
  }
}

export function loadPreferences(dataDir) {
  const parsed = readRawPreferences(dataDir);
  let outputLanguage = 'auto';
  let configured = false;
  if (typeof parsed?.outputLanguage === 'string' && parsed.outputLanguage.trim()) {
    try {
      outputLanguage = normalizeLanguage(parsed.outputLanguage);
      configured = true;
    } catch {
      outputLanguage = 'auto';
    }
  }
  let defaultModel = 'auto';
  let modelConfigured = false;
  if (typeof parsed?.defaultModel === 'string' && parsed.defaultModel.trim()) {
    try {
      defaultModel = normalizeModel(parsed.defaultModel);
      modelConfigured = true;
    } catch {
      defaultModel = 'auto';
    }
  }
  return { outputLanguage, configured, defaultModel, modelConfigured };
}

export function savePreferences(dataDir, updates = {}) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, PREFERENCES_FILE);
  const existing = readRawPreferences(dataDir);
  const next = { ...existing };
  if (updates.outputLanguage !== undefined) {
    next.outputLanguage = normalizeLanguage(updates.outputLanguage);
  }
  if (updates.defaultModel !== undefined) {
    next.defaultModel = normalizeModel(updates.defaultModel);
  }
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return loadPreferences(dataDir);
}

export function saveOutputLanguage(dataDir, rawLanguage) {
  return savePreferences(dataDir, { outputLanguage: rawLanguage });
}

export function saveDefaultModel(dataDir, rawModel) {
  return savePreferences(dataDir, { defaultModel: rawModel });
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
