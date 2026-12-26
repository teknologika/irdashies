import { readForRebuild, serializeRebuild } from './rebuildArchive';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import logger from '../logger';
import { writeFileAtomically } from './atomicFile';
import { createDebouncedWrite } from './debouncedAtomicWriter';

interface SessionHistoryOptions<T> {
  filePath: string;
  fallbackFilePath?: string;
  version: number;
  maxBytes: number;
  maxSessions: number;
  debounceMs: number;
  sanitize(value: unknown): T[] | null;
  sameSession(a: T, b: T): boolean;
  reconcileLive?(archive: T, live: T, mode: 'rebuild' | 'live'): T;
}

export function createSessionHistoryStore<T>({
  filePath,
  fallbackFilePath,
  version,
  maxBytes,
  maxSessions,
  debounceMs,
  sanitize,
  sameSession,
  reconcileLive,
}: SessionHistoryOptions<T>) {
  function serializeRebuildHistory(sessions: T[]): string {
    const payload = JSON.stringify({ version, sessions });
    if (sessions.length > maxSessions || Buffer.byteLength(payload) > maxBytes)
      throw new Error('Session history full');
    return payload;
  }

  function validateRebuild(sessions: T[]): T[] {
    const checked = sanitize({ version, sessions });
    if (checked === null || checked.length !== sessions.length)
      throw new Error('Invalid merged history');
    // Normalization can restore omitted fields such as stallEnteredAt.
    serializeRebuildHistory(checked);
    return checked;
  }

  const fileName = path.basename(filePath);
  let records: T[] = [];
  let loaded: Promise<boolean> | undefined;
  const describeError = (error: unknown) =>
    error instanceof Error
      ? error.message.replaceAll(filePath, fileName)
      : String(error);

  async function readFile(source: string): Promise<T[] | null> {
    try {
      if ((await fsp.stat(source)).size > maxBytes)
        throw new Error('File too large');
      const stored = sanitize(JSON.parse(await fsp.readFile(source, 'utf8')));
      if (!stored) throw new Error('Invalid session history');
      return stored;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async function read(): Promise<boolean> {
    try {
      const stored =
        (await readFile(filePath)) ??
        (fallbackFilePath ? await readFile(fallbackFilePath) : null) ??
        [];
      records = [
        ...records,
        ...stored.filter(
          (record) => !records.some((saved) => sameSession(saved, record))
        ),
      ].slice(0, maxSessions);
      return true;
    } catch (error) {
      logger.warn(
        'Failed to read session history',
        fileName,
        describeError(error)
      );
      return false;
    }
  }

  const load = () =>
    (loaded ??= read().then((readable) => {
      if (!readable) loaded = undefined;
      return readable;
    }));
  function combineLive(
    archive: T[],
    before: T[],
    combine: (saved: T, live: T) => T
  ): T[] {
    const newer = records.filter((item) => !before.includes(item));
    const rows = newer.map((live) => {
      const saved = archive.find((row) => sameSession(row, live));
      return saved === undefined ? live : combine(saved, live);
    });
    for (const row of archive) {
      if (newer.some((live) => sameSession(row, live))) continue;
      // Only save() can age out an existing session. A newly scanned row
      // must fit without displacing any session retained by live recording.
      const existed = before.some((old) => sameSession(row, old));
      if (!existed || records.some((live) => sameSession(row, live)))
        rows.push(row);
    }
    serializeRebuildHistory(rows);
    return rows;
  }

  // A recorder can have loaded before the scan. Keep one bounded baseline
  // for subsequent partial saves, joining only at the debounced write.
  let reconcilePending: (() => T[]) | undefined;
  function trackRebuild(
    archive: T[],
    before: T[],
    combine: NonNullable<SessionHistoryOptions<T>['reconcileLive']>
  ): void {
    let baseline = archive;
    let seen = before;
    reconcilePending = (): T[] => {
      if (records !== seen) {
        const combined = combineLive(baseline, seen, (saved, live): T =>
          combine(saved, live, 'live')
        );
        records = validateRebuild(combined);
        baseline = combined;
        seen = records;
      }
      return baseline;
    };
  }

  const writer = createDebouncedWrite(
    debounceMs,
    async () => {
      if (!(await load()))
        throw new Error('Existing session history could not be read');
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
      const disk = reconcilePending?.() ?? records;
      await writeFileAtomically(
        filePath,
        JSON.stringify({ version, sessions: disk })
      );
    },
    (error) =>
      logger.warn(
        'Failed to save session history',
        fileName,
        describeError(error)
      )
  );

  return {
    load,
    flush: writer.flush,
    mergeForRebuild(merge: (raw: unknown) => T[] | null) {
      return serializeRebuild(filePath, async () => {
        if (!(await load())) throw new Error('Unreadable history');
        // A prior merge may have rejected after the atomic rename. Flush its
        // queued live save before reading the archive for a retry.
        await writer.flush();
        await writer.pause();
        try {
          if (writer.isDirty())
            throw new Error('Pending session history write');
          const raw = await readForRebuild(filePath);
          const next = merge(
            raw === undefined && fallbackFilePath
              ? await readForRebuild(fallbackFilePath)
              : raw
          );
          if (!next) return;
          const payload = serializeRebuildHistory(next);
          if (writer.isDirty())
            throw new Error('Session history changed during rebuild');
          const validated = validateRebuild(next);
          const before = records;
          await fsp.mkdir(path.dirname(filePath), { recursive: true });
          await writeFileAtomically(filePath, payload);
          if (!writer.isDirty()) {
            records = validated;
            if (reconcileLive !== undefined)
              trackRebuild(next, records, reconcileLive);
            return;
          }
          // A partial live session needs the whole committed row, including
          // visits the scan never saw. Never trim another session to fit.
          if (reconcileLive !== undefined) {
            try {
              const combined = combineLive(next, before, (saved, live): T =>
                reconcileLive(saved, live, 'rebuild')
              );
              records = validateRebuild(combined);
              trackRebuild(combined, records, reconcileLive);
            } catch (error) {
              // Only the scan is expendable. Restore omitted original visits
              // alongside the queued live corrections before resuming writes.
              trackRebuild(before, before, reconcileLive);
              reconcilePending?.();
              throw error;
            }
            return;
          }
          const combined = combineLive(
            validated,
            before,
            (_saved, live) => live
          );
          // The callback may mutate its input, so detach the memory view.
          const updated =
            merge({ version, sessions: structuredClone(combined) }) ?? combined;
          serializeRebuildHistory(updated);
          records = updated;
        } finally {
          writer.resume();
        }
      });
    },
    find: (predicate: (record: T) => boolean) => records.find(predicate),
    save(record: T) {
      records = [
        record,
        ...records.filter((saved) => !sameSession(saved, record)),
      ].slice(0, maxSessions);
      writer.schedule();
    },
  };
}
