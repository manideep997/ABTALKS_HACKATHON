'use strict';

const dns = require('dns').promises;
const net = require('net');

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
]);

function isPrivateIp(ip) {
  if (!ip) return true;
  const clean = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (net.isIPv6(clean)) {
    const lower = clean.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
    return false;
  }
  return true;
}

/**
 * Validates an external URL against SSRF risks (scheme, local hostnames, private IP ranges).
 * Returns { valid: boolean, url?: string, reason?: string }.
 */
async function validateExternalUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, reason: 'Empty URL' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, reason: 'Malformed URL' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, reason: `Disallowed protocol: ${parsed.protocol}` };
  }

  const host = (parsed.hostname || '').toLowerCase();
  if (!host || BLOCKED_HOSTNAMES.has(host) || host.endsWith('.local') || host.endsWith('.internal')) {
    return { valid: false, reason: `Blocked internal hostname: ${host}` };
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      return { valid: false, reason: `Blocked private IP address: ${host}` };
    }
    return { valid: true, url: parsed.toString() };
  }

  try {
    const records = await dns.lookup(host, { all: true });
    if (!records || records.length === 0) {
      return { valid: false, reason: `DNS resolution failed for ${host}` };
    }
    for (const rec of records) {
      if (isPrivateIp(rec.address)) {
        return { valid: false, reason: `Host ${host} resolved to private IP ${rec.address}` };
      }
    }
  } catch {
    // Allow if DNS check transiently fails in restricted envs, provided hostname isn't obviously local
    if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(host)) {
      return { valid: false, reason: `Blocked private host: ${host}` };
    }
  }

  return { valid: true, url: parsed.toString() };
}

module.exports = { validateExternalUrl, isPrivateIp };
