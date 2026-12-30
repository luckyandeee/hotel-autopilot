import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const MODEL = process.env.AI_MODEL || 'sonnet';

function findClaude() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const ext = join(homedir(), '.vscode', 'extensions');
  if (existsSync(ext)) {
    const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
    const found = readdirSync(ext)
      .filter((d) => d.startsWith('anthropic.claude-code-'))
      .map((d) => join(ext, d, 'resources', 'native-binary', exe))
      .filter(existsSync)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (found.length) return found.at(-1);
  }
  return 'claude';
}

function viaCli(system, prompt, model, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(findClaude(), [
      '-p', '--model', model, '--tools', '', '--strict-mcp-config',
      '--setting-sources', '', '--no-session-persistence', '--system-prompt', system,
    ], { cwd: tmpdir(), windowsHide: true });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('AI timeout')); }, timeout);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      code === 0 ? resolve(out) : reject(new Error(`AI exit ${code}: ${(err || out).slice(0, 200)}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

async function viaApi(system, prompt, model, timeout) {
  const ids = { sonnet: 'claude-sonnet-5-6', opus: 'claude-opus-5-6', haiku: 'claude-haiku-5-5' };
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: ids[model] || model, max_tokens: 4000, system, messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`AI ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).content.filter((b) => b.type === 'text').map((b) => b.text).join('');
}

export function parseJson(text) {
  const start = text.search(/[[{]/);
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  if (start < 0 || end < start) throw new Error('AI gave no JSON');
  return JSON.parse(text.slice(start, end + 1));
}

export async function askJson(system, prompt, { model = MODEL, timeout = 15000 } = {}) {
  const send = process.env.ANTHROPIC_API_KEY ? viaApi : viaCli;
  return parseJson(await send(system, prompt, model, timeout));
}
