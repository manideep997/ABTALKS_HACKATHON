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
const reportCache = new Map();
const MAX_CACHE_ENTRIES = 200;

function extractArxivIdFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const m = url.match(/arxiv\.org\/(?:pdf|abs)\/(\d+\.\d+(?:v\d+)?|\w+\/\d+)(?:\.pdf)?/i);
  return m && m[1] ? m[1] : null;
}

function defaultSourceReport() {
  return {
    fullTextStatus: 'Failed',
    pagesRetrieved: 0,
    pagesTotal: 0,
    pagesDisplay: 'N/A',
    sections: {
      abstract: 'Not found',
      relatedWork: 'Not found',
      methodology: 'Not found',
      empiricalResults: 'Not found',
      appendix: 'Not found',
    },
    extractedSections: {
      abstract: false,
      relatedWork: false,
      methodology: false,
      empiricalResults: false,
      appendix: false,
    },
    sourceVerification: 'Unverified',
    doi: null,
    pdfUrl: null,
  };
}

/**
 * Verify a DOI against authoritative registries (CrossRef / DataCite / DOI Handle System).
 * Returns true only when an external registry positively resolves the DOI.
 */
async function verifyDoiOnline(doi) {
  if (!doi || !/^10\.\d{4,}\//.test(doi)) return { verified: false, registry: null };
  const cleanDoi = doi.replace(/[.,;)\]]+$/, '');

  // Check official ISO/DOI Handle System API first (fast, covers all registrars including DataCite & CrossRef)
  try {
    const handleRes = await axios.get(`https://doi.org/api/handles/${encodeURIComponent(cleanDoi)}`, {
      timeout: 3500,
      headers: { 'User-Agent': 'Sable-SecurityBot/1.0' },
    });
    if (handleRes.data?.responseCode === 1) {
      return { verified: true, registry: 'doi.org', doi: cleanDoi };
    }
  } catch (_e) {}

  // Fallback check: CrossRef / DataCite direct APIs
  const endpoint = cleanDoi.startsWith('10.48550/')
    ? `https://api.datacite.org/dois/${encodeURIComponent(cleanDoi)}`
    : `https://api.crossref.org/works/${encodeURIComponent(cleanDoi)}`;
  try {
    const regRes = await axios.get(endpoint, {
      timeout: 3500,
      headers: { 'User-Agent': 'Sable-SecurityBot/1.0 (mailto:research@sable.ai)' },
    });
    if (regRes.status === 200 && regRes.data) {
      return { verified: true, registry: cleanDoi.startsWith('10.48550/') ? 'datacite' : 'crossref', doi: cleanDoi };
    }
  } catch (_e) {}

  return { verified: false, registry: null, doi: cleanDoi };
}

/**
 * Parse academic sections cleanly from line-preserving PDF text.
 */
