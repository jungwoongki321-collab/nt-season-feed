import fs from 'node:fs/promises';
import path from 'node:path';

const OUT_DIR = path.resolve('docs');
await fs.mkdir(OUT_DIR, { recursive: true });

const OVERRIDES_PATH = path.resolve('overrides.json');
let overrides = {};
try {
  overrides = JSON.parse(await fs.readFile(OVERRIDES_PATH, 'utf8'));
} catch {
  overrides = {};
}

const ANILIST_URL = 'https://graphql.anilist.co';
const MANATOKI_BASE = (process.env.MANATOKI_BASE_URL || '').trim().replace(/\/+$/, '');

const QUERY = `
query ($season: MediaSeason, $seasonYear: Int, $page: Int) {
  Page(page: $page, perPage: 50) {
    pageInfo { hasNextPage }
    media(
      type: ANIME
      season: $season
      seasonYear: $seasonYear
      format_in: [TV, TV_SHORT, OVA, ONA, MOVIE]
      sort: [POPULARITY_DESC]
    ) {
      id
      source
      format
      title { romaji english native }
      coverImage { large extraLarge }
      staff(perPage: 5, sort: [RELEVANCE]) {
        edges {
          role
          node { name { full native } }
        }
      }
    }
  }
}
`;

function compact(str = '') {
  return String(str)
    .toLowerCase()
    .replace(/[\s·•・\-_~～:：!！?？()（）\[\]【】'"“”‘’.,/\\]/g, '');
}

function stripSeasonNoise(str = '') {
  return String(str)
    .replace(/\b(season\s*\d+|part\s*\d+|2nd|3rd|final\s*season)\b/gi, ' ')
    .replace(/\b(\d+기|제\s*\d+기|극장판|총집편|완결편|특별편)\b/g, ' ')
    .replace(/~[^~]*~/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickAuthor(media) {
  const edges = media?.staff?.edges || [];
  const hit = edges.find(e => /story|art|original creator/i.test(e?.role || ''));
  return hit?.node?.name?.native || hit?.node?.name?.full || edges[0]?.node?.name?.full || '';
}

async function fetchSeasonManga(season, seasonYear, badge) {
  const items = [];
  let page = 1;
  let hasNext = true;

  while (hasNext && page <= 3) {
    const res = await fetch(ANILIST_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query: QUERY, variables: { season, seasonYear, page } }),
    });
    if (!res.ok) throw new Error(`AniList HTTP ${res.status}`);
    const json = await res.json();
    const pageData = json?.data?.Page;
    if (!pageData) break;

    for (const m of pageData.media || []) {
      if (m.source !== 'MANGA') continue;
      const nativeTitle = m.title?.native || '';
      const engTitle = m.title?.english || '';
      const romajiTitle = m.title?.romaji || '';
      const cleanNative = stripSeasonNoise(nativeTitle);
      const author = pickAuthor(m);

      const overridePath =
        overrides[nativeTitle] ||
        overrides[cleanNative] ||
        overrides[romajiTitle] ||
        overrides[engTitle] ||
        '';

      let matchedPath = '';
      if (typeof overridePath === 'string' && overridePath.startsWith('/manhwa/')) {
        matchedPath = overridePath;
      } else if (MANATOKI_BASE) {
        matchedPath = await searchManatokiPath({ cleanNative, romajiTitle, engTitle, author });
      }
console.log(`[${season} ${seasonYear}] manga=${cleanNative || romajiTitle} match=${matchedPath || 'NONE'}`);
      if (!matchedPath) continue;

      items.push({
        title: cleanNative || romajiTitle || engTitle,
        altTitles: [nativeTitle, romajiTitle, engTitle].filter(Boolean),
        sourceType: 'manga',
        author,
        badge,
        coverUrl: m.coverImage?.extraLarge || m.coverImage?.large || '',
        matched: true,
        path: matchedPath,
      });
    }

    hasNext = Boolean(pageData.pageInfo?.hasNextPage);
    page += 1;
  }

  return items;
}

async function searchManatokiPath({ cleanNative, romajiTitle, engTitle, author }) {
  const queries = [
    cleanNative,
    cleanNative.slice(0, 4),
    author,
    engTitle,
    romajiTitle,
  ]
    .map(q => (q || '').trim())
    .filter(q => q.length >= 2);

  const uniqueQueries = [...new Set(queries)];
  const targets = [cleanNative, romajiTitle, engTitle].map(compact).filter(Boolean);

  for (const q of uniqueQueries) {
    try {
      const url = `${MANATOKI_BASE}/comic?stx=${encodeURIComponent(q)}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'text/html' },
      });
      if (!res.ok) continue;
      const html = await res.text();
      const regex = /href="([^"]*\/comic\/\d+[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
      let match;
      let best = { path: '', score: 0 };

      while ((match = regex.exec(html)) !== null) {
        const href = match[1];
        const text = match[2].replace(/<[^>]+>/g, ' ').trim();
        const cText = compact(text);
        let score = 0;
        for (const t of targets) {
          if (!t) continue;
          if (cText === t) score = Math.max(score, 100);
          else if (cText.includes(t) || t.includes(cText)) score = Math.max(score, 75);
        }
        if (author && compact(html.slice(Math.max(0, match.index - 200), match.index + 300)).includes(compact(author))) {
          score += 20;
        }
        if (score > best.score) {
          const parsedPath = new URL(href, MANATOKI_BASE).pathname;
          if (/^\/(comic|manhwa)\/\d+/.test(parsedPath)) {
            best = { path: parsedPath, score };
          }
        }
      }

      if (best.score >= 75 && best.path) return best.path;
    } catch {
      // 다음 쿼리로 진행
    }
  }
  return '';
}

const now = new Date().toISOString();
const currentItems = await fetchSeasonManga('FALL', 2026, '26년 4분기');
const nextItems = await fetchSeasonManga('WINTER', 2027, '27년 1분기');

await fs.writeFile(
  path.join(OUT_DIR, 'season_current.json'),
  JSON.stringify({ season: '2026Q4', updatedAt: now, items: currentItems }, null, 2)
);
await fs.writeFile(
  path.join(OUT_DIR, 'season_next.json'),
  JSON.stringify({ season: '2027Q1', updatedAt: now, items: nextItems }, null, 2)
);

console.log(`Done. current=${currentItems.length}, next=${nextItems.length}`);
