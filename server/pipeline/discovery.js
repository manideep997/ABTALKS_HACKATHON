'use strict';

const axios = require('axios');
const crypto = require('crypto');
const { getDb } = require('../db/database');

const AI_SEC_REGEX = /\b(llm|ai|language model|gpt|claude|gemini|langchain|llamaindex|openai|anthropic|huggingface|transformers|mcp|ollama|vllm|rag|prompt|jailbreak|pytorch|tensorflow|onnx|gradio|mlflow|agent|vector|embedding|deepfake|adversarial|backdoor)\b/i;

/**
 * Generate a fuzzy fingerprint from a title for deduplication.
 */
function createFingerprint(title) {
  const normalized = (title || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return crypto.createHash('md5').update(normalized).digest('hex');
}

/**
 * 1. Hacker News Algolia API (No API key required)
 */
async function fetchHackerNews() {
  try {
    const queries = [
      'https://hn.algolia.com/api/v1/search?query=prompt+injection+LLM+security&tags=story&hitsPerPage=5',
      'https://hn.algolia.com/api/v1/search?query=jailbreak+LLM&tags=story&hitsPerPage=5',
    ];
    const responses = await Promise.all(queries.map(u => axios.get(u, { timeout: 7000 })));
    const seenIds = new Set();
    const candidates = [];

    for (const response of responses) {
      const hits = (response.data && response.data.hits) || [];
      for (const hit of hits) {
        if (seenIds.has(hit.objectID)) continue;
        seenIds.add(hit.objectID);
        const itemUrl = hit.url || `https://news.ycombinator.com/item?id=${hit.objectID}`;
        const title = hit.title || '';
        if (!title) continue;

        candidates.push({
          title: title.trim(),
          url: itemUrl,
          snippet: hit.story_text ? hit.story_text.substring(0, 500) : `HN points: ${hit.points || 0}, comments: ${hit.num_comments || 0}`,
          source: 'HackerNews',
          publishedAt: hit.created_at || new Date().toISOString(),
        });
      }
    }
    return candidates;
  } catch (err) {
    console.error(`[DISCOVERY WARN] HackerNews fetch failed: ${err.message}`);
    return [];
  }
}

/**
 * 2. arXiv cs.CR (Cryptography & Security) API
 */
async function fetchArXiv() {
  try {
    const url = 'https://export.arxiv.org/api/query?search_query=cat:cs.CR+AND+(LLM+OR+language+model+OR+prompt+injection+OR+jailbreak+OR+adversarial)&sortBy=submittedDate&sortOrder=descending&max_results=8';
    const response = await axios.get(url, { timeout: 9000 });
    const xml = response.data || '';

    const entryMatches = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
    const candidates = [];

    for (const entryStr of entryMatches) {
      const titleMatch = entryStr.match(/<title>([\s\S]*?)<\/title>/);
      const idMatch = entryStr.match(/<id>([\s\S]*?)<\/id>/);
      const summaryMatch = entryStr.match(/<summary>([\s\S]*?)<\/summary>/);
      const publishedMatch = entryStr.match(/<published>([\s\S]*?)<\/published>/);

      const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
      const rawUrl = idMatch ? idMatch[1].trim() : '';
      const snippet = summaryMatch ? summaryMatch[1].replace(/\s+/g, ' ').trim().substring(0, 700) : '';
      const publishedAt = publishedMatch ? publishedMatch[1].trim() : new Date().toISOString();

      if (!title || !rawUrl) continue;

      candidates.push({
        title,
        url: rawUrl,
        snippet,
        source: 'arXiv',
        publishedAt,
      });
    }
    return candidates;
  } catch (err) {
    console.error(`[DISCOVERY WARN] arXiv fetch failed: ${err.message}`);
    return [];
  }
}

/**
 * 3. GitHub Security Advisories (GHSA) — real supply-chain & AI framework CVEs
 */
async function fetchGitHubAdvisories() {
  try {
    const resp = await axios.get('https://api.github.com/advisories?per_page=25', {
      timeout: 6000,
      headers: { 'User-Agent': 'Sable-SecurityBot/1.0', Accept: 'application/vnd.github+json' },
    });
    const list = Array.isArray(resp.data) ? resp.data : [];
    const candidates = [];

    for (const adv of list) {
      const pkgText = (adv.vulnerabilities || []).map(v => v.package?.name || '').join(' ');
      const blob = `${adv.summary || ''} ${adv.description || ''} ${pkgText}`;
      if (!AI_SEC_REGEX.test(blob)) continue;

      const title = `[${adv.ghsa_id}${adv.cve_id ? ` / ${adv.cve_id}` : ''}] ${adv.summary || 'Security Advisory'}`;
      candidates.push({
        title: title.trim(),
        url: adv.html_url || `https://github.com/advisories/${adv.ghsa_id}`,
        snippet: `Severity: ${(adv.severity || 'unknown').toUpperCase()} | Packages: ${pkgText || 'N/A'} — ${(adv.description || adv.summary || '').replace(/\s+/g, ' ').substring(0, 500)}`,
        source: 'GHSA',
        publishedAt: adv.published_at || new Date().toISOString(),
      });
    }
    return candidates;
  } catch (err) {
    console.error(`[DISCOVERY WARN] GHSA fetch failed: ${err.message}`);
    return [];
  }
}

/**
 * 4. GitHub PoC & AI Security Repositories
 */
async function fetchGitHubSecurityRepos() {
  try {
    const url = 'https://api.github.com/search/repositories?q=(prompt-injection+OR+llm-security+OR+jailbreak+OR+mcp-security+OR+rag-poisoning)&sort=updated&order=desc&per_page=8';
    const resp = await axios.get(url, {
      timeout: 6000,
      headers: { 'User-Agent': 'Sable-SecurityBot/1.0', Accept: 'application/vnd.github+json' },
    });
    const items = resp.data?.items || [];
    return items
      .filter(r => r.html_url && r.full_name && (r.stargazers_count || 0) >= 3)
      .map(r => ({
        title: `GitHub PoC/Tool: ${r.full_name} — ${(r.description || 'AI Security Repository').substring(0, 120)}`,
        url: r.html_url,
        snippet: `Stars: ${r.stargazers_count} | Topics: ${(r.topics || []).join(', ')} — ${r.description || ''}`,
        source: 'GitHub',
        publishedAt: r.pushed_at || r.updated_at || new Date().toISOString(),
      }));
  } catch (err) {
    console.error(`[DISCOVERY WARN] GitHub repos fetch failed: ${err.message}`);
    return [];
  }
}

/**
 * 5. NVD CVE 2.0 API (LLM vulnerabilities)
 */
async function fetchNvdCves() {
  try {
    const url = 'https://services.nvd.nist.gov/rest/json/cves/2.0?keywordSearch=LLM&resultsPerPage=8';
    const resp = await axios.get(url, {
      timeout: 6000,
      headers: { 'User-Agent': 'Sable-SecurityBot/1.0' },
    });
    const vulns = resp.data?.vulnerabilities || [];
    const candidates = [];

    for (const v of vulns) {
      const cve = v.cve;
      if (!cve?.id) continue;
      const descObj = (cve.descriptions || []).find(d => d.lang === 'en') || cve.descriptions?.[0];
      const desc = (descObj?.value || '').replace(/\s+/g, ' ').trim();
      if (!desc) continue;

      candidates.push({
        title: `${cve.id}: ${desc.substring(0, 120)}${desc.length > 120 ? '…' : ''}`,
        url: `https://nvd.nist.gov/vuln/detail/${cve.id}`,
        snippet: desc.substring(0, 600),
        source: 'NVD-CVE',
        publishedAt: cve.published || new Date().toISOString(),
      });
    }
    return candidates;
  } catch (err) {
    console.error(`[DISCOVERY WARN] NVD CVE fetch failed: ${err.message}`);
    return [];
  }
}

/**
 * 6. Security Research Lab Blogs (Trail of Bits RSS)
 */
async function fetchSecurityBlogs() {
  try {
    const resp = await axios.get('https://blog.trailofbits.com/feed/', {
      timeout: 6000,
      responseType: 'text',
      headers: { 'User-Agent': 'Sable-SecurityBot/1.0' },
    });
    const xml = String(resp.data || '');
    const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
    const candidates = [];

    for (const item of items.slice(0, 15)) {
      const titleMatch = item.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/);
      const linkMatch = item.match(/<link>([\s\S]*?)<\/link>/);
      const descMatch = item.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/);
      const pubMatch = item.match(/<pubDate>([\s\S]*?)<\/pubDate>/);

      const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
      const link = linkMatch ? linkMatch[1].trim() : '';
      const desc = descMatch ? descMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
      if (!title || !link || !AI_SEC_REGEX.test(`${title} ${desc}`)) continue;

      candidates.push({
        title: `Trail of Bits: ${title}`,
        url: link,
        snippet: desc.substring(0, 500),
        source: 'TrailOfBits',
        publishedAt: pubMatch ? new Date(pubMatch[1]).toISOString() : new Date().toISOString(),
      });
    }
    return candidates;
  } catch (err) {
    console.error(`[DISCOVERY WARN] Security blog RSS fetch failed: ${err.message}`);
    return [];
  }
}

