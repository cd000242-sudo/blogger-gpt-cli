// The saved Google provider id is unchanged after migration to agy.
import * as fs from 'fs';
import * as path from 'path';

const root = path.join(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf-8');

const main = read('electron/main.ts');
const workshop = read('electron/ui/modules/codex-workshop.js');
const badges = read('electron/ui/modules/header-badges.js');
const script = read('electron/ui/script.js');
const html = read('electron/ui/index.html');

describe('제공자 표가 세 개를 안다', () => {
  test('타입에 gemini 가 있다', () => {
    expect(main).toContain("type AgentModeProvider = 'codex' | 'claude' | 'gemini'");
  });

  test('표에 실행 파일·격리 변수가 있다', () => {
    expect(main).toMatch(/gemini:\s*\{[^}]*binary: 'agy'/);
    expect(main).toMatch(/gemini:\s*\{[^}]*envVar: ''/);
  });

  test('격리 변수를 표에서 찾는다 — 삼항으로 고르지 않는다', () => {
    expect(main).toContain('applyAgentHomeEnv(env, profile, agentProviderInfo(profile.provider).envVar, profile.profileDir)');
    expect(main).not.toContain("provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'");
  });

  test('실행 파일도 표에서 찾는다', () => {
    expect(main).toContain('const binaryName = agentProviderInfo(provider).binary');
  });

  test('모르는 값만 codex 로 떨어진다 (gemini 는 살아남는다)', () => {
    expect(main).toContain("return (raw in AGENT_PROVIDERS ? raw : 'codex') as AgentModeProvider");
  });
});

describe('Antigravity CLI', () => {
  const agy = read('electron/antigravity-cli.ts');
  test('use the system session and verify login without a model call', () => {
    expect(main).toContain("args:['login','--status']");
    expect(main).not.toContain('@google/gemini-cli');
  });
  test('structured stdin and final responses without granting auto-approval', () => {
    expect(agy).toContain("'--input-format','stream-json','--output-format','stream-json'");
    expect(agy).not.toContain('dangerously-skip-permissions');
    expect(agy).toContain("'--json-schema'");
    expect(main).toContain('await runAgy(');
  });
});

describe('사람에게 보여줄 이름이 세 번째에서 안 깨진다', () => {
  test('main 에 Claude/Codex 이지선다 라벨이 남아 있지 않다', () => {
    expect(main).not.toMatch(/=== 'codex' \? 'Codex' : 'Claude Code'/);
  });

  test('작업실 UI 에도 이지선다 라벨이 없다', () => {
    expect(workshop).not.toContain("'Claude Code' : 'Codex'");
  });

  test('제공자 정규화가 세 개를 안다', () => {
    expect(workshop).toContain("const AGENT_PROVIDER_IDS = ['codex', 'claude', 'gemini', 'muse-code']");
    expect(workshop).not.toContain("provider === 'claude' ? 'claude' : 'codex'");
  });
});

describe('화면에서 고를 수 있다', () => {
  test('배지 드롭다운에 Gemini 가 있다', () => {
    expect(badges).toContain("{ id: 'gemini'");
    expect(badges).toContain('Antigravity CLI Agent');
  });

  test('배지 표시가 Gemini 를 안다 — 모르면 Codex 로 보인다', () => {
    expect(script).toContain('gemini:');
    expect(script).toContain('Antigravity CLI Agent');
    expect(script).not.toContain("readJsonStorage('leadernamActiveAgentProvider', 'codex') === 'claude' ? 'claude' : 'codex'");
  });

  test('환경설정 엔진 선택기에도 카드가 있다', () => {
    expect(html).toContain('data-agent-provider="gemini"');
  });
});
