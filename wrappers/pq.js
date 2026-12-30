'use strict';
/* Post-quantum one-time signatures of contracts/pq.tolk (LM-OTS, RFC 8554, SHA-256, w = 4).
   A key chain = { seed: 32 secret bytes, id: 16 public random bytes }. Key number `seq` may sign ONE message only: signing
   two different messages with the same number lets anybody forge a third. Never use a chain on two deployments. */
const crypto = require('crypto');
const { beginCell } = require('@ton/core');

const sha = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest();
const uint = (n, bytes) => { const b = Buffer.alloc(bytes); b.writeUIntBE(n, 0, bytes); return b; };
const CHAINS = 67;

const newChain = () => ({ seed: crypto.randomBytes(32), id: crypto.randomBytes(16) });
const prefix = (chain, seq) => Buffer.concat([chain.id, uint(seq, 4)]);
const secret = (chain, seq, i) => crypto.createHmac('sha256', chain.seed).update(Buffer.concat([prefix(chain, seq), uint(i, 2)])).digest();
function walk(pre, i, from, to, y) { for (let j = from; j < to; j++) y = sha(pre, uint(i, 2), uint(j, 1), y); return y; }

/* public key number seq, as a bigint (what the contract stores) */
function publicKey(chain, seq) {
  const pre = prefix(chain, seq);
  let key = sha(pre, uint(0x8080, 2));
  for (let i = 0; i < CHAINS; i++) key = sha(key, walk(pre, i, 0, 15, secret(chain, seq, i)));
  return BigInt('0x' + key.toString('hex'));
}

function digits(q) {
  const d = [];
  for (const b of q) d.push(b >> 4, b & 15);
  const sum = d.reduce((s, x) => s + 15 - x, 0);
  return [...d, (sum >> 8) & 15, (sum >> 4) & 15, sum & 15];
}

/* network: -239 mainnet, -3 testnet */
const NETWORK = { mainnet: -239, testnet: -3 };
const int32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const messageOf = (network, contract, op, order) => sha(int32(network), contract.hash, uint(op, 4), order.hash());

function sign(chain, seq, message) {
  const pre = prefix(chain, seq);
  const c = crypto.createHmac('sha256', chain.seed).update(Buffer.concat([Buffer.from('C'), pre, message])).digest();
  const d = digits(sha(pre, uint(0x8181, 2), c, message));
  const parts = [c, ...d.map((x, i) => walk(pre, i, 0, x, secret(chain, seq, i)))];
  let cell = null;
  for (let k = Math.ceil(parts.length / 3) - 1; k >= 0; k--) {
    const b = beginCell().storeBuffer(Buffer.concat(parts.slice(k * 3, k * 3 + 3)));
    if (cell) b.storeRef(cell);
    cell = b.endCell();
  }
  return cell;
}

module.exports = { NETWORK, newChain, publicKey, messageOf, sign };
