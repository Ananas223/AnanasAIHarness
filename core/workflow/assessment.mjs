import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { projectPath } from './development-plan.mjs';

const text = value => typeof value === 'string' && value.trim().length > 0;
const owners = { defect: 'developer', coverage: 'developer', criterion: 'requirements', plan: 'planner' };

function requireValid(condition, message) {
  if (!condition) throw new Error(message);
}

function records(values, at) {
  requireValid(Array.isArray(values), at + ': ожидался список записей.');
  const mapped = new Map();
  for (const value of values) {
    requireValid(text(value?.id) && !mapped.has(value.id), at + ': отсутствует или повторяется ID.');
    mapped.set(value.id, value);
  }
  return mapped;
}

function references(ids, available, at, required = false) {
  requireValid(Array.isArray(ids) && (!required || ids.length) &&
    new Set(ids).size === ids.length && ids.every(id => available.has(id)), at + ': недопустимые доказательства.');
}

function common(role, reply, identity, manifest, directory, scope) {
  requireValid(isDeepStrictEqual(reply?.identity, identity), role + ': не совпадают запуск, снимок или редакции.');
  const observations = records(reply.observations, role + ' observations');
  const files = new Map(manifest.files.map(file => [file.path, file]));
  for (const [id, observation] of observations) {
    const { path, detail, fragment, hash, absent } = observation;
    requireValid(/^O-[\w-]+$/.test(id) && text(path) && text(detail), role + ': неверное наблюдение ' + id);
    const file = files.get(path);
    const validPath = projectPath(directory, path);
    const count = Number(text(fragment)) + Number(text(hash)) + Number(absent === true);
    requireValid(count === 1 && (absent === true ? !file && manifest.deleted.includes(path) :
      file && (text(hash) ? hash === file.hash : readFileSync(validPath, 'utf8').includes(fragment))),
    role + ': наблюдение не подтверждено снимком: ' + id);
  }
  requireValid(Array.isArray(reply.findings), role + ': отсутствует список замечаний.');
  const evidence = new Set([...scope.keys(), ...observations.keys()]);
  return {
    observations,
    validateFindings(knownIds) {
      for (const finding of reply.findings) {
        requireValid(finding && Object.hasOwn(owners, finding.kind) && owners[finding.kind] === finding.owner &&
          text(finding.detail) && Array.isArray(finding.ids) && finding.ids.every(id => knownIds.has(id)),
        role + ': неверный адресат или ID замечания.');
        references(finding.evidence, evidence, role + ' finding', true);
        if (finding.kind === 'defect') {
          requireValid([finding.conditions, finding.expected, finding.actual].every(text) &&
            Array.isArray(finding.steps) && finding.steps.length && finding.steps.every(text), role + ': дефект не воспроизводим.');
        }
        if (finding.kind === 'coverage') requireValid(text(finding.scenario), role + ': нужен сценарий для пробела покрытия.');
      }
    },
  };
}

export function validateTester(reply, { identity, manifest, directory, checks, criteria, commandEvidence, taskIds = [] }) {
  const facts = new Map(commandEvidence.map(record => [record.commandId, record]));
  const validator = common('Tester', reply, identity, manifest, directory, facts);
  const results = records(reply.checks, 'Tester checks');
  requireValid(results.size === checks.length, 'Tester: нужны результаты всех проверок.');
  const refs = new Set([...facts.keys(), ...validator.observations.keys()]);
  for (const check of checks) {
    const finding = results.get(check.id);
    requireValid(['passed', 'failed', 'unavailable'].includes(finding?.status) && text(finding.explanation),
      'Tester: неверный результат ' + check.id);
    references(finding.evidence, refs, check.id, finding.status === 'passed');
    const fact = commandEvidence.find(record => record.checkId === check.id);
    if (fact) {
      requireValid(finding.status === fact.status && finding.evidence.includes(fact.commandId),
        'Tester: результат расходится с журналом команды ' + check.id);
    } else {
      requireValid(finding.evidence.every(id => !facts.has(id)), 'Tester: команда не относится к ' + check.id);
      if (finding.status === 'passed') {
        requireValid(check.method === 'read' && finding.evidence.some(id => validator.observations.has(id)),
          'Tester: нет доказательства выполнения ' + check.id);
      }
    }
  }
  validator.validateFindings(new Set([...taskIds, ...checks.flatMap(check => [check.id, check.group]), ...criteria.map(item => item.id)]));
  return { identity, checks: reply.checks, observations: reply.observations, findings: reply.findings };
}

export function validateEvaluator(reply, { identity, manifest, directory, criteria, testerReport, taskIds = [] }) {
  requireValid(isDeepStrictEqual(testerReport?.identity, identity), 'Evaluator: отчёт Tester относится к другой проверке.');
  const tester = new Map(testerReport.checks.map(entry => ['tester:' + entry.id, entry]));
  const validator = common('Evaluator', reply, identity, manifest, directory, tester);
  const results = records(reply.criteria, 'Evaluator criteria');
  requireValid(results.size === criteria.length, 'Evaluator: нужны заключения по всем требованиям.');
  const allEvidence = new Set([...tester.keys(), ...validator.observations.keys()]);
  for (const criterion of criteria) {
    const result = results.get(criterion.id);
    requireValid(['met', 'mismatch', 'insufficient', 'notApplicable'].includes(result?.status) &&
      ['reading', 'testing'].includes(result.basis) && text(result.explanation), 'Evaluator: неверное заключение ' + criterion.id);
    const sources = result.basis === 'testing' ? tester : validator.observations;
    const asserted = ['met', 'mismatch', 'notApplicable'].includes(result.status);
    references(result.evidence, allEvidence, criterion.id, asserted);
    if (asserted) requireValid(result.evidence.some(id => sources.has(id)), criterion.id + ': нет доказательств указанного типа.');
    if (result.status === 'met' && result.basis === 'testing') {
      requireValid(result.evidence.filter(id => tester.has(id)).every(id => tester.get(id).status === 'passed'),
        'Evaluator: выполненный критерий ссылается на непройденную проверку ' + criterion.id);
    }
    if (result.status === 'notApplicable') {
      requireValid(text(result.condition) && criterion.text.includes(result.condition) &&
        /если|когда|применим|\bif\b|\bwhen\b|appl/i.test(result.condition),
      'Evaluator: нет условия применимости ' + criterion.id);
    }
  }
  validator.validateFindings(new Set([...taskIds, ...criteria.map(item => item.id), ...testerReport.checks.map(item => item.id)]));
  return { identity, criteria: reply.criteria, observations: reply.observations, findings: reply.findings };
}

export function assessmentBlockers({ checks, criteria }, testerReport, evaluatorReport) {
  const blockers = [];
  const tests = new Map(testerReport.checks.map(item => [item.id, item]));
  const conclusions = new Map(evaluatorReport.criteria.map(item => [item.id, item]));
  for (const { id, mandatory } of checks) {
    const result = tests.get(id);
    if (mandatory !== false && result?.status !== 'passed') {
      blockers.push({ id, kind: 'check', status: result?.status ?? 'missing', evidence: result?.evidence ?? [],
        explanation: result?.explanation });
    }
  }
  for (const { id, mandatory } of criteria) {
    const result = conclusions.get(id);
    if (mandatory !== false && !['met', 'notApplicable'].includes(result?.status)) {
      blockers.push({ id, kind: 'criterion', status: result?.status ?? 'missing', evidence: result?.evidence ?? [],
        explanation: result?.explanation });
    }
  }
  return blockers;
}
