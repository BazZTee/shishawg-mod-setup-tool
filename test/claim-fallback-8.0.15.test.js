const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const api = fs.readFileSync(path.join(__dirname, '../supabase/functions/channel-api/index.ts'), 'utf8');
const twitch = fs.readFileSync(path.join(__dirname, '../src/main/twitchService.js'), 'utf8');
const submitClaim = api.slice(api.indexOf('async function submitClaim'), api.indexOf('// Catalog changes'));

test('claim falls back to the verified user\'s newest open prize when the link id is unknown', () => {
  assert.match(submitClaim, /validateTwitchToken\(twitchToken\)/);
  assert.match(submitClaim, /cleanChannel\(user\.login\) !== username/);
  assert.match(submitClaim, /\.in\('status', \['pending', 'address_received'\]\)/);
  assert.match(submitClaim, /\.gte\('created_at', since\)/);
  assert.match(submitClaim, /\.eq\('id', winner\.id\)\.eq\('username', username\)\.eq\('channel', channel\)/);
  assert.doesNotMatch(submitClaim, /update\([\s\S]*\.eq\('id', body\.id\)/);
});

test('redemption link is only posted after the prize was stored in the cloud', () => {
  assert.match(twitch, /savedToCloud = true;/);
  assert.match(twitch, /if \(autoChat && savedToCloud\)/);
});
