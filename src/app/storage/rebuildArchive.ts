import * as fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomically } from './atomicFile';

const pending = new Map<string, Promise<void>>();
export async function serializeRebuild(
  file: string,
  update: () => Promise<void>
) {
  const previous = pending.get(file) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(update);
  pending.set(file, operation);
  try {
    await operation;
  } finally {
    if (pending.get(file) === operation) pending.delete(file);
  }
}

export async function writeRebuild(file: string, data: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomically(file, JSON.stringify(data));
}
