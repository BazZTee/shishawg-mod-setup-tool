'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('../mobile/shims/https');
const trelloService = require('../src/main/trelloService');

function captureFetch(t) {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { global.fetch = original; });
  return calls;
}

const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x80, 0x81, 0xfe, 0xff, 0xd9]);

test('Android https shim sends binary uploads as File so CapacitorHttp keeps the bytes', async (t) => {
  const calls = captureFetch(t);
  const { boundary, body } = trelloService.buildAttachmentMultipart({ name: 'shot.jpg', mimeType: 'image/jpeg', buffer: jpegBytes });
  assert.equal(boundary, boundary.toLowerCase(), 'boundary survives the lowercased File type');

  await new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.trello.com', path: '/1/cards/x/attachments', method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length }
    }, res => res.on('end', resolve));
    req.on('error', reject);
    req.write(body);
    req.end();
  });

  const sent = calls[0].init.body;
  assert.ok(sent instanceof File, 'binary body is a File, not a Uint8Array that would be text-decoded');
  assert.equal(sent.type, `multipart/form-data; boundary=${boundary}`);
  assert.deepEqual(Buffer.from(await sent.arrayBuffer()), body, 'bytes are unchanged');
  assert.equal(calls[0].init.headers['Content-Type'], `multipart/form-data; boundary=${boundary}`);
  assert.equal(calls[0].init.headers['Content-Length'], undefined);
});

test('Android https shim keeps text bodies as strings', async (t) => {
  const calls = captureFetch(t);
  await new Promise((resolve, reject) => {
    const req = https.request({ hostname: 'api.trello.com', path: '/1/cards', method: 'POST', headers: { 'Content-Type': 'application/json' } },
      res => res.on('end', resolve));
    req.on('error', reject);
    req.write('{"name":"Karte"}');
    req.end();
  });
  assert.equal(calls[0].init.body, '{"name":"Karte"}');
});
