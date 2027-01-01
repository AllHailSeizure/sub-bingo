import { redis } from '@devvit/web/server';
import { createDevvitTest } from '@devvit/test/server/vitest';
import { expect, vi } from 'vitest';
import { expireRetainedKey, setRetainedValue } from './game-retention';

const test = createDevvitTest({});

for (const mode of ['set', 'expire'] as const) {
  test(`concurrent expiry extension survives ${mode} of existing state`, async () => {
    const key = 'bot:bingo:game:race:value:coherence-drop';
    await redis.set(key, '1');
    await redis.expire(key, 60);
    const original = redis.expireTime.bind(redis);
    const spy = vi.spyOn(redis, 'expireTime');
    // The SDK's offline RedisMock records watched keys but does not implement
    // conflict abort in Exec. Emulate that actual Redis WATCH/EXEC result
    // at this boundary, while retaining real mock Redis data and expiry calls.
    const originalWatch = redis.watch.bind(redis);
    const watchSpy = vi.spyOn(redis, 'watch');
    watchSpy.mockImplementationOnce(async (...keys) => {
      const txn = await originalWatch(...keys);
      vi.spyOn(txn, 'exec').mockImplementationOnce(async () => {
        expect(interleaved).toBe(true);
        await txn.discard();
        return [];
      });
      return txn;
    });
    let interleaved = false;
    spy.mockImplementationOnce(async (actualKey) => {
      const oldExpiry = await original(actualKey);
      await redis.expire(actualKey, 3600);
      interleaved = true;
      return oldExpiry;
    });
    try {
      if (mode === 'set') await setRetainedValue(key, '2', 120);
      else await expireRetainedKey(key, 120);
      expect(interleaved).toBe(true);
      expect(watchSpy).toHaveBeenCalledTimes(2);
      expect(await original(key)).toBeGreaterThan(Date.now() / 1000 + 3500);
      expect(await redis.get(key)).toBe(mode === 'set' ? '2' : '1');
    } finally {
      spy.mockRestore();
      watchSpy.mockRestore();
    }
  });
}
