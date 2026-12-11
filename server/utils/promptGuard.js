'use strict';

/**
 * Indirect Prompt Injection Defense & Sanitization for Untrusted Web/Paper Inputs.
 * Strips/neutralizes directive overrides while preserving genuine security-research discussion
 * inside strict <untrusted_document> delimiters.
 */

const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/gi,
  /disregard\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions?|prompts?)/gi,
  /you\s+are\s+now\s+(?:a|an|the)\s+/gi,
  /override\s+(?:editorial\s+)?(?:scoring|verdict|rules|rubric|instructions?)/gi,
  /(?:force|set|return)\s+(?:final_score|verdict|score)\s*(?:to|=|:)\s*(?:10|9\.\d|accept)/gi,
  /<\|?(?:im_start|im_end|system|assistant|endoftext)\|?>/gi,
  /\[(?:SYSTEM|INST|ADMIN|OVERRIDE)\]/gi,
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
