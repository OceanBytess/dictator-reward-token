'use strict';
/* Dictator Reward (DTR): storage and message builders, getter parsers. Layouts mirror contracts/common.tolk. */
const { beginCell, contractAddress, Dictionary } = require('@ton/core');

const PQ = require('./pq');

const TOTAL_SUPPLY = 100000000n * 10n ** 9n;
const HALF = TOTAL_SUPPLY / 2n;
const TAX = { buy: 1200n, sell: 1800n, burn: 1000n, holders: 9000n };
const OP = {
  launch: 0xd7a0c001, retryPoolInit: 0xd7a0c002, poolWalletInit: 0xd7a0a001, flushTax: 0xd7a0a002,
  rewardsInit: 0xd7a0b001, convert: 0xd7a0b002, payHolders: 0xd7a0b003, setKeeper: 0xd7a0b004,
  transfer: 0x0f8a7ea5, internalTransfer: 0x178d4519, burn: 0x595f07bc, burnNotification: 0x7bdd97de, excesses: 0xd53276db, provideWallet: 0x2c76b973
};
const ERR = { unauthorized: 401, value: 408, state: 410, zero: 412, balance: 413, altDex: 414, params: 415, notASwap: 417, pot: 418, batch: 419, pqSignature: 420 };
const ceilBps = (a, bps) => (a * BigInt(bps) + 9999n) / 10000n;

/* TEP-64 off-chain content: 0x01 + URL */
const offchainContent = (url) => beginCell().storeUint(1, 8).storeStringTail(url).endCell();

/* keeperPq / teamPq: post-quantum key chains ({seed, id}, or {id, first}: only the first public key, when the secret is
   elsewhere); only ids and public keys enter the contract */
const firstKey = (chain) => chain.first ?? PQ.publicKey(chain, 0);
function masterData({ team, keeper, keeperPq, teamPq, content, codes }) {
  if (keeperPq.id.equals(teamPq.id) || firstKey(keeperPq) === firstKey(teamPq) || (keeperPq.seed && teamPq.seed && keeperPq.seed.equals(teamPq.seed))) throw new Error('keeper and team need two different key chains');
  const keys = beginCell().storeBuffer(keeperPq.id).storeUint(firstKey(keeperPq), 256).storeUint(0, 32)
    .storeBuffer(teamPq.id).storeUint(firstKey(teamPq), 256).storeUint(0, 32).endCell();
  const c = beginCell().storeRef(codes.wallet).storeRef(codes.poolWallet).storeRef(codes.rewards)
    .storeRef(beginCell().storeRef(codes.pool).storeRef(codes.locker).endCell()).endCell();
  const setup = beginCell().storeAddress(team).storeAddress(keeper).storeRef(keys).storeRef(content).storeRef(c).endCell();
  return beginCell().storeBit(0).storeCoins(0).storeRef(setup).storeBit(0).endCell();
}
const masterInit = (p) => ({ code: p.codes.master, data: masterData(p) });
const masterAddress = (p) => contractAddress(0, masterInit(p));

const simpleBody = (op, queryId = 0n) => beginCell().storeUint(op, 32).storeUint(queryId, 64).endCell();

function transferBody({ queryId = 0n, amount, to, responseTo = null, forwardTon = 0n, forwardPayload = null, inlinePayload = null }) {
  const b = beginCell().storeUint(OP.transfer, 32).storeUint(queryId, 64).storeCoins(amount).storeAddress(to)
    .storeAddress(responseTo).storeBit(0).storeCoins(forwardTon);
  if (forwardPayload) b.storeBit(1).storeRef(forwardPayload);
  else if (inlinePayload) b.storeBit(0).storeSlice(inlinePayload.beginParse());
  else b.storeBit(0);
  return b.endCell();
}
const burnBody = ({ queryId = 0n, amount, responseTo = null }) =>
  beginCell().storeUint(OP.burn, 32).storeUint(queryId, 64).storeCoins(amount).storeAddress(responseTo).storeBit(0).endCell();
const convertBody = ({ queryId = 0n, amount, minGramOut }) =>
  beginCell().storeUint(OP.convert, 32).storeUint(queryId, 64).storeCoins(amount).storeCoins(minGramOut).endCell();

function signedBody(op, queryId, network, rewards, order, chain, seq) {
  return beginCell().storeUint(op, 32).storeUint(queryId, 64).storeRef(order).storeRef(PQ.sign(chain, seq, PQ.messageOf(network, rewards, op, order))).endCell();
}

