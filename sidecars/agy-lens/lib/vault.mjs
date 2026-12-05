import {
  copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { expandHome, replaceFile } from './pb.mjs';

export function vaultDir(dataDir) {
  const raw = (process.env.AGY_LENS_VAULT_DIR || '').trim();
  return raw ? resolve(expandHome(raw)) : join(dataDir, 'vault');
}

export function quarantineCorruptFile(target) {
  const stamp = new Date().toISOString().slice(0, 19).replace(/\D/g, '');
  const base = `${target}.corrupt-${stamp}`;
  for (let i = 0; ; i += 1) {
    const destination = i ? `${base}.${i}` : base;
    try {
      // Reserve the name so another reader cannot overwrite earlier evidence.
      writeFileSync(destination, '', { flag: 'wx' });
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    try {
      replaceFile(target, destination);
    } catch (err) {
      rmSync(destination, { force: true });
      if (err.code !== 'ENOENT') throw err;
    }
    return;
  }
}

function readJson(target, validate) {
  const data = JSON.parse(readFileSync(target, 'utf8'));
  if (validate && !validate(data)) throw new Error('Invalid JSON data');
  return data;
}

export function readJsonDurable(filePath, validate = null) {
  const target = expandHome(filePath);
  try {
    return { data: readJson(target, validate), source: 'primary', recovered: false };
  } catch (err) {
    if (err?.code === 'EISDIR') return { data: null, source: 'empty', recovered: false };
    if (err instanceof SyntaxError || err?.message === 'Invalid JSON data') quarantineCorruptFile(target);
  }
  for (let i = 1; i <= 3; i += 1) {
    const source = `bak${i}`;
    try {
      return { data: readJson(`${target}.${source}`, validate), source, recovered: true };
    } catch { /* try the next backup */ }
  }
  return { data: null, source: 'empty', recovered: false };
}

export function writeJsonDurable(filePath, data, { backups = 3, minBackupIntervalMs = 3600_000 } = {}) {
  const target = expandHome(filePath);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data), 'utf8');
    const bak1 = `${target}.bak1`;
    if (backups >= 1 && (!existsSync(bak1) || Date.now() - statSync(bak1).mtimeMs >= minBackupIntervalMs)) {
      let validPrimary = false;
      try {
        readJson(target);
        validPrimary = true;
      } catch (err) {
        if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
      }
      if (validPrimary) {
        for (let i = backups - 1; i >= 1; i -= 1) {
          const older = `${target}.bak${i}`;
          if (existsSync(older)) replaceFile(older, `${target}.bak${i + 1}`);
        }
        copyFileSync(target, bak1);
        const now = new Date();
        utimesSync(bak1, now, now);
      }
    }
    replaceFile(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
}
