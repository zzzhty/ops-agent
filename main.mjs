import { fileURLToPath } from 'node:url';
import { createCollector, loadConfig, report } from './diag.mjs';
import { fixture } from './fixture.mjs';
import { assertNode } from './versions.mjs';

const usage = 'Usage: ./run.sh [fixture|collect|pi-mock|pi-live-mock] [--config FILE] [--network] [--degraded]';
try {
  assertNode();
  const argv = process.argv.slice(2);
  const mode = argv[0] && !argv[0].startsWith('--') ? argv.shift() : 'fixture';
  if (!['fixture', 'collect', 'pi-mock', 'pi-live-mock'].includes(mode)) throw Error('invalid mode');
  const live = mode === 'collect' || mode === 'pi-live-mock';
  let configPath, network = false, degraded = false;
  while (argv.length) {
    const arg = argv.shift();
    if (arg === '--config' && !configPath && argv[0] && !argv[0].startsWith('--')) configPath = argv.shift();
    else if (arg === '--network' && !network) network = true;
    else if (arg === '--degraded' && !degraded) degraded = true;
    else throw Error('invalid option');
  }
  if (live && (process.platform !== 'linux' || process.getuid() === 0))
    throw Error('live mode requires a non-root Linux user');
  if (live && (!configPath || degraded)) throw Error('live mode needs an explicit config and no fixture flags');
  let config;
  try { config = loadConfig(configPath ?? fileURLToPath(new URL('./config/bwh.example.json', import.meta.url))); }
  catch { throw Error('could not load a valid config'); }
  const collect = createCollector(config, { ...(live ? {} : fixture(config, degraded ? 'degraded' : 'healthy')),
    network });
  const data = mode.startsWith('pi-') ? await (await import('./pi-mock.mjs')).simulate(collect) : report(collect);
  console.log(JSON.stringify(data, null, 2));
} catch (error) {
  console.error(error.code === 'ERR_MODULE_NOT_FOUND' ? 'Pi SDK is not installed; run npm ci --ignore-scripts.'
    : error.message);
  console.error(usage);
  process.exitCode = 2;
}
