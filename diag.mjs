import { spawnSync } from 'node:child_process';
import { readFileSync, statfsSync } from 'node:fs';

export const toolNames = ['resources', 'routing', 'services', 'dns', 'https'];
const labelOK = /^[a-z][a-z0-9_-]{0,31}$/;
const unitOK = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,100}\.service$/;
const missing = (reason) => ({ status: 'missing_data', reason });
const fixed = (obj, allowed) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(k => allowed.includes(k));

export function loadConfig(path) {
  const fd = readFileSync(path, 'utf8');
  return validateConfig(JSON.parse(fd));
}

export function validateConfig(config) {
  if (!fixed(config, ['services', 'network']) || !Array.isArray(config.services)
      || config.services.length > 6 || !Array.isArray(config.network) || config.network.length > 3)
    throw Error('invalid configuration');
  for (const service of config.services) {
    if (!fixed(service, ['label', 'unit', 'scope']) || typeof service.label !== 'string'
        || !labelOK.test(service.label) || typeof service.unit !== 'string' || !unitOK.test(service.unit)
        || ![undefined, 'system', 'user'].includes(service.scope)) throw Error('invalid service');
  }
  for (const target of config.network) {
    if (!fixed(target, ['label', 'url', 'expected']) || typeof target.label !== 'string'
        || !labelOK.test(target.label) || typeof target.url !== 'string'
        || !/^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]{1,5})?(?:\/[a-zA-Z0-9/_.~-]*)?$/.test(target.url)
        || !Array.isArray(target.expected) || !target.expected.length || target.expected.length > 10
        || !target.expected.every(n => Number.isInteger(n) && n >= 100 && n <= 599))
      throw Error('invalid network target');
    try { new URL(target.url); } catch { throw Error('invalid network target'); }
  }
  for (const entries of [config.services, config.network])
    if (new Set(entries.map(e => e.label)).size !== entries.length) throw Error('duplicate label');
  return config;
}

