'use strict';

const { getDb } = require('../db/database');
const { normalizeArxivUrl } = require('../utils/webFetcher');

const MEM_STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'across', 'using',
  'large', 'language', 'model', 'models', 'llm', 'llms', 'security', 'paper',
  'method', 'approach', 'system', 'systems', 'based', 'against', 'through',
]);

function memTokens(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9.\s-]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 2 && !MEM_STOP.has(w))
  );
}

function jaccardSet(a, b) {
  if (!a.size || !b.size) return 0;
  let hits = 0;
  for (const x of a) if (b.has(x)) hits++;
  return hits / (a.size + b.size - hits);
}

/**
 * Retrieve the rolling memory context of the last ~10 published posts for the agent.
 */
function getRollingMemory(agentId = 'sable') {
  const db = getDb();
  try {
    const rows = db.prepare(`
      SELECT text, topic_tags_json
      FROM posts
      WHERE agent_id = ?
      ORDER BY created_at DESC
      LIMIT 10
    `).all(agentId);

    return rows.map(row => {
      let topicTags = [];
      try {
        topicTags = JSON.parse(row.topic_tags_json || '[]');
      } catch (_e) {}
      return {
        text: row.text,
        topicTags,
      };
    });
  } catch (err) {
    console.error(`[MEMORY ERROR] Failed to fetch rolling memory: ${err.message}`);
    return [];
  }
}

/**
 * Persistent Research Memory:
 * Checks up to 200 historical accepted/rejected discoveries in SQLite (+ optional seedCorpus)
 * to detect near-duplicate submissions and surface related prior findings.
 */
function checkDuplicateMemory(candidate = {}, agentId = 'sable', seedCorpus = null) {
  const candUrl = candidate.url ? normalizeArxivUrl(candidate.url).toLowerCase().trim() : '';
  const candTitle = String(candidate.title || '').trim();
  const candTitleNorm = candTitle.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const candTokens = memTokens(`${candTitle} ${candidate.snippet || ''}`);

  let records = Array.isArray(seedCorpus) ? [...seedCorpus] : [];

  if (!Array.isArray(seedCorpus)) {
    try {
      const db = getDb();
      const postRows = db.prepare(`
        SELECT id, title, text, sources_json, owasp_tags_json, stack_matches_json, created_at
        FROM posts WHERE agent_id = ? ORDER BY created_at DESC LIMIT 200
      `).all(agentId);

      for (const r of postRows) {
        let srcs = [];
        try { srcs = JSON.parse(r.sources_json || '[]'); } catch (_e) {}
        records.push({
          id: r.id,
          title: r.title || (r.text || '').slice(0, 90),
          text: r.text || '',
          url: srcs[0] ? normalizeArxivUrl(srcs[0]).toLowerCase() : '',
          sourceTable: 'posts',
          createdAt: r.created_at,
        });
      }

      const rejRows = db.prepare(`
        SELECT id, title, url, scored_at FROM rejected_topics
        WHERE agent_id = ? ORDER BY scored_at DESC LIMIT 100
      `).all(agentId);

      for (const r of rejRows) {
        records.push({
          id: r.id,
          title: r.title || '',
          text: '',
          url: r.url ? normalizeArxivUrl(r.url).toLowerCase() : '',
          sourceTable: 'rejected_topics',
          createdAt: r.scored_at,
        });
      }
    } catch (err) {
      console.warn(`[MEMORY WARN] Historical check failed: ${err.message}`);
    }
  }

  let duplicateOf = null;
  let maxSim = 0;
  const relatedDiscoveries = [];

  for (const rec of records) {
    const recUrl = rec.url ? normalizeArxivUrl(rec.url).toLowerCase().trim() : '';
    const recTitleNorm = String(rec.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

    if (candUrl && recUrl && candUrl === recUrl) {
      maxSim = 1.0;
      duplicateOf = { id: rec.id, title: rec.title, url: rec.url, sourceTable: rec.sourceTable || 'posts', createdAt: rec.createdAt || null };
      break;
    }
    if (candTitleNorm && recTitleNorm && candTitleNorm === recTitleNorm) {
      maxSim = 0.99;
      duplicateOf = { id: rec.id, title: rec.title, url: rec.url, sourceTable: rec.sourceTable || 'posts', createdAt: rec.createdAt || null };
      break;
    }

    const recTokens = memTokens(`${rec.title || ''} ${rec.text || ''}`);
    const titleOnlySim = jaccardSet(memTokens(candTitle), memTokens(rec.title || ''));
    const fullSim = jaccardSet(candTokens, recTokens);
    const sim = Math.max(titleOnlySim, fullSim);

    if (sim >= 0.72 && sim > maxSim) {
      maxSim = sim;
      duplicateOf = { id: rec.id, title: rec.title, url: rec.url, sourceTable: rec.sourceTable || 'posts', createdAt: rec.createdAt || null };
    } else if (sim >= 0.22 && rec.sourceTable === 'posts') {
      relatedDiscoveries.push({
        id: rec.id,
        title: rec.title,
        url: rec.url,
        overlapPct: Math.round(sim * 100),
      });
    }
  }

  relatedDiscoveries.sort((a, b) => b.overlapPct - a.overlapPct);

  return {
    isDuplicate: Boolean(duplicateOf),
    similarityScore: Math.round(maxSim * 100),
    duplicateOf,
    relatedDiscoveries: relatedDiscoveries.slice(0, 3),
  };
}

module.exports = { getRollingMemory, checkDuplicateMemory };
