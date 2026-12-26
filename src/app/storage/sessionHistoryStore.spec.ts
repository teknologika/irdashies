import { expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as atomic from './atomicFile';
import { createSessionHistoryStore } from './sessionHistoryStore';

it('keeps the queued live save when only the combined history exceeds the byte limit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-history-'));
  const filePath = join(dir, 'history.json');
  const encode = (value: string) =>
    JSON.stringify({ version: 1, sessions: [value] });
  const live = 'originalé';
  const maxBytes = Buffer.byteLength(encode(live));
  const store = createSessionHistoryStore<string>({
    filePath,
    version: 1,
    maxBytes,
    maxSessions: 1,
    debounceMs: 1000,
    sanitize: (raw) => (raw as { sessions: string[] }).sessions,
    sameSession: () => true,
  });
  const write = atomic.writeFileAtomically;
  const spy = vi.spyOn(atomic, 'writeFileAtomically');
  try {
    store.save('original');
    await store.flush();
    spy.mockImplementationOnce(async (file, payload) => {
      store.save(live);
      await write(file, payload);
    });
    // Each version fits alone. Combining them fits in characters but not UTF-8 bytes.
    await expect(
      store.mergeForRebuild((raw) => [
        (raw as { sessions: string[] }).sessions[0] + '!',
      ])
    ).rejects.toThrow('Session history full');
    expect(store.find(() => true)).toBe(live);
    // Retry immediately, before the debounce timer can persist the live save.
    const retry = vi.fn(() => null);
    await store.mergeForRebuild(retry);
    expect(retry).toHaveBeenCalledWith({ version: 1, sessions: [live] });
    expect(await readFile(filePath, 'utf8')).toBe(encode(live));
  } finally {
    spy.mockRestore();
    await store.flush();
    await rm(dir, { recursive: true, force: true });
  }
});

it('rejects a snapshot that exceeds the limit only after sanitisation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-normalise-'));
  const filePath = join(dir, 'history.json');
  const store = createSessionHistoryStore<string>({
    filePath,
    version: 1,
    maxBytes: Buffer.byteLength(
      JSON.stringify({ version: 1, sessions: ['abc'] })
    ),
    maxSessions: 1,
    debounceMs: 1000,
    sanitize: () => ['abcd'],
    sameSession: () => true,
  });
  try {
    await expect(store.mergeForRebuild(() => ['abc'])).rejects.toThrow(
      'Session history full'
    );
    expect(store.find(() => true)).toBeUndefined();
    await expect(readFile(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps recorded and later live data when only the scan makes the file too large', async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), 'history-late-'));
  const filePath = join(dir, 'history.json');
  const encode = (value: string): string =>
    JSON.stringify({ version: 1, sessions: [value] });
  const store = createSessionHistoryStore<string>({
    filePath,
    version: 1,
    maxBytes: Buffer.byteLength(encode('ABC')),
    maxSessions: 1,
    debounceMs: 1000,
    sanitize: (raw): string[] => (raw as { sessions: string[] }).sessions,
    sameSession: (): boolean => true,
    reconcileLive: (saved, live): string => [...new Set(saved + live)].join(''),
  });
  try {
    store.save('A');
    await store.flush();
    await store.mergeForRebuild((): string[] => ['AX']);
    store.save('B');
    await store.flush();
    expect(await readFile(filePath, 'utf8')).toBe(encode('AXB'));
    store.save('C');
    await store.flush();
    expect(await readFile(filePath, 'utf8')).toBe(encode('ABC'));
    store.save('AB');
    await store.flush();
    expect(await readFile(filePath, 'utf8')).toBe(encode('ABC'));
  } finally {
    await store.flush();
    await rm(dir, { recursive: true, force: true });
  }
});
