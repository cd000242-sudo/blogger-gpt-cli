import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { naverSearch, resetNaverModeMemo } from '../src/core/naver-search-client';
import { SEARCH_DAY_STOP, docCountOf, planSearch, takeSearch } from '../src/core/naver-search-limits';
import { scoreShortents } from '../src/core/shortents-analysis';

const BEFORE = Date.parse('2026-12-30T10:00:00+09:00');
const AFTER = Date.parse('2027-01-26T10:00:00+09:00');
const payload = { naverApiHubKeyId: 'test-id', naverApiHubKey: 'test-secret' };
let folder = '';
let asked: URLSearchParams[] = [];

/** Answers page by page with 20 posts; the later the page, the newer the post. */
const answer = (async (url: string) => {
  const query = new URL(url).searchParams;
  asked.push(query);
  const start = Number(query.get('start') || 1);
  const items = Array.from({ length: Number(query.get('display')) }, (_, i) => ({ link: `https://b/${start + i}`, title: `글 ${start + i}`, postdate: start > 20 ? '20270125' : '20261201' }));
  return { ok: true, status: 200, json: async () => ({ total: 200, items }) };
}) as any;
const at = (now: number) => jest.spyOn(Date, 'now').mockReturnValue(now);

beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-count-')); process.env['LEWORD_SEARCH_COUNT_DIR'] = folder; asked = []; resetNaverModeMemo(); });
afterEach(() => { jest.restoreAllMocks(); delete process.env['LEWORD_SEARCH_COUNT_DIR']; fs.rmSync(folder, { recursive: true, force: true }); });

test('until 2027-01-25 a search goes out exactly as it was written', async () => {
  at(BEFORE);
  await naverSearch('news', { query: '가', display: 100, sort: 'date' }, { payload, fetchImpl: answer });
  expect(asked.map(String)).toEqual(['query=%EA%B0%80&display=100&sort=date']);
});

test('from that date the newest-first search is made of pages of 20 and sorted here', async () => {
  at(AFTER);
  const found = await naverSearch('blog', { query: '가', display: 30, sort: 'date' }, { payload, fetchImpl: answer });
  expect(asked.map((q) => [q.get('display'), q.get('start'), q.get('sort')])).toEqual([['20', null, 'sim'], ['20', '21', 'sim']]);
  expect(found.items).toHaveLength(30);
  expect(found.items[0].postdate).toBe('20270125');
  expect(found.attempts).toBe(2);
});

test('no request ever asks for more than NAVER allows', () => {
  for (const display of [1, 10, 20, 50, 100]) for (const start of [undefined, 1, 101, 181, 901]) for (const sort of [undefined, 'sim', 'date']) {
    for (const call of planSearch('blog', { query: '가', display, ...(start ? { start } : {}), ...(sort ? { sort } : {}) }, AFTER)) {
      expect(call['display']).toBeLessThanOrEqual(20);
      expect(call['start'] ?? 1).toBeLessThanOrEqual(181);
      expect(call['sort']).not.toBe('date');
    }
  }
  expect(planSearch('blog', { query: '가', display: 10, start: 901 }, AFTER)).toEqual([]);
});

test('"200 or more" is not read as 200 posts', () => {
  expect([docCountOf({ ok: true, total: 200 }, AFTER), docCountOf({ ok: true, total: 37 }, AFTER), docCountOf({ ok: true, total: 200 }, BEFORE), docCountOf({ ok: false, total: 0 }, AFTER)]).toEqual([null, 37, 200, null]);
  const blog = { ok: true, total: 200, items: [{ title: '가을 여행 안내' }, { title: '다른 이야기' }] };
  const news = { ok: true, items: [{ title: '새 소식', pubDate: new Date(AFTER - 3_600_000).toUTCString() }] };
  const scored = scoreShortents({ keyword: '가을 여행', url: '' }, blog, news, AFTER);
  expect(scored.reasons[0]).toContain('200건 이상');
  expect(scored.score).toBe(Math.round((35 * 0.5 + 25 * 0.1) / 0.6));
});

test('the day stops at 4,800 and asks NAVER nothing more, with any key', async () => {
  at(AFTER);
  expect(takeSearch('test-id')).toBe(true);
  const [file] = fs.readdirSync(folder);
  expect(file).toMatch(/^20270126-[0-9a-f]{12}$/);
  fs.writeFileSync(path.join(folder, file!), '.'.repeat(SEARCH_DAY_STOP - 1));
  const both = { ...payload, naverClientId: 'other-id', naverClientSecret: 'other' };
  expect((await naverSearch('blog', { query: '가', display: 5 }, { payload: both, fetchImpl: answer })).ok).toBe(true);
  const stopped = await naverSearch('blog', { query: '가', display: 5 }, { payload: both, fetchImpl: answer });
  expect([stopped.ok, stopped.status, asked.length]).toEqual([false, 'RATE_LIMITED', 1]);
  expect(stopped.error).toContain('내일');
});
