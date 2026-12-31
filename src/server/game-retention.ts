import { redis } from '@devvit/web/server';
import { readSetting } from './settings';
import { TILE_VALIDATORS } from './tiles';

const DAY_SECS = 24 * 60 * 60;
export const GAME_TTL_SECS = 8 * DAY_SECS;
export const CARD_TTL_SECS = 14 * DAY_SECS;
const CURRENT_GAME_KEY = 'bot:bingo:current-game';
// Devvit's Redis ExpireRequest encodes seconds as a signed int32.
const MAX_EXPIRY_SECS = 2 ** 31 - 1;

export type CurrentGame = {
  gameId: string;
  startedAt: number;
  retentionUntil?: number;
};

export function isSupportedRoundDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    && Math.ceil((value + 1) * DAY_SECS) <= MAX_EXPIRY_SECS;
}

/** Allow the hourly reset to run after the round deadline, with one day of
 * margin. The existing eight-day minimum also applies to short/manual rounds.
 */
function retentionDeadline(startedAt: number, days: number): number {
  const roundSecs = isSupportedRoundDuration(days)
    ? Math.ceil((days + 1) * DAY_SECS)
    : 0;
  return startedAt + Math.max(GAME_TTL_SECS, roundSecs) * 1000;
}

function recordedDeadline(game: CurrentGame): number {
  return game.retentionUntil ?? game.startedAt + GAME_TTL_SECS * 1000;
}

function secondsUntil(deadline: number): number {
  return Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
}

function expiryDate(deadline: number): Date {
  return new Date(Date.now() + secondsUntil(deadline) * 1000);
}

export async function startCurrentGame(gameId: string, days: number): Promise<void> {
  const startedAt = Date.now();
  const retentionUntil = retentionDeadline(startedAt, days);
  const game: CurrentGame = { gameId, startedAt, retentionUntil };
  await redis.set(CURRENT_GAME_KEY, JSON.stringify(game), { expiration: expiryDate(retentionUntil) });
  await redis.set(`bot:bingo:game:${gameId}:won`, '0', { expiration: expiryDate(retentionUntil) });
}

/** Normal writes retain their original TTL. Only active game keys receive
 * an additional minimum expiry anchored to the configured round's end.
 * Reading an old game must not apply the current round's duration to it.
 */
export async function gameTtl(gameId: string, baseSecs = GAME_TTL_SECS): Promise<number> {
  const raw = await redis.get(CURRENT_GAME_KEY);
  if (!raw) return baseSecs;
  const game = JSON.parse(raw) as CurrentGame;
  if (game.gameId !== gameId) return baseSecs;
  const days = await readSetting('bingoRoundDurationDays', 0);
  const deadline = Math.max(recordedDeadline(game), retentionDeadline(game.startedAt, days));
  return Math.max(baseSecs, secondsUntil(deadline));
}

// WATCH guarantees that another expiration/write cannot be lost between
// reading the current TTL and applying the new one. Retry conflicts, never
// silently fall back to a potentially shorter expiry.
type Transaction = Awaited<ReturnType<typeof redis.watch>>;

async function updateWatched(
  key: string,
  prepare: () => Promise<((txn: Transaction) => Promise<unknown>) | undefined>,
): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const txn = await redis.watch(key);
    let queued = false;
    let completed = false;
    try {
      const update = await prepare();
      if (!update) return;
      await txn.multi();
      queued = true;
      await update(txn);
      const result = await txn.exec();
      completed = true;
      if (result.length) return;
    } finally {
      if (!completed) {
        if (queued) await txn.discard();
        else await txn.unwatch();
      }
    }
  }
  throw new Error(`Concurrent changes prevented retaining ${key}`);
}

async function extendKeyTo(key: string, deadline: number, existingOnly: boolean): Promise<void> {
  await updateWatched(key, async () => {
    const expires = await redis.expireTime(key);
    if ((existingOnly && expires <= 0) || expires * 1000 >= deadline) return;
    return (txn) => txn.expire(key, secondsUntil(deadline));
  });
}

/** Rewriting an existing round key must not shorten an expiry already
 * granted to that key, even if the round was replaced in the meantime.
 */
export async function expireRetainedKey(key: string, ttlSecs: number): Promise<void> {
  await extendKeyTo(key, Date.now() + ttlSecs * 1000, false);
}

export async function setRetainedValue(key: string, value: string, ttlSecs: number): Promise<void> {
  const requested = Date.now() + ttlSecs * 1000;
  await updateWatched(key, async () => {
    const expires = await redis.expireTime(key);
    const deadline = Math.max(requested, expires * 1000);
    return (txn) => txn.set(key, value, { expiration: expiryDate(deadline) });
  });
}

/** Extend existing keys only when a running round's duration increases.
 * Keys from the normal expiry policy, and already longer-lived keys, are
 * never shortened. An expired game cannot be recovered.
 */
export async function extendActiveGameRetention(game: CurrentGame, days: number): Promise<void> {
  const deadline = retentionDeadline(game.startedAt, days);
  if (deadline <= recordedDeadline(game) || deadline <= Date.now()) return;

  // A captured game can be stale by the time the settings handler runs.
  const rawBefore = await redis.get(CURRENT_GAME_KEY);
  if (!rawBefore) return;
  const before = JSON.parse(rawBefore) as CurrentGame;
  if (before.gameId !== game.gameId || before.startedAt !== game.startedAt
      || deadline <= recordedDeadline(before)) return;

  const prefix = `bot:bingo:game:${game.gameId}`;
  const users = await redis.hKeys(`${prefix}:users`);
  const keys = [
    `${prefix}:won`, `${prefix}:posts`, `${prefix}:events`, `${prefix}:users`,
    `${prefix}:announced-goals:bingo`, `${prefix}:announced-goals:full_card`,
    ...TILE_VALIDATORS.flatMap(({ valueKey }) => [
      `${prefix}:value:${valueKey}`,
      `${prefix}:triggered-at:${valueKey}`,
      `${prefix}:triggered-by:${valueKey}`,
    ]),
    ...users.map((userId) => `bot:bingo:card:${game.gameId}:${userId}`),
  ];
  // Bounded parallelism for the rare extension/migration operation.
  for (let i = 0; i < keys.length; i += 20) {
    await Promise.all(keys.slice(i, i + 20).map((key) => extendKeyTo(key, deadline, true)));
  }
  // A concurrent manual/scheduled reset must not restore the previous game.
  await updateWatched(CURRENT_GAME_KEY, async () => {
    const raw = await redis.get(CURRENT_GAME_KEY);
    if (!raw) return;
    const current = JSON.parse(raw) as CurrentGame;
    if (current.gameId !== game.gameId || current.startedAt !== game.startedAt
        || deadline <= recordedDeadline(current)) return;
    return (txn) => txn.set(CURRENT_GAME_KEY, JSON.stringify({ ...current, retentionUntil: deadline }), {
      expiration: expiryDate(deadline),
    });
  });
}
