import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const fixed = (obj, allowed) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(k => allowed.includes(k));
const rangeOK = /^(?:\*|(?:\^|~|>=)?\d+\.\d+\.\d+)$/;
const triple = /^(\d+)\.(\d+)\.(\d+)$/;
export const packageNames = ['@earendil-works/chord', '@earendil-works/pi-agent-core', '@earendil-works/pi-ai',
  '@earendil-works/pi-durable', '@earendil-works/pi-schema'];

const parse = (v) => {
  const m = triple.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

export function satisfies(version, spec) {
  if (!rangeOK.test(spec)) return false;
  if (spec === '*') return triple.test(version);
  const v = parse(version);
  if (!v) return false;
  if (spec.startsWith('>=')) return cmp(v, parse(spec.slice(2))) >= 0;
  if (spec.startsWith('^')) {
    const b = parse(spec.slice(1));
    if (cmp(v, b) < 0) return false;
    if (b[0] > 0) return v[0] === b[0];
    if (b[1] > 0) return v[0] === 0 && v[1] === b[1];
    return v[0] === 0 && v[1] === 0 && v[2] === b[2];
  }
  if (spec.startsWith('~')) {
    const b = parse(spec.slice(1));
    return cmp(v, b) >= 0 && v[0] === b[0] && v[1] === b[1];
  }
  return cmp(v, parse(spec)) === 0;
}

export function validateVersions(config) {
  if (!fixed(config, ['node', 'packages']) || typeof config.node !== 'string' || !rangeOK.test(config.node)
      || !fixed(config.packages, packageNames)
      || packageNames.some(name => !rangeOK.test(config.packages?.[name] ?? '')))
    throw Error('invalid version configuration');
  return config;
}

function readJson(url) {
  try { return JSON.parse(readFileSync(url, 'utf8')); }
  catch (error) {
    if (error instanceof SyntaxError || error.code === 'ENOENT') throw Error('could not load a valid version config');
    throw error;
  }
}

export function loadCommitted() {
  return validateVersions(readJson(new URL('./config/versions.json', import.meta.url)));
}

export function mergeVersions(base, local) {
  validateVersions(base);
  if (!fixed(local, ['node', 'packages'])) throw Error('invalid version configuration');
  const packages = { ...base.packages };
  if (local.packages) {
    if (!fixed(local.packages, packageNames)) throw Error('invalid version configuration');
    Object.assign(packages, local.packages);
  }
  return validateVersions({ node: local.node ?? base.node, packages });
}

export function loadVersions() {
  const base = loadCommitted();
  const local = new URL('./versions.local.json', import.meta.url);
  return existsSync(local) ? mergeVersions(base, readJson(local)) : base;
}

export function assertNode() {
  const { node } = loadVersions();
  if (!satisfies(process.versions.node, node)) throw Error('node version is outside the configured range');
}

export function installedVersion(name) {
  try {
    return JSON.parse(readFileSync(new URL('./node_modules/' + name + '/package.json', import.meta.url), 'utf8')).version;
  } catch {
    throw Error(name + ' is not installed');
  }
}

export function assertSdk(names = packageNames) {
  const versions = loadVersions();
  for (const name of names) {
    if (!satisfies(installedVersion(name), versions.packages[name]))
      throw Error(name + ' is outside the configured range');
  }
}

export function applyVersions() {
  const versions = loadCommitted();
  const pkgPath = fileURLToPath(new URL('./package.json', import.meta.url));
  const pkg = readJson(pkgPath);
  pkg.engines = { ...(pkg.engines ?? {}), node: versions.node };
  pkg.dependencies = { ...(pkg.dependencies ?? {}), ...versions.packages };
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  const lockUrl = new URL('./package-lock.json', import.meta.url);
  if (!existsSync(lockUrl)) return;
  const lock = readJson(lockUrl);
  const resolved = packageNames.every(name => satisfies(lock.packages?.['node_modules/' + name]?.version ?? '', versions.packages[name]));
  if (!resolved) throw Error('configured range is outside the lockfile; run npm install');
  lock.packages[''].dependencies = { ...lock.packages[''].dependencies, ...versions.packages };
  lock.packages[''].engines = { ...(lock.packages[''].engines ?? {}), node: versions.node };
  writeFileSync(lockUrl, JSON.stringify(lock, null, 2) + '\n');
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const arg = process.argv[2];
    if (arg === '--apply' && process.argv.length === 3) applyVersions();
    else if (arg === '--print-node' && process.argv.length === 3) process.stdout.write(loadCommitted().node);
    else if (!arg) console.log(JSON.stringify(loadVersions(), null, 2));
    else throw Error('Usage: node versions.mjs [--apply|--print-node]');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
