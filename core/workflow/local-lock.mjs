import { closeSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

function create(path) {
  const handle = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(handle, String(process.pid) + '\n');
  } catch (error) {
    unlinkSync(path);
    throw error;
  } finally {
    closeSync(handle);
  }
}

function expired(path) {
  let owner;
  try {
    if (!lstatSync(path).isFile()) return false;
    owner = readFileSync(path, 'utf8').trim();
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (!/^\d+$/.test(owner) || Number(owner) <= 0) return false;
  try { process.kill(Number(owner), 0); } catch (error) {
    return error.code === 'ESRCH';
  }
  return false;
}

export function acquireLocalLock(path, conflict) {
  try {
    create(path);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const recovery = path + '.recovery';
    try { create(recovery); } catch (failure) {
      if (failure.code === 'EEXIST') throw new Error(conflict);
      throw failure;
    }
    try {
      const stale = expired(path);
      if (stale === false) throw new Error(conflict);
      if (stale) {
        try { unlinkSync(path); } catch (failure) {
          if (failure.code !== 'ENOENT') throw failure;
        }
      }
      try { create(path); } catch (failure) {
        if (failure.code === 'EEXIST') throw new Error(conflict);
        throw failure;
      }
    } finally { unlinkSync(recovery); }
  }
  return () => unlinkSync(path);
}