function parseStructuredSectionsFromText(rawText) {
  const lines = String(rawText || '')
    .replace(/\r/g, '\n')
    .split('\n')
    .map(l => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const sectionStarts = [];
  const cleanHeadingTest = (line) => {
    if (!line || line.length > 85) return null;
    if (/\.{3,}|…/.test(line)) return null; // skip TOC lines
    if (/[,;]$/.test(line)) return null;
    if (/^(?:abstract|a\s*b\s*s\s*t\s*r\s*a\s*c\s*t)\b/i.test(line)) return 'abstract';
    if (/^(?:(?:\d+(?:\.\d+)?|[ivx]+)\.?\s+)?(?:references|bibliography)\b/i.test(line)) return 'references';
    if (/^(?:(?:\d+(?:\.\d+)?|[ivx]+)\.?\s+)?(?:related\s+work|prior\s+work|literature\s+review|background(?:\s+and\s+(?:related\s+work|preliminaries))?|preliminaries)\b/i.test(line)) return 'relatedWork';
    if (/^(?:(?:\d+(?:\.\d+)?|[ivx]+)\.?\s+)?(?:(?:main\s+)?method(?:ology|s)?|proposed\s+(?:method|approach|framework|system|attack|defense)|approach|threat\s+model(?:\s+and\s+\w+)?|attack\s+(?:method|formulation|design|generation|pipeline|framework)|system\s+(?:design|architecture|model)|problem\s+formulation|technical\s+approach)\b/i.test(line)) return 'methodology';
    if (/^(?:(?:\d+(?:\.\d+)?|[ivx]+)\.?\s+)?(?:empirical\s+(?:results?|evaluation)|experimental\s+(?:results?|setup|evaluation)|experiments?(?:\s+and\s+(?:results?|analysis))?|evaluation(?:\s+and\s+(?:results?|analysis))?|results?(?:\s+and\s+(?:discussion|analysis))?|quantitative\s+(?:results?|evaluation)|ablations?(?:\s+and\s+analysis)?)\b/i.test(line)) return 'empiricalResults';
    if (/^(?:appendix(?:\s+[a-z0-9]+)?|appendices|supplementary\s+material)\b/i.test(line)) return 'appendix';
    if (/^(?:\d+(?:\.\d+)?|[ivx]+)\.?\s+[A-Z][\w\s:-]{2,60}$/.test(line)) return 'otherHeading';
    return null;
  };

  let seenReferences = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let kind = cleanHeadingTest(line);
    if (kind === 'references') {
      seenReferences = true;
    } else if (seenReferences && /^[A-F](?:\.\d+)?\.?\s+[A-Z][\w\s:-]{3,60}$/.test(line)) {
      kind = 'appendix';
    }
    if (kind) {
      sectionStarts.push({ lineIdx: i, kind, heading: line });
    }
  }

  // Fallback for methodology: if no explicit 'method/approach' heading, inspect top-level section 2 or 3 between Intro and Evaluation/References
  const hasExplicitMethod = sectionStarts.some(s => s.kind === 'methodology');
  if (!hasExplicitMethod) {
    const evalIdx = sectionStarts.findIndex(s => s.kind === 'empiricalResults' || s.kind === 'references');
    const limitIdx = evalIdx >= 0 ? evalIdx : sectionStarts.length;
    for (let s = 0; s < limitIdx; s++) {
      const h = sectionStarts[s];
      if (h.kind === 'otherHeading' && /^(?:2|3|[II]{1,3})\.?\s+/.test(h.heading) && !/introduction/i.test(h.heading)) {
        const nextLineIdx = sectionStarts[s + 1] ? sectionStarts[s + 1].lineIdx : lines.length;
        const bodySample = lines.slice(h.lineIdx + 1, nextLineIdx).join(' ');
        if (bodySample.length > 350 && /\b(propose|algorithm|objective|loss|attack|prompt|model|equation|optimize|method|step)\b/i.test(bodySample)) {
          h.kind = 'methodology';
          break;
        }
      }
    }
  }

  const slices = {
    abstract: '',
    relatedWork: '',
    methodology: '',
    empiricalResults: '',
    appendix: '',
  };

  const capByKind = {
    abstract: 1000,
    relatedWork: 850,
    methodology: 1150,
    empiricalResults: 1150,
    appendix: 800,
  };

  for (let s = 0; s < sectionStarts.length; s++) {
    const curr = sectionStarts[s];
    if (!(curr.kind in slices)) continue;
    if (slices[curr.kind]) continue; // keep primary first occurrence
    const endLineIdx = sectionStarts[s + 1] ? sectionStarts[s + 1].lineIdx : Math.min(lines.length, curr.lineIdx + 90);
    let body = lines.slice(curr.lineIdx, endLineIdx).join(' ');
    body = body.replace(/-\s+/g, '').replace(/\s+/g, ' ').trim();
    if (body.length >= 60) {
      slices[curr.kind] = body.substring(0, capByKind[curr.kind]);
    }
  }

  // Fallback: if PDF lacks an explicit "Abstract" heading (e.g. inline "Abstract—..."), inspect opening text
  if (!slices.abstract) {
    const joinedHead = lines.slice(0, 40).join(' ');
    const inlineAbs = joinedHead.match(/\bAbstract\b[\s—:-]+([\s\S]{80,1000}?)(?=\b1\.?\s+Introduction\b|$)/i);
    if (inlineAbs && inlineAbs[1]) {
      slices.abstract = inlineAbs[1].replace(/-\s+/g, '').replace(/\s+/g, ' ').trim().substring(0, 1000);
    }
  }

  return slices;
}

