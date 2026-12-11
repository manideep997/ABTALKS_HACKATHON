'use strict';

const path = require('path');
const fs   = require('fs');

const isVercel = !!process.env.VERCEL;
const DB_PATH = process.env.DATABASE_PATH ||
  (isVercel ? '/tmp/sable.db' : path.join(__dirname, '..', '..', 'sable.db'));
const DB_DIR  = path.dirname(DB_PATH);

let db;

function openDatabase() {
  if (!fs.existsSync(DB_DIR)) {
    fs.mkdirSync(DB_DIR, { recursive: true });
  }

  try {
    const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(DB_PATH);
    try { d.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;'); } catch (_) {}
    console.log(`[DB] SQLite ready (node:sqlite) at: ${DB_PATH}`);
    return {
      exec: (sql) => d.exec(sql),
      prepare: (sql) => d.prepare(sql),
      _raw: d,
    };
  } catch (e2) {
    throw new Error(`node:sqlite not available. Upgrade to Node 22.5+. Details: ${e2.message}`);
  }
}

function getDb() {
  if (!db) {
    db = openDatabase();
    initSchema();
  }
  return db;
}

function ensureColumns(table, cols) {
  const existing = db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name);
  for (const [colName, colDef] of cols) {
    if (!existing.includes(colName)) {
      try {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${colName} ${colDef};`);
      } catch (_e) {}
    }
  }
}

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      domain      TEXT NOT NULL,
      voice_notes TEXT NOT NULL,
      created_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS posts (
      id                   TEXT PRIMARY KEY,
      agent_id             TEXT NOT NULL,
      created_at           TEXT NOT NULL,
      text                 TEXT NOT NULL,
      rationale            TEXT NOT NULL,
      sources_json         TEXT NOT NULL,
      topic_tags_json      TEXT NOT NULL,
      is_mock              INTEGER NOT NULL DEFAULT 0,
      title                TEXT DEFAULT '',
      confidence           REAL DEFAULT 0.8,
      severity             TEXT DEFAULT 'high',
      owasp_tags_json      TEXT DEFAULT '[]',
      atlas_tags_json      TEXT DEFAULT '[]',
      evidence_quotes_json TEXT DEFAULT '[]',
      stack_matches_json   TEXT DEFAULT '[]',
      defenses_json        TEXT DEFAULT '[]',
      grounding_score      INTEGER DEFAULT 85,
      novelty_score        INTEGER DEFAULT 100,
      FOREIGN KEY (agent_id) REFERENCES agents(id)
    );

    CREATE TABLE IF NOT EXISTS seen_topics (
      id            TEXT PRIMARY KEY,
      agent_id      TEXT NOT NULL,
      url           TEXT NOT NULL,
      title         TEXT NOT NULL,
      fingerprint   TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      UNIQUE (agent_id, fingerprint)
    );

    CREATE TABLE IF NOT EXISTS rejected_topics (
      id         TEXT PRIMARY KEY,
      agent_id   TEXT NOT NULL,
      title      TEXT NOT NULL,
      url        TEXT NOT NULL,
      reason     TEXT NOT NULL,
      score      INTEGER NOT NULL,
      scored_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS execution_logs (
      id          TEXT PRIMARY KEY,
      agent_id    TEXT NOT NULL,
      run_id      TEXT NOT NULL,
      step        TEXT NOT NULL,
      status      TEXT NOT NULL,
      detail      TEXT NOT NULL,
      duration_ms INTEGER DEFAULT 0,
      tokens_used INTEGER DEFAULT 0,
      cost_usd    REAL DEFAULT 0,
      created_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS token_usage (
      id                TEXT PRIMARY KEY,
      agent_id          TEXT NOT NULL,
      model             TEXT NOT NULL,
      operation         TEXT NOT NULL,
      prompt_tokens     INTEGER DEFAULT 0,
      completion_tokens INTEGER DEFAULT 0,
      cost_usd          REAL DEFAULT 0,
      created_at        TEXT NOT NULL
    );

    INSERT OR IGNORE INTO agents (id, name, domain, voice_notes, created_at)
    VALUES ('sable', 'Sable', 'AI & LLM Security Research', 'Skeptical, precise, and technically authoritative.', '2026-08-08T00:00:00.000Z');
  `);

  // Safe migrations for pre-existing local SQLite databases
  ensureColumns('posts', [
    ['title', "TEXT DEFAULT ''"],
    ['confidence', 'REAL DEFAULT 0.8'],
    ['severity', "TEXT DEFAULT 'high'"],
    ['owasp_tags_json', "TEXT DEFAULT '[]'"],
    ['atlas_tags_json', "TEXT DEFAULT '[]'"],
    ['evidence_quotes_json', "TEXT DEFAULT '[]'"],
    ['stack_matches_json', "TEXT DEFAULT '[]'"],
    ['defenses_json', "TEXT DEFAULT '[]'"],
    ['grounding_score', 'INTEGER DEFAULT 85'],
    ['novelty_score', 'INTEGER DEFAULT 100'],
  ]);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_posts_agent_time ON posts(agent_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_rejected_agent_time ON rejected_topics(agent_id, scored_at DESC);
    CREATE INDEX IF NOT EXISTS idx_seen_agent_time ON seen_topics(agent_id, first_seen_at);
    CREATE INDEX IF NOT EXISTS idx_logs_agent_time ON execution_logs(agent_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tokens_agent_time ON token_usage(agent_id, created_at DESC);
  `);
}

function logTrace(agentId, runId, step, status, detail, durationMs = 0, tokensUsed = 0, costUsd = 0) {
  try {
    const d = getDb();
    const id = `tr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    d.prepare(`
      INSERT INTO execution_logs (id, agent_id, run_id, step, status, detail, duration_ms, tokens_used, cost_usd, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, agentId || 'sable', runId || 'manual', step, status, String(detail || '').slice(0, 400), Math.round(durationMs), Math.round(tokensUsed), Number(costUsd) || 0, new Date().toISOString());
  } catch (_e) {}
}

// Rough per-1M pricing map for transparent cost telemetry
const MODEL_PRICING = {
  'openai/gpt-4o': { in: 2.5, out: 10.0 },
  'openai/gpt-4o-mini': { in: 0.15, out: 0.6 },
  'anthropic/claude-sonnet-4.5': { in: 3.0, out: 15.0 },
  'deepseek/deepseek-chat': { in: 0.27, out: 1.1 },
};

function recordTokenUsage(agentId, model, operation, usage) {
  if (!usage) return { totalTokens: 0, costUsd: 0 };
  const pTokens = Number(usage.prompt_tokens || 0);
  const cTokens = Number(usage.completion_tokens || 0);
  const rates = MODEL_PRICING[model] || { in: 1.0, out: 3.0 };
  const costUsd = ((pTokens * rates.in) + (cTokens * rates.out)) / 1_000_000;
  try {
    const d = getDb();
    const id = `tok_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    d.prepare(`
      INSERT INTO token_usage (id, agent_id, model, operation, prompt_tokens, completion_tokens, cost_usd, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, agentId || 'sable', model || 'unknown', operation, pTokens, cTokens, costUsd, new Date().toISOString());
  } catch (_e) {}
  return { totalTokens: pTokens + cTokens, costUsd };
}

module.exports = { getDb, logTrace, recordTokenUsage };
