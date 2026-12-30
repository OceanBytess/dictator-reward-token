'use strict';
/* Compiles the Tolk contracts with @ton/tolk-js and writes build/<Name>.compiled.json ({hex, hash, tolk}).
   Used by `npm run build` and by the tests (compile(name) is cached per process). */
const fs = require('fs');
const path = require('path');
const { runTolkCompiler } = require('@ton/tolk-js');
const { Cell } = require('@ton/core');

const ROOT = path.join(__dirname, '..');
const CONTRACTS = { Master: 'master.tolk', Wallet: 'wallet.tolk', PoolWallet: 'pool-wallet.tolk', Rewards: 'rewards.tolk', Locker: 'locker.tolk' };
const cache = new Map();

async function compile(name) {
  if (cache.has(name)) return cache.get(name);
  const file = CONTRACTS[name];
  if (!file) throw new Error(`unknown contract ${name}`);
  const res = await runTolkCompiler({
    entrypointFileName: path.join(ROOT, 'contracts', file).replace(/\\/g, '/'),
    fsReadCallback: (p) => fs.readFileSync(p, 'utf8')
  });
  if (res.status !== 'ok') throw new Error(`${name}: ${res.message}`);
  const code = Cell.fromBase64(res.codeBoc64);
  cache.set(name, code);
  return code;
}

async function main() {
  fs.mkdirSync(path.join(ROOT, 'build'), { recursive: true });
  for (const name of Object.keys(CONTRACTS)) {
    const code = await compile(name);
    const out = { hex: code.toBoc().toString('hex'), hash: code.hash().toString('hex') };
    fs.writeFileSync(path.join(ROOT, 'build', `${name}.compiled.json`), JSON.stringify(out, null, 2) + '\n');
    console.log(`${name.padEnd(10)} ${out.hash}  ${code.toBoc().length} bytes`);
  }
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

module.exports = { compile, CONTRACTS };
