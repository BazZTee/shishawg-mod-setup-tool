'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const feedbackCode = fs.readFileSync(path.join(__dirname, '../src/renderer/modules/10-feedback.js'), 'utf8');

function element() {
  const handlers = {};
  return {
    value: '', textContent: '', innerHTML: '', disabled: false, files: [],
    classList: { add() {}, remove() {} },
    addEventListener: (type, fn) => { handlers[type] = fn; },
    querySelectorAll: () => [],
    focus() {},
    fire: (type, event = {}) => handlers[type](event)
  };
}

function loadFeedback({ userAgent = '', platform } = {}) {
  const ids = ['btn-open-change-request', 'change-request-modal', 'btn-close-change-request-modal', 'btn-cancel-change-request',
    'btn-submit-change-request', 'cr-title', 'cr-details', 'cr-category', 'cr-screenshots', 'cr-screenshot-list', 'app-version-tag'];
  const elements = Object.fromEntries(ids.map(id => [id, element()]));
  const sent = [];
  const toasts = [];
  const context = vm.createContext({
    document: { getElementById: id => elements[id] || null },
    navigator: { userAgent },
    process: platform ? { platform } : undefined,
    state: { twitchUser: { login: 'mod' } },
    escapeHtml: s => String(s),
    showToast: (msg, type) => toasts.push({ msg, type }),
    ipcRenderer: { invoke: async (channel, payload) => { sent.push(payload); return { success: true, attachmentsUploaded: payload.screenshots.length }; } },
    console
  });
  vm.runInContext(feedbackCode, context);
  return { context, elements, sent, toasts };
}

// Like an Android picker result: readable only until the input is cleared.
function androidFile(input, name) {
  return {
    name, type: 'image/jpeg', size: 4, lastModified: 1,
    arrayBuffer: async () => {
      if (input.value === '') {
        const err = new Error('The requested file could not be read');
        err.name = 'NotReadableError';
        throw err;
      }
      return new Uint8Array([1, 2, 3, 4]).buffer;
    }
  };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('screenshots are read when picked, so Android does not lose access before sending', async () => {
  const { context, elements, sent, toasts } = loadFeedback();
  context.setupChangeRequestListeners();
  const input = elements['cr-screenshots'];
  elements['btn-open-change-request'].fire('click');

  input.value = 'C:\\fakepath\\1000081356.jpg';
  input.files = [androidFile(input, '1000081356.jpg')];
  input.fire('change');
  await settle();
  assert.equal(input.value, '', 'input is cleared after reading');

  elements['cr-title'].value = 'Dropdown geht nicht auf';
  elements['cr-details'].value = 'Code Dropdown geht nicht auf';
  await elements['btn-submit-change-request'].fire('click');

  assert.deepEqual(toasts.filter(t => t.type === 'error'), []);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].screenshots.length, 1);
  assert.equal(sent[0].screenshots[0].name, '1000081356.jpg');
  assert.deepEqual([...sent[0].screenshots[0].data], [1, 2, 3, 4]);
});

test('an unreadable screenshot is reported at selection and not sent', async () => {
  const { context, elements, sent, toasts } = loadFeedback();
  context.setupChangeRequestListeners();
  const input = elements['cr-screenshots'];
  input.value = '';
  input.files = [androidFile(input, 'kaputt.jpg')];
  input.fire('change');
  await settle();
  assert.match(toasts.at(-1).msg, /konnte nicht gelesen werden/);

  elements['cr-title'].value = 'T';
  elements['cr-details'].value = 'D';
  await elements['btn-submit-change-request'].fire('click');
  assert.equal(sent[0].screenshots.length, 0);
});

test('feedback names the Android device instead of "android undefined"', () => {
  const tablet = loadFeedback({ platform: 'android', userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 Chrome/131.0 Safari/537.36' });
  assert.equal(tablet.context.describeFeedbackPlatform(), 'Android 14 (Tablet)');
  const phone = loadFeedback({ platform: 'android', userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36' });
  assert.equal(phone.context.describeFeedbackPlatform(), 'Android 15 (Handy)');
});
