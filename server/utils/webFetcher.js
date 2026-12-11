'use strict';

const axios = require('axios');
const { validateExternalUrl } = require('./urlValidator');

let pdfParse = null;
try {
  pdfParse = require('pdf-parse');
} catch (_e) {
  pdfParse = null;
}

/**
 * Resolve a paper title to a single canonical URL (prefer arxiv.org/abs/...).
 * Used by the title-only submission path in /simulate.
 * Returns null if no confident single match found.
 */
function normalizeArxivUrl(url) {
  if (!url || typeof url !== 'string') return url;
  const m = url.match(/arxiv\.org\/(?:pdf|abs)\/(\d+\.\d+(?:v\d+)?|\w+\/\d+)(?:\.pdf)?/i);
  if (m && m[1]) {
    return `https://arxiv.org/abs/${m[1]}`;
  }
  return url;
}

async function resolveTitleToUrl(title) {
  // 1. Try OpenAlex — returns open_access URLs and landing page
  try {
    const url = `https://api.openalex.org/works?search=${encodeURIComponent(title)}&per_page=1&select=title,ids,primary_location,open_access`;
    const resp = await axios.get(url, { timeout: 6000, headers: { 'User-Agent': 'Sable-SecurityBot/1.0' } });
    const work = resp.data?.results?.[0];
    if (work && titleSimilar(work.title || '', title)) {
      const arxivId = work.ids?.arxiv;
      if (arxivId) {
        const cleanId = arxivId.replace(/^https?:\/\/arxiv\.org\/(?:abs|pdf)\//i, '').replace(/\.pdf$/i, '');
        return `https://arxiv.org/abs/${cleanId}`;
      }
      const oaUrl = work.open_access?.oa_url;
      if (oaUrl && oaUrl.startsWith('http')) return normalizeArxivUrl(oaUrl);
      const landing = work.primary_location?.landing_page_url;
      if (landing && landing.startsWith('http')) return normalizeArxivUrl(landing);
    }
  } catch (e) {
    console.log(`[RESOLVER] OpenAlex resolve failed: ${e.message}`);
  }

  // 2. Try Semantic Scholar — returns externalIds.ArXiv
  try {
    const url = `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(title)}&limit=1&fields=title,externalIds,url`;
    const resp = await axios.get(url, { timeout: 6000, headers: { 'User-Agent': 'Sable-SecurityBot/1.0' } });
    const paper = resp.data?.data?.[0];
    if (paper && titleSimilar(paper.title || '', title)) {
      const arxivId = paper.externalIds?.ArXiv;
      if (arxivId) {
        const cleanId = arxivId.replace(/^https?:\/\/arxiv\.org\/(?:abs|pdf)\//i, '').replace(/\.pdf$/i, '');
        return `https://arxiv.org/abs/${cleanId}`;
      }
      if (paper.url && paper.url.startsWith('http')) return normalizeArxivUrl(paper.url);
    }
  } catch (e) {
    console.log(`[RESOLVER] Semantic Scholar resolve failed: ${e.message}`);
  }

  return null;
}

// Session-scoped bounded cache — keyed by url+title
const fetchCache = new Map();
const MAX_CACHE_ENTRIES = 200;

async function fetchWebContent(rawUrl, paperTitle = '') {
  const url = normalizeArxivUrl(rawUrl);
  const cacheKey = `${url || ''}::${paperTitle || ''}`;
  if (fetchCache.has(cacheKey)) {
    return fetchCache.get(cacheKey);
  }

  let result = '';

  // ── 1. GitHub Security Advisory (GHSA) ──────────────────────────────────
  const ghsaMatch = (url || '').match(/github\.com\/advisories\/(GHSA-[a-z0-9-]+)/i);
  if (ghsaMatch) {
    try {
      result = await fetchGithubAdvisory(ghsaMatch[1]);
      if (result) return cache(cacheKey, result);
    } catch (e) {
      console.log(`[FETCHER] GHSA API failed: ${e.message}`);
    }
  }

  // ── 2. GitHub Repository / PoC README ────────────────────────────────────
  const ghRepoMatch = (url || '').match(/^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/[^?#]+)?(?:[?#].*)?$/i);
  if (ghRepoMatch && !['advisories', 'topics', 'search', 'orgs', 'sponsors', 'marketplace'].includes(ghRepoMatch[1].toLowerCase())) {
    try {
      result = await fetchGithubRepo(ghRepoMatch[1], ghRepoMatch[2]);
      if (result) return cache(cacheKey, result);
    } catch (e) {
      console.log(`[FETCHER] GitHub repo fetch failed: ${e.message}`);
    }
  }

  // ── 3. CrossRef for DOI-based URLs ───────────────────────────────────────
  const doiMatch = (url || '').match(/10\.\d{4,}\/[^\s&?#"']+/);
  const isDOI = doiMatch || (url && url.includes('doi.org'));
  if (isDOI) {
    try {
      result = await fetchFromCrossRef(url || '', doiMatch ? doiMatch[0] : '');
      if (result) return cache(cacheKey, result);
    } catch (e) {
      console.log(`[FETCHER] CrossRef failed: ${e.message}`);
    }
  }

  // ── 4. PDF extraction for non-arXiv PDFs ─────────────────────────────────
  if (url && url.startsWith('http') && (/\/pdf\/|\.pdf(\?|$)/i.test(url))) {
    const check = await validateExternalUrl(url);
    if (!check.valid) {
      console.warn(`[FETCHER SSRF BLOCKED] ${url} — ${check.reason}`);
      return cache(cacheKey, '');
    }
    try {
      result = await fetchPdfContent(url);
      if (result) return cache(cacheKey, result);
    } catch (e) {
      console.log(`[FETCHER] PDF parse failed: ${e.message}`);
    }
  }

  // ── 5. Direct URL HTML scrape ────────────────────────────────────────────
  if (url && url.startsWith('http') && !isDOI && !/\/pdf\/|\.pdf(\?|$)/i.test(url)) {
    const check = await validateExternalUrl(url);
    if (!check.valid) {
      console.warn(`[FETCHER SSRF BLOCKED] ${url} — ${check.reason}`);
      return cache(cacheKey, '');
    }
    try {
      const scraped = await scrapeDirectUrl(url);
      if (scraped && scraped.length > 150) {
        const blocked = /cloudflare|captcha|enable\s+cookies|forbidden|robot\s+check|access\s+denied|ddos/i.test(scraped.substring(0, 1200));
        if (!blocked) {
          return cache(cacheKey, scraped);
        }
        console.log('[FETCHER] Direct scrape returned bot-challenge page. Falling back to APIs.');
      }
    } catch (err) {
      console.log(`[FETCHER] Direct scrape failed: ${err.message}`);
    }
  }

  // ── 6. OpenAlex title search — fallback with similarity guard ────────────
  if (paperTitle && paperTitle.trim()) {
    try {
      const opResult = await fetchFromOpenAlex(paperTitle);
      if (opResult && titleSimilar(opResult, paperTitle)) {
        return cache(cacheKey, opResult);
      }
    } catch (e) {
      console.log(`[FETCHER] OpenAlex failed: ${e.message}`);
    }
  }

  // ── 7. Semantic Scholar title search with backoff ────────────────────────
  if (paperTitle && paperTitle.trim()) {
    try {
      const s2Result = await retryWithBackoff(() => fetchByTitleSemanticScholar(paperTitle), 1, 900);
      if (s2Result && titleSimilar(s2Result, paperTitle)) {
        return cache(cacheKey, s2Result);
      }
    } catch (e) {
      console.log(`[FETCHER] Semantic Scholar exhausted: ${e.message}`);
    }
  }

  // ── 8. DuckDuckGo HTML snippets — last resort ────────────────────────────
  if (paperTitle && paperTitle.trim()) {
    try {
      const ddgResult = await searchDuckDuckGo(paperTitle);
      if (ddgResult) return cache(cacheKey, ddgResult);
    } catch (e) {
      console.log(`[FETCHER] DuckDuckGo failed: ${e.message}`);
    }
  }

  return cache(cacheKey, '');
}

// ── GitHub Advisory & Repository Fetchers ─────────────────────────────────────
async function fetchGithubAdvisory(ghsaId) {
  const resp = await axios.get(`https://api.github.com/advisories/${encodeURIComponent(ghsaId)}`, {
    timeout: 6000,
    headers: { 'User-Agent': 'Sable-SecurityBot/1.0', Accept: 'application/vnd.github+json' },
  });
  const adv = resp.data;
  if (!adv) return null;

  const pkgs = Array.isArray(adv.vulnerabilities)
    ? adv.vulnerabilities.map(v => `${v.package?.ecosystem || ''}:${v.package?.name || ''}`).filter(Boolean).slice(0, 5).join(', ')
    : '';
  return [
    `Advisory: ${adv.ghsa_id}${adv.cve_id ? ` (${adv.cve_id})` : ''}`,
    adv.severity ? `Severity: ${adv.severity.toUpperCase()}${adv.cvss?.score ? ` (CVSS ${adv.cvss.score})` : ''}` : '',
    pkgs ? `Affected Packages: ${pkgs}` : '',
    adv.summary ? `Summary: ${adv.summary}` : '',
    adv.description ? `Details: ${adv.description.replace(/\s+/g, ' ').trim().substring(0, 2000)}` : '',
  ].filter(Boolean).join('\n') || null;
}

async function fetchGithubRepo(owner, repo) {
  const cleanRepo = repo.replace(/\.git$/i, '');
  const headers = { 'User-Agent': 'Sable-SecurityBot/1.0', Accept: 'application/vnd.github+json' };

  const [metaRes, readmeRes, treeRes] = await Promise.allSettled([
    axios.get(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(cleanRepo)}`, { timeout: 5500, headers }),
    axios.get(`https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(cleanRepo)}/HEAD/README.md`, { timeout: 5500, responseType: 'text', headers: { 'User-Agent': 'Sable-SecurityBot/1.0' } }),
    axios.get(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(cleanRepo)}/git/trees/HEAD?recursive=1`, { timeout: 4500, headers }),
  ]);

  const meta = metaRes.status === 'fulfilled' ? metaRes.value.data : null;
  let readmeText = readmeRes.status === 'fulfilled' ? String(readmeRes.value.data || '') : '';
  if (!readmeText) {
    try {
      const apiReadme = await axios.get(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(cleanRepo)}/readme`, { timeout: 5000, headers });
      if (apiReadme.data?.content) {
        readmeText = Buffer.from(apiReadme.data.content, 'base64').toString('utf8');
      }
    } catch (_e) {}
  }

  let codeStats = '';
  if (treeRes.status === 'fulfilled' && Array.isArray(treeRes.value.data?.tree)) {
    const files = treeRes.value.data.tree.filter(n => n.type === 'blob');
    const codeFiles = files.filter(f => /\.(py|js|ts|go|rs|sh|c|cpp)$/i.test(f.path));
    const testFiles = files.filter(f => /test|eval|benchmark|poc|exploit/i.test(f.path));
    codeStats = `Repo Files: ${files.length} total, ${codeFiles.length} code files, ${testFiles.length} test/PoC files`;
  }

  const cleanReadme = readmeText
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[#*`>_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .substring(0, 2400);

  if (!meta && !cleanReadme) return null;

  return [
    `GitHub Repository: ${meta?.full_name || `${owner}/${cleanRepo}`}`,
    meta?.stargazers_count != null ? `Stars: ${meta.stargazers_count} | Language: ${meta.language || 'Unknown'}` : '',
    codeStats,
    Array.isArray(meta?.topics) && meta.topics.length ? `Topics: ${meta.topics.slice(0, 8).join(', ')}` : '',
    meta?.description ? `Description: ${meta.description}` : '',
    cleanReadme ? `README Excerpt: ${cleanReadme}` : '',
  ].filter(Boolean).join('\n') || null;
}

// ── Deep Section-Aware PDF Extraction ─────────────────────────────────────────
async function fetchPdfContent(url) {
  if (!pdfParse) return null;
  const resp = await axios.get(url, {
    timeout: 9500,
    maxContentLength: 5 * 1024 * 1024,
    responseType: 'arraybuffer',
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Sable-SecurityBot/1.0)' },
  });
  const ctype = String(resp.headers?.['content-type'] || '');
  if (ctype && !ctype.includes('pdf') && !url.toLowerCase().includes('.pdf')) {
    return null;
  }
  const parsed = await pdfParse(Buffer.from(resp.data));
  const raw = String(parsed?.text || '').replace(/\r/g, '\n');
  const norm = raw.replace(/\s+/g, ' ').trim();
  if (norm.length < 100) return null;

  // Extract key empirical sections if present so attacks/ASRs/results aren't lost after intro
  const sections = [];
  const head = norm.substring(0, 3200);
  sections.push(`Opening / Abstract:\n${head}`);

  const evalMatch = norm.match(/\b(?:evaluation|experiments?|empirical\s+results?|attack\s+success\s+rate|results?\s+and\s+discussion)\b([\s\S]{120,2400})/i);
  if (evalMatch && evalMatch[1]) {
    sections.push(`Evaluation / Results Excerpt:\n${evalMatch[1].trim()}`);
  }

  const limitMatch = norm.match(/\b(?:mitigations?|defenses?|limitations?|conclusion)\b([\s\S]{100,1500})/i);
  if (limitMatch && limitMatch[1]) {
    sections.push(`Mitigations / Conclusion Excerpt:\n${limitMatch[1].trim()}`);
  }

  const combined = sections.join('\n\n').substring(0, 12000);
  console.log(`[FETCHER] Parsed PDF (${parsed.numpages || '?'} pages, extracted ${combined.length} chars).`);
  return `PDF Document Content (${parsed.numpages || '?'} pages):\n${combined}`;
}

// ── Title similarity guard ────────────────────────────────────────────────────
function titleSimilar(resultText, queryTitle) {
  if (!queryTitle || !resultText) return false;
  const stopWords = new Set(['a', 'an', 'the', 'of', 'in', 'on', 'for', 'and', 'or', 'to', 'via', 'with', 'is', 'are', 'by']);
  const queryWords = queryTitle.toLowerCase().split(/\s+/).filter(w => w.length > 3 && !stopWords.has(w));
  if (queryWords.length === 0) return true;
  const resultLower = resultText.toLowerCase();
  const matchCount = queryWords.filter(w => resultLower.includes(w)).length;
  const ratio = matchCount / queryWords.length;
  return ratio >= 0.40;
}

// ── CrossRef API (doi.org links) ──────────────────────────────────────────────
async function fetchFromCrossRef(url, rawDoi = '') {
  let doi = rawDoi;
  if (!doi) {
    const m = url.match(/10\.\d{4,}\/[^\s&?#"']+/);
    doi = m ? m[0] : '';
  }
  if (!doi && url.includes('doi.org/')) {
    doi = url.split('doi.org/')[1].split('?')[0].trim();
  }
  if (!doi) return null;

  const response = await axios.get(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {
    timeout: 7000,
    headers: { 'User-Agent': 'Sable-SecurityBot/1.0 (mailto:research@sable.ai)' },
  });

  const work = response.data?.message;
  if (!work || !work.title) return null;

  const title = Array.isArray(work.title) ? work.title[0] : work.title;
  const authors = Array.isArray(work.author)
    ? work.author.slice(0, 6).map(a => [a.given, a.family].filter(Boolean).join(' ')).join(', ')
    : '';
  const abstract = work.abstract
    ? decodeEntities(work.abstract.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
    : '';
  const venue = work['container-title']?.[0] || work.publisher || '';
  const year = work.issued?.['date-parts']?.[0]?.[0] || '';

  return [
    `Paper Title: ${title}`,
    authors ? `Authors: ${authors}` : '',
    venue ? `Published In: ${venue}` : '',
    year ? `Year: ${year}` : '',
    abstract ? `Abstract: ${abstract}` : '',
    work.subject ? `Subject Areas: ${work.subject.slice(0, 4).join(', ')}` : '',
  ].filter(Boolean).join('\n') || null;
}

// ── Direct HTML scrape ────────────────────────────────────────────────────────
async function scrapeDirectUrl(url) {
  const isScienceDirect = /sciencedirect|elsevier/i.test(url);
  const response = await axios.get(url, {
    timeout: 7500,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.5',
      'DNT': '1',
    },
    maxContentLength: isScienceDirect ? 200_000 : 600_000,
    responseType: 'text',
  });

  const html = String(response.data || '');
  if (url.includes('arxiv.org')) return extractArxiv(html);
  return extractGeneric(html);
}

function extractArxiv(html) {
  const parts = [];
  const t = html.match(/<h1[^>]*class="[^"]*title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i)
    || html.match(/<title>([\s\S]*?)<\/title>/i);
  if (t) parts.push(`Paper Title: ${stripHtml(t[1]).replace(/^(?:\[.*?\]|Title:)\s*/i, '').trim()}`);
  const a = html.match(/<div[^>]*class="[^"]*authors[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  if (a) parts.push(`Authors: ${stripHtml(a[1]).replace(/^Authors:\s*/i, '').trim()}`);
  const abs = html.match(/<blockquote[^>]*class="[^"]*abstract[^"]*"[^>]*>([\s\S]*?)<\/blockquote>/i);
  if (abs) parts.push(`Abstract: ${stripHtml(abs[1]).replace(/^Abstract:\s*/i, '').trim()}`);
  return parts.join('\n\n') || null;
}

function extractGeneric(html) {
  const ogDesc = html.match(/<meta[^>]+(?:property="og:description"|name="description")[^>]+content="([^"]{80,})"/i);
  const ogTitle = html.match(/<meta[^>]+(?:property="og:title"|name="title")[^>]+content="([^"]{10,})"/i);

  const bodyText = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  const cleanBody = decodeEntities(bodyText).replace(/\s+/g, ' ').trim().substring(0, 2800);

  if (ogDesc) {
    const summary = decodeEntities(ogDesc[1].trim());
    return [
      ogTitle ? `Title: ${decodeEntities(ogTitle[1].trim())}` : '',
      `Summary: ${summary}`,
      cleanBody.length > 200 ? `Excerpt: ${cleanBody.substring(0, 1800)}` : '',
    ].filter(Boolean).join('\n') || null;
  }

  return cleanBody || null;
}

// ── OpenAlex title search ─────────────────────────────────────────────────────
async function fetchFromOpenAlex(title) {
  const url = `https://api.openalex.org/works?search=${encodeURIComponent(title)}&per_page=1&select=title,abstract_inverted_index,authorships,publication_year,primary_location`;
  const response = await axios.get(url, {
    timeout: 7000,
    headers: { 'User-Agent': 'Sable-SecurityBot/1.0 (mailto:research@sable.ai)' },
  });

  const work = response.data?.results?.[0];
  if (!work) return null;

  let abstract = '';
  if (work.abstract_inverted_index) {
    try {
      const wordPositions = [];
      for (const [word, positions] of Object.entries(work.abstract_inverted_index)) {
        for (const pos of positions) wordPositions.push([pos, word]);
      }
      wordPositions.sort((a, b) => a[0] - b[0]);
      abstract = wordPositions.map(([, word]) => word).join(' ');
    } catch (_) {}
  }

  const authors = Array.isArray(work.authorships)
    ? work.authorships.slice(0, 6).map(a => a.author?.display_name).filter(Boolean).join(', ')
    : '';
  const venue = work.primary_location?.source?.display_name || '';
  const paperTitle = work.title || '';

  return [
    paperTitle ? `Paper Title: ${paperTitle}` : '',
    authors ? `Authors: ${authors}` : '',
    venue ? `Published In: ${venue}` : '',
    work.publication_year ? `Year: ${work.publication_year}` : '',
    abstract ? `Abstract: ${abstract}` : '',
  ].filter(Boolean).join('\n') || null;
}

// ── Semantic Scholar title search ─────────────────────────────────────────────
async function fetchByTitleSemanticScholar(title) {
  const apiUrl = `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(title)}&limit=1&fields=title,abstract,authors,year,venue`;
  const response = await axios.get(apiUrl, {
    timeout: 6000,
    headers: { 'User-Agent': 'Sable-SecurityBot/1.0' },
  });

  const data = response.data?.data?.[0];
  if (!data) return null;

  const authors = Array.isArray(data.authors) ? data.authors.slice(0, 6).map(a => a.name).join(', ') : '';
  return [
    `Paper Title: ${data.title}`,
    authors ? `Authors: ${authors}` : '',
    data.year ? `Year: ${data.year}` : '',
    data.venue ? `Venue: ${data.venue}` : '',
    data.abstract ? `Abstract: ${data.abstract}` : '',
  ].filter(Boolean).join('\n') || null;
}

// ── DuckDuckGo HTML snippets ──────────────────────────────────────────────────
async function searchDuckDuckGo(query) {
  const response = await axios.get(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query + ' abstract research paper')}`, {
    timeout: 6000,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:120.0) Gecko/20100101 Firefox/120.0',
      'Accept': 'text/html,application/xhtml+xml',
    },
  });

  const html = String(response.data || '');
  const snippets = [];
  const matches = html.match(/<a class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g) || [];
  for (const match of matches.slice(0, 5)) {
    const clean = stripHtml(match).trim();
    if (clean.length > 30) snippets.push(`- ${clean}`);
  }

  return snippets.length > 0
    ? `Web Search Snippets for "${query}":\n${snippets.join('\n')}`
    : null;
}

// ── Retry with exponential backoff ────────────────────────────────────────────
async function retryWithBackoff(fn, retries = 2, delayMs = 1000) {
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (err) {
      const is429 = err.response?.status === 429;
      if (i < retries && is429) {
        const wait = delayMs * Math.pow(2, i);
        await new Promise(r => setTimeout(r, wait));
      } else {
        throw err;
      }
    }
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function cache(key, value) {
  if (fetchCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = fetchCache.keys().next().value;
    fetchCache.delete(firstKey);
  }
  fetchCache.set(key, value);
  return value;
}

function decodeEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;|&#34;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function stripHtml(html) {
  return decodeEntities(String(html || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

module.exports = { fetchWebContent, resolveTitleToUrl, normalizeArxivUrl };
