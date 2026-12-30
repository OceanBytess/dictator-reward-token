'use strict';
/* Sandbox: DTR on the real DeDust CPMM v2 mainnet code. */
const { Blockchain } = require('@ton/sandbox');
const { toNano } = require('@ton/core');
const { compile } = require('../scripts/build');
const T = require('../wrappers/dtr');
const D = require('../wrappers/dedust');

const NET = T.PQ.NETWORK.mainnet;                       /* the sandbox runs the mainnet config */
const CONTENT = T.offchainContent('https://example.org/dtr.json');

async function setup({ users = 4, launch = true, liquidity = toNano('1000'), poolFirst = false } = {}) {
  const bc = await Blockchain.create();
  bc.libs = D.libsCell();
  bc.now = 1800000000;
  const team = await bc.treasury('team');
  const keeper = await bc.treasury('keeper');
  const deployer = await bc.treasury('deployer');
  const us = [];
  for (let i = 0; i < users; i++) us.push(await bc.treasury('user' + i));
  const codes = { master: await compile('Master'), wallet: await compile('Wallet'), poolWallet: await compile('PoolWallet'), rewards: await compile('Rewards'), locker: await compile('Locker'), pool: D.poolCode() };
  const params = { team: team.address, keeper: keeper.address, content: CONTENT, codes, keeperPq: T.PQ.newChain(), teamPq: T.PQ.newChain() };
  const master = T.masterAddress(params);
  const prov = (a) => bc.provider(a);
  const f = {
    bc, team, keeper, deployer, users: us, codes, params, master, prov,
    pool: D.dtrPoolAddress(master, team.address),
    balance: async (a) => (await bc.getContract(a)).balance,
    launch: (value = toNano('1.5')) => deployer.send({ to: master, value, init: T.masterInit(params), body: T.simpleBody(T.OP.launch) }),
    walletOf: (owner) => T.walletAddress(prov(master), owner),
    async tokens(owner) {
      const w = await f.walletOf(owner);
      if ((await bc.getContract(w)).accountState?.type !== 'active') return 0n;
      return (await T.walletData(prov(w))).balance;
    },
    async addLiquidity({ gram = liquidity, tokens = T.HALF, lock = 10000, from = team } = {}) {
      const w = await f.walletOf(from.address);
      const a = await from.send({ to: f.pool, value: gram + toNano('0.35'), body: D.nativeDepositBody({ gram, tokens, to: from.address, lock }) });
      const b = await from.send({ to: w, value: toNano('0.7'), body: T.transferBody({ amount: tokens, to: f.pool, responseTo: from.address, forwardTon: toNano('0.35'), forwardPayload: D.jettonDepositPayload({ gram, tokens, to: from.address, lock }) }) });
      return [a, b];
    },
    buy: (u, gram, { minOut = 0n, to = u.address, queryId = 0n } = {}) => u.send({ to: f.pool, value: gram + toNano('0.35'), body: D.nativeSwapBody({ amount: gram, minOut, to, queryId }) }),
    async sell(u, amount, { minOut = 0n, value = toNano('0.6'), forwardTon = toNano('0.35'), queryId = 0n, payload } = {}) {
      const w = await f.walletOf(u.address);
      return u.send({ to: w, value, body: T.transferBody({ queryId, amount, to: f.pool, responseTo: u.address, forwardTon, forwardPayload: payload || D.jettonSwapPayload({ to: u.address, minOut }) }) });
    },
    poolWallet: () => f.walletOf(f.pool),
    tax: async () => T.taxData(prov(await f.poolWallet())),
    flush: async (u = us[0]) => u.send({ to: await f.poolWallet(), value: toNano('0.2'), body: T.simpleBody(T.OP.flushTax) }),
    convert: async (amount, minGramOut = 0n, u = keeper) => u.send({ to: f.info.rewards, value: toNano('0.6'), body: T.convertBody({ amount, minGramOut }) }),
    /* a PayHolders message, signed with the keeper's current one-time key unless told otherwise */
    async payBody(o) {
      const [d, k] = [await f.rewards(), await T.pqKeys(prov(f.info.rewards))];
      return T.payHoldersBody({ network: NET, rewards: f.info.rewards, batch: d.nextBatch, chain: params.keeperPq, seq: k.keeperSeq, ...o });
    },
    async keeperBody(o) {
      return T.setKeeperBody({ network: NET, rewards: f.info.rewards, chain: params.teamPq, seq: (await T.pqKeys(prov(f.info.rewards))).teamSeq, ...o });
    },
    rewards: () => T.rewardsData(prov(f.info.rewards)),
    supply: async () => (await T.jettonData(prov(master))).totalSupply,
    /* every DTR is in a known wallet: balances + unflushed tax = supply */
    async checkSupply(owners) {
      let sum = (await f.tax()).taxBalance;
      const seen = new Set();
      for (const o of [f.team.address, f.pool, f.info.rewards, f.info.locker, ...us.map((u) => u.address), ...(owners || [])]) {
        if (seen.has(o.toString())) continue;
        seen.add(o.toString());
        sum += await f.tokens(o);
      }
      expect(sum).toBe(await f.supply());
      expect((await T.walletData(prov(await f.poolWallet()))).balance).toBe((await D.poolData(prov(f.pool))).reserveY);
    }
  };
  if (poolFirst) await us[0].send({ to: f.pool, value: toNano('0.5'), init: { code: codes.pool, data: D.dtrPoolStorage(master, team.address) }, body: D.initBody() });
  if (launch) {
    f.launchResult = await f.launch();
    f.info = await T.tokenData(prov(master));
    if (liquidity) f.liquidityResult = await f.addLiquidity();
  }
  return f;
}

function received(txs, to) {
  let s = 0n;
  for (const t of txs) for (const m of t.outMessages.values()) if (m.info.type === 'internal' && m.info.dest.equals(to)) s += m.info.value.coins;
  return s;
}
function exitOf(txs, addr) {
  for (const t of txs) {
    const a = t.inMessage && t.inMessage.info.dest;
    if (a && a.equals && a.equals(addr) && t.description.type === 'generic' && t.description.computePhase.type === 'vm') return t.description.computePhase.exitCode;
  }
  return null;
}
module.exports = { setup, received, exitOf, toNano, T, D, CONTENT };
