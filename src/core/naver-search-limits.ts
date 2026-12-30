/**
 * What NAVER allows per search from 2027-01-25 16:00 KST (ncloud.com/support/notice/all/2366): at most 20 items, `start` up to 181,
 * no newest-first order, `total` stops at 200, 5,000 searches a day per key, and no spreading of searches over several client IDs.
 * Asking for more is answered with an error, so every search goes through planSearch() in naver-search-client.ts.
 *
 * The day's count is a file with one byte per search. LEWORD writes to the same folder (src/utils/naver-search-count.ts there),
 * because one key often serves both programs. Keep folder, file name and stop equal in both.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const SEARCH_LIMITS_FROM = Date.parse('2027-01-25T00:00:00+09:00');
export const SEARCH_MAX_DISPLAY = 20;
export const SEARCH_MAX_START = 181;
export const SEARCH_TOTAL_CAP = 200;
/** 200 less than NAVER's 5,000, left for searches made by hand. */
export const SEARCH_DAY_STOP = 4_800;
const MAX_PAGES = 3;
const DAY_MS = 86_400_000;

/** NAVER_SEARCH_LIMITS_FROM moves the date: earlier to rehearse the new rules, later if NAVER postpones them. */
export function searchLimitsApply(now: number = Date.now()): boolean {
  const moved = Date.parse(process.env['NAVER_SEARCH_LIMITS_FROM'] || '');
  return now >= (Number.isFinite(moved) ? moved : SEARCH_LIMITS_FROM);
}

/** The calls that stand in for one search: itself before the date, then one to three pages of 20. Empty = past the last page. */
export function planSearch(type: string, params: Record<string, any>, now: number = Date.now()): Array<Record<string, any>> {
  if (!searchLimitsApply(now) || type === 'local') return [params];
  const { sort, ...rest } = params;
  const first = Math.max(1, Number(params['start']) || 1);
  const wanted = Number(params['display']) || 10;
  const newest = sort === 'date';
  const pages = Math.min(MAX_PAGES, Math.ceil(wanted / SEARCH_MAX_DISPLAY));
  return Array.from({ length: pages }, (_, page) => first + page * SEARCH_MAX_DISPLAY)
    .filter((start) => start <= SEARCH_MAX_START)
    .map((start) => ({
      ...rest,
      ...(sort ? { sort: newest ? 'sim' : sort } : {}),
      display: newest || wanted > SEARCH_MAX_DISPLAY ? SEARCH_MAX_DISPLAY : wanted,
      ...(start > 1 || params['start'] !== undefined ? { start } : {}),
    }));
}

/** Blog items carry `postdate` (20261228), news items `pubDate` (RFC 822). 0 = no date on the item. */
function itemTime(item: any): number {
  const day = /^(\d{4})(\d{2})(\d{2})$/.exec(String(item?.postdate ?? ''));
  const time = Date.parse(day ? `${day[1]}-${day[2]}-${day[3]}T00:00:00+09:00` : String(item?.pubDate ?? ''));
  return Number.isFinite(time) ? time : 0;
}

/** One list from the pages: no item twice, newest first when that was asked, no longer than asked. */
export function joinPages<T>(pages: T[][], params: Record<string, any>): T[] {
  const seen = new Set<string>();
  const items = pages.flat().filter((item: any) => {
    const key = String(item?.link || item?.originallink || item?.title || '');
    if (key && seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const sorted = params['sort'] === 'date' ? [...items].sort((a, b) => itemTime(b) - itemTime(a)) : items;
  return sorted.slice(0, Number(params['display']) || 10);
}

/** The number of posts, or null when NAVER only says "200 or more": read as a number it makes every big word look easy. */
export function docCountOf(result: { ok: boolean; total?: number }, now: number = Date.now()): number | null {
  if (!result.ok || !Number.isFinite(result.total)) return null;
  return searchLimitsApply(now) && Number(result.total) >= SEARCH_TOTAL_CAP ? null : Number(result.total);
}

const searchDay = (now: number): string => new Date(now + 9 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, '');

/** Null while tests run without a folder of their own. */
function countFolder(): string | null {
  const chosen = process.env['LEWORD_SEARCH_COUNT_DIR'];
  if (chosen) return chosen;
  if (process.env['JEST_WORKER_ID']) return null;
  const base = process.env['LOCALAPPDATA'] || (process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support') : path.join(os.homedir(), '.local', 'share'));
  return path.join(base, 'leaderspro', 'naver-search');
}

/** Counts one search and says whether it may be made. A disk that cannot be written never stops a search. */
export function takeSearch(keyId: string, now: number = Date.now()): boolean {
  const folder = keyId ? countFolder() : null;
  if (!folder) return true;
  const file = path.join(folder, `${searchDay(now)}-${createHash('sha256').update(keyId.trim()).digest('hex').slice(0, 12)}`);
  let made = 0;
  try { made = fs.statSync(file).size; } catch { /* the first search of the day */ }
  if (searchLimitsApply(now) && made >= SEARCH_DAY_STOP) return false;
  try {
    if (made === 0) {
      fs.mkdirSync(folder, { recursive: true });
      for (const name of fs.readdirSync(folder)) {
        const day = /^(\d{8})-[0-9a-f]{12}$/.exec(name)?.[1];
        if (day && day < searchDay(now - 3 * DAY_MS)) fs.rmSync(path.join(folder, name), { force: true });
      }
    }
    fs.appendFileSync(file, '.');
  } catch { /* counting is a courtesy; NAVER still says when the day is over */ }
  return true;
}
