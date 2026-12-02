import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const roles = ['requirements', 'architect', 'planner'];
export const reviewRoles = ['tester', 'evaluator'];
export const agentName = role => 'agentharness-flow-' + role;

export function roleContext(core, role) {
  if (!roles.includes(role) && !reviewRoles.includes(role) && role !== 'developer') throw new Error('Unknown role: ' + role);
  const instructions = readFileSync(join(core, 'agents', role + '.md'), 'utf8').trim();
  if (!roles.includes(role)) return instructions;
  return [
    instructions,
    readFileSync(join(core, 'contracts', 'handoff.md'), 'utf8').trim(),
    readFileSync(join(core, 'workflow', 'protocol.md'), 'utf8').trim(),
    'Правила формата работы через команду AnanasAIHarness уточняют общие инструкции этой роли.',
  ].join('\n\n');
}

export function openCodeProfile(core, role) {
  return [
    '---',
    'description: AnanasAIHarness workflow ' + role,
    'mode: primary',
    'permissions:',
    '  - action: "*"',
    '    resource: "*"',
    '    effect: deny',
    ...['read', 'glob', 'grep'].flatMap(action => [
      '  - action: ' + action,
      '    resource: "*"',
      '    effect: allow',
    ]),
    '---',
    '',
    roleContext(core, role),
    '',
  ].join('\n');
}
