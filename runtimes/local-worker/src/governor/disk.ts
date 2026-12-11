import { dirname, join } from 'node:path';

export const SSD_FREE_FLOOR_BYTES = 100_000_000_000;
export const INTERNAL_DATA_VOLUME = '/System/Volumes/Data';
const VAULT_SENTINEL = '.icm-studio-vault';

export interface VolumeEntry {
  dev: number;
  ino: number;
  isDirectory(): boolean;
  isFile(): boolean;
}

export type ReadVolumeEntry = (path: string) => Promise<VolumeEntry>;

export function readDiskFree(output: string): number | null {
  const fields = output.trim().split('\n')[1]?.trim().split(/\s+/);
  const available = fields?.[3];
  const bytes = available && /^\d+$/.test(available) ? Number(available) * 1024 : NaN;
  return Number.isSafeInteger(bytes) ? bytes : null;
}

export async function verifyArchiveMount(mount: string, lstat: ReadVolumeEntry): Promise<boolean> {
  try {
    const [root, data, parent, volume, sentinel] = await Promise.all([
      lstat('/'), lstat(INTERNAL_DATA_VOLUME), lstat(dirname(mount)), lstat(mount), lstat(join(mount, VAULT_SENTINEL)),
    ]);
    if (!volume.isDirectory() || !sentinel.isFile() || sentinel.dev !== volume.dev) return false;
    if ([root.dev, data.dev, parent.dev].includes(volume.dev)) return false;

    // Handle a drive unplugged between reading the mount and reading the sentinel.
    const current = await lstat(mount);
    return current.isDirectory() && current.dev === volume.dev && current.ino === volume.ino;
  } catch {
    return false;
  }
}
