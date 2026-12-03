import { Agent } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/compat';
import { obj } from '@earendil-works/pi-schema';
import { toolNames } from './diag.mjs';
import { assertSdk } from './versions.mjs';

export async function simulate(collect) {
  assertSdk(['@earendil-works/pi-agent-core', '@earendil-works/pi-ai', '@earendil-works/pi-schema']);
  const tools = toolNames.map(name => ({
    name, label: name, description: 'Read the configured ' + name + ' observation.',
    parameters: obj({}),
    async execute(_id, params) {
      if (!params || Object.keys(params).length) throw Error('tool takes no arguments');
      const value = collect(name);
      return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value };
    },
  }));
  let calls = 0;
  const agent = new Agent({
    initialState: { systemPrompt: 'Report only supplied observations. Missing evidence is not healthy.', tools },
    streamFn(_model, context) {
      const stream = createAssistantMessageEventStream();
      if (++calls > 2) throw Error('mock round budget exceeded');
      const results = context.messages.filter(message => message.role === 'toolResult');
      const content = calls === 1
        ? toolNames.map(name => ({ type: 'toolCall', id: 'mock_' + name, name, arguments: {} }))
        : [{ type: 'text', text: 'mock received ' + results.length + ' observations' }];
      const stopReason = calls === 1 ? 'toolUse' : 'stop';
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      stream.push({ type: 'done', reason: stopReason, message: { role: 'assistant', content,
        api: 'openai-responses', provider: 'openai', model: 'mock', usage, stopReason, timestamp: Date.now() } });
      return stream;
    },
  });
  await agent.prompt('Collect all five observations.');
  const results = agent.state.messages.filter(message => message.role === 'toolResult');
  const final = agent.state.messages.at(-1);
  if (calls !== 2 || results.length !== toolNames.length || results.some(r => r.isError)
      || final?.role !== 'assistant' || final.stopReason !== 'stop'
      || !toolNames.every(name => results.some(r => r.toolName === name)))
    throw Error('mock loop did not complete correctly');
  return { model: 'offline-mock', rounds: calls,
    observations: Object.fromEntries(results.map(r => [r.toolName, JSON.parse(r.content[0].text)])) };
}
