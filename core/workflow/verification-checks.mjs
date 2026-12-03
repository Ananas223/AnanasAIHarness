import { execFile } from 'node:child_process';
import { digest } from './state.mjs';
import { verificationCopy } from './development-workspace.mjs';

function diagnostic(output) {
  const credentials = Object.entries(process.env)
    .filter(([name, value]) => /api[_-]?key|token|password|secret|credential/i.test(name) && value.length >= 8)
    .map(([, value]) => value);
  for (const value of credentials) output = output.replaceAll(value, '[redacted]');
  return output.slice(-8192);
}

export function executeCheck(argv, cwd, signal, timeout = 120000) {
  const [command, ...args] = argv;
  const startedAt = new Date().toISOString();
  return new Promise(resolve => {
    function finish(error, stdout = '', stderr = '') {
      const exitCode = error ? (typeof error.code === 'number' ? error.code : null) : 0;
      const status = !error ? 'passed' : exitCode === null ? 'unavailable' : 'failed';
      resolve({ type: 'command', argv, cwd, startedAt, finishedAt: new Date().toISOString(), status, exitCode,
        ...(error && { reason: error.code === 'ABORT_ERR' ? 'Проверка отменена' :
          error.killed ? 'Превышено время проверки' : String(error.code ?? error.signal ?? error.name) }),
        stdout: diagnostic(stdout), stderr: diagnostic(stderr) });
    }
    try {
      execFile(command, args, { cwd, signal, timeout, maxBuffer: 256 * 1024, windowsHide: true }, finish);
    } catch (error) {
      finish(error);
    }
  });
}

export function verificationChecks(source, { signal, onRecord = () => {}, identity, history = [], replayReason } = {}) {
  let copy;
  let snapshotId;
  let sequence = [];
  const records = [];

  function close() {
    copy?.close();
    copy = undefined;
    sequence = [];
  }

  async function run(snapshot, entries, stage) {
    const given = entries.filter(entry => entry.argv);
    if (!given.length) return [];
    const keyOf = entry => JSON.stringify(entry.argv);
    const compatible = sequence.every((record, index) => index >= given.length || keyOf(given[index]) === JSON.stringify(record.argv));
    if (snapshotId !== snapshot.snapshotId || !compatible || !copy) {
      close();
      copy = verificationCopy(source, snapshot);
      snapshotId = snapshot.snapshotId;
    }
    const results = [];
    for (const [index, entry] of given.entries()) {
      signal?.throwIfAborted();
      let record = sequence[index];
      if (!record) {
        const sameCommand = item => JSON.stringify(item.argv) === keyOf(entry) && (!identity || item.checkId === entry.id);
        const previous = records.findLast(sameCommand) ?? history.findLast(sameCommand);
        const context = digest(JSON.stringify(sequence.map(item => item.id)));
        const damaged = sequence.find(item => item.inputError);
        const fact = damaged ? {
          type: 'unavailable', argv: entry.argv, cwd: copy.directory, status: 'unavailable', exitCode: null,
          reason: 'Проверочная копия повреждена командой ' + damaged.id,
        } : await executeCheck(entry.argv, copy.directory, signal);
        record = {
          id: 'command:' + (history.length + records.length + 1), stage, checkId: entry.id, owner: entry.owner,
          snapshotId, context, ...fact,
          ...(identity && { identity }),
          ...(previous && { repetition: { previous: previous.id, reason: replayReason ?? (previous.snapshotId === snapshotId ?
            'Изменился порядок или вход проверки' : 'Изменился снимок') } }),
        };
        if (!damaged) {
          try { copy.verify(); } catch (error) {
            record.inputError = error.message;
          }
        }
        sequence.push(record);
        records.push(record);
        onRecord(record);
      }
      results.push({ checkId: entry.id, owner: entry.owner, commandId: record.id,
        status: record.inputError ? 'failed' : record.status });
    }
    return results;
  }

  return { run, records, close };
}
