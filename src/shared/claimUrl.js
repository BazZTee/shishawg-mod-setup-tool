// Claim links in chat use the short domain; it forwards to the GitHub Pages claim page.
const DEFAULT_CLAIM_URL = 'https://bazztee.de/adresseingabe';
const LEGACY_CLAIM_URL = 'https://bazztee.github.io/shishawg-mod-setup-tool/claim.html';

// Stored configs still carry the old default. Custom URLs stay untouched.
function resolveClaimUrl(url) {
  const value = String(url || '').trim();
  if (!value || value.replace(/\/+$/, '') === LEGACY_CLAIM_URL) return DEFAULT_CLAIM_URL;
  return value;
}

module.exports = { DEFAULT_CLAIM_URL, LEGACY_CLAIM_URL, resolveClaimUrl };
