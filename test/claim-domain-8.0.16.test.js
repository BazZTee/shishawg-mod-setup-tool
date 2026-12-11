const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_CLAIM_URL, LEGACY_CLAIM_URL, resolveClaimUrl } = require('../src/shared/claimUrl');

test('claim links use bazztee.de and migrate the old default', () => {
  assert.equal(DEFAULT_CLAIM_URL, 'https://bazztee.de/adresseingabe');
  assert.equal(resolveClaimUrl(''), DEFAULT_CLAIM_URL);
  assert.equal(resolveClaimUrl(null), DEFAULT_CLAIM_URL);
  assert.equal(resolveClaimUrl(LEGACY_CLAIM_URL), DEFAULT_CLAIM_URL);
  assert.equal(resolveClaimUrl(` ${LEGACY_CLAIM_URL}/ `), DEFAULT_CLAIM_URL);
  assert.equal(resolveClaimUrl('https://example.org/claim'), 'https://example.org/claim');
});

test('no source file still builds claim links on the old GitHub Pages URL', () => {
  const files = ['src/main/main.js', 'src/main/dbService.js', 'src/main/twitchService.js', 'src/renderer/modules/01-workspace.js', 'src/renderer/modules/06-giveaways.js', 'src/renderer/renderer.js'];
  for (const file of files) {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.doesNotMatch(source, /bazztee\.github\.io\/shishawg-mod-setup-tool\/claim\.html/, file);
  }
});
