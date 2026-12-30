'use strict';
const { beginCell, Address } = require('@ton/core');
const { setup, received, exitOf, toNano, T, D } = require('./helpers');

const near = (a, b, tol) => expect(a > b ? a - b : b - a).toBeLessThanOrEqual(tol);
const fee = toNano('0.05');

test('random trading: supply, reserves and pot always add up', async () => {
  const f = await setup({ users: 5 });
  let seed = 12345;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let i = 0; i < 40; i++) {
    const u = f.users[rnd(5)];
    const bal = await f.tokens(u.address);
    const k = rnd(10);
    if (k < 4 || bal === 0n) await f.buy(u, toNano(String(1 + rnd(40))), { minOut: rnd(5) === 0 ? 10n ** 17n : 0n });
    else if (k < 8) await f.sell(u, (bal * BigInt(1 + rnd(100))) / 100n || 1n, { minOut: rnd(3) === 0 ? toNano('100000') : 0n });
    else if (k === 8 && (await f.tax()).taxBalance > 0n) await f.flush(u);
    else if ((await f.tokens(f.info.rewards)) > 10n) await f.convert((await f.tokens(f.info.rewards)) / 2n);
    await f.checkSupply();
    const d = await f.rewards();
    expect(await f.balance(f.info.rewards)).toBeGreaterThan(d.pot + toNano('0.1'));
    expect((await f.tax()).pendingSells).toBe(false);
  }
});
