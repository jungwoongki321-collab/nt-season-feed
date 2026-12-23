import fs from 'node:fs/promises';
import path from 'node:path';

const OUT_DIR = path.resolve('docs');
const OVERRIDES_PATH = path.resolve('overrides.json');
const TMDB_API_KEY = process.env.TMDB_API_KEY || '';
const BASE_URL = (process.env.MANATOKI_BASE_URL || 'https://newtoki1.org').replace(/\/+$/, '');

async function loadOverrides() {
  try {
    return JSON.parse(await fs.readFile(OVERRIDES_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function stripSeriesSuffixes(title = '') {
  return title
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s*\[[^\]]*\]\s*/g, ' ')
    // "시즌 2", "Season 2", "2nd Season", "Part 3"
    .replace(/\s*(?:시즌|season)\s*\d+.*$/i, '')
    .replace(/\s*\d+(?:st|nd|rd|th)\s*(?:season|stage|cour|part).*$/i, '')
    // "2기", "제2기", "제 2기", "2쿨", "2부", "2기 완결"
    .replace(/\s*(?:제\s*)?\d+\s*(?:기|쿨|부)(?:\s*(?:전편|후편|완결|최종장|최종화))?$/i, '')
    // 로마숫자/서수 꼬리표 ("Ⅱ", "Ⅲ", "2nd")
    .replace(/\s*[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]+\s*$/u, '')
    // 극장판/외전 수식어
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

  // 부제 제거 ("체인소맨: 레제편" -> "체인소맨")
  const beforeSub = stripped.split(/[:：\-~～|／/]/)[0].trim();
  push(beforeSub);

  // overrides.json 에 등록된 수동 별칭 (예: "전기톱맨", "체인소 맨")
  if (Array.isArray(extraAliases)) {
    for (const a of extraAliases) push(a);
  } else if (typeof extraAliases === 'string') {
    push(extraAliases);
  }

  return terms;
}

function toBase64SearchUrl(query) {
  const raw = `stx=${encodeURIComponent(query)}`;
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

    const koTitle = (await fetchKoreanTitleFromTMDB(native, romaji, year)) || '';
    if (!koTitle) continue;

    // overrides.json 예시:
    // {
    //   "원피스": { "path": "/manhwa/1234", "aliases": ["원피스"], "exactOnly": true },
    //   "체인소맨": { "aliases": ["전기톱맨", "체인소 맨"] }
    // }
    const ov = findOverride(overrides, koTitle, native, romaji);
    const directPath = typeof ov === 'string' ? ov : ov?.path || null;
    const extraAliases = typeof ov === 'object' && ov?.aliases ? ov.aliases : [];
    const exactOnly = typeof ov === 'object' && typeof ov?.exactOnly === 'boolean'
      ? ov.exactOnly
      : true; // 기본값: 외전/파생작 오매칭 방지를 위해 정확/접두 위주 매칭

    const baseTitle = stripSeriesSuffixes(koTitle).split(/[:：\-~～|／/]/)[0].trim() || koTitle;
    const searchTerms = buildSearchTerms(koTitle, extraAliases);
    const primaryQuery = searchTerms[0] || koTitle;

    items.push({
      id: m.id,
      title: koTitle,
      baseTitle,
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

  const prevItems = await buildSeason('SUMMER', 2026, '26년 3분기', overrides);
  const currentItems = await buildSeason('FALL', 2026, '26년 4분기', overrides);
  const nextItems = await buildSeason('WINTER', 2027, '27년 1분기', overrides);

  const writeFeed = async (filename, seasonCode, items) => {
    await fs.writeFile(
      path.join(OUT_DIR, filename),
      JSON.stringify({ season: seasonCode, updatedAt: now, items }, null, 2)
    );
  };

  await writeFeed('season_prev.json', '2026Q3', prevItems);
  await writeFeed('season_current.json', '2026Q4', currentItems);
  await writeFeed('season_next.json', '2027Q1', nextItems);

  console.log(`Done. prev=${prevItems.length}, current=${currentItems.length}, next=${nextItems.length}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
