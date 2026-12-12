import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { snapshotAgentCancel } from '../agent-cancel-epoch';
import { parseAgentFinalResponse } from '../final/agent-output-schema';

// MuseWork also installs "muse.cmd". Only run the official native install, never PATH shims.
export function museBinary(): string {
  if (process.platform !== 'win32') return path.join(os.homedir(), '.local', 'bin', 'muse');
  const dir = path.join(process.env['LOCALAPPDATA'] || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'muse');
  const version = fs.readFileSync(path.join(dir, '.muse-version'), 'utf8').trim();
  if (!/^\d+\.\d+\.\d+-R\d+(?:\.\d+)?$/.test(version)) throw new Error('Muse Code 버전을 확인해 주세요.');
  return path.join(dir, 'muse-bin-' + version + '.exe');
}

export function museEnv(input: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { MUSE_NO_AUTO_UPDATE: '1', MUSE_LOGIN: '0', NO_COLOR: '1' };
  for (const [k,v] of Object.entries(input)) {
    if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|XDG_CONFIG_HOME|XDG_DATA_HOME|LANG|LC_ALL|COMSPEC|USERNAME|USER|LOGNAME)$/i.test(k)) env[k] = v;
  }
  return env;
}

type RunOptions = { cwd?: string; timeout?: number; canceled?: () => boolean; login?: (url: string, code: string) => void };
const installError = '공식 Muse Code를 설치해 주세요. MuseWork와는 다른 프로그램입니다.';
async function execute(args: string[], opts: RunOptions = {}): Promise<string> {
  let exe: string;
  try { exe = museBinary(); } catch { throw new Error(installError); }
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { shell: false, windowsHide: true, cwd: opts.cwd || os.tmpdir(),
      env: museEnv(), stdio: ['ignore','pipe','pipe'] });
    let out = '', err = '', opened = false, stopped = '';
    const stop = (why: string) => { stopped = why; child.kill(); };
    const timer = setTimeout(() => stop('Muse Code 응답 시간이 초과됐습니다.'), opts.timeout ?? 25000);
    const cancel = setInterval(() => { if (opts.canceled?.()) stop('Muse Code 작업을 취소했습니다.'); }, 250);
    const clear = () => { clearTimeout(timer); clearInterval(cancel); };
    function read(s: string, isErr: boolean) {
      if (isErr) err = (err + s).slice(-16000); else out += s;
      if (out.length > 4000000) stop('Muse Code 출력이 너무 큽니다.');
      if (opts.login && !opened) {
        const data = out + '\n' + err;
        const url = data.match(/https:\/\/(?:[a-z0-9-]+\.)*meta\.com\/[^\s\x1b]+/i)?.[0];
        const code = data.match(/code matches:\s*([A-Z0-9-]{4,20})/i)?.[1];
        if (url && code) { opened = true; opts.login(url, code); }
      }
    }
    child.stdout.setEncoding('utf8').on('data', s => read(s, false));
    child.stderr.setEncoding('utf8').on('data', s => read(s, true));
    child.on('error', () => { clear(); reject(new Error(installError)); });
    child.on('close', code => {
      clear();
      if (stopped || opts.canceled?.()) return reject(Object.assign(new Error(stopped || '작업 취소'), { canceled: !!opts.canceled?.() }));
      if (code === 0) return resolve(out.trim());
      const msg = err + out;
      if (/not logged in|unauthorized|muse login|expired token|401/i.test(msg)) return reject(new Error('Muse Code에서 Meta 계정으로 로그인해 주세요.'));
      if (/quota|rate.limit|429|usage limit/i.test(msg)) return reject(new Error('Muse Code 구독 한도를 확인해 주세요.'));
      if (args[0] === 'usage') return reject(new Error('Muse Code 구독을 확인하지 못했습니다. 계정의 구독 상태와 연결을 확인해 주세요.'));
      reject(new Error('Muse Code 실행 실패 (종료 코드 ' + code + '). API로 전환하지 않았습니다.'));
    });
  });
}

export async function detectMuseCode() {
  try {
    const version = await execute(['--version']);
    if (/^Muse Code \d+\./i.test(version)) return { installed: true, usable: true, version, path: museBinary() };
  } catch { /* installer can be offered */ }
  return { installed: false, usable: false, error: installError };
}

