import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentName, reviewRoles, roleContext } from './role-context.mjs';
import { parseReply } from './state.mjs';

function collect(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.project, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
      signal: options.signal,
    });
    let text = '';
    let start = 0;
    let failure;
    function report(line) {
      if (!options.onLine || failure) return;
      try { options.onLine(line); }
      catch (error) { failure = error; child.kill(); }
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      text += chunk;
      if (!options.onLine) return;
      let end;
      while ((end = text.indexOf('\n', start)) >= 0) {
        report(text.slice(start, end));
        start = end + 1;
      }
    });
    child.on('error', error => { failure ??= error; });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') { failure ??= error; child.kill(); }
    });
    child.on('close', (code, signal) => {
      if (start < text.length) report(text.slice(start));
      if (failure) reject(failure);
      else if (code === 0) resolve(text);
      else {
        const error = new Error(command + ' завершился: ' + (signal ?? code));
        error.stdout = text;
        reject(error);
      }
    });
    child.stdin.end(options.input);
  });
}

export function codexArguments(model, instructions, output) {
  return [
    'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only',
    '-c', 'developer_instructions=' + JSON.stringify(instructions),
    '-c', 'approval_policy="never"',
    ...(model ? ['--model', model] : []),
    '--output-last-message', output, '-',
  ];
}

export function openCodeArguments(model, role) {
  return [
    'run', '--standalone', '--archived', '--format', 'json', '--agent', agentName(role),
    ...(model ? ['--model', model] : []),
    'Use the AnanasAIHarness workflow input below.',
  ];
}

export function verifyProfile(text, name, instructions) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('OpenCode не вернул список профилей в JSON.');
  }
  const profiles = Array.isArray(payload) ? payload : payload?.data;
  const matches = Array.isArray(profiles) ? profiles.filter(agent => agent?.id === name) : [];
  const [profile] = matches;
  if (matches.length !== 1 || profile.mode !== 'primary' || typeof profile.system !== 'string' ||
      profile.system.trim() !== instructions.trim()) {
    throw new Error('OpenCode не загрузил ожидаемый профиль ' + name + '. Проверьте установку.');
  }
  if (['developer', ...reviewRoles].some(role => name === agentName(role))) {
    const rules = Array.isArray(profile.permissions) ? profile.permissions : [];
    const barrier = rules.findLastIndex(rule => rule?.action === '*' && rule.resource === '*' && rule.effect === 'deny');
    const readActions = ['read', 'glob', 'grep'];
    if (barrier < 0 || rules.slice(barrier + 1).some(rule => !rule ||
      (rule.effect !== 'deny' && (rule.effect !== 'allow' || !readActions.includes(rule.action))))) {
      throw new Error('OpenCode загрузил профиль ' + name + ' с неожиданными разрешениями.');
    }
  }
}

function* openCodeEvents(text) {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    try {
      yield JSON.parse(line);
    } catch {
      continue;
    }
  }
}

function openCodeError(text) {
  for (const event of openCodeEvents(text)) {
    if (event.type === 'error') {
      const error = event.error?.data?.message ?? event.error?.message;
      return new Error('OpenCode: ' + (error ?? 'ошибка сессии'));
    }
  }
}

export function openCodeReply(text, parse = parseReply) {
  const error = openCodeError(text);
  if (error) throw error;
  const parts = [];
  for (const event of openCodeEvents(text)) {
    if (event.type === 'text' && typeof event.part?.text === 'string') parts.push(event.part.text);
  }
  if (!parts.length) throw new Error('OpenCode не вернул текст ответа. Проверьте модель и провайдера.');
  try {
    return parse(parts.at(-1));
  } catch {
    return parse(parts.join('\n'));
  }
}

async function requestReply({ platform, project, core, role, model, input, signal, onSession }, parse) {
  signal?.throwIfAborted();
  const instructions = roleContext(core, role);
  let session;
  const options = { project, input, signal, onLine(line) {
    if (session) return;
    for (const event of openCodeEvents(line)) {
      const id = platform === 'opencode' ? event?.sessionID : event?.type === 'thread.started' ? event.thread_id : undefined;
      if (typeof id !== 'string' || !id) continue;
      session = id;
      onSession?.(session);
    }
  } };
  if (platform === 'opencode') {
    const binary = process.env.AGENTHARNESS_OPENCODE || 'opencode';
    const profiles = await collect(binary, ['debug', 'agents', '--standalone'], { project, signal });
    verifyProfile(profiles, agentName(role), instructions);
    try {
      const events = await collect(binary, openCodeArguments(model, role), options);
      return { result: openCodeReply(events, parse), session };
    } catch (error) {
      throw (error.stdout && openCodeError(error.stdout)) || error;
    }
  }

  const scratch = mkdtempSync(join(tmpdir(), 'agentharness-codex-'));
  const output = join(scratch, 'reply.json');
  try {
    await collect(process.env.AGENTHARNESS_CODEX || 'codex', codexArguments(model, instructions, output), options);
    if (!existsSync(output)) throw new Error('Codex не вернул итоговый ответ.');
    return { result: parse(readFileSync(output, 'utf8')), session };
  } finally {
    if (existsSync(output)) unlinkSync(output);
    rmdirSync(scratch);
  }
}

export async function runRole(options) {
  return (await requestReply(options, parseReply)).result;
}

function runJsonRole(role, options) {
  const timeout = AbortSignal.timeout(15 * 60 * 1000);
  return requestReply({
    ...options, role, signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
  }, raw => {
    try {
      const value = JSON.parse(raw.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]+?)\s*\x60\x60\x60$/i, '$1'));
      if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Expected object');
      return value;
    } catch {
      throw new Error(role + ': агент не вернул корректный JSON-объект.');
    }
  });
}

export const runDevelopmentRole = options => runJsonRole('developer', options);
export const runTesterRole = options => runJsonRole('tester', options);
export const runEvaluatorRole = options => runJsonRole('evaluator', options);
