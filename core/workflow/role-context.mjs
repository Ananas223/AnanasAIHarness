import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const roles = ['requirements', 'architect'];
export const agentName = role => 'agentharness-flow-' + role;

export function roleContext(core, role) {
  if (role === 'developer') return readFileSync(join(core, 'agents', 'developer.md'), 'utf8').trim();
  if (!roles.includes(role)) throw new Error('Unknown role: ' + role);
  return [
    readFileSync(join(core, 'agents', role + '.md'), 'utf8').trim(),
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
