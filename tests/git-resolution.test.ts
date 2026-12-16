import { afterEach, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { GitDriver } from '../src/core/git/driver.js';
import * as processTools from '../src/adapters/process.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('shares positive resolutions per driver, invalidates on search changes, and honors overrides', async () => {
  const lookup = vi.spyOn(processTools, 'locateCommandPath').mockReturnValue(process.execPath);
  const driver = new GitDriver();
  await Promise.all([driver.checkInstalled(), driver.checkInstalled()]);
  expect(lookup).toHaveBeenCalledTimes(1);
  vi.stubEnv('PATH', process.env.PATH + '_other');
  await driver.checkInstalled();
  expect(lookup).toHaveBeenCalledTimes(2);
  await new GitDriver({gitExecutable:process.execPath}).checkInstalled();
  expect(lookup).toHaveBeenCalledTimes(2);
});

it('does not cache misses or replay failed writes, and recovers on the next call', async () => {
  const lookup = vi.spyOn(processTools, 'locateCommandPath')
    .mockReturnValueOnce(null).mockReturnValueOnce(join(process.cwd(), 'absent-git-test.exe'))
    .mockReturnValue(process.execPath);
  const driver = new GitDriver();
  expect((await driver.checkInstalled()).installed).toBe(false);
  expect((await driver.run({cwd:process.cwd(),args:['--version'],isWrite:true})).spawnErrorCode).toBe('ENOENT');
  expect(lookup).toHaveBeenCalledTimes(2);
  expect((await driver.checkInstalled()).installed).toBe(true);
  expect(lookup).toHaveBeenCalledTimes(3);
});
