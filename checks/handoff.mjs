import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateHandoff } from '../core/workflow/handoff.mjs';

export { validateHandoff };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node checks/handoff.mjs INITIATIVE_DIRECTORY');
    const uncovered = validateHandoff(process.argv[2]);
    console.log('Handoff structure passed.');
    if (uncovered.length) console.log('Review uncovered requirements: ' + uncovered.join(', '));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
