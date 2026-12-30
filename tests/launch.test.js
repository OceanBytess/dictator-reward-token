'use strict';
const { beginCell, Address } = require('@ton/core');
const { setup, received, exitOf, toNano, T, D } = require('./helpers');

const near = (a, b, tol) => expect(a > b ? a - b : b - a).toBeLessThanOrEqual(tol);
const fee = toNano('0.05');

describe('launch', () => {
  let f;
  beforeAll(async () => { f = await setup({ liquidity: 0n }); });

  test('100M once: 50M in the locker, 50M to the team; no admin, not mintable', async () => {
    expect(await f.supply()).toBe(T.TOTAL_SUPPLY);
    expect(await f.tokens(f.info.locker)).toBe(T.HALF);
    expect(await f.tokens(f.team.address)).toBe(T.HALF);
    const j = await T.jettonData(f.prov(f.master));
    expect(j.admin).toBeNull();
    expect(j.mintable).toBe(false);
    expect(j.walletCode.equals(f.codes.wallet)).toBe(true);
    expect(f.info.pool.equals(f.pool)).toBe(true);
    expect([f.info.buyTaxBps, f.info.sellTaxBps, f.info.holderShareBps, f.info.burnShareBps]).toEqual([1200, 1800, 9000, 1000]);
  });
  test('a second launch is refused', async () => {
    expect(exitOf((await f.launch()).transactions, f.master)).toBe(T.ERR.state);
    expect(await f.supply()).toBe(T.TOTAL_SUPPLY);
  });
  test('rewards contract linked to the pool and to its DTR wallet, only by the master', async () => {
    const r = await f.rewards();
    expect(r.pool.equals(f.pool)).toBe(true);
    expect(r.jettonWallet.equals(await f.walletOf(f.info.rewards))).toBe(true);
    expect(r.keeper.equals(f.keeper.address)).toBe(true);
    const x = f.users[0];
    const body = beginCell().storeUint(T.OP.rewardsInit, 32).storeAddress(x.address).storeAddress(x.address).endCell();
    expect(exitOf((await x.send({ to: f.info.rewards, value: toNano('0.1'), body })).transactions, f.info.rewards)).toBe(T.ERR.unauthorized);
  });
  test('nobody but the team can make the first deposit', async () => {
    const x = f.users[0];
    await x.send({ to: f.pool, value: toNano('10.35'), body: D.nativeDepositBody({ gram: toNano('10'), tokens: 1000n, to: x.address }) });
    const p = await D.poolData(f.prov(f.pool));
    expect([p.reserveX, p.reserveY, p.liquidity]).toEqual([0n, 0n, 0n]);
  });
  test('a deposit without 100 % lock, or without enough gas to come back, is refused: nothing lost', async () => {
    const g = await setup({ liquidity: 0n });
    const w = await g.walletOf(g.team.address);
    for (const [lock, forwardTon] of [[9999, '0.35'], [0, '0.35'], [10000, '0.005'], [10000, '0.09']]) {
      const b = await g.balance(g.team.address);
      await g.team.send({ to: w, value: toNano('0.7'), body: T.transferBody({ amount: T.HALF, to: g.pool, responseTo: g.team.address, forwardTon: toNano(forwardTon), forwardPayload: D.jettonDepositPayload({ gram: toNano('100'), tokens: T.HALF, to: g.team.address, lock }) }) });
      expect(await g.tokens(g.team.address)).toBe(T.HALF);
      near(await g.balance(g.team.address), b, toNano('0.02'));
      expect((await g.tax()).taxBalance).toBe(0n);
    }
  });
  test('deposit legs in the other order, and a refused DTR leg, come out right', async () => {
    const g = await setup({ liquidity: 0n });
    const w = await g.walletOf(g.team.address), gram = toNano('500');
    await g.team.send({ to: w, value: toNano('0.7'), body: T.transferBody({ amount: T.HALF, to: g.pool, responseTo: g.team.address, forwardTon: toNano('0.35'), forwardPayload: D.jettonDepositPayload({ gram, tokens: T.HALF, to: g.team.address }) }) });
    await g.team.send({ to: g.pool, value: gram + toNano('0.35'), body: D.nativeDepositBody({ gram, tokens: T.HALF, to: g.team.address }) });
    const p = await D.poolData(g.prov(g.pool));
    expect([p.reserveX, p.reserveY]).toEqual([gram, T.HALF]);
  });
  test('liquidity: all 50M enter the pool, no tax', async () => {
    await f.addLiquidity({ gram: toNano('1000') });
    const p = await D.poolData(f.prov(f.pool));
    expect(p.reserveX).toBe(toNano('1000'));
    expect(p.reserveY).toBe(T.HALF);
    expect((await f.tax()).taxBalance).toBe(0n);
    expect(await f.tokens(f.team.address)).toBe(0n);
    await f.checkSupply();
  });
});

test('pool opened by a stranger before the launch: everything still works', async () => {
  const f = await setup({ poolFirst: true });
  const p = await D.poolData(f.prov(f.pool));
  expect(p.reserveY).toBe(T.HALF);
  await f.buy(f.users[1], toNano('5'));
  expect(await f.tokens(f.users[1].address)).toBeGreaterThan(0n);
});

test('locker: DTR cannot move, any GRAM goes to the team wallet', async () => {
  const f = await setup({ liquidity: 0n });
  const x = f.users[0];
  const w = await f.walletOf(f.info.locker);
  const transfer = T.transferBody({ amount: 1n, to: x.address });
  for (const who of [x, f.team, f.keeper, f.deployer]) {
    await who.send({ to: f.info.locker, value: toNano('0.2'), body: transfer });
    expect(exitOf((await who.send({ to: w, value: toNano('0.2'), body: transfer })).transactions, w)).toBe(401);
    await who.send({ to: f.info.locker, value: toNano('0.2'), body: T.burnBody({ amount: 1n }) });
  }
  expect(await f.tokens(f.info.locker)).toBe(T.HALF);
  const r = await x.send({ to: f.info.locker, value: toNano('3') });
  near(received(r.transactions, f.team.address), toNano('3'), toNano('0.01'));
});

test('get_jetton_data has the stack types of TEP-74 (what the indexers check)', async () => {
  const g = await setup({ liquidity: 0n });
  const { stack } = await g.prov(g.master).get('get_jetton_data', []);
  const items = Array.from({ length: 5 }, () => stack.pop());
  expect(items.map((x) => x.type)).toEqual(['int', 'int', 'slice', 'cell', 'cell']);
  const admin = items[2].cell.beginParse();
  expect([admin.remainingBits, admin.loadUint(2)]).toEqual([2, 0]);
});