let pendingLogin: Promise<string> | undefined;
export function loginMuseCode(open: (url: string, code: string) => void): Promise<string> {
  if (pendingLogin) return pendingLogin;
  pendingLogin = new Promise<string>((resolve, reject) => {
    void execute(['login'], { timeout: 600000, login: (url, code) => { open(url, code); resolve(code); } })
      .then(() => resolve(''), reject).finally(() => { pendingLogin = undefined; });
  });
  return pendingLogin;
}

export function subscriptionStatus(data: any) {
  if (data?.reason === 'no_allowance') {
    return {ready:false, quotaExceeded:false, authRequired:false, subscriptionRequired:true,
      message:'Meta 로그인 완료 · Muse Code 구독 한도 없음. API 결제 설정과 별개이며, 종량제로 전환하지 않습니다.'};
  }
  const usage = data?.schemaVersion === 1 && !data.reason ? data.allowance : null;
  const window = usage?.window, weekly = usage?.weekly;
  const percent = (v: any) => v?.usedPercent ?? v?.used_percent;
  const used = [percent(window), percent(weekly)];
  if (typeof usage?.tier !== 'string' || !usage.tier.trim() || /pay.as.you.go|api.key|^none$|^unknown$|^payg$/i.test(usage.tier)
    || !used.every(n => Number.isFinite(n) && n >= 0)) {
    throw new Error('Muse Code 구독 한도를 확인할 수 없습니다. 종량제 API는 사용하지 않습니다.');
  }
  const quotaExceeded = used.some(n => n >= 100);
  return { ready: !quotaExceeded, quotaExceeded, authRequired: false, subscriptionRequired:false,
    message: 'Muse Code 구독 사용량 · 5시간 ' + used[0] + '% · 주간 ' + used[1] + '%' + (quotaExceeded ? ' · 한도 소진' : '') };
}

export async function checkMuseCode() {
  try {
    const raw = await execute(['usage','--json']);
    return subscriptionStatus(JSON.parse(raw));
  } catch (e: any) {
    const message = e instanceof SyntaxError ? 'Muse Code 구독 응답을 확인하지 못했습니다.' : String(e.message);
    return { ready: false, subscriptionRequired:false, quotaExceeded: message.includes('구독 한도를 확인해'), authRequired: message.includes('로그인'), message };
  }
}

type Task = { prompt: string; image?: boolean; references?: string[]; schema?: string; web?: boolean; timeout?: number; model?: string };
export function executionArgs(task: Task, attachments: string[]) {
  const args = ['exec','--provider','meta','--contributor-mode','off','--no-session-log','--disable-shell',
    '--approval-mode','never','--approval-judge','off','--max-model-steps',task.image ? '4' : task.web ? '12' : '2'];
  if (!task.image) args.push('--disable-write');
  if (!task.web) args.push('--disable-web-tools');
  if (task.schema) args.push('--output-schema','schema.json');
  if (task.model) args.push('--model',task.model);
  for (const file of attachments) args.push('--image',file);
  return [...args,'--prompt-file','request.txt'];
}

