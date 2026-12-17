'use strict';

const axios = require('axios');
const { getDb } = require('../db/database');
const { fetchWebContent } = require('../utils/webFetcher');
const { checkDuplicateMemory } = require('./memory');

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'across', 'using',
  'large', 'language', 'model', 'models', 'llm', 'llms', 'security', 'attack', 'attacks',
  'paper', 'method', 'approach', 'system', 'systems', 'based', 'against', 'through',
]);

function extractKeyTokens(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 3 && !STOP_WORDS.has(w))
  );
}

/**
 * Compute novelty score (0-100) by comparing candidate against existing posts in SQLite.
 * 100 = completely novel topic; lower = high overlap with an already published post.
 */
function computeNoveltyScore(candidate, agentId = 'sable') {
  try {
    const db = getDb();
    const recent = db.prepare(`
      SELECT title, text FROM posts WHERE agent_id = ? ORDER BY created_at DESC LIMIT 20
    `).all(agentId);

    if (!recent || recent.length === 0) return { noveltyScore: 100, closestOverlap: 0 };

    const candTokens = extractKeyTokens(`${candidate.title || ''} ${candidate.snippet || ''} ${(candidate.fetchedContent || '').slice(0, 500)}`);
    if (candTokens.size === 0) return { noveltyScore: 100, closestOverlap: 0 };

    let maxJaccard = 0;
    for (const row of recent) {
      const postTokens = extractKeyTokens(`${row.title || ''} ${row.text || ''}`);
      if (postTokens.size === 0) continue;
      let intersection = 0;
      for (const t of candTokens) {
        if (postTokens.has(t)) intersection++;
      }
      const union = candTokens.size + postTokens.size - intersection;
      const jaccard = union > 0 ? intersection / union : 0;
      if (jaccard > maxJaccard) maxJaccard = jaccard;
    }

    const overlapPct = Math.round(maxJaccard * 100);
    return {
      noveltyScore: Math.max(0, 100 - overlapPct),
      closestOverlap: overlapPct,
    };
  } catch {
    return { noveltyScore: 100, closestOverlap: 0 };
  }
}

/**
 * 2nd-Hop Corroboration:
 * - Extracts linked GitHub PoC URLs from paper text and fetches code/README stats
 * - Checks OpenAlex citation count if available
 * - Computes novelty against published memory
 */
async function corroborateCandidate(candidate, agentId = 'sable') {
  const { noveltyScore, closestOverlap } = computeNoveltyScore(candidate, agentId);
  const memMatch = checkDuplicateMemory(candidate, agentId);
  const extraSources = [];
  const corroborationNotes = [];
  if (memMatch.isDuplicate && memMatch.duplicateOf) {
    corroborationNotes.push(`Duplicate match (${memMatch.similarityScore}%): previously recorded as "${memMatch.duplicateOf.title}"`);
  }

  const textBlob = `${candidate.url || ''} ${candidate.snippet || ''} ${candidate.fetchedContent || ''}`;

  // 1. Check for linked GitHub PoC repo inside paper/abstract (if candidate URL itself isn't already that repo)
  const ghMatches = textBlob.match(/https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/gi) || [];
  const primaryUrlLower = (candidate.url || '').toLowerCase();
  const linkedRepo = ghMatches.find(u => !primaryUrlLower.includes(u.toLowerCase()));

  if (linkedRepo) {
    try {
      const repoContent = await Promise.race([
        fetchWebContent(linkedRepo, ''),
        new Promise(r => setTimeout(() => r(''), 3500)),
      ]);
      if (repoContent && repoContent.length > 60) {
        extraSources.push(linkedRepo);
        const fileLine = repoContent.match(/Repo Files:[^\n]+/i)?.[0] || 'Linked GitHub PoC repository found';
        corroborationNotes.push(`Linked PoC (${linkedRepo}): ${fileLine}`);
      }
    } catch (_e) {}
  }

  // 2. Quick OpenAlex citation check for academic papers (best effort, 3s cap)
  if (candidate.title && (candidate.url || '').includes('arxiv.org')) {
    try {
      const oaUrl = `https://api.openalex.org/works?search=${encodeURIComponent(candidate.title)}&per_page=1&select=title,cited_by_count,publication_year`;
      const resp = await axios.get(oaUrl, { timeout: 3000, headers: { 'User-Agent': 'Sable-SecurityBot/1.0' } });
      const work = resp.data?.results?.[0];
      if (work && typeof work.cited_by_count === 'number') {
        corroborationNotes.push(`OpenAlex citations: ${work.cited_by_count} (${work.publication_year || 'recent'})`);
      }
    } catch (_e) {}
  }

  return {
    noveltyScore: memMatch.isDuplicate ? Math.min(noveltyScore, 100 - memMatch.similarityScore) : noveltyScore,
    closestOverlap: Math.max(closestOverlap, memMatch.similarityScore || 0),
    isDuplicate: memMatch.isDuplicate,
    duplicateOf: memMatch.duplicateOf,
    relatedDiscoveries: memMatch.relatedDiscoveries,
    extraSources,
    corroborationNotes,
  };
}

module.exports = { corroborateCandidate, computeNoveltyScore };
