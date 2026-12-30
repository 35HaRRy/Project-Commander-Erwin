import { createInterface } from 'node:readline';
const sessionId = 'native-and-acp-are-different';
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const message = JSON.parse(line);
  if (message.method === 'initialize') reply(message.id, { protocolVersion: 1, agentCapabilities: {} });
  else if (message.method === 'session/new') reply(message.id, { sessionId });
  else if (message.method === 'session/prompt') {
    const attr = (key, stringValue) => ({ key, value: { stringValue } });
    const payload = { resourceLogs: [{ scopeLogs: [{ logRecords: [{
      body: { stringValue: message.params.prompt[0].text },
      attributes: [attr('event.name', 'api_request'), attr('session.id', 'native-provider-session'), attr('prompt.id', 'native-prompt'), attr('duration_ms', '15')],
    }] }] }] };
    const response = await fetch(process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error('native relay unavailable');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } }) + '\n');
    reply(message.id, { stopReason: 'end_turn' });
  } else if (message.id !== undefined) reply(message.id, {});
}
