import fs from 'node:fs/promises';
import path from 'node:path';

const OUT_DIR = path.resolve('docs');
await fs.mkdir(OUT_DIR, { recursive: true });

// 2026년 12월 기준: 현재 분기(2026Q4), 다음 분기(2027Q1)
const now = new Date().toISOString();

const emptyCurrent = { season: '2026Q4', updatedAt: now, items: [] };
const emptyNext = { season: '2027Q1', updatedAt: now, items: [] };

await fs.writeFile(path.join(OUT_DIR, 'season_current.json'), JSON.stringify(emptyCurrent, null, 2));
await fs.writeFile(path.join(OUT_DIR, 'season_next.json'), JSON.stringify(emptyNext, null, 2));
console.log('Generated empty season JSON files.');
