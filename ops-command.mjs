import { loadWatchConfig } from './watch-config.mjs';
import { isId, isInteger, isLabel, isText } from './ops-config.mjs';
import { OpsStore } from './ops-store.mjs';
import { eventTimeline } from './event-timeline.mjs';
import { answerInvestigation, cancelInvestigation, enqueueInvestigation, investigationStatus,
  requestInput } from './investigation-state.mjs';
import { approveRepair, proposeRepair, repairStatus, verifyRepair } from './repairs.mjs';

const positive = value => /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
const flags = {
  event: positive,
  after: value => value === '0' || positive(value),
  limit: value => positive(value) && isInteger(Number(value), 1, 100),
  investigation: positive,
  repair: positive,
  request: isId,
  delivery: isId,
  source: isLabel,
  action: isLabel,
  question: value => isText(value, 2048),
  text: value => isText(value, 1024),
  wait: value => ['observation', 'result', 'operator'].includes(value),
  'wait-seconds': value => positive(value) && isInteger(Number(value), 1, 86400),
  config: value => isText(value, 4096),
};
const commands = {
  ask: ['event request', 'question refresh wait wait-seconds source'],
  investigation: ['investigation', ''],
  timeline: ['event', 'after limit'],
  answer: ['investigation text', ''],
  cancel: ['investigation', ''],
  ack: ['delivery', ''],
  digest: ['', ''],
  report: ['', 'event'],
  propose: ['event action request', ''],
  approve: ['repair', ''],
  repair: ['repair', ''],
  verify: ['repair', ''],
};
const readOnly = new Set(['investigation', 'timeline', 'digest', 'report', 'repair']);

function parse(verb, argv) {
  if (!Object.hasOwn(commands, verb)) throw Error('invalid ops command');
  const [required, optional] = commands[verb].map(words => words.split(' ').filter(Boolean));
  required.push('config');
  const allowed = new Set([...required, ...optional]);
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const flag = arg.startsWith('--') && arg.slice(2);
    if (!allowed.has(flag) || Object.hasOwn(values, flag)) throw Error('invalid or repeated ops option');
    if (flag === 'refresh') values.refresh = true;
    else {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--') || !flags[flag](value)) throw Error('invalid --' + flag);
      values[flag] = flags[flag] === positive || ['wait-seconds', 'after', 'limit'].includes(flag) ? Number(value) : value;
    }
  }
  if (required.some(flag => !Object.hasOwn(values, flag))) throw Error('missing required ops option');
  return values;
}

export function runOpsCommand(argv) {
  const verb = argv.shift();
  const args = parse(verb, argv);
  const readonly = readOnly.has(verb);
  const config = loadWatchConfig(args.config, verb === 'propose' || verb === 'approve' || verb === 'verify');
  const store = new OpsStore(config, readonly);
  try {
    const now = Date.now();
    if (readonly && !store.hasOpsState()) {
      if (verb === 'digest') return null;
      throw Error('operations state has not been initialized');
    }
    switch (verb) {
      case 'ask': {
        if (args.request.startsWith('transition-')) throw Error('reserved investigation request ID');
        const input = requestInput({ ...args, refresh: args.refresh ?? false, seconds: args['wait-seconds'] });
        return store.transaction(() => enqueueInvestigation(store, args.event, args.request, input, now));
      }
      case 'timeline': return eventTimeline(store, args.event, args.after ?? 0, args.limit ?? 50);
      case 'investigation': return investigationStatus(store, args.investigation);
      case 'answer': return answerInvestigation(store, args.investigation, args.text, now);
      case 'cancel': return cancelInvestigation(store, args.investigation, now);
      case 'ack': return store.acknowledge(args.delivery, now);
      case 'digest': return store.digest();
      case 'report': return store.report(args.event ?? null);
      case 'propose': return proposeRepair(store, args.event, args.action, args.request, now);
      case 'approve': return approveRepair(store, args.repair, now);
      case 'repair': return repairStatus(store, args.repair);
      case 'verify': return verifyRepair(store, args.repair, now);
    }
  } finally { store.close(); }
}
