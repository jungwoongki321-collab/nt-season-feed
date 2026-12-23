import fs from 'node:fs/promises';
import path from 'node:path';

const OUT_DIR = path.resolve('docs');
const OVERRIDES_PATH = path.resolve('overrides.json');
const TMDB_API_KEY = process.env.TMDB_API_KEY || '';
const BASE_URL = (process.env.MANATOKI_BASE_URL || '').replace(/\/+$/, '');

async function loadOverrides() {
  try {
    return JSON.parse(await fs.readFile(OVERRIDES_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function normalize(str = '') {
  return str
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

async function fetchAniListSeason(season, seasonYear) {
  const query = `
    query ($season: MediaSeason, $seasonYear: Int) {
      Page(page: 1, perPage: 50) {
        media(season: $season, seasonYear: $seasonYear, type: ANIME, source: MANGA, sort: POPULARITY_DESC) {
          id
          title {
            native
            romaji
            english
          }
          startDate {
            year
          }
        }
      }
    }
  `;

  const res = await fetch('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: { season, seasonYear } }),
  });

  if (!res.ok) throw new Error(`AniList error: ${res.status}`);
  const json = await res.json();
  return json?.data?.Page?.media || [];
}

async function fetchKoreanTitleFromTMDB(nativeTitle, romajiTitle, year) {
  if (!TMDB_API_KEY) return null;

  const queries = [nativeTitle, romajiTitle].filter(Boolean);
  for (const q of queries) {
    const url = new URL('https://api.themoviedb.org/3/search/tv');
    url.searchParams.set('api_key', TMDB_API_KEY);
    url.searchParams.set('language', 'ko-KR');
    url.searchParams.set('query', q);
    if (year) url.searchParams.set('first_air_date_year', String(year));

    const res = await fetch(url);
    if (!res.ok) continue;
    const data = await res.json();
    const first = data?.results?.[0];
    if (first?.name) return first.name;
  }
  return null;
}

async function searchManatokiPath(koTitle) {
  if (!BASE_URL || !koTitle) return null;

  const clean = koTitle.replace(/\s*\([^)]*\)\s*/g, '').replace(/\d+기.*$/, '').trim();
  const shortPrefix = clean.split(/[:\-]/)[0].trim();
  const candidates = [...new Set([clean, shortPrefix].filter(Boolean))];

  for (const q of candidates) {
    const rawQuery = `stx=${encodeURIComponent(q)}`;
    const b64Query = Buffer.from(rawQuery, 'utf8').toString('base64').replace(/=+$/, '');
    const searchUrl = `${BASE_URL}/manhwa/__q/${b64Query}`;

    const res = await fetch(searchUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });
    const html = await res.text();
    console.log(`[DEBUG] q=${q} -> status=${res.status}, len=${html.length}`);
    if (!res.ok) continue;

    const regex = /href="[^"]*?(\/(?:manhwa|comic)\/\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
    const targetNorm = normalize(q);
    let m;
    while ((m = regex.exec(html)) !== null) {
      const hrefPath = m[1];
      const text = m[2].replace(/<[^>]+>/g, '').trim();
      if (!text) continue;
      const textNorm = normalize(text);
      if (textNorm && (textNorm.includes(targetNorm) || targetNorm.includes(textNorm))) {
        return hrefPath;
      }
    }
  }
  return null;
}

async function buildSeason(season, seasonYear, label, overrides) {
  const mediaList = await fetchAniListSeason(season, seasonYear);
  const items = [];

  for (const m of mediaList) {
    const native = m.title?.native || '';
    const romaji = m.title?.romaji || '';
    const year = m.startDate?.year || seasonYear;

    const koTitle = (await fetchKoreanTitleFromTMDB(native, romaji, year)) || '';
    const overridePath = overrides[koTitle] || overrides[native] || overrides[romaji] || null;
    const matchedPath = overridePath || (await searchManatokiPath(koTitle));

    console.log(`[${season} ${seasonYear}] ko=${koTitle || 'NONE'} | native=${native} -> ${matchedPath || 'SKIP'}`);

    if (!matchedPath) continue;

    items.push({
      id: m.id,
      title: koTitle || native || romaji,
      native,
      romaji,
      label,
      matched: true,
      path: matchedPath,
    });
  }

  return items;
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const overrides = await loadOverrides();
  const now = new Date().toISOString();

  const prevItems = await buildSeason('SUMMER', 2026, '26년 3분기', overrides);
  const currentItems = await buildSeason('FALL', 2026, '26년 4분기', overrides);
  const nextItems = await buildSeason('WINTER', 2027, '27년 1분기', overrides);

  await fs.writeFile(
    path.join(OUT_DIR, 'season_prev.json'),
    JSON.stringify({ season: '2026Q3', updatedAt: now, items: prevItems }, null, 2)
  );
  await fs.writeFile(
    path.join(OUT_DIR, 'season_current.json'),
    JSON.stringify({ season: '2026Q4', updatedAt: now, items: currentItems }, null, 2)
  );
  await fs.writeFile(
    path.join(OUT_DIR, 'season_next.json'),
    JSON.stringify({ season: '2027Q1', updatedAt: now, items: nextItems }, null, 2)
  );

  console.log(`Done. prev=${prevItems.length}, current=${currentItems.length}, next=${nextItems.length}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
