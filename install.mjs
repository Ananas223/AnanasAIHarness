import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentName, openCodeProfile, reviewRoles, roles } from './core/workflow/role-context.mjs';

const release = dirname(fileURLToPath(import.meta.url));

function stat(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function coreFiles(root, prefix = 'core') {
  return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(entry => {
    const source = prefix + '/' + entry.name;
    if (entry.isDirectory()) return coreFiles(root, source);
    if (!entry.isFile()) throw new Error('Unsupported source: ' + source);
    return [[source, '.agentharness/' + source.slice('core/'.length)]];
  });
}

export function distribution(root, platform) {
  const files = coreFiles(root);
  for (const role of roles) {
    const name = 'agentharness-' + role;
    const codex = 'adapters/codex/' + name + '/SKILL.md';
    const openCode = 'adapters/opencode/' + name + '.md';
    const instructions = 'core/agents/' + role + '.md';
    if (platform !== 'opencode' && stat(join(root, codex))) {
      files.push([codex, '.agents/skills/' + name + '/SKILL.md']);
    }
    if (platform !== 'codex') {
      if (stat(join(root, openCode))) files.push([openCode, '.opencode/agents/' + name + '.md']);
      if (stat(join(root, instructions)) && stat(join(root, 'core/workflow/role-context.mjs'))) {
        files.push([instructions, '.opencode/agents/' + agentName(role) + '.md', role]);
      }
    }
  }
  if (platform !== 'codex') {
    for (const role of ['developer', ...reviewRoles]) {
      const source = 'core/agents/' + role + '.md';
      if (stat(join(root, source))) files.push([source, '.opencode/agents/' + agentName(role) + '.md', role]);
    }
  }
  return files;
}

export function distributionContents(root, [source, , role]) {
  if (role) return Buffer.from(openCodeProfile(join(root, 'core'), role));
  return readFileSync(join(root, source));
}

function targetState(root, path) {
  const parts = path.split('/');
  const name = parts.pop();
  let parent = root;
  for (const component of parts) {
    parent = join(parent, component);
    const entry = stat(parent);
    if (entry && !entry.isDirectory()) throw new Error('Target directory conflict: ' + parent);
  }
  const target = join(parent, name);
  const entry = stat(target);
  if (entry && !entry.isFile()) throw new Error('Target file conflict: ' + target);
  return { target, present: Boolean(entry) };
}

function applyChange(root, change) {
  const { target, present } = targetState(root, change.destination);
  if (present !== Boolean(change.previous) ||
      (present && !readFileSync(target).equals(change.previous))) {
    throw new Error('Target changed after preview: ' + change.destination);
  }
  mkdirSync(dirname(target), { recursive: true });
  if (!present) {
    writeFileSync(target, change.updated, { flag: 'wx' });
    return;
  }

  const temporary = join(dirname(target), '.agentharness-' + randomUUID() + '.tmp');
  writeFileSync(temporary, change.updated, { flag: 'wx' });
  try {
    renameSync(temporary, target);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
}

function install(targetArg, platform, flags) {
  const apply = flags[0] === '--apply';
  const args = apply ? flags.slice(1) : flags;
  if (!targetArg || !['codex', 'opencode', 'both'].includes(platform) ||
    !(args.length === 0 || (args.length === 2 && args[0] === '--previous'))) {
    throw new Error('Usage: node install.mjs TARGET codex|opencode|both [--apply] [--previous CHECKOUT]');
  }

  const targetRoot = realpathSync(resolve(targetArg));
  const sourceRoot = realpathSync(release);
  const insideSource = relative(sourceRoot, targetRoot);
  if (!insideSource || (!isAbsolute(insideSource) && insideSource !== '..' &&
    !insideSource.startsWith('..' + sep))) {
    throw new Error('Use a separate project or sibling worktree as the target.');
  }

  const next = distribution(sourceRoot, platform);
  const previousRoot = args.length ? realpathSync(resolve(args[1])) : undefined;
  const previous = new Map(previousRoot
    ? distribution(previousRoot, platform).map(entry => [entry[1], entry])
    : []);
  const obsolete = [...previous.keys()].filter(path => !next.some(([, dst]) => path === dst));
  for (const path of obsolete) {
    if (targetState(targetRoot, path).present) {
      throw new Error('Review and move the obsolete installed file before retrying: ' + path);
    }
  }

  const changes = [];
  for (const entry of next) {
    const destination = entry[1];
    const updated = distributionContents(sourceRoot, entry);
    const { target, present } = targetState(targetRoot, destination);
    let current;
    if (present) {
      current = readFileSync(target);
      if (current.equals(updated)) continue;
      const baseline = previous.get(destination);
      if (!baseline || !current.equals(distributionContents(previousRoot, baseline))) {
        throw new Error('Existing content differs: ' + destination);
      }
    }
    changes.push({ updated, destination, previous: current });
  }

  for (const change of changes) {
    console.log((change.previous ? 'update ' : 'add    ') + change.destination);
    if (apply) applyChange(targetRoot, change);
  }
  if (!changes.length) console.log('Already installed.');
  else console.log(apply ? 'Installed.' : 'Preview. Add --apply to write these files.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    install(process.argv[2], process.argv[3], process.argv.slice(4));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