/**
 * Fetch paper/article content PLUS truthful Source Retrieval Report:
 * - Downloads full PDF when available (including arxiv.org/pdf/<id>.pdf)
 * - Counts real parsed pages vs total pages via pdf-parse pagerender
 * - Extracts genuine section slices (Abstract, Related Work, Methodology, Empirical Results, Appendix)
 * - Verifies DOIs against CrossRef/DataCite/DOI Handle System
 */
async function fetchPaperWithReport(rawUrl, paperTitle = '') {
  const url = normalizeArxivUrl(rawUrl);
  const cacheKey = `${url || ''}::${paperTitle || ''}`;
  if (reportCache.has(cacheKey)) {
    const cached = reportCache.get(cacheKey);
    return {
      ...cached,
      sourceReport: {
        ...cached.sourceReport,
        sections: { ...cached.sourceReport.sections },
        extractedSections: { ...cached.sourceReport.extractedSections },
      },
    };
  }

  const report = defaultSourceReport();
  let metaHints = { title: '', abstract: '', doi: '', pdfUrl: '', authors: '', venue: '' };
  let fallbackText = '';

  // 1. Validate URL for SSRF before any outbound fetch
  if (url && url.startsWith('http')) {
    const check = await validateExternalUrl(url);
    if (!check.valid) {
      console.warn(`[FETCHER SSRF BLOCKED] ${url} — ${check.reason}`);
      const res = { content: '', sourceReport: report, resolvedPdfUrl: null, doi: null };
      cacheReport(cacheKey, res);
      return res;
    }
  }

  const arxivId = extractArxivIdFromUrl(url || rawUrl);
  if (arxivId) {
    metaHints.pdfUrl = `https://arxiv.org/pdf/${arxivId}.pdf`;
    // Official arXiv DataCite DOI schema (still verified live via doi.org/api/handles below!)
    const baseArxivId = arxivId.replace(/v\d+$/i, '');
    metaHints.doi = `10.48550/arXiv.${baseArxivId}`;
  } else if (url && (/\/pdf\/|\.pdf(\?|$)/i.test(url))) {
    metaHints.pdfUrl = url;
  }

  const doiInUrl = (url || '').match(/10\.\d{4,}\/[^\s&?#"']+/);
  if (doiInUrl && !metaHints.doi) {
    metaHints.doi = doiInUrl[0].replace(/[.,;)\]]+$/, '');
  }

  // 2. Fetch primary HTML/API metadata in parallel where useful
  const ghsaMatch = (url || '').match(/github\.com\/advisories\/(GHSA-[a-z0-9-]+)/i);
  const ghRepoMatch = (url || '').match(/^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/[^?#]+)?(?:[?#].*)?$/i);
  const isGithubRepo = ghRepoMatch && !['advisories', 'topics', 'search', 'orgs', 'sponsors', 'marketplace'].includes(ghRepoMatch[1].toLowerCase());

  if (ghsaMatch) {
    fallbackText = (await fetchGithubAdvisory(ghsaMatch[1]).catch(() => '')) || '';
    if (fallbackText) report.sourceVerification = 'URL verified';
  } else if (isGithubRepo) {
    fallbackText = (await fetchGithubRepo(ghRepoMatch[1], ghRepoMatch[2]).catch(() => '')) || '';
    if (fallbackText) report.sourceVerification = 'URL verified';
  } else if (url && url.startsWith('http') && !/\.pdf(\?|$)/i.test(url)) {
    try {
      const htmlRes = await scrapeDirectUrlWithMeta(url);
      if (htmlRes) {
        if (htmlRes.text) fallbackText = htmlRes.text;
        if (htmlRes.title) metaHints.title = htmlRes.title;
        if (htmlRes.abstract) metaHints.abstract = htmlRes.abstract;
        if (htmlRes.doi) metaHints.doi = htmlRes.doi;
        if (htmlRes.pdfUrl && !metaHints.pdfUrl) metaHints.pdfUrl = htmlRes.pdfUrl;
        if (fallbackText) report.sourceVerification = 'URL verified';
      }
    } catch (e) {
      console.log(`[FETCHER] Metadata HTML scrape failed: ${e.message}`);
    }
  }

  // Fallback to CrossRef / OpenAlex / S2 if no HTML text yet
  if (!fallbackText && metaHints.doi) {
    fallbackText = (await fetchFromCrossRef(url || '', metaHints.doi).catch(() => '')) || '';
  }
  if (!fallbackText && paperTitle) {
    const oa = await fetchFromOpenAlex(paperTitle).catch(() => null);
    if (oa && titleSimilar(oa, paperTitle)) fallbackText = oa;
  }

  // 3. Try full-text PDF download & per-page + DOI verification in parallel
  let pdfResult = null;
  const doiPromise = metaHints.doi ? verifyDoiOnline(metaHints.doi) : Promise.resolve({ verified: false });

  let pdfPromise = Promise.resolve(null);
  if (metaHints.pdfUrl && pdfParse) {
    const pdfCheck = await validateExternalUrl(metaHints.pdfUrl);
    if (pdfCheck.valid) {
      pdfPromise = fetchPdfWithSections(metaHints.pdfUrl).catch(e => {
        console.log(`[FETCHER] Full-text PDF retrieval failed (${metaHints.pdfUrl}): ${e.message}`);
        return null;
      });
    }
  }

  const [doiVerif, pdfParsed] = await Promise.all([doiPromise, pdfPromise]);
  pdfResult = pdfParsed;

  if (doiVerif && doiVerif.verified) {
    report.sourceVerification = 'DOI confirmed';
    report.doi = doiVerif.doi || metaHints.doi;
  } else if (fallbackText || pdfResult) {
    report.sourceVerification = arxivId ? 'arXiv ID verified' : 'URL verified';
    report.doi = metaHints.doi || null;
  }

  // 4. Assemble structured content & truthful Source Retrieval Report
  if (pdfResult && pdfResult.pagesTotal > 0) {
    report.pdfUrl = metaHints.pdfUrl;
    report.pagesRetrieved = pdfResult.pagesRetrieved;
    report.pagesTotal = pdfResult.pagesTotal;
    report.pagesDisplay = `${pdfResult.pagesRetrieved}/${pdfResult.pagesTotal}`;
    report.fullTextStatus = pdfResult.pagesRetrieved >= pdfResult.pagesTotal ? 'Successful' : 'Partial (OCR/page gaps)';

    const slices = { ...pdfResult.sections };
    // Supplement missing PDF abstract only if page 1 didn't capture heading clearly & HTML /abs/ provided genuine abstract
    if (!slices.abstract && metaHints.abstract && metaHints.abstract.length > 60) {
      slices.abstract = metaHints.abstract.substring(0, 1000);
    }

    report.extractedSections = {
      abstract: Boolean(slices.abstract),
      relatedWork: Boolean(slices.relatedWork),
      methodology: Boolean(slices.methodology),
      empiricalResults: Boolean(slices.empiricalResults),
      appendix: Boolean(slices.appendix),
    };

    const parts = [];
    if (metaHints.title || paperTitle) parts.push(`Paper Title: ${metaHints.title || paperTitle}`);
    if (report.doi) parts.push(`DOI: ${report.doi}${doiVerif?.verified ? ' (Confirmed)' : ''}`);
    parts.push(`Full-Text Pages Retrieved: ${report.pagesDisplay}`);
    if (slices.abstract) parts.push(`[SECTION: ABSTRACT]\n${slices.abstract}`);
    if (slices.relatedWork) parts.push(`[SECTION: RELATED WORK]\n${slices.relatedWork}`);
    if (slices.methodology) parts.push(`[SECTION: MAIN METHODOLOGY]\n${slices.methodology}`);
    if (slices.empiricalResults) parts.push(`[SECTION: EMPIRICAL RESULTS]\n${slices.empiricalResults}`);
    if (slices.appendix) parts.push(`[SECTION: APPENDIX]\n${slices.appendix}`);

    // Fallback body excerpt if paper had unconventional headings
    if (!slices.methodology && !slices.empiricalResults && pdfResult.openingExcerpt) {
      parts.push(`[DOCUMENT EXCERPT]\n${pdfResult.openingExcerpt}`);
    }

    const content = parts.join('\n\n').substring(0, 12000);
    const out = { content, sourceReport: report, resolvedPdfUrl: metaHints.pdfUrl, doi: report.doi };
    cacheReport(cacheKey, out);
    cache(cacheKey, content);
    return out;
  }

  // Non-PDF fallback (Abstract-only HTML / GHSA advisory / GitHub README / CrossRef / OpenAlex / S2)
  const content = fallbackText || (await fetchWebContent(rawUrl, paperTitle).catch(() => '')) || '';
  if (content && content.trim().length > 60) {
    const hasAbstract = /\bAbstract:/i.test(content) || Boolean(metaHints.abstract);
    const hasMethodology = /\b(Details:|README Excerpt:|Methodology:|Approach:|Exploit)/i.test(content);
    report.fullTextStatus = isGithubRepo || ghsaMatch ? 'Advisory / Repo only' : (hasAbstract ? 'Abstract only' : 'Web excerpt only');
    report.pagesRetrieved = 1;
    report.pagesTotal = 1;
    report.pagesDisplay = 'Web (no PDF)';
    report.extractedSections = {
      abstract: hasAbstract,
      relatedWork: false,
      methodology: hasMethodology,
      empiricalResults: /\b(ASR|accuracy|success rate|evaluation|results?|CVSS)\b/i.test(content),
      appendix: false,
    };
    if (report.sourceVerification === 'Unverified') {
      report.sourceVerification = url ? 'URL verified' : 'Database verified';
    }
  } else {
    report.fullTextStatus = 'Failed';
    report.pagesDisplay = '0/0';
    report.sourceVerification = paperTitle ? 'Title-only (Unverified)' : 'Unverified';
  }

  const out = { content, sourceReport: report, resolvedPdfUrl: metaHints.pdfUrl || null, doi: report.doi || null };
  cacheReport(cacheKey, out);
  return out;
}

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
async function fetchPdfWithSections(url) {
  if (!pdfParse) return null;
  const resp = await axios.get(url, {
    timeout: 11000,
    maxContentLength: 10 * 1024 * 1024,
    responseType: 'arraybuffer',
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Sable-SecurityBot/1.0)' },
  });
  const ctype = String(resp.headers?.['content-type'] || '');
  if (ctype && !ctype.includes('pdf') && !url.toLowerCase().includes('.pdf')) {
    return null;
  }

  const pageTexts = [];
  const customPageRender = async (pageData) => {
    const textContent = await pageData.getTextContent({
      normalizeWhitespace: false,
      disableCombineTextItems: false,
    });
    let lastY = null;
    let text = '';
    for (const item of textContent.items) {
      const y = item.transform ? item.transform[5] : null;
      if (lastY === null || Math.abs(y - lastY) < 2.5) {
        text += (text && !text.endsWith(' ') && !item.str.startsWith(' ') ? ' ' : '') + item.str;
      } else {
        text += '\n' + item.str;
      }
      lastY = y;
    }
    pageTexts.push(text);
    return text;
  };

  const parsed = await pdfParse(Buffer.from(resp.data), { pagerender: customPageRender });
  const pagesTotal = Number(parsed?.numpages) || pageTexts.length || 0;
  const pagesRetrieved = pageTexts.filter(p => p && p.trim().length > 15).length;
  const raw = String(parsed?.text || pageTexts.join('\n') || '');
  if (raw.replace(/\s+/g, ' ').trim().length < 100) return null;

  const sections = parseStructuredSectionsFromText(raw);
  const openingExcerpt = raw.replace(/\s+/g, ' ').trim().substring(0, 2600);
  console.log(`[FETCHER] Parsed PDF (${pagesRetrieved}/${pagesTotal} pages, sections: abs=${!!slicesFlag(sections.abstract)} rel=${!!slicesFlag(sections.relatedWork)} meth=${!!slicesFlag(sections.methodology)} emp=${!!slicesFlag(sections.empiricalResults)} app=${!!slicesFlag(sections.appendix)}).`);
  return { pagesTotal, pagesRetrieved, sections, openingExcerpt };
}

function slicesFlag(v) { return Boolean(v && v.length > 30); }

async function fetchPdfContent(url) {
  const res = await fetchPdfWithSections(url);
  if (!res) return null;
  const parts = [];
  if (res.sections.abstract) parts.push(`Opening / Abstract:\n${res.sections.abstract}`);
  if (res.sections.methodology) parts.push(`Methodology Excerpt:\n${res.sections.methodology}`);
  if (res.sections.empiricalResults) parts.push(`Evaluation / Results Excerpt:\n${res.sections.empiricalResults}`);
  if (!parts.length && res.openingExcerpt) parts.push(res.openingExcerpt);
  return `PDF Document Content (${res.pagesRetrieved}/${res.pagesTotal} pages):\n${parts.join('\n\n').substring(0, 12000)}`;
}

// ── Metadata-aware HTML Scraper ───────────────────────────────────────────────
async function scrapeDirectUrlWithMeta(url) {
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
  const blocked = /cloudflare|captcha|enable\s+cookies|forbidden|robot\s+check|access\s+denied|ddos/i.test(html.substring(0, 1500));
  if (blocked) return null;

  const metaPdf = html.match(/<meta[^>]+name="citation_pdf_url"[^>]+content="([^"]+)"/i);
  const metaDoi = html.match(/<meta[^>]+(?:name="citation_doi"|name="dc\.identifier"|name="prism\.doi")[^>]+content="([^"]*10\.\d{4,}\/[^"]+)"/i);
  const arxivDoiLink = html.match(/href="https?:\/\/doi\.org\/(10\.\d{4,}\/[^"]+)"/i);

  let doi = (metaDoi?.[1] || arxivDoiLink?.[1] || '').trim();
  const doiClean = doi.match(/10\.\d{4,}\/[^\s&?#"']+/);
  doi = doiClean ? doiClean[0] : '';

  if (url.includes('arxiv.org')) {
    const absText = extractArxiv(html);
    const titleMatch = (absText || '').match(/Paper Title:\s*(.+)/i);
    const absMatch = (absText || '').match(/Abstract:\s*([\s\S]+)/i);
    return {
      text: absText,
      title: titleMatch ? titleMatch[1].trim() : '',
      abstract: absMatch ? absMatch[1].trim() : '',
      doi,
      pdfUrl: metaPdf ? metaPdf[1] : '',
    };
  }

  return {
    text: extractGeneric(html),
    title: '',
    abstract: '',
    doi,
    pdfUrl: metaPdf ? metaPdf[1] : '',
  };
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

function cacheReport(key, value) {
  if (reportCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = reportCache.keys().next().value;
    reportCache.delete(firstKey);
  }
  reportCache.set(key, value);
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

module.exports = { fetchWebContent, fetchPaperWithReport, resolveTitleToUrl, normalizeArxivUrl };
