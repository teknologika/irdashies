import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PitStopRecord } from '@irdashies/types';
import logger from '../logger';
import {
  MAX_PIT_STOP_HISTORY_SESSIONS,
  createPitStopHistoryStore,
} from './pitStopHistory';

let tmpDir: string;
let file: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'irdashies-pit-stops-'));
  file = path.join(tmpDir, 'pit-stop-history.json');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true });
});

const stop = (overrides: Partial<PitStopRecord> = {}): PitStopRecord => ({
  id: 1,
  carIdx: 3,
  kind: 'pit',
  lap: 12,
  entryTime: 1000,
  exitTime: 1060,
  stallTime: 1010,
  stallSeconds: 40,
  stallEnteredAt: null,
  driverIdIn: 101,
  driverNameIn: 'Driver A',
  driverIdOut: 102,
  driverNameOut: 'Driver B',
  classPositionIn: 4,
  classPositionOut: 6,
  compoundIn: 0,
  compoundOut: 0,
  fastRepairs: 0,
  ...overrides,
});

const key = { subSessionId: 5001, sessionNum: 2 };

describe('pit stop history store', () => {
  it('saves finished stops and reads them back after a restart', async () => {
    const store = createPitStopHistoryStore(file);
    await store.load();
    store.save(key, { stops: [stop(), stop({ id: 2, exitTime: null })] });
    await store.flush();

    const reopened = createPitStopHistoryStore(file);
    await reopened.load();
    expect(reopened.get(key)).toEqual({ stops: [stop()] });
    expect(reopened.get({ ...key, sessionNum: 1 })).toBeNull();
  });

  it('retains mixed tyres and interrupted stops across restarts', async () => {
    const store = createPitStopHistoryStore(file);
    await store.load();
    const saved = stop({
      wheelsIn: [1, 1, 0, 0],
      wheelsOut: [0, 0, 1, 1],
      interrupted: true,
      endedWithSession: true,
    });
    store.save(key, { stops: [saved] });
    await store.flush();
    const reopened = createPitStopHistoryStore(file);
    await reopened.load();
    expect(reopened.get(key)).toEqual({ stops: [saved] });
  });

  it('keeps the league class positions recorded with a stop', async () => {
    const store = createPitStopHistoryStore(file);
    await store.load();
    const leagueStop = stop({
      leagueClass: 'cup/pro',
      leagueClassPositionIn: 1,
      leagueClassPositionOut: 2,
    });
    store.save(key, { stops: [leagueStop] });
    await store.flush();

    const reopened = createPitStopHistoryStore(file);
    await reopened.load();
    expect(reopened.get(key)).toEqual({ stops: [leagueStop] });
  });

  it('keeps a stop whose league positions are damaged, without them', async () => {
    const store = createPitStopHistoryStore(file);
    await store.load();
    store.save(key, {
      stops: [
        stop({
          leagueClass: 'cup/pro',
          leagueClassPositionIn: 1,
          leagueClassPositionOut: 2,
        }),
      ],
    });
    await store.flush();
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, 'utf-8')
        .replace(/"leagueClassPositionIn":\s*1/, '"leagueClassPositionIn":"x"')
    );

    const reopened = createPitStopHistoryStore(file);
    await reopened.load();
    expect(reopened.get(key)).toEqual({ stops: [stop()] });
  });

  it('keeps only the most recent sessions', async () => {
    let clock = 0;
    const store = createPitStopHistoryStore(file, () => ++clock);
    await store.load();
    for (let i = 1; i <= MAX_PIT_STOP_HISTORY_SESSIONS + 2; i += 1) {
      store.save({ subSessionId: i, sessionNum: 0 }, { stops: [stop()] });
    }
    await store.flush();

    const reopened = createPitStopHistoryStore(file);
    await reopened.load();
    expect(reopened.get({ subSessionId: 1, sessionNum: 0 })).toBeNull();
    expect(
      reopened.get({
        subSessionId: MAX_PIT_STOP_HISTORY_SESSIONS + 2,
        sessionNum: 0,
      })?.stops
    ).toHaveLength(1);
  });

  it('ignores a damaged file', async () => {
    fs.writeFileSync(file, '{"version":1,"sessions":[{"bad":true}]}');
    const store = createPitStopHistoryStore(file);
    await store.load();
    expect(store.get(key)).toBeNull();
  });

  it('warns and starts empty when the file is not JSON', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    fs.writeFileSync(file, 'not json');
    const store = createPitStopHistoryStore(file);
    await store.load();
    expect(store.get(key)).toBeNull();
    expect(warn).toHaveBeenCalled();
  });

  it('does not replace an unreadable history file when a new stop arrives', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    fs.writeFileSync(file, 'damaged history');
    const store = createPitStopHistoryStore(file);
    expect(await store.load()).toBe(false);
    store.save(key, { stops: [stop()] });
    await store.flush();
    expect(fs.readFileSync(file, 'utf8')).toBe('damaged history');
  });

  it('imports the legacy log conservatively and writes tyre summaries to the new file', async () => {
    const modern = path.join(tmpDir, 'pit-stop-history-v2.json');
    const legacy = JSON.stringify({
      version: 1,
      sessions: [
        {
          ...key,
          savedAt: 1,
          stops: [stop(), stop({ id: 2, classPositionOut: 0 })],
        },
      ],
    });
    fs.writeFileSync(file, legacy);
    const store = createPitStopHistoryStore(modern, Date.now, file);
    expect(await store.load()).toBe(true);
    expect(store.get(key)).toEqual({
      stops: [
        stop(),
        stop({ id: 2, classPositionOut: 0, completionUnknown: true }),
      ],
    });
    const archive = {
      stops: [stop()],
      tyres: {
        3: {
          count: 4002,
          all: [0, [0, 0, 1, 1]],
          changes: [0],
          lastExit: [0, 0, 1, 1],
        },
      },
    };
    store.save(key, archive);
    await store.flush();
    expect(fs.readFileSync(file, 'utf8')).toBe(legacy);
    const reopened = createPitStopHistoryStore(modern, Date.now, file);
    expect(await reopened.load()).toBe(true);
    expect(reopened.get(key)).toEqual(archive);
  });

  it('keeps a failed write pending, so the next flush saves it', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const blocked = path.join(tmpDir, 'blocked');
    fs.writeFileSync(blocked, '');
    const target = path.join(blocked, 'pit-stop-history.json');
    const store = createPitStopHistoryStore(target);
    store.save(key, { stops: [stop()] });
    await store.flush();
    fs.rmSync(blocked);
    await store.flush();

    const reopened = createPitStopHistoryStore(target);
    await reopened.load();
    expect(reopened.get(key)).toEqual({ stops: [stop()] });
  });
});

