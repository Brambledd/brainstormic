import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStaticFile } from '../src/web/server.js';

describe('static asset resolution', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('serves only regular files that live inside the public directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'brainstormic-static-'));
    tempDirs.push(root);
    const publicDir = join(root, 'public');
    mkdirSync(join(publicDir, 'assets'), { recursive: true });
    mkdirSync(join(publicDir, 'modules'), { recursive: true });
    mkdirSync(join(root, 'public-backup'), { recursive: true });
    writeFileSync(join(publicDir, 'index.html'), '<html></html>');
    writeFileSync(join(publicDir, 'app.js'), 'export {}');
    writeFileSync(join(publicDir, 'modules', 'state.js'), 'export {}');
    writeFileSync(join(root, 'public-backup', 'secret.txt'), 'secret');

    expect(resolveStaticFile(publicDir, '/')).toBe(join(publicDir, 'index.html'));
    expect(resolveStaticFile(publicDir, '/app.js')).toBe(join(publicDir, 'app.js'));
    expect(resolveStaticFile(publicDir, '/modules/state.js')).toBe(join(publicDir, 'modules', 'state.js'));

    // A directory used to reach readFileSync and fail with EISDIR -> HTTP 500
    expect(resolveStaticFile(publicDir, '/assets')).toBeNull();
    expect(resolveStaticFile(publicDir, '/modules')).toBeNull();
    // A sibling whose name merely starts with "public" must not pass the containment check
    expect(resolveStaticFile(publicDir, '/../public-backup/secret.txt')).toBeNull();
    expect(resolveStaticFile(publicDir, '/modules/../../public-backup/secret.txt')).toBeNull();
    expect(resolveStaticFile(publicDir, '/missing.js')).toBeNull();
  });
});
