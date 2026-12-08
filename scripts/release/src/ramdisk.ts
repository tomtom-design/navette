/**
 * RAM disk for the notary .p8: notarytool refuses a pipe or /dev/fd for --key, so the key needs a
 * real file, but never on the system disk.
 *
 *   hdiutil attach -nomount ram://8192                  -> /dev/diskN (4 MiB)
 *   newfs_hfs -v NavetteKey /dev/diskN
 *   diskutil mount -mountOptions nobrowse -mountPoint <mkdtemp dir> /dev/diskN   (works as a normal user; hidden from Finder)
 *   <mount>/navette/ (0700) / AuthKey.p8 (0600)
 *   hdiutil detach /dev/diskN -force                    (after the build, on any failure, on SIGINT/SIGTERM)
 */
import { chmodSync, mkdirSync, mkdtempSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Ctx } from './context.ts';
import { runSync } from './exec.ts';

const SECTORS = 8192; // 512-byte sectors: 4 MiB

/** Attach, format and mount the RAM disk. Registered on ctx for detach as soon as it exists. */
export async function createRamDisk(ctx: Ctx): Promise<string> {
  const attach = await ctx.run('hdiutil', ['attach', '-nomount', `ram://${SECTORS}`]);
  const device = /\/dev\/disk\d+/.exec(attach.stdout)?.[0];
  if (device) ctx.ramdisk = { device, mountPoint: null };
  if (attach.code !== 0 || !device) throw new Error(`hdiutil attach failed (exit ${attach.code})`);

  const format = await ctx.run('newfs_hfs', ['-v', 'NavetteKey', device]);
  if (format.code !== 0) throw new Error(`newfs_hfs failed (exit ${format.code})`);

  const mountPoint = mkdtempSync(path.join(ctx.deps.tmpDir, 'navette-ramdisk-'));
  ctx.ramdisk = { device, mountPoint };
  const mount = await ctx.run('diskutil', ['mount', '-mountOptions', 'nobrowse', '-mountPoint', mountPoint, device]);
  if (mount.code !== 0) throw new Error(`diskutil mount failed (exit ${mount.code})`);
  if (!ctx.deps.isMountPoint(mountPoint)) throw new Error('the RAM disk is not mounted at its mount point; refusing to write the key');
  return mountPoint;
}

/** Write the key as <mount>/navette/AuthKey.p8 (dir 0700, file 0600). Returns its path. */
export function writeKeyFile(mountPoint: string, key: string): string {
  const dir = path.join(mountPoint, 'navette');
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = path.join(dir, 'AuthKey.p8');
  writeFileSync(file, key, { mode: 0o600, flag: 'wx' });
  chmodSync(file, 0o600);
  return file;
}

/** Detach (forced) and remove the mount point. Synchronous: also runs in signal handlers. */
export function detachRamDiskSync(ctx: Ctx): void {
  const rd = ctx.ramdisk;
  if (!rd) return;
  ctx.ramdisk = null;
  const code = runSync('hdiutil', ['detach', rd.device, '-force'], { cwd: ctx.deps.repoRoot, env: ctx.deps.env });
  if (code !== 0) ctx.err(`✗ hdiutil detach ${rd.device} -force failed (exit ${code}): detach it by hand (hdiutil info)`);
  else ctx.out(`  ✓ RAM disk ${rd.device} detached`);
  if (rd.mountPoint) {
    try {
      rmdirSync(rd.mountPoint);
    } catch {
      // Still mounted (detach failed) or not empty: leave it.
    }
  }
}

/** Default mount check: the directory sits on another device than its parent. */
export function isMountPoint(dir: string): boolean {
  return statSync(dir).dev !== statSync(path.dirname(dir)).dev;
}