it('preserves three archived stops after an early finish and only adds missing visits once', async () => {
  const key = { subSessionId: 123, sessionNum: 0 };
  const store = createPitStopHistoryStore(file);
  const original = [
    stop(),
    stop({ id: 2, entryTime: 1300, exitTime: 1350 }),
    stop({ id: 3, entryTime: 1600, exitTime: 1650 }),
  ];
  store.save(key, { stops: original });
  await store.merge(key, [stop({ entryTime: 1000.2, driverNameIn: 'scan' })]);
  const reload = async () => {
    const next = createPitStopHistoryStore(file);
    await next.load();
    return next.get(key)?.stops;
  };
  expect(await reload()).toEqual(original);
  const missing = stop({ entryTime: 1150, exitTime: 1200 });
  await store.merge(key, [missing]);
  await store.merge(key, [missing]);
  expect(await reload()).toEqual([
    original[0],
    { ...missing, id: 4 },
    ...original.slice(1),
  ]);
});

it('refuses to evict another session or sanitize a damaged session away', async () => {
  const store = createPitStopHistoryStore(file);
  for (let i = 0; i < MAX_PIT_STOP_HISTORY_SESSIONS; i++)
    store.save({ subSessionId: 1, sessionNum: i }, { stops: [stop()] });
  await store.flush();
  const before = fs.readFileSync(file, 'utf8');
  await expect(
    store.merge({ subSessionId: 2, sessionNum: 0 }, [stop()])
  ).rejects.toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  const bad = '{"version":1,"sessions":[null]}';
  fs.writeFileSync(file, bad);
  await expect(
    store.merge({ subSessionId: 2, sessionNum: 0 }, [stop()])
  ).rejects.toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe(bad);
});

