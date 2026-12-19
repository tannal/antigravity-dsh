// Deterministic Messages API for offline smoke tests. DSH performs the actual read.
import { randomUUID } from 'node:crypto';

export function reply(request) {
  const blocks = request.messages.at(-1).content;
  const result = Array.isArray(blocks) && blocks.find((b) => b.type === 'tool_result');
  const read = request.tools?.some((t) => t.name === 'read') && !result;
  const frames = [];
  function emit(type, data) {
    frames.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  }
  emit('message_start', {
    message: {
      id: 'msg_' + randomUUID(),
      type: 'message',
      role: 'assistant',
      model: request.model,
      content: [],
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  });
  if (read) {
    emit('content_block_start', {
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'read_' + randomUUID(),
        name: 'read',
        input: {},
      },
    });
    emit('content_block_delta', {
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify({ file_path: 'brief.md' }),
      },
    });
  } else {
    const content = JSON.stringify(result?.content ?? '');
    const question = JSON.stringify(request.messages.at(-3) ?? '').toLowerCase();
    const color = content.match(/picked (\w+)/)?.[1];
    const amounts = [...content.matchAll(/\$([\d,]+)/g)].map((m) => Number(m[1].replaceAll(',', '')));
    let text = 'Offline sample. Ask about the launch budget or color.';
    if (color && /colou?r|颜色/.test(question)) text = 'The launch color is ' + color + '.';
    else if (amounts.length === 2) {
      const [budget, costs] = amounts;
      text = '$' + (budget - costs).toLocaleString('en-US') + ' remaining from the launch budget.';
    }
    emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
  }
  emit('content_block_stop', { index: 0 });
  emit('message_delta', {
    delta: { stop_reason: read ? 'tool_use' : 'end_turn' },
    usage: { output_tokens: 5 },
  });
  emit('message_stop', {});
  return frames.join('');
}
