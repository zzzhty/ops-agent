import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyHttp, createCollector, loadConfig, report, toolNames, validateConfig } from '../diag.mjs';
import { loadCommitted, mergeVersions, satisfies, validateVersions } from '../versions.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const profile = name => join(root, 'config', name + '.example.json');
const exec = (args, extra = {}) => spawnSync('./run.sh', args, { cwd: root, encoding: 'utf8',
  env: { ...process.env, ...extra }, timeout: 60000 });
function cli(args, env) {
  const r = exec(args, env);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
const obs = (mode, name, flags = []) => cli([mode, '--config', profile(name), ...flags]).observations;

test('default collector executes without loading Pi and does not probe network', () => {
  const r = cli([]);
  assert.deepEqual(Object.keys(r), ['observations']);
  assert.deepEqual(Object.keys(r.observations), toolNames);
  assert.equal(r.observations.dns.reason, 'network_disabled');
  assert.equal(r.observations.https.reason, 'network_disabled');
});
for (const name of ['server', 'edge']) {
  test(name + ' healthy: native Pi loop emits exact collector evidence for all five tools', () => {
    const flags = ['--config', profile(name), '--network'];
    const expected = cli(['fixture', ...flags]);
    const agent = cli(['pi-mock', ...flags]);
    assert.deepEqual(Object.keys(agent), ['model', 'rounds', 'observations']);
    assert.equal(agent.rounds, 2);
    assert.equal(agent.model, 'offline-mock');
    assert.deepEqual(agent.observations, expected.observations);
    assert.equal(agent.observations.https.public_https.http_code, 200);
  });
  test(name + ' degraded: HTTP 503 is distinct from service failure and missing user bus', () => {
    const flags = ['--network', '--degraded'];
    const expected = obs('fixture', name, flags);
    assert.deepEqual(obs('pi-mock', name, flags), expected);
    assert.equal(expected.https.public_https.status, 'http_error');
    assert.equal(expected.services.ssh.active, 'failed');
    if (name === 'edge') assert.deepEqual(expected.services.gateway,
      { status: 'missing_data', reason: 'user_unit_unavailable' });
  });
}
test('the same collector uses both profiles and returns equivalent shared evidence', () => {
  const a = obs('fixture', 'server', ['--network']);
  const b = obs('fixture', 'edge', ['--network']);
  assert.deepEqual(a.resources, b.resources);
  assert.deepEqual(a.routing, b.routing);
  assert.deepEqual(a.services.ssh, b.services.ssh);
  assert.deepEqual(a.dns, b.dns);
  assert.deepEqual(a.https, b.https);
  assert.ok('containers' in a.services && !('containers' in b.services));
  assert.ok('tailnet' in b.services && !('tailnet' in a.services));
});
test('preserve netdiag expected HTTP, HTTP mismatch, transfer failure, and missing evidence', () => {
  const observed = (code, timing = '0.1 0.2 0.3 0.4') => ({ code: 0, out: code + ' ' + timing });
  assert.equal(classifyHttp(observed(401), [200, 401]).status, 'ok');
  assert.equal(classifyHttp(observed(401), [200]).status, 'http_error');
  assert.equal(classifyHttp({ code: 7, out: '' }, [200]).status, 'transport_error');
  assert.equal(classifyHttp({ error: 'ETIMEDOUT' }, [200]).status, 'transport_error');
  assert.equal(classifyHttp({ error: 'ENOENT' }, [200]).status, 'missing_data');
  for (const r of [observed('000'), observed('200', '0.1 0.1 0.4 0.3'), { code: 0, out: '' }])
    assert.equal(classifyHttp(r, [200]).status, 'missing_data');
});
test('configuration rejects command and URL tricks and fails before any tool runs', () => {
  for (const config of [
    { services: [{ label: 'ssh', unit: '--user' }], network: [] },
    { services: [], network: [{ label: 'host', url: 'https://user:pwd@example.org', expected: [200] }] },
    { services: [], network: [{ label: 'host', url: 'https://example.org/?token=secret', expected: [200] }] },
    { services: [], network: [{ label: 'host', url: 'file:///etc/passwd', expected: [200] }] },
    { services: [], network: [{ label: 'host', url: 'https://example.org:99999', expected: [200] }] },
  ]) assert.throws(() => validateConfig(config));
  const r = exec(['fixture', '--config', '/missing-ops-agent-config']);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
});
test('launcher isolates ambient process settings', () => {
  assert.deepEqual(cli([], { NODE_OPTIONS: '--require=/unavailable-fixture', ALL_PROXY: 'invalid' }), cli([]));
});
test('launcher keeps account identity and drops model credentials', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-launcher-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'node'), '#!/bin/sh\nprintf \'%s\\n\' "$HOME" "$XDG_CONFIG_HOME" "key=${XAI_API_KEY-}" "proxy=${HTTP_PROXY-}" "all=${ALL_PROXY-}"\n', { mode: 0o755 });
  try {
    const result = exec(['ignored'], {
      PATH: bin + ':/usr/bin:/bin',
      HOME: '/tmp/ops-home',
      XDG_CONFIG_HOME: '/tmp/ops-xdg',
      XAI_API_KEY: 'secret-value',
      HTTP_PROXY: 'http://proxy.example',
      ALL_PROXY: 'http://proxy.example',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '/tmp/ops-home\n/tmp/ops-xdg\nkey=\nproxy=\nall=\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('disabled networking never executes DNS or HTTPS, and expired budgets execute nothing', () => {
  const calls = [];
  const config = loadConfig(profile('edge'));
  const run = (name, args) => { calls.push([name, args]); return { error: 'ENOENT' }; };
  const readMem = () => { throw Error(); };
  const disk = () => { throw Error(); };
  const result = report(createCollector(config, { run, readMem, disk }));
  assert.equal(result.observations.resources.memory.status, 'missing_data');
  assert.ok(calls.every(([name]) => name === 'ip' || name === 'systemctl'));
  assert.ok(calls.find(([name, args]) => name === 'systemctl' && args[0] === '--user'));
  const previous = calls.length;
  report(createCollector(config, { network: true, run, readMem, disk, budgetMs: 0 }));
  assert.equal(calls.length, previous);
});
test('commands are bounded and cached; raw service, IP and route output is never returned', () => {
  const config = loadConfig(profile('edge'));
  let calls = 0;
  const collect = createCollector(config, { network: true, run(name, args, ms) {
    assert.ok(ms > 0 && ms <= 3500);
    calls++;
    if (name === 'ip') return { code: 0, out: '[{"dst":"default","gateway":"192.0.2.5"}]' };
    if (name === 'systemctl') return { code: 0, out: 'LoadState=loaded\nActiveState=active\nSECRET=hidden' };
    if (name === 'getent') return { code: 0, out: '192.0.2.1 STREAM example\n' };
    if (name === 'curl') {
      assert.equal(args[0], '-q');
      assert.ok(args.includes('--noproxy') && !args.includes('--location'));
      return { code: 0, out: '200 0.1 0.2 0.3 0.4' };
    }
    assert.fail(name);
  } });
  for (const name of ['routing', 'services', 'dns', 'https']) {
    const value = collect(name), serialized = JSON.stringify(value);
    assert.doesNotMatch(serialized, /192\.0\.2|SECRET|hidden/);
    const previous = calls;
    assert.deepEqual(collect(name), value);
    assert.equal(calls, previous);
  }
  assert.throws(() => collect('shell'));
});
test('invalid options and live without configuration are rejected', () => {
  assert.equal(exec(['--network', '--network']).status, 2);
  assert.equal(exec(['collect']).status, 2);
  assert.equal(exec(['collect', '--config', profile('server'), '--degraded']).status, 2);
});
test('real Linux no-network smoke, with and without SDK', {
  skip: process.platform !== 'linux' || process.getuid() === 0,
}, () => {
  const work = mkdtempSync(join(tmpdir(), 'ops-agent-live-'));
  try {
    const file = join(work, 'config.json');
    writeFileSync(file, JSON.stringify({ services: [], network: [] }));
    for (const mode of ['collect', 'pi-live-mock']) {
      const { observations: o } = cli([mode, '--config', file]);
      assert.equal(o.resources.memory.status, 'ok');
      assert.equal(o.resources.root.status, 'ok');
      assert.ok(o.resources.root.available_bytes <= o.resources.root.total_bytes);
      assert.ok(['ok', 'missing_data'].includes(o.routing.ipv4.status));
      assert.deepEqual(o.dns, { status: 'missing_data', reason: 'network_disabled' });
      assert.deepEqual(o.https, o.dns);
    }
  } finally { rmSync(work, { recursive: true, force: true }); }
});
test('toolchain versions are configured ranges, not source pins', () => {
  const versions = loadCommitted();
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.equal(pkg.engines.node, versions.node);
  assert.deepEqual(pkg.dependencies, versions.packages);
  assert.equal(lock.packages[''].engines.node, versions.node);
  assert.deepEqual(lock.packages[''].dependencies, versions.packages);
  for (const spec of [versions.node, ...Object.values(versions.packages)]) assert.match(spec, /^(?:\*|>=|\^|~)/);
  assert.match(ci, /versions\.mjs --print-node/);
  assert.doesNotMatch(ci, /node-version:\s*['"][\d.]+['"]/);
  assert.equal(satisfies('1.7.0', versions.packages['@earendil-works/pi-ai']), true);
  assert.equal(satisfies('1.6.9', versions.packages['@earendil-works/pi-ai']), false);
  assert.equal(satisfies('2.0.0', versions.packages['@earendil-works/pi-ai']), false);
  assert.equal(satisfies('1.7.9', '~1.7.0'), true);
  assert.equal(satisfies('1.8.0', '~1.7.0'), false);
  assert.equal(satisfies('0.0.1', '^0.0.1'), true);
  assert.equal(satisfies('0.0.2', '^0.0.1'), false);
  assert.equal(satisfies('9.9.9', '*'), true);
  assert.equal(satisfies(process.versions.node, versions.node), true);
  for (const name of Object.keys(versions.packages)) {
    const version = JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')).version;
    assert.equal(satisfies(version, versions.packages[name]), true, name);
  }
  assert.throws(() => validateVersions({ node: '>=22.19.0 && curl', packages: versions.packages }));
  assert.throws(() => mergeVersions(versions, { packages: { curl: '^1.0.0' } }));
  assert.equal(mergeVersions(versions, { node: '>=24.0.0' }).node, '>=24.0.0');
  const printed = spawnSync('node', ['versions.mjs', '--print-node'], { cwd: root, encoding: 'utf8' });
  assert.equal(printed.status, 0);
  assert.equal(printed.stdout, versions.node);
  assert.equal(spawnSync('node', ['versions.mjs', '--nope'], { cwd: root, encoding: 'utf8' }).status, 2);
});