it('preserves tyre records, sanitizes the memory view and keeps the newest session after a live save', async () => {
  const tyres = { 3: { count: 1, all: [0], changes: [0], lastExit: 0 } };
  const bad = stop({ leagueClass: 'A', leagueClassPositionIn: 1 });
  const sessions = Array.from({ length: 4 }, (_, i) => ({
    ...key,
    sessionNum: i,
    savedAt: i + 1,
    tyres,
    stops: [{ ...bad, leagueClassPositionOut: 'invalid' }],
  }));
  fs.writeFileSync(file, JSON.stringify({ version: 2, sessions }));
  const store = createPitStopHistoryStore(file, () => 20);
  const added = { ...key, sessionNum: 4 };
  await store.merge(added, [stop()]);
  expect(store.get(key)?.stops[0].leagueClassPositionOut).toBeUndefined();
  expect(store.get(key)?.tyres).toEqual(tyres);
  store.save({ ...key, sessionNum: 5 }, { stops: [stop()] });
  await store.flush();
  expect(store.get(added)?.stops).toEqual([stop()]);
  expect(store.get({ ...key, sessionNum: 0 })).toBeNull();
});

it('merges legacy pit sessions into the v2 archive without modifying the original', async () => {
  const old = JSON.stringify({
    version: 1,
    sessions: [{ ...key, savedAt: 1, stops: [stop()] }],
  });
  fs.writeFileSync(file, old);
  const modern = path.join(tmpDir, 'v2.json');
  const store = createPitStopHistoryStore(modern, Date.now, file);
  await store.merge({ ...key, sessionNum: 3 }, [stop()]);
  const reopened = createPitStopHistoryStore(modern);
  await reopened.load();
  expect(reopened.get(key)?.stops).toEqual([stop()]);
  expect(fs.readFileSync(file, 'utf8')).toBe(old);
});

it('retains a rebuilt stop when a live save arrives during the atomic write', async () => {
  const atomic = await import('./atomicFile');
  const write = atomic.writeFileAtomically;
  const store = createPitStopHistoryStore(file);
  const original = stop();
  const added = stop({ entryTime: 1300, exitTime: 1350 });
  store.save(key, { stops: [original] });
  await store.flush();
  vi.spyOn(atomic, 'writeFileAtomically').mockImplementationOnce(
    async (path, payload) => {
      store.save(key, { stops: [{ ...original, driverNameIn: 'live' }] });
      await write(path, payload);
    }
  );
  await store.merge(key, [added]);
  await store.flush();
  const reopened = createPitStopHistoryStore(file);
  await reopened.load();
  expect(reopened.get(key)?.stops).toEqual([
    { ...original, driverNameIn: 'live' },
    { ...added, id: 2 },
  ]);
});

it('retains omitted visits, tyre history and other sessions across a partial live save and rescan', async (): Promise<void> => {
  const atomic = await import('./atomicFile');
  const write = atomic.writeFileAtomically;
  const store = createPitStopHistoryStore(file);
  const other = { ...key, sessionNum: 1 };
  const tyres = { 3: { count: 1, all: [0], changes: [0], lastExit: 0 } };
  const first = stop();
  const omitted = stop({ id: 2, entryTime: 1100, exitTime: 1150 });
  const added = stop({ entryTime: 1300, exitTime: 1350 });
  const updated = { ...first, driverNameIn: 'live' };
  const fresh = stop({ id: 2, entryTime: 1400, exitTime: 1450 });
  store.save(other, { stops: [first] });
  store.save(key, {
    stops: [
      {
        ...first,
        completionUnknown: true,
        interrupted: true,
        endedWithSession: true,
      },
      omitted,
    ],
    tyres,
  });
  await store.flush();
  vi.spyOn(atomic, 'writeFileAtomically').mockImplementationOnce(
    async (path, payload): Promise<void> => {
      store.save(key, { stops: [updated, fresh] });
      await write(path, payload);
    }
  );
  await store.merge(key, [first, added]);
  await store.flush();
  await store.merge(key, [first, added]);
  const reopened = createPitStopHistoryStore(file);
  expect(await reopened.load()).toBe(true);
  expect(reopened.get(other)?.stops).toEqual([first]);
  expect(reopened.get(key)?.stops).toEqual([
    updated,
    omitted,
    { ...added, id: 3 },
    { ...fresh, id: 4 },
  ]);
  expect(reopened.get(key)?.tyres).toEqual(tyres);
});

