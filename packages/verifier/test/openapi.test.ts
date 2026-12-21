import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApi } from '../src/api.ts';
import { FakeAnchors, FakeRox } from '../../core/test/support/fakes.ts';

/** Every answer the API gives must match docs/openapi.json, the description integrators use. */
const spec = JSON.parse(readFileSync(new URL('../../../docs/openapi.json', import.meta.url), 'utf8'));
const CONTRACT = '0x' + 'c0'.repeat(20);

type Schema = Record<string, any>;

function resolve(s: Schema): Schema {
  while (s.$ref) {
    s = (s.$ref as string)
      .replace(/^#\//, '')
      .split('/')
      .reduce((node: any, key) => node[key], spec);
  }
  return s;
}

/** The subset of JSON Schema that openapi.json uses. Returns the problems found. */
function problems(schema: Schema, value: unknown, at = '$'): string[] {
  const s = resolve(schema);
  if (s.oneOf) {
    const matching = (s.oneOf as Schema[]).filter((option) => problems(option, value, at).length === 0).length;
    return matching === 1 ? [] : [`${at}: matches ${matching} of the oneOf options`];
  }
  if ('const' in s && value !== s.const) return [`${at}: is not ${JSON.stringify(s.const)}`];
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;
  if (s.type && !(s.type === type || (s.type === 'number' && type === 'integer'))) return [`${at}: is ${type}, not ${s.type}`];
  const out: string[] = [];
  if (s.enum && !s.enum.includes(value)) out.push(`${at}: ${JSON.stringify(value)} is not one of ${s.enum.join(', ')}`);
  if (s.pattern && !new RegExp(s.pattern).test(value as string)) out.push(`${at}: does not match ${s.pattern}`);
  if (s.minimum !== undefined && (value as number) < s.minimum) out.push(`${at}: below ${s.minimum}`);
  if (s.maximum !== undefined && (value as number) > s.maximum) out.push(`${at}: above ${s.maximum}`);
  if (type === 'array' && s.items) (value as unknown[]).forEach((v, i) => out.push(...problems(s.items, v, `${at}[${i}]`)));
  if (type === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of s.required ?? []) if (!(key in obj)) out.push(`${at}.${key}: missing`);
    for (const [key, v] of Object.entries(obj)) {
      if (s.properties?.[key]) out.push(...problems(s.properties[key], v, `${at}.${key}`));
      else if (s.additionalProperties === false) out.push(`${at}.${key}: not in the description`);
    }
  }
  return out;
}

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

/** Same chain as api.test.ts: anchors at 10 and 20 are final, 30 is pending, 31+ is not anchored. */
async function setup() {
  const rox = new FakeRox(40);
  const anchors = new FakeAnchors(rox.blocks[0]!.hash);
  anchors.anchorTo(rox, 10);
  anchors.anchorTo(rox, 20);
  anchors.anchorTo(rox, 30, false);
  const server = createApi({ rox, anchors, batchSize: 4 }, { contract: CONTRACT, cacheMs: 0, maxHeaders: 15, maxConcurrent: 1, log: () => {} });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { rox, base };
}

const exercised = new Set<string>();

/** Request `path`, and check the answer against the operation documented for `template`. */
async function call(base: string, template: string, path: string, expectedCode: number) {
  const res = await fetch(base + path);
  const body = (await res.json()) as any;
  assert.equal(res.status, expectedCode, `${path}: ${JSON.stringify(body)}`);
  const op = spec.paths[template]?.get;
  assert.ok(op, `${template} is not in openapi.json`);
  const response = op.responses[String(res.status)];
  assert.ok(response, `${template} does not document HTTP ${res.status}`);
  const r = resolve(response);
  assert.equal(problems(r.content['application/json'].schema, body).join('\n'), '', `${path} (HTTP ${res.status})`);
  for (const name of Object.keys(r.headers ?? {})) assert.ok(res.headers.has(name), `${path}: header ${name} missing`);
  exercised.add(template);
  return body;
}