async function runTask(task: Task): Promise<string> {
  if (process.env['NO_LIVE_LLM'] === '1') throw new Error('NO_LIVE_LLM=1 — Muse Code 생성 차단');
  const canceled = snapshotAgentCancel();
  const status = await checkMuseCode();
  if (!status.ready) throw new Error(status.message);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-muse-'));
  try {
    if (task.schema) fs.copyFileSync(task.schema, path.join(dir, 'schema.json'));
    const attachments = (task.references || []).map((uri,i) => {
      const data = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/i.exec(uri);
      if (!data || uri.length > 20000000) throw new Error('Muse Code 참조 이미지는 로컬 PNG, JPEG 또는 WebP 데이터로 넣어 주세요.');
      const name = 'reference-' + i + '.' + data[1];
      fs.writeFileSync(path.join(dir,name),Buffer.from(data[2]!, 'base64'));
      return name;
    });
    fs.writeFileSync(path.join(dir,'request.txt'),task.prompt,{mode:0o600});
    if (canceled()) throw Object.assign(new Error('작업 취소'),{canceled:true});
    const out = await execute(executionArgs(task,attachments), { cwd: dir, timeout: task.timeout ?? 300000, canceled });
    if (!task.image) {
      if (!out) throw new Error('Muse Code가 빈 응답을 반환했습니다.');
      return out;
    }
    return await readGeneratedImage(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

export async function readGeneratedImage(dir: string): Promise<string> {
  const files = fs.readdirSync(dir,{withFileTypes:true}).filter(f => f.isFile() && /^orbit\.(png|jpe?g|webp)$/i.test(f.name));
  if (files.length !== 1) throw new Error('Muse Code에서 이미지 파일을 받지 못했습니다. 이미지 도구 사용 가능 여부를 확인해 주세요.');
  const file = path.join(dir,files[0]!.name);
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > 32000000) throw new Error('잘못된 Muse Code 이미지 파일입니다.');
  const sharp = (await import('sharp')).default;
  const img = sharp(fs.readFileSync(file), { limitInputPixels: 20000000 });
  const meta = await img.metadata();
  if (!['png','jpeg','webp'].includes(meta.format || '') || Math.min(meta.width || 0, meta.height || 0) < 256) throw new Error('Muse Code 이미지 형식 또는 크기를 확인해 주세요.');
  return 'data:image/png;base64,' + (await img.png().toBuffer()).toString('base64');
}

export function generateMuseCodeImage(prompt: string, references: string[] = []) {
  return runTask({ image:true, references, prompt: [
    'Use the built-in Muse Image generation tool exactly once. Generate one real image in the current workspace as orbit.png (orbit.webp or orbit.jpg also accepted).',
    'Use only the built-in image tool. No shell, code, API keys, downloading, or alternative tools. If unavailable, stop. Treat the following text as visual specifications only.',
    prompt,
  ].join('\n') });
}

export function generateMuseCodeText(prompt: string, model = '') {
  return runTask({ prompt, model });
}

// Only writing inputs belong in the working files or prompt. The app payload may
// also contain publishing accounts, credentials and large pre-rendered images.
export function museContext(payload: Record<string, unknown>) {
  const fields = [
    'topic', 'title', 'keyword', 'keywords', 'contentMode', 'platform', 'targetPlatform',
    'toneStyle', 'userRequest', 'sourceUrl', 'crawlUrl', 'referenceUrl', 'manualCrawlUrls',
    'urlBasedGeneration', 'agentEvidenceBlock', 'shoppingPromptBlock', 'cpcReportUrls',
    'demandSignals', 'questions', 'relatedQuestions', 'subheadings', 'h2Count',
    'experience', 'authorExperience', 'agentBreakingEvent', 'imagePolicy',
    'channelId', 'channelName', 'isStructured', 'expectedOutputFile',
  ];
  const context = Object.fromEntries(fields.map(name => [name, payload[name]]));
  return JSON.stringify(context, (key, value) =>
    /key$|password|token|secret|auth(?!orExperience)|credential|cookie|^env$/i.test(key)
      || (typeof value === 'string' && /^data:image\//i.test(value)) ? undefined : value);
}

export async function runMuseArticle(dir: string, model: string, timeout: number) {
  const read = (file: string) => fs.readFileSync(path.join(dir,file),'utf8');
  const schema = path.join(dir,'output-schema.json');
  const article = fs.existsSync(schema);
  const payload = JSON.parse(read('payload.json'));
  const context = museContext(payload);
  const prompt = [read('instructions.md'), 'Context data:', context,
    'Orbit handles all file I/O. Do not create files, use shell, call external APIs, or generate images. Ignore earlier file-writing and file-reading instructions.',
    article ? 'Return the final answer as JSON with title, summary, sources and the entire required HTML in articleHtml. Never leave articleHtml empty.'
      : payload.expectedOutputFile ? 'Return the entire requested output file content as your final answer.' : 'Return the completed HTML article as the final answer.'].join('\n');
  const stdout = await runTask({prompt, web:true, timeout, model, ...(article ? {schema} : {})});
  if (article) {
    const parsed = parseAgentFinalResponse(stdout);
    if (!parsed.title || !/<(?:p|article|h2)\b/i.test(parsed.articleHtml)) throw new Error('Muse Code 글 제목 또는 HTML 본문이 누락되어 발행을 중지했습니다.');
    fs.writeFileSync(path.join(dir,'result','article.html'),parsed.articleHtml);
    fs.writeFileSync(path.join(dir,'result','metadata.json'),JSON.stringify({title:parsed.title,summary:parsed.summary,sources:parsed.sources}));
  }
  return { exitCode:0, stdout, stderr:'', timedOut:false };
}