it('keeps unknown fields on disk and restores stallEnteredAt during a concurrent save', async (): Promise<void> => {
  const atomic = await import('./atomicFile');
  const write = atomic.writeFileAtomically;
  const old = { ...stop(), stallEnteredAt: undefined, extra: 'saved' };
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      sessions: [{ ...key, savedAt: 1, stops: [old] }],
    })
  );
  const store = createPitStopHistoryStore(file);
  vi.spyOn(atomic, 'writeFileAtomically').mockImplementationOnce(
    async (target, payload): Promise<void> => {
      store.save({ ...key, sessionNum: 4 }, { stops: [stop()] });
      await write(target, payload);
    }
  );
  await store.merge(key, [stop({ entryTime: 1200, exitTime: 1290 })]);
  await store.flush();
  expect(store.get(key)?.stops[0].stallEnteredAt).toBeNull();
  expect(fs.readFileSync(file, 'utf8')).toContain('"extra":"saved"');
});

it('allows live retention to advance while a rebuild adds no evictions', async (): Promise<void> => {
  const atomic = await import('./atomicFile');
  const write = atomic.writeFileAtomically;
  let clock = 0;
  const store = createPitStopHistoryStore(file, (): number => ++clock);
  const session = (sessionNum: number): typeof key => ({ ...key, sessionNum });
  const limit = MAX_PIT_STOP_HISTORY_SESSIONS;
  for (let i = 0; i < limit; i++) store.save(session(i), { stops: [stop()] });
  await store.flush();
  vi.spyOn(atomic, 'writeFileAtomically').mockImplementationOnce(
    async (target, payload): Promise<void> => {
      store.save(session(limit), { stops: [stop()] });
      await write(target, payload);
    }
  );
  await store.merge(session(1), [stop({ entryTime: 1200, exitTime: 1260 })]);
  await store.flush();
  const reopened = createPitStopHistoryStore(file);
  await reopened.load();
  expect(reopened.get(session(0))).toBeNull();
  expect(reopened.get(session(1))?.stops).toHaveLength(2);
  for (let i = 2; i <= limit; i++)
    expect(reopened.get(session(i))?.stops).toEqual([stop()]);
});

it('keeps recorded and live visits ahead of a scan at capacity', async (): Promise<void> => {
  const { PIT_STOP_CAPACITY } = await import('@irdashies/types');
  const atomic = await import('./atomicFile');
  const write = atomic.writeFileAtomically;
  const store = createPitStopHistoryStore(file);
  const visits = Array.from(
    { length: PIT_STOP_CAPACITY - 1 },
    (_, index): PitStopRecord =>
      stop({
        id: index + 1,
        entryTime: index * 100,
        exitTime: index * 100 + 60,
      })
  );
  store.save(key, { stops: visits });
  await store.flush();
  vi.spyOn(atomic, 'writeFileAtomically').mockImplementationOnce(
    async (target, payload): Promise<void> => {
      store.save(key, { stops: [stop({ carIdx: 7 })] });
      await write(target, payload);
    }
  );
  const added = stop({ carIdx: 8 });
  await expect(store.merge(key, [added])).rejects.toThrow('Pit history full');
  const other = { ...key, sessionNum: 4 };
  store.save(other, { stops: [stop()] });
  await store.flush();
  const reopened = createPitStopHistoryStore(file);
  await reopened.load();
  expect(reopened.get(other)?.stops).toEqual([stop()]);
  const saved = reopened.get(key)?.stops;
  expect(saved?.filter((visit) => visit.carIdx === 3)).toEqual(visits);
  expect(saved).toContainEqual(stop({ carIdx: 7, id: PIT_STOP_CAPACITY }));
  expect(saved?.some((visit) => visit.carIdx === 8)).toBe(false);
  // A later real stop can advance normal live retention after the rejection.
  const latest = stop({ carIdx: 9, entryTime: 500000, exitTime: 500060 });
  store.save(key, { stops: [latest] });
  await store.flush();
  const final = createPitStopHistoryStore(file);
  await final.load();
  expect(final.get(key)?.stops.at(-1)?.carIdx).toBe(9);
  expect(final.get(key)?.stops).toHaveLength(PIT_STOP_CAPACITY);
});

it('keeps rebuilt stops when a partial recorder saves after a completed scan', async (): Promise<void> => {
  const store = createPitStopHistoryStore(file);
  const first = stop();
  const missing = stop({ entryTime: 1200, exitTime: 1250 });
  store.save(key, { stops: [first] });
  await store.merge(key, [missing]);
  for (const name of ['one', 'two']) {
    const updated = { ...first, driverNameIn: name };
    store.save(key, { stops: [updated] });
    await store.flush();
    const reopened = createPitStopHistoryStore(file);
    await reopened.load();
    expect(reopened.get(key)?.stops).toEqual([updated, { ...missing, id: 2 }]);
  }
});
