// Creates the API key of an anchoring vault in LOCAL RoxCustody with your own admin login:
//   node local/get-api-key.mjs <vault id> <wallet id>
// and saves it in local/.data/custody.env, readable only by you. The password is sent only to
// local custody and is never printed or saved.
import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
const API = process.env.CUSTODY_URL ?? 'http://rox.localhost:4000/api';
const OUT = new URL('./.data/custody.env', import.meta.url).pathname;
const [vaultId, walletId] = process.argv.slice(2);
if (![vaultId, walletId].every((v) => /^\d+$/.test(v ?? ''))) {
  console.error('usage: node local/get-api-key.mjs <vault id> <wallet id>');
  process.exit(1);
}
if (existsSync(OUT)) {
  console.error(`${OUT} already exists. Delete it first if you want a new key.`);
  process.exit(1);
}

let muted = false; // typed characters are echoed through this stream
const output = new Writable({
  write(chunk, _encoding, done) {
    if (!muted) process.stdout.write(chunk);
    done();
  },
});
const rl = createInterface({ input: process.stdin, output, terminal: true });
const email = (await rl.question('Custody admin email: ')).trim();
process.stdout.write('Password (hidden): ');
muted = true;
const password = await rl.question('');
muted = false;
console.log();
rl.close();

let token;
async function post(path, body) {
  const res = await fetch(API + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'device-id': 'anchor-setup',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`${path} failed: ${res.status} ${json.message ?? ''}`);
    process.exit(1);
  }
  return json.data;
}
const login = await post('/auth/sign-in', { email, password });
if (login.isTwoFactorEnabled) {
  console.error('This admin uses two-factor login, which this script does not support.');
  process.exit(1);
}
token = login.token;
const { apiKey } = await post(`/auth/generate-api-key/${vaultId}`, { password });
writeFileSync(OUT, `CUSTODY_API_URL=${API}/integration\nCUSTODY_API_KEY=${apiKey}\nCUSTODY_WALLET_ID=${walletId}\n`, { mode: 0o600 });
console.log(`saved in ${OUT} (not shown here on purpose)`);
