import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isDirectMain } from '../src/agy/is-direct-main.js';

function withArgv1<T>(value: string | undefined, fn: () => T): T {
  const prevArgv = process.argv.slice();
  try {
    if (value === undefined) {
      process.argv = [prevArgv[0] ?? 'node'];
    } else {
      process.argv = [prevArgv[0] ?? 'node', value, ...prevArgv.slice(2)];
    }
    return fn();
  } finally {
    process.argv = prevArgv;
  }
}

describe('isDirectMain', () => {
  it('returns true for an exact matching script path and false for mismatched or empty argv[1]', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-direct-main-'));
    try {
      const targetFile = path.join(tmpRoot, 'entry.js');
      const otherFile = path.join(tmpRoot, 'other.js');
      fs.writeFileSync(targetFile, 'export {};\n', 'utf8');
      fs.writeFileSync(otherFile, 'export {};\n', 'utf8');
      const metaUrl = pathToFileURL(targetFile).href;

      expect(withArgv1(targetFile, () => isDirectMain(metaUrl))).toBe(true);
      expect(withArgv1(otherFile, () => isDirectMain(metaUrl))).toBe(false);
      expect(withArgv1('', () => isDirectMain(metaUrl))).toBe(false);
      expect(withArgv1(undefined, () => isDirectMain(metaUrl))).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('matches when process.argv[1] goes through a directory junction or symlink', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-direct-main-link-'));
    try {
      const realDir = path.join(tmpRoot, 'real');
      const linkDir = path.join(tmpRoot, 'linked');
      fs.mkdirSync(realDir, { recursive: true });
      const realFile = path.join(realDir, 'mcp-server.js');
      fs.writeFileSync(realFile, 'export {};\n', 'utf8');

      fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      const viaLinkFile = path.join(linkDir, 'mcp-server.js');

      expect(withArgv1(viaLinkFile, () => isDirectMain(pathToFileURL(realFile).href))).toBe(true);
      expect(withArgv1(realFile, () => isDirectMain(pathToFileURL(viaLinkFile).href))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('matches case-insensitive paths on Windows', () => {
    if (process.platform !== 'win32') return;

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-direct-main-case-'));
    try {
      const realFile = path.join(tmpRoot, 'HookEntry.js');
      fs.writeFileSync(realFile, 'export {};\n', 'utf8');
      const flippedCase =
        realFile[0] === realFile[0].toUpperCase()
          ? realFile[0].toLowerCase() + realFile.slice(1).toUpperCase()
          : realFile[0].toUpperCase() + realFile.slice(1).toLowerCase();

      expect(withArgv1(flippedCase, () => isDirectMain(pathToFileURL(realFile).href))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
