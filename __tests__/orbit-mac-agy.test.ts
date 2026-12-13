import { agyEnv, agyResult } from '../electron/antigravity-cli';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
const { signingMode } = require('../scripts/mac-distribution.cjs');
const read = (name: string) => readFileSync(join(__dirname, '..', name), 'utf8');

test('mac build refuses accidental unsigned publication and incomplete Apple credentials', () => {
  expect(() => signingMode(['--unsigned','--publish'],{})).toThrow();
  expect(() => signingMode(['--publish'],{CSC_LINK:'configured'})).toThrow(/APPLE_TEAM_ID/);
  expect(signingMode(['--adhoc'],{})).toBe('adhoc');
  expect(signingMode([], {CSC_LINK:'cert',CSC_KEY_PASSWORD:'pass',APPLE_ID:'id',
    APPLE_TEAM_ID:'team',APPLE_APP_SPECIFIC_PASSWORD:'pass'})).toBe('developer-id');
});

test('first-launch list is sourced from the same four cards as settings', () => {
  const html = read('electron/ui/index.html');
  const $ = load(html);
  const selector = '#textEnginePicker .agent-card[data-agent-provider]';
  const cards = $(selector);
  expect(cards.map((_,el)=>$(el).attr('data-agent-provider')).get().sort()).toEqual(['claude','codex','gemini','muse-code']);
  expect(cards.filter('[data-agent-provider=gemini]').find('span').first().text()).toContain('Antigravity CLI');
  expect(html).toContain("var agentRows = Array.from(document.querySelectorAll('" + selector + "'))");
});

test('Google CLI never inherits API keys or legacy profile overrides', () => {
  expect(agyEnv({HOME:'home', GOOGLE_API_KEY:'x', GEMINI_API_KEY:'x', GEMINI_CLI_HOME:'old',OPENAI_API_KEY:'x'}))
    .toEqual({HOME:'home',NO_COLOR:'1'});
});

test('only a successful final turn is accepted, including structured output', () => {
  const result = (fields: object) => JSON.stringify({event:'result',result:{status:'SUCCESS',...fields}});
  const partial = '{"event":"step_update","text_delta":"ignore me"}\n';
  expect(agyResult(partial + result({response:'글'}),0,'')).toBe('글');
  expect(JSON.parse(agyResult(result({structured_output:{title:'제목'}}),0,''))).toEqual({title:'제목'});
  expect(()=>agyResult(partial,0,'')).toThrow();
  expect(()=>agyResult(result({response:'unfinished'}),3,'Individual quota reached')).toThrow(/429/);
  expect(()=>agyResult(result({status:'ERROR',error:'authentication required'}),0,'')).toThrow(/로그인/);
});