// Cache raw external discovery results for 10 minutes to minimize external API calls
let rawDiscoveryCache = { fetchedAt: 0, candidates: [] };
const DISCOVERY_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * Discover fresh candidate topics across 6 live sources and deduplicate via 72h sliding window.
 */
async function discover(agentId = 'sable') {
  let rawCandidates;
  if (Date.now() - rawDiscoveryCache.fetchedAt < DISCOVERY_CACHE_TTL_MS && rawDiscoveryCache.candidates.length > 0) {
    console.log(`[DISCOVERY] Using cached feed candidates (${rawDiscoveryCache.candidates.length} items, age ${Math.round((Date.now() - rawDiscoveryCache.fetchedAt) / 1000)}s).`);
    rawCandidates = rawDiscoveryCache.candidates;
  } else {
    console.log(`[DISCOVERY] Fetching live candidates across 6 sources for agent "${agentId}"...`);

    const [arxivTopics, hnTopics, ghsaTopics, ghRepos, nvdCves, blogTopics] = await Promise.all([
      fetchArXiv(),
      fetchHackerNews(),
      fetchGitHubAdvisories(),
      fetchGitHubSecurityRepos(),
      fetchNvdCves(),
      fetchSecurityBlogs(),
    ]);

    console.log(
      `[DISCOVERY] Raw counts — arXiv:${arxivTopics.length} HN:${hnTopics.length} GHSA:${ghsaTopics.length} GitHub:${ghRepos.length} NVD:${nvdCves.length} Blogs:${blogTopics.length}`
    );

    // Interleave across all active sources so every batch mixes papers, advisories, PoCs & news
    const streams = [arxivTopics, ghsaTopics, nvdCves, ghRepos, hnTopics, blogTopics];
    rawCandidates = [];
    const maxLen = Math.max(...streams.map(s => s.length), 0);
    for (let i = 0; i < maxLen; i++) {
      for (const s of streams) {
        if (i < s.length) rawCandidates.push(s[i]);
      }
    }

    if (rawCandidates.length > 0) {
      rawDiscoveryCache = { fetchedAt: Date.now(), candidates: rawCandidates };
    }
  }

  const db = getDb();
  const cutoffIso = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();

  // Prune entries older than the 72-hour sliding window
  try {
    db.prepare('DELETE FROM seen_topics WHERE agent_id = ? AND first_seen_at < ?').run(agentId, cutoffIso);
  } catch (_e) {}

  const freshCandidates = [];
  const seenBatchUrls = new Set();

  for (const candidate of rawCandidates) {
    if (!candidate.url || seenBatchUrls.has(candidate.url)) continue;
    seenBatchUrls.add(candidate.url);

    const fingerprint = createFingerprint(candidate.title);

    const urlMatch = db.prepare('SELECT id FROM seen_topics WHERE agent_id = ? AND url = ? AND first_seen_at >= ?').get(agentId, candidate.url, cutoffIso);
    if (urlMatch) continue;

    const fpMatch = db.prepare('SELECT id FROM seen_topics WHERE agent_id = ? AND fingerprint = ? AND first_seen_at >= ?').get(agentId, fingerprint, cutoffIso);
    if (fpMatch) continue;

    candidate.fingerprint = fingerprint;
    freshCandidates.push(candidate);
  }

  console.log(`[DISCOVERY] ${freshCandidates.length} new candidates remaining after 72h deduplication.`);
  return freshCandidates;
}

/**
 * Mark a set of topics as seen in the database.
 */
function markTopicsSeen(agentId = 'sable', topics = []) {
  if (!topics || topics.length === 0) return;
  const db = getDb();
  const now = new Date().toISOString();

  for (const topic of topics) {
    const fingerprint = topic.fingerprint || createFingerprint(topic.title);
    const id = `seen_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
    try {
      db.prepare(`
        INSERT OR REPLACE INTO seen_topics (id, agent_id, url, title, fingerprint, first_seen_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, agentId, topic.url, topic.title, fingerprint, now);
    } catch (_err) {
      // Ignore duplicate insert errors
    }
  }
}

module.exports = {
  discover,
  markTopicsSeen,
  fetchHackerNews,
  fetchArXiv,
  fetchGitHubAdvisories,
  fetchGitHubSecurityRepos,
  fetchNvdCves,
  fetchSecurityBlogs,
  createFingerprint,
};
