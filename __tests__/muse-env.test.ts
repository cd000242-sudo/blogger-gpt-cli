import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
const mockUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-muse-env-test-'));
jest.mock('electron', () => ({ app: { getPath: () => mockUserData } }));
import { saveEnv, loadEnvFromFile } from '../src/env';
afterAll(() => { fs.rmSync(mockUserData, { recursive: true, force: true }); });
test('Muse key persists with canonical name and preserves existing app settings', async () => {
 fs.writeFileSync(path.join(mockUserData, '.env'), 'OPENAI_API_KEY=existing-test-key\nPRIMARY_TEXT_MODEL=muse-agent\n');
 const cwd = jest.spyOn(process, 'cwd').mockReturnValue(mockUserData);
 try {
  expect((await saveEnv({ museApiKey: 'test-muse-only' })).ok).toBe(true);
  const stored = fs.readFileSync(path.join(mockUserData, '.env'), 'utf8');
  expect(stored).toContain('MODEL_API_KEY=test-muse-only');
  expect(stored).toContain('OPENAI_API_KEY=existing-test-key');
  expect(loadEnvFromFile()).toMatchObject({ MODEL_API_KEY: 'test-muse-only', museApiKey: 'test-muse-only', PRIMARY_TEXT_MODEL: 'muse-agent' });
 } finally { cwd.mockRestore(); }
});
