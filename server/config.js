'use strict';

require('dotenv').config();

// ─── Multi-Key Pool Collection ────────────────────────────────────────────────

function collectKeys(baseNames = []) {
  const found = [];
  const pushVal = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    for (const part of raw.split(',')) {
      const k = part.trim();
      if (!k || /^(your[-_]|placeholder|changeme)/i.test(k)) continue;
      if (!found.includes(k)) found.push(k);
    }
  };

  for (const base of baseNames) {
    pushVal(process.env[base]);
    pushVal(process.env[`${base}S`]);
    for (let i = 1; i <= 10; i++) {
      pushVal(process.env[`${base}_${i}`]);
    }
  }
  return found;
}

const OPENROUTER_KEYS = collectKeys(['OPENROUTER_API_KEY']);
const GEMINI_KEYS = collectKeys(['GEMINI_API_KEY', 'GOOGLE_API_KEY']);
const NVIDIA_KEYS = collectKeys(['NVIDIA_API_KEY']);
const GROQ_KEYS = collectKeys(['GROQ_API_KEY']);
const OPENAI_KEYS = collectKeys(['OPENAI_API_KEY']);

const HAS_ANY_LLM_KEY =
  OPENROUTER_KEYS.length > 0 ||
  GEMINI_KEYS.length > 0 ||
  NVIDIA_KEYS.length > 0 ||
  GROQ_KEYS.length > 0 ||
  OPENAI_KEYS.length > 0;

// ─── Validation ───────────────────────────────────────────────────────────────

const allowMock = process.env.ALLOW_MOCK_MODE === 'true';
const isVercel = !!process.env.VERCEL;

if (!allowMock && !HAS_ANY_LLM_KEY) {
  const msg =
    '[CONFIG ERROR] No LLM API keys found in environment.\n' +
    'Set OPENROUTER_API_KEY (or _1.._10 / comma-separated), NVIDIA_API_KEY, GEMINI_API_KEY, or set ALLOW_MOCK_MODE=true.';
  if (isVercel) {
    console.error(msg);
  } else {
    console.error(msg);
    process.exit(1);
  }
}

// ─── Exports ──────────────────────────────────────────────────────────────────

const rawModel = (process.env.GEMINI_MODEL || '').trim();
const safeModel = rawModel && !/^(nvapi-|sk-|AIza)/.test(rawModel) ? rawModel : 'openai/gpt-4o-mini';

module.exports = {
  PORT: parseInt(process.env.PORT || '3000', 10),

  // Multi-key provider pools
  OPENROUTER_KEYS,
  GEMINI_KEYS,
  NVIDIA_KEYS,
  GROQ_KEYS,
  OPENAI_KEYS,
  HAS_ANY_LLM_KEY,

  // Primary convenience fields (backward compatible)
  GEMINI_API_KEY: GEMINI_KEYS[0] || null,
  NVIDIA_API_KEY: NVIDIA_KEYS[0] || null,
  OPENROUTER_API_KEY: OPENROUTER_KEYS[0] || null,
  GEMINI_MODEL: safeModel,

  ALLOW_MOCK_MODE: allowMock,
  CRON_SCHEDULE: process.env.CRON_SCHEDULE || '*/30 * * * *',

  PERSONA: {
    id: 'sable',
    name: 'Sable',
    domain: 'AI & LLM Security Research',
    voiceNotes:
      'Skeptical, precise, and technically authoritative. ' +
      'Covers LLM vulnerabilities, prompt injection, model supply-chain risks, ' +
      'and sandbox safety. Cites sources. Explains implications. Never hypes.',
  },
};