test('every answer matches openapi.json', async () => {
  const { rox, base } = await setup();
  const hash = rox.blocks[5]!.hash;
  assert.equal((await call(base, '/v1/blocks/{number}', `/v1/blocks/5?hash=${hash}`, 200)).status, 'VERIFIED');
  assert.equal((await call(base, '/v1/blocks/{number}', `/v1/blocks/5?hash=0x${'1'.repeat(64)}`, 200)).status, 'WRONG_HASH');
  assert.equal((await call(base, '/v1/blocks/{number}', '/v1/blocks/25', 200)).status, 'PENDING');
  assert.equal((await call(base, '/v1/blocks/{number}', '/v1/blocks/35', 200)).status, 'NOT_YET_ANCHORED');
  assert.equal((await call(base, '/v1/blocks/{number}', '/v1/blocks/abc', 400)).error, 'BAD_REQUEST');
  assert.equal((await call(base, '/v1/range', '/v1/range?from=0&to=20', 422)).error, 'TOO_MANY_BLOCKS');
  assert.equal((await call(base, '/v1/range', '/v1/range?from=12&to=20', 200)).status, 'VERIFIED');
  assert.equal((await call(base, '/v1/range', '/v1/range?from=5', 400)).error, 'BAD_REQUEST');
  assert.equal((await call(base, '/v1/anchors', '/v1/anchors?limit=2', 200)).anchors.length, 2);
  assert.equal((await call(base, '/v1/anchors', '/v1/anchors?limit=0', 400)).error, 'BAD_REQUEST');
  assert.equal((await call(base, '/v1/status', '/v1/status', 200)).anchors, 3);
  assert.equal((await call(base, '/health', '/health', 200)).ok, true);

  rox.tamper(14, 'chain');
  assert.equal((await call(base, '/v1/range', '/v1/range?from=11&to=19', 200)).status, 'MISMATCH');

  // Busy: hold one check open, then ask for another.
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const headers = rox.headers.bind(rox);
  rox.headers = async (a, b) => (await gate, headers(a, b));
  const slow = fetch(`${base}/v1/blocks/1`);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await call(base, '/v1/blocks/{number}', '/v1/blocks/2', 503)).error, 'BUSY');
  release();
  await slow;

  rox.headers = async () => {
    throw new Error('node down');
  };
  assert.equal((await call(base, '/v1/blocks/{number}', '/v1/blocks/3', 502)).error, 'COULD_NOT_CHECK');

  assert.deepEqual([...exercised].sort(), Object.keys(spec.paths).sort(), 'every documented endpoint is tested');
});

test('errors outside the documented paths still use the Error schema', async () => {
  const { base } = await setup();
  for (const [path, method, code] of [['/nope', 'GET', 404], ['/v1/status', 'POST', 405]] as const) {
    const res = await fetch(base + path, { method });
    assert.equal(res.status, code);
    assert.deepEqual(problems({ $ref: '#/components/schemas/Error' }, await res.json()), []);
  }
});

test('the schema checker itself rejects wrong answers', () => {
  const v = { $ref: '#/components/schemas/Verification' };
  const good = { status: 'VERIFIED', verified: true, from: 1, to: 1, blockHash: '0x' + 'a'.repeat(64), anchor: null, headersChecked: 1, contract: CONTRACT };
  assert.deepEqual(problems(v, good), []);
  assert.notDeepEqual(problems(v, { ...good, status: 'OK' }), []);
  assert.notDeepEqual(problems(v, { ...good, extra: 1 }), []);
  assert.notDeepEqual(problems(v, { ...good, blockHash: '0x12' }), []);
  assert.notDeepEqual(problems(v, { ...good, from: '1' }), []);
  const { verified, ...missing } = good;
  assert.notDeepEqual(problems(v, missing), []);
});
