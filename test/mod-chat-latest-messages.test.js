const test = require('node:test');
const assert = require('node:assert/strict');
const supabaseService = require('../src/main/supabaseService.js');

function createService(rows) {
  const service = Object.create(supabaseService);
  service.activeChannel = 'marved';
  // Same order + limit semantics as the channel-api "db" action.
  service.secureDb = async (table, operation, channel, options = {}) => {
    assert.equal(table, 'mod_chat');
    if (operation === 'upsert') { rows.push(options.values); return [options.values]; }
    const direction = options.order.ascending ? 1 : -1;
    return [...rows]
      .sort((a, b) => direction * (new Date(a.created_at) - new Date(b.created_at)))
      .slice(0, options.limit);
  };
  return service;
}

test('a new mod-chat message is visible when the chat already has more than 100 messages', async () => {
  const start = Date.UTC(2026, 11, 1);
  const rows = Array.from({ length: 150 }, (_, i) => ({
    id: `m${i}`, channel: 'marved', sender: 'Mod', message: `Nachricht ${i}`,
    created_at: new Date(start + i * 1000).toISOString()
  }));
  const messages = await createService(rows).sendModChatMessage(
    { id: 'new', senderName: 'Mod', text: 'Neu', timestamp: start + 1000000 }, 'marved');

  assert.equal(messages.length, 100);
  assert.equal(messages.at(-1).id, 'new');
  assert.equal(messages[0].id, 'm51');
  assert.ok(messages.every((m, i) => i === 0 || m.timestamp >= messages[i - 1].timestamp));
});

test('a failed mod-chat send is reported instead of looking successful', async () => {
  const service = createService([]);
  service.secureDb = async () => { throw new Error('Server nicht erreichbar'); };
  await assert.rejects(service.sendModChatMessage({ text: 'Hallo' }, 'marved'), /Server nicht erreichbar/);
});
