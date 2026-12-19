import assert from 'node:assert/strict';
import test from 'node:test';
import { startBridge } from './bridge.mjs';

test(
  'Servo bridge runs and resumes DSH, rejects concurrent turns and stops a running turn',
  { timeout: 60000 },
  async (t) => {
    const bridge = await startBridge();
    t.after(() => bridge.close());
    const request = (route, body) =>
      fetch(bridge.url + route, {
        headers: { 'X-Servo-DSH': '1' },
        method: body === undefined ? 'GET' : 'POST',
        body,
      });
    const start = async (prompt) => {
      const response = await request('turn', prompt);
      assert.equal(response.status, 200);
      return response.json();
    };
    const collect = async (batch) => {
      const events = [];
      while (!batch.done) {
        const res = await request('events/' + batch.id + '/' + batch.cursor);
        assert.equal(res.status, 200);
        batch = await res.json();
        events.push(...batch.events);
      }
      return events;
    };
    assert.equal((await fetch(bridge.url + 'turn', { method: 'POST', body: 'test' })).status, 403);
    assert.equal((await fetch(new URL('/turn', bridge.url))).status, 404);
    const first = await start('Read brief.md and report the launch budget.');
    assert.equal((await request('turn', 'duplicate')).status, 409);
    const a = await collect(first);
    assert.deepEqual(
      a.map((e) => e.type),
      ['session', 'tool', 'result', 'answer'],
    );
    assert.equal(a[1].file, 'brief.md');
    assert.equal(a[2].status, 'completed');
    assert.match(a[3].text, /25,710/);
    const b = await collect(await start('What color?'));
    assert.equal(a[0].id, b[0].id);
    assert.match(b.at(-1).text, /Lagoon/);
    const last = await start('Stop this turn');
    assert.equal((await request('stop/' + last.id, '')).status, 200);
    assert.equal((await collect(last)).at(-1).text, 'Turn stopped.');
  },
);
