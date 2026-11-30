const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const DatabaseService = require('../src/main/dbService');
const { filterValues } = require('../mobile/src/datalist-picker');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const SEBERO_VANILLA = {
  id: 'sebero-vanilla-b6tei', name: 'Vanilla', brand_id: 'sebero', line: 'Black',
  description: 'Vanilla', base_notes: ['vanilla'], aliases: [{ name: 'wonder', country: 'de' }]
};

// Answers HookahTools REST calls by path; `routes` maps a path prefix to a body.
function mockHookahTools(routes) {
  const original = https.request;
  const paths = [];
  https.request = (options, callback) => {
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = () => {
      paths.push(options.path);
      const key = Object.keys(routes).find(prefix => options.path.startsWith(prefix));
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = { 'content-range': '0-0/1' };
      process.nextTick(() => {
        callback(response);
        response.emit('data', JSON.stringify(key ? routes[key] : []));
        response.emit('end');
      });
    };
    return request;
  };
  return { paths, restore: () => { https.request = original; } };
}

function makeDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swg-alias-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseService();
  db.dataPath = dir;
  return db;
}

test('full sync keeps HookahTools aliases with the tobacco name format', async (t) => {
  const db = makeDb(t);
  const mock = mockHookahTools({
    '/rest/v1/brands': [{ id: 'sebero', name: 'Sebero' }],
    '/rest/v1/flavors?select=id,updated_at': [{ id: 'sebero-vanilla-b6tei', updated_at: '2026-11-12T17:39:36Z' }],
    '/rest/v1/flavors?select=id,name': [SEBERO_VANILLA]
  });
  t.after(mock.restore);

  const flavors = await db.fetchHookahToolsTobacco(true);
  assert.deepEqual(flavors, [{ name: 'Sebero Black - Vanilla', flavor: 'Vanille', aliases: ['Sebero Black - Wonder'] }]);
  assert.ok(mock.paths.some(p => p.includes('base_notes,aliases')), 'aliases are requested');
  assert.equal(db._readFile('hookahtools_tobacco_cache.json', null).meta.schema, 2);
});

test('catalog offers an alias as own entry that points to the real tobacco', (t) => {
  const db = makeDb(t);
  db.getHookahToolsCacheData = () => ({
    flavors: [
      { name: 'Sebero Black - Vanilla', flavor: 'Vanille', aliases: ['Sebero Black - Wonder', 'Musthave - Pinkman'] },
      { name: 'Musthave - Pinkman', flavor: 'Beeren' }
    ]
  });
  const tobacco = db.getCatalog().tobacco;
  const wonder = tobacco.find(item => item.name === 'Sebero Black - Wonder');
  assert.deepEqual(wonder, { name: 'Sebero Black - Wonder', flavor: 'Vanille', source: 'hookahtools', isCustom: false, aliasOf: 'Sebero Black - Vanilla' });
  assert.ok(tobacco.some(item => item.name === 'Sebero Black - Vanilla' && !item.aliasOf), 'real name stays selectable');
  const pinkman = tobacco.filter(item => item.name === 'Musthave - Pinkman');
  assert.equal(pinkman.length, 1);
  assert.equal(pinkman[0].aliasOf, undefined, 'a real name wins over a colliding alias');
});

test('choosing an alias is not learned as custom tobacco', (t) => {
  const db = makeDb(t);
  db.getHookahToolsCacheData = () => ({ flavors: [{ name: 'Sebero Black - Vanilla', flavor: 'Vanille', aliases: ['Sebero Black - Wonder'] }] });
  db.saveCatalog({ ...db.getCatalog(), customTobacco: [] });
  assert.equal(db.addItem('tobacco', 'sebero black - wonder'), false);
  const res = db.autoLearnSetup({ persons: [{ pipe: '', bowl: '', hmd: '', tobaccos: ['Sebero Black - Wonder'] }] });
  assert.deepEqual(res.added, []);
});

test('a cache from before 8.0.13 borrows aliases from the snapshot and gets a full download', async (t) => {
  const db = makeDb(t);
  db._writeFile('hookahtools_tobacco_cache.json', {
    meta: { totalCount: 1, latestUpdatedAt: '2026-01-01T00:00:00Z' },
    flavors: [{ name: 'Sebero Black - Vanilla', flavor: 'Vanille' }]
  });
  assert.deepEqual(db.getHookahToolsCacheData().flavors[0].aliases, ['Sebero Black - Wonder']);

  const mock = mockHookahTools({
    '/rest/v1/brands': [{ id: 'sebero', name: 'Sebero' }],
    '/rest/v1/flavors?select=id,updated_at': [{ id: 'x', updated_at: '2026-01-01T00:00:00Z' }],
    '/rest/v1/flavors?select=id,name': [SEBERO_VANILLA]
  });
  t.after(mock.restore);
  await db.fetchHookahToolsTobacco(false);
  assert.ok(mock.paths.some(p => p.includes('&limit=1000&offset=0')), 'old schema forces a full download');
});

test('delta sync replaces the aliases of an updated tobacco', async (t) => {
  const db = makeDb(t);
  db._writeFile('hookahtools_tobacco_cache.json', {
    meta: { schema: 2, totalCount: 1, latestUpdatedAt: '2026-01-01T00:00:00Z' },
    flavors: [{ name: 'Sebero Black - Vanilla', flavor: 'Vanille', aliases: ['Sebero Black - Alt'] }]
  });
  const mock = mockHookahTools({
    '/rest/v1/brands': [{ id: 'sebero', name: 'Sebero' }],
    '/rest/v1/flavors?select=id,updated_at&order': [{ id: 'sebero-vanilla-b6tei', updated_at: '2026-11-12T17:39:36Z' }],
    '/rest/v1/flavors?select=id,name': [SEBERO_VANILLA]
  });
  t.after(mock.restore);
  const flavors = await db.fetchHookahToolsTobacco(false);
  assert.deepEqual(flavors, [{ name: 'Sebero Black - Vanilla', flavor: 'Vanille', aliases: ['Sebero Black - Wonder'] }]);
});

test('bundled snapshot knows Sebero Black - Wonder', () => {
  const snapshot = JSON.parse(read('src/main/hookahtools_tobacco_snapshot.json'));
  assert.equal(snapshot.meta.schema, 2);
  const vanilla = snapshot.flavors.find(entry => entry.name === 'Sebero Black - Vanilla');
  assert.ok(vanilla.aliases.includes('Sebero Black - Wonder'));
});

test('suggestion lists show the alias hint and find aliases by either name', () => {
  const setup = read('src/renderer/modules/02-setup.js');
  assert.match(setup, /item\.aliasOf \? ` label="\$\{escapeHtml\(`Alias von \$\{item\.aliasOf\}`\)\}"`/);

  const entries = [
    'Sebero Black - Vanilla',
    { value: 'Sebero Black - Wonder', hint: 'Alias von Sebero Black - Vanilla' },
    'Sebero Black - Kiwi'
  ];
  assert.deepEqual(filterValues(entries, 'wonder').map(e => e.value), ['Sebero Black - Wonder']);
  assert.deepEqual(filterValues(entries, 'sebero vanilla').map(e => e.value), ['Sebero Black - Vanilla', 'Sebero Black - Wonder']);
  assert.equal(filterValues(entries, 'wonder')[0].hint, 'Alias von Sebero Black - Vanilla');
});