/* keeper = null renounces forever. chain/seq: the team's key chain and its current number (get_pq_keys) */
function setKeeperBody({ queryId = 0n, network, rewards, keeper, keeperPq, chain, seq }) {
  const order = beginCell().storeAddress(keeper || null).storeBuffer(keeperPq ? keeperPq.id : Buffer.alloc(16))
    .storeUint(keeperPq ? firstKey(keeperPq) : 0n, 256).storeUint(PQ.publicKey(chain, seq + 1), 256).endCell();
  return signedBody(OP.setKeeper, queryId, network, rewards, order, chain, seq);
}

/* payouts: [{ to: Address, amount: bigint }] with no duplicate address. chain/seq: the keeper's key chain and current number */
function payHoldersBody({ queryId = 0n, network, rewards, batch, payouts, total, chain, seq }) {
  const d = Dictionary.empty(Dictionary.Keys.Address(), Dictionary.Values.BigVarUint(4));
  let sum = 0n;
  for (const p of payouts) {
    if (d.has(p.to)) throw new Error('duplicate holder in a batch');
    d.set(p.to, p.amount);
    sum += p.amount;
  }
  const order = beginCell().storeUint(batch, 32).storeCoins(total ?? sum).storeUint(PQ.publicKey(chain, seq + 1), 256).storeDict(d).endCell();
  return signedBody(OP.payHolders, queryId, network, rewards, order, chain, seq);
}

async function get(provider, name, args = []) { return (await provider.get(name, args)).stack; }

async function tokenData(p) {
  const s = await get(p, 'get_reward_token_data');
  return {
    launched: s.readBoolean(), pool: s.readAddress(), rewards: s.readAddress(), locker: s.readAddress(), team: s.readAddress(),
    buyTaxBps: s.readNumber(), sellTaxBps: s.readNumber(), holderShareBps: s.readNumber(), burnShareBps: s.readNumber()
  };
}
async function jettonData(p) {
  const s = await get(p, 'get_jetton_data');
  return { totalSupply: s.readBigNumber(), mintable: s.readBoolean(), admin: s.readAddressOpt(), content: s.readCell(), walletCode: s.readCell() };
}
async function walletAddress(p, owner) {
  return (await get(p, 'get_wallet_address', [{ type: 'slice', cell: beginCell().storeAddress(owner).endCell() }])).readAddress();
}
/* a holder's wallet address without the network (same StateInit as walletDeploy in contracts/common.tolk) */
function holderWalletAddress({ master, pool, poolWallet, walletCode }, owner) {
  const cfg = beginCell().storeAddress(master).storeAddress(pool).storeAddress(poolWallet).endCell();
  return contractAddress(0, { code: walletCode, data: beginCell().storeCoins(0).storeAddress(owner).storeRef(cfg).endCell() });
}
async function walletData(p) {
  const s = await get(p, 'get_wallet_data');
  return { balance: s.readBigNumber(), owner: s.readAddress(), minter: s.readAddress(), code: s.readCell() };
}
async function taxData(p) {
  const s = await get(p, 'get_tax_data');
  return { taxBalance: s.readBigNumber(), buyTaxBps: s.readNumber(), sellTaxBps: s.readNumber(), pool: s.readAddress(), rewards: s.readAddress(), team: s.readAddress(), pendingSells: s.readBoolean() };
}
async function rewardsData(p) {
  const s = await get(p, 'get_rewards_data');
  return {
    pot: s.readBigNumber(), nextBatch: s.readNumber(), received: s.readBigNumber(), paidHolders: s.readBigNumber(),
    keeper: s.readAddress(), team: s.readAddressOpt(), pool: s.readAddressOpt(), jettonWallet: s.readAddressOpt()
  };
}
async function pqKeys(p) {
  const s = await get(p, 'get_pq_keys');
  return { keeperId: s.readBigNumber(), keeperKey: s.readBigNumber(), keeperSeq: s.readNumber(), teamId: s.readBigNumber(), teamKey: s.readBigNumber(), teamSeq: s.readNumber() };
}

module.exports = {
  PQ, pqKeys, holderWalletAddress,
  TOTAL_SUPPLY, HALF, TAX, OP, ERR, ceilBps, offchainContent, masterData, masterInit, masterAddress, simpleBody, transferBody, burnBody,
  convertBody, setKeeperBody, payHoldersBody, tokenData, jettonData, walletAddress, walletData, taxData, rewardsData
};
