import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function normalizeRealPath(p: string): string {
  const resolved = path.resolve(p);
  let real = resolved;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    // Keep resolved path when target cannot be resolved via realpath
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

export function isDirectMain(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry.length === 0) {
    return false;
  }
  return normalizeRealPath(entry) === normalizeRealPath(fileURLToPath(metaUrl));
}