export function command(name, argv, timeout = 2000) {
  const uid = process.getuid();
  const env = { LANG: 'C', LC_ALL: 'C', PATH: '/usr/bin:/usr/sbin:/bin:/sbin',
    XDG_RUNTIME_DIR: '/run/user/' + uid,
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/' + uid + '/bus' };
  const executables = { ip: '/usr/sbin/ip', systemctl: '/usr/bin/systemctl',
    getent: '/usr/bin/getent', curl: '/usr/bin/curl' };
  if (!Object.hasOwn(executables, name)) throw Error('unknown command');
  const r = spawnSync(executables[name], argv, { env, encoding: 'utf8', timeout, maxBuffer: 32768,
    killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
  return { code: r.status, out: r.stdout ?? '', error: r.error?.code };
}

export function classifyHttp(r, expected) {
  if (r.error && r.error !== 'ETIMEDOUT') return missing('probe_unavailable');
  if (r.error || r.code !== 0) return { status: 'transport_error' };
  const parts = r.out.trim().split(/ +/);
  if (parts.length !== 5 || !/^[1-5][0-9]{2}$/.test(parts[0])
      || !parts.slice(1).every(v => /^\d+(?:\.\d+)?$/.test(v) && Number.isFinite(Number(v))))
    return missing('invalid_probe_output');
  const [http_code, dns_s, connect_s, tls_s, total_s] = parts.map(Number);
  if (!(dns_s <= connect_s && connect_s <= tls_s && tls_s <= total_s))
    return missing('invalid_probe_timing');
  return { status: expected.includes(http_code) ? 'ok' : 'http_error',
    http_code, dns_s, connect_s, tls_s, total_s };
}

export function createCollector(config, { network = false, run = command, readMem = () =>
  readFileSync('/proc/meminfo', 'utf8'), disk = () => statfsSync('/'), budgetMs = 45000 } = {}) {
  validateConfig(config);
  const deadline = performance.now() + budgetMs;
  function bounded(name, args, timeout = 2000) {
    const left = Math.floor(deadline - performance.now());
    return left > 0 ? run(name, args, Math.min(timeout, left)) : { error: 'BUDGET' };
  }
  const actions = {
    resources() {
      let memory, root;
      try {
        const fields = Object.fromEntries([...readMem().matchAll(/^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+) kB$/gm)]
          .map(([, k, v]) => [k, Number(v) * 1024]));
        if (Object.keys(fields).length !== 4 || !Object.values(fields).every(Number.isSafeInteger)
            || fields.MemTotal <= 0 || fields.MemAvailable > fields.MemTotal || fields.SwapFree > fields.SwapTotal)
          throw Error('invalid memory counters');
        memory = { status: 'ok', total_bytes: fields.MemTotal, available_bytes: fields.MemAvailable,
          swap_total_bytes: fields.SwapTotal, swap_free_bytes: fields.SwapFree };
      } catch { memory = missing('memory_counters_unavailable'); }
      try {
        const { bsize, blocks, bavail } = disk();
        if (![bsize, blocks, bavail, bsize * blocks, bsize * bavail].every(Number.isSafeInteger)
            || bsize <= 0 || blocks <= 0 || bavail < 0 || bavail > blocks) throw Error('invalid disk counters');
        root = { status: 'ok', total_bytes: bsize * blocks, available_bytes: bsize * bavail };
      } catch { root = missing('disk_counters_unavailable'); }
      return { memory, root };
    },
    routing() {
      return Object.fromEntries(['4', '6'].map(family => {
        const r = bounded('ip', ['-j', '-' + family, 'route', 'show', 'default']);
        try {
          if (r.code !== 0 || r.error) throw Error();
          const routes = JSON.parse(r.out);
          if (!Array.isArray(routes) || !routes.every(e => e && e.dst === 'default')) throw Error();
          return ['ipv' + family, { status: 'ok', default_routes: routes.length }];
        } catch { return ['ipv' + family, missing('routes_unavailable')]; }
      }));
    },
    services() {
      return Object.fromEntries(config.services.map(({ label, unit, scope }) => {
        const r = bounded('systemctl', [...(scope === 'user' ? ['--user'] : []), 'show', '--no-pager',
          '--property=LoadState,ActiveState', '--', unit]);
        const load = /^LoadState=(loaded|not-found|masked)$/m.exec(r.out ?? '')?.[1];
        const active = /^ActiveState=(active|inactive|failed|activating|deactivating|reloading|maintenance|refreshing)$/m.exec(r.out ?? '')?.[1];
        const evidence = load === 'not-found' ? missing('unit_not_found')
          : r.code === 0 && !r.error && load && active ? { status: 'ok', load, active }
          : missing(scope === 'user' ? 'user_unit_unavailable' : 'unit_state_unavailable');
        return [label, evidence];
      }));
    },
    dns() {
      if (!network) return missing('network_disabled');
      return Object.fromEntries(config.network.map(({ label, url }) => {
        const r = bounded('getent', ['ahostsv4', new URL(url).hostname]);
        const count = new Set((r.out ?? '').split('\n').flatMap(line => {
          const ip = /^(\d{1,3}(?:\.\d{1,3}){3})\s/.exec(line)?.[1];
          return ip && ip.split('.').every(n => Number(n) <= 255) ? [ip] : [];
        })).size;
        return [label, r.error && r.error !== 'ETIMEDOUT' ? missing('resolver_unavailable')
          : r.error || r.code !== 0 ? { status: 'transport_error' }
          : count ? { status: 'ok', addresses: count } : missing('invalid_resolver_output')];
      }));
    },
    https() {
      if (!network) return missing('network_disabled');
      return Object.fromEntries(config.network.map(({ label, url, expected }) => [label,
        classifyHttp(bounded('curl', ['-q', '--silent', '--head', '--output', '/dev/null',
          '--noproxy', '*', '--proto', '=https', '--max-time', '3', '--write-out',
          '%{http_code} %{time_namelookup} %{time_connect} %{time_appconnect} %{time_total}', '--', url], 3500), expected)]));
    },
  };
  const cache = new Map();
  return function collect(name) {
    if (!Object.hasOwn(actions, name)) throw Error('unknown tool');
    if (!cache.has(name)) cache.set(name, actions[name]());
    return structuredClone(cache.get(name));
  };
}

export function report(collect) {
  return { schema_version: 1, observations: Object.fromEntries(toolNames.map(name => [name, collect(name)])) };
}
