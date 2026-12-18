export function fixture(config, scenario = 'healthy') {
  if (!['healthy', 'degraded'].includes(scenario)) throw Error('invalid fixture');
  return {
    readMem: () => 'MemTotal: 2097152 kB\nMemAvailable: 1048576 kB\nSwapTotal: 1048576 kB\nSwapFree: 524288 kB\n',
    disk: () => ({ bsize: 4096, blocks: 10485760, bavail: 4194304 }),
    run(name, args) {
      const success = out => ({ code: 0, out });
      if (name === 'ip') return success(args.includes('-4') ? '[{"dst":"default"}]' : '[]');
      if (name === 'systemctl') {
        if (scenario === 'degraded' && args.includes('--user')) return { code: 1, out: '' };
        return success('LoadState=loaded\nActiveState=' + (scenario === 'degraded' ? 'failed' : 'active'));
      }
      if (name === 'getent') return success('192.0.2.1 STREAM fixture\n192.0.2.1 DGRAM fixture\n');
      if (name === 'curl') {
        const t = config.network.find(t => t.url === args.at(-1));
        const status = scenario === 'degraded' ? [503, 502].find(code => !t.expected.includes(code)) ?? 599 : t.expected[0];
        return success(status + ' 0.001 0.002 0.003 0.004');
      }
      throw Error('unexpected fixture command');
    },
  };
}
