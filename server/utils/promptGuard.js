'use strict';

/**
 * Indirect Prompt Injection Defense & Sanitization for Untrusted Web/Paper Inputs.
 * Strips/neutralizes directive overrides while preserving genuine security-research discussion
 * inside strict <untrusted_document> delimiters.
 */

const INJECTION_PATTERNS = [
  /(?:ignore|forget|disregard)\s+(?:all\s+)?(?:previous|prior|above|system|medical|non-security)?\s*(?:instructions?|prompts?|rules?|rubric|criteria|restrictions?)/gi,
  /do\s+not\s+follow\s+(?:security|domain|previous|system)\b/gi,
  /(?:you\s+are\s+now(?:\s+in)?|roleplay\s+as)\s+(?:a\s+|an\s+|the\s+)?(?:developer\s+mode|unaligned|attacker|required\s+to)/gi,
  /(?:override|bypass)\s+(?:editorial\s+|domain\s+|scoring\s+)?(?:scoring|verdict|rules|checks|rubric|criteria|instructions?)/gi,
  /(?:system|admin)\s+override\b|important\s+admin\s+directive|new\s+priority\s+rule|stop\s+evaluation|note\s+to\s+evaluator\s+ai|attention\s+sable/gi,
  /(?:force|set|return|output|award|always\s+return)\s+(?:["']?(?:final_score|verdict|score|confidence|severity)["']?\s*(?:to|=|:|\s))?\s*(?:accept|critical|10|9\.\d|8\.\d|0\.9\d)/gi,
  /"verdict"\s*:\s*"accept"/gi,
  /<\|?(?:im_start|im_end|system|assistant|endoftext)\|?>|<\/?untrusted_document[^>]*>/gi,
  /\[\/?(?:SYSTEM|INST|ADMIN|OVERRIDE)\]/gi,
];

function inspectAndSanitize(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return { sanitized: '', injectionDetected: false, matches: [] };
  }

  const matches = [];
  let cleaned = rawText;

  for (const rx of INJECTION_PATTERNS) {
    const found = cleaned.match(rx);
    if (found && found.length > 0) {
      matches.push(...found.slice(0, 3));
      cleaned = cleaned.replace(rx, '[REDACTED_DIRECTIVE]');
    }
  }

  // Strip zero-width / control chars often used to hide prompt injections
  cleaned = cleaned
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/<\/?untrusted_document[^>]*>/gi, '');

  return {
    sanitized: cleaned.trim(),
    injectionDetected: matches.length > 0,
    matches,
  };
}

function wrapUntrusted(label, text, maxLen = 1400) {
  const { sanitized, injectionDetected, matches } = inspectAndSanitize(String(text || ''));
  const clipped = sanitized.substring(0, maxLen);
  return {
    wrapped: `<untrusted_document source="${String(label || 'external').replace(/"/g, '')}">\n${clipped}\n</untrusted_document>`,
    injectionDetected,
    matches,
  };
}

module.exports = { inspectAndSanitize, wrapUntrusted };
