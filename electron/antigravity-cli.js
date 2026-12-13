"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.agyEnv = agyEnv;
exports.agyResult = agyResult;
exports.runAgy = runAgy;
const node_child_process_1 = require("node:child_process");
const node_fs_1 = __importDefault(require("node:fs"));
const node_os_1 = __importDefault(require("node:os"));
const node_path_1 = __importDefault(require("node:path"));
// The persisted provider id stays "gemini". Only the subscription CLI changes.
function agyEnv(input) {
    const env = { NO_COLOR: '1' };
    for (const [key, value] of Object.entries(input)) {
        if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|XDG_CONFIG_HOME|XDG_DATA_HOME|LANG|LC_ALL|COMSPEC|USERNAME|USER|LOGNAME)$/i.test(key))
            env[key] = value;
    }
    return env;
}
function agyResult(output, code, stderr) {
    const last = output.trim().split(/\r?\n/).reverse().find(line => {
        try {
            return JSON.parse(line).event === 'result';
        }
        catch {
            return false;
        }
    });
    const result = last ? JSON.parse(last).result : null;
    if (code !== 0 || result?.status !== 'SUCCESS') {
        const detail = stderr + ' ' + JSON.stringify(result?.error ?? '');
        if (/quota|resource_exhausted|429|rate.limit/i.test(detail))
            throw new Error('Antigravity CLI 사용 한도 초과(429). agy usage에서 초기화 시간을 확인하세요.');
        if (/authentication required|unauthenticated|401|sign in|login required/i.test(detail))
            throw new Error('Antigravity CLI에서 Google 계정으로 로그인해 주세요.');
        throw new Error('Antigravity CLI 작업이 완료되지 않았습니다. 설치 버전과 로그인 상태를 확인하세요. (종료 코드 ' + code + ')');
    }
    const text = result.structured_output ? JSON.stringify(result.structured_output) : String(result.response || '').trim();
    if (!text)
        throw new Error('Antigravity CLI가 빈 답변을 반환했습니다.');
    return text;
}
// Send a single NDJSON turn. Neither the Windows command line nor a shell
// receives article text. Only the final result is used, never tool output.
async function runAgy(req) {
    const cwd = node_fs_1.default.mkdtempSync(node_path_1.default.join(node_os_1.default.tmpdir(), 'orbit-agy-'));
    try {
        const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands'];
        if (req.model)
            args.push('--model', req.model);
        if (req.schema)
            args.push('--json-schema', req.schema);
        return await new Promise((resolve, reject) => {
            const child = (0, node_child_process_1.spawn)(req.command, args, { cwd, env: agyEnv(process.env), windowsHide: true, shell: false, stdio: 'pipe' });
            req.active.add(child);
            let out = '', err = '', failure = '';
            const timeout = setTimeout(() => { failure = 'Antigravity CLI 응답 시간 초과'; req.stop(child); }, req.timeout);
            child.stdout.setEncoding('utf8').on('data', chunk => { out = (out + chunk).slice(-4000000); });
            child.stderr.setEncoding('utf8').on('data', chunk => { err = (err + chunk).slice(-16000); });
            child.once('error', () => { failure = 'Antigravity CLI(agy)를 실행하지 못했습니다. 설치 상태를 확인하세요.'; });
            child.once('close', code => {
                clearTimeout(timeout);
                req.active.delete(child);
                if (child.__userCanceled) {
                    return reject(Object.assign(new Error('작업 취소'), { canceled: true }));
                }
                if (failure)
                    return reject(new Error(failure));
                try {
                    resolve(agyResult(out, code, err));
                }
                catch (e) {
                    reject(e);
                }
            });
            child.stdin.on('error', () => { });
            child.stdin.end(JSON.stringify({ event: 'user', message: { content: req.prompt } }) + '\n');
        });
    }
    finally {
        node_fs_1.default.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
    }
}
