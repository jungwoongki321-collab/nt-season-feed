import fs from 'node:fs/promises';
import path from 'node:path';

const OUT_DIR = path.resolve('docs');
const OVERRIDES_PATH = path.resolve('overrides.json');
const TMDB_API_KEY = process.env.TMDB_API_KEY || '';
const BASE_URL = (process.env.MANATOKI_BASE_URL || 'https://newtoki1.org').replace(/\/+$/, '');

const SEASONS = [
  { season: 'WINTER', labelSuffix: '1분기', codeSuffix: 'Q1' }, // 1~3월
  { season: 'SPRING', labelSuffix: '2분기', codeSuffix: 'Q2' }, // 4~6월
  { season: 'SUMMER', labelSuffix: '3분기', codeSuffix: 'Q3' }, // 7~9월
  { season: 'FALL',   labelSuffix: '4분기', codeSuffix: 'Q4' }, // 10~12월
];

function getKstYearMonth() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date());
  const year = Number(parts.find((p) => p.type === 'year')?.value);
  const month = Number(parts.find((p) => p.type === 'month')?.value);
  return { year, month };
}

function getSeasonTriplet() {
  const { year, month } = getKstYearMonth();
  const curIdx = Math.floor((month - 1) / 3);

  const shift = (delta) => {
    const total = year * 4 + curIdx + delta;
    const y = Math.floor(total / 4);
    const idx = ((total % 4) + 4) % 4;
    const s = SEASONS[idx];
    const yy = String(y).slice(-2);
    return {
      season: s.season,
      year: y,
      label: `${yy}년 ${s.labelSuffix}`,
      code: `${y}${s.codeSuffix}`,
    };
  };

  return {
    prev: shift(-1),
    current: shift(0),
    next: shift(1),
  };
}

async function loadOverrides() {
  try {
    return JSON.parse(await fs.readFile(OVERRIDES_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function hasKorean(str = '') {
  return /[가-힣]/.test(str);
}

function stripSeriesSuffixes(title = '') {
  return title
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s*\[[^\]]*\]\s*/g, ' ')
    .replace(/\s*(?:시즌|season)\s*\d+.*$/i, '')
    .replace(/\s*\d+(?:st|nd|rd|th)\s*(?:season|stage|cour|part).*$/i, '')
    .replace(/\s*(?:제\s*)?\d+\s*(?:기|쿨|부)(?:\s*(?:전편|후편|완결|최종장|최종화))?$/i, '')
    .replace(/\s*[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]+\s*$/u, '')
    .replace(/\s*(?:극장판|총집편|외전|스핀오프|미니\s*애니).*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildSearchTerms(koTitle, extraAliases = []) {
  const terms = [];
  const push = (v) => {
    const s = (v || '').trim();
    if (s && s.length >= 2 && !terms.includes(s)) terms.push(s);
  };

  push(koTitle);
  const stripped = stripSeriesSuffixes(koTitle);
  push(stripped);

  const beforeSub = stripped.split(/[:：\-~～|／/]/)[0].trim();
  push(beforeSub);

  if (Array.isArray(extraAliases)) {
    for (const a of extraAliases) push(a);
  } else if (typeof extraAliases === 'string') {
    push(extraAliases);
  }

  return terms;
}

function toBase64SearchUrl(query) {
  const raw = `kind=manhwa&stx=${encodeURIComponent(query)}`;
  const b64 = Buffer.from(raw, 'utf8').toString('base64').replace(/=+$/, '');
  return `${BASE_URL}/manhwa/__q/${b64}`;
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
          coverImage {
            extraLarge
            large
          }
          startDate {
            year
          }
          relations {
            edges {
              relationType
              node {
                type
                coverImage {
                  extraLarge
                  large
                }
              }
            }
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

async function fetchKoreanMetaFromTMDB(nativeTitle, romajiTitle, year) {
  if (!TMDB_API_KEY) return { title: '', posterUrl: '' };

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
    if (first?.name) {
      return {
        title: first.name,
        posterUrl: first.poster_path ? `https://image.tmdb.org/t/p/w342${first.poster_path}` : '',
      };
    }
  }
  return { title: '', posterUrl: '' };
}

function findOverride(overrides, koTitle, native, romaji) {
  const keys = [koTitle, native, romaji].filter(Boolean);
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(overrides, k)) return overrides[k];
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

    const sourceMangaEdge = (m.relations?.edges || []).find(
      (e) => e.relationType === 'SOURCE' && e.node?.type === 'MANGA'
    );
    const mangaCover =
      sourceMangaEdge?.node?.coverImage?.extraLarge ||
      sourceMangaEdge?.node?.coverImage?.large ||
      '';
    const animeCover = m.coverImage?.extraLarge || m.coverImage?.large || '';

    const tmdb = await fetchKoreanMetaFromTMDB(native, romaji, year);
    const ov = findOverride(overrides, tmdb.title, native, romaji);

    const ovTitle = typeof ov === 'object' && ov?.title ? ov.title : '';
    const koTitle = (ovTitle || tmdb.title || '').trim();

    if (!hasKorean(koTitle)) continue;

    const directPath = typeof ov === 'string' ? ov : ov?.path || null;
    const extraAliases = typeof ov === 'object' && ov?.aliases ? ov.aliases : [];
    const exactOnly = typeof ov === 'object' && typeof ov?.exactOnly === 'boolean'
      ? ov.exactOnly
      : true;

    const coverUrl =
      (typeof ov === 'object' && ov?.coverUrl) ||
      mangaCover ||
      tmdb.posterUrl ||
      animeCover ||
      '';

    const baseTitle = stripSeriesSuffixes(koTitle).split(/[:：\-~～|／/]/)[0].trim() || koTitle;
    const searchTerms = buildSearchTerms(koTitle, extraAliases);
    const primaryQuery = searchTerms[0] || koTitle;

    items.push({
      id: m.id,
      title: koTitle,
      baseTitle,
      coverUrl,
      searchTerms,
      exactOnly,
      native,
      romaji,
      label,
      path: directPath,
      url: directPath ? `${BASE_URL}${directPath}` : toBase64SearchUrl(primaryQuery),
    });
  }

  return items;
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const overrides = await loadOverrides();
  const now = new Date().toISOString();
  const { prev, current, next } = getSeasonTriplet();

  const prevItems = await buildSeason(prev.season, prev.year, prev.label, overrides);
  const currentItems = await buildSeason(current.season, current.year, current.label, overrides);
  const nextItems = await buildSeason(next.season, next.year, next.label, overrides);

  const writeFeed = async (filename, seasonCode, items) => {
    await fs.writeFile(
      path.join(OUT_DIR, filename),
      JSON.stringify({ season: seasonCode, updatedAt: now, items }, null, 2)
    );
  };

  await writeFeed('season_prev.json', prev.code, prevItems);
  await writeFeed('season_current.json', current.code, currentItems);
  await writeFeed('season_next.json', next.code, nextItems);

  console.log(`Done (${current.code}). prev=${prevItems.length}, current=${currentItems.length}, next=${nextItems.length}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
