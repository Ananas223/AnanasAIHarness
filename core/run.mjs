import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { runDevelopmentRole, runRole } from './workflow/platform.mjs';
import { develop } from './workflow/development.mjs';
import { workflowStore } from './workflow/storage.mjs';
import {
  acceptReply, approve, initialState, makePrompt, modes, renderDocuments, reviewOptions,
  revisitRequirements,
} from './workflow/state.mjs';

const core = dirname(fileURLToPath(import.meta.url));
const usage = 'node .agentharness/run.mjs codex|opencode ИНИЦИАТИВА [--mode Quick|Standard|Full] [--model MODEL]';

function options(args) {
  const [platform, initiative, ...flags] = args;
  if (!['codex', 'opencode'].includes(platform) ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(initiative ?? '') || flags.length % 2 !== 0) {
    throw new Error(usage);
  }
  const result = { platform, initiative };
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i].slice(2);
    if (!['--model', '--mode'].includes(flags[i]) || result[flag] ||
        !flags[i + 1] || flags[i + 1].startsWith('--')) throw new Error(usage);
    result[flag] = flags[i + 1];
  }
  if (result.mode && !modes.includes(result.mode)) throw new Error(usage);
  return result;
}

export async function main(args, { project = process.cwd(), input = process.stdin,
  output = process.stdout, invoke = runRole, invokeDeveloper = runDevelopmentRole, signal } = {}) {
  if (args.length === 1 && args[0] === '--help') {
    output.write(usage + '\n');
    return;
  }
  const { platform, initiative, mode, model } = options(args);
  const root = realpathSync(project);
  const installed = join(root, '.agentharness');
  if (realpathSync(installed) !== core) throw new Error('Запустите установленную команду из корня целевого проекта.');
  const store = workflowStore(root, initiative);
  const echo = text => output.write(text + '\n');
  let reader;
  try {
    let state = store.load();
    if (state && (state.platform !== platform || (mode && state.mode !== mode))) {
      throw new Error('Инициатива открыта в ' + state.platform + ' / ' + state.mode + '. Используйте прежние параметры.');
    }
    state ??= initialState(initiative, platform, mode ?? 'Standard');

    function save(next) {
      store.commit(next, state);
      state = next;
    }

    function showStatus() {
      echo('Этап: ' + state.phase + '. Документы: ' + store.dir);
      if (state.phase === 'ready') {
        if (state.mode === 'Standard') echo('Запустите разработку: /develop solo или /develop orchestrate.');
        else {
          const files = Object.keys(renderDocuments(state)).filter(name => state.documents[name].status === 'approved');
          echo('Передайте исполнителю вручную: ' + files.join(', '));
        }
      }
      for (const option of reviewOptions(state)) {
        if (option.error) echo('Проверка: ' + option.error);
        else {
          echo('Проверьте ' + option.names.join(', ') + '. Затем ' +
            (option.skip ? '/approve-skip ' : '/approve ') + option.token);
          if (option.uncovered.length) echo('Проверьте непокрытые требования: ' + option.uncovered.join(', '));
        }
      }
      if (state.startArchitect) echo('Архитектурный этап ожидает запуска. При ошибке используйте /retry.');
    }

    async function turn(text) {
      store.verify(state);
      echo('Выполняется ' + state.phase + ' в ' + platform + '…');
      const reply = await invoke({
        platform, project: root, core, role: state.phase, model, input: makePrompt(state, text), signal,
      });
      save(acceptReply(state, text, reply));
      echo(reply.message);
      showStatus();
    }

    async function startArchitect() {
      if (state.startArchitect) await turn('Начни этап Architect по согласованным требованиям. ' +
        'Подготовь черновики архитектуры и плана или перечисли блокирующие вопросы.');
    }

    async function report(action) {
      try {
        await action();
      } catch (error) {
        echo('Ошибка: ' + error.message);
      }
    }

    reader = createInterface({ input });
    const abort = () => reader.close();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      echo('AnanasAIHarness / ' + initiative + ' / ' + state.mode);
      echo('Опишите задачу или ответьте роли. Команды: /status, /requirements, /retry, /quit.');
      showStatus();
      await report(startArchitect);
      for await (const raw of reader) {
        if (signal?.aborted) break;
        const text = raw.trim();
        if (!text) continue;
        if (text === '/quit') break;
        await report(async () => {
          if (text === '/status') {
            store.verify(state);
            showStatus();
          } else if (text === '/requirements') {
            save(revisitRequirements(state));
            showStatus();
          } else if (text === '/retry') {
            await startArchitect();
          } else if (/^\/develop\s+(?:solo|orchestrate)$/.test(text)) {
            store.verify(state);
            await develop({ project: root, core, platform, initiative, mode: text.split(/\s+/)[1], state, model,
              invoke: invokeDeveloper, signal, output: echo });
          } else if (/^\/approve(?:-skip)?\s+[0-9a-f]{16}$/.test(text)) {
            const [command, token] = text.split(/\s+/);
            save(approve(state, token, command === '/approve-skip'));
            showStatus();
            await startArchitect();
          } else if (text.startsWith('/')) {
            throw new Error('Неизвестная команда или неверный код согласования. Введите /status.');
          } else if (state.phase === 'ready') {
            throw new Error('Комплект готов. Для изменения требований введите /requirements.');
          } else {
            await turn(text);
          }
        });
      }
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  } finally {
    reader?.close();
    store.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  try {
    await main(process.argv.slice(2), { signal: controller.signal });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
  }
}
