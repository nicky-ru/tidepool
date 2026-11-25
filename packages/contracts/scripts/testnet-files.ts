import { randomUUID } from 'node:crypto';
import { readFile, writeFile, rm, rename } from 'node:fs/promises';

const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === 'ENOENT';
export async function readOptional(path: string) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (!missing(error)) throw error;
    return undefined;
  }
}

export async function writeAtomic(path: string, contents: string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
