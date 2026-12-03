'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const i18n = require('../public/js/i18n');

test('EN and UK dictionaries define identical keys with non-empty strings', () => {
  const enKeys = Object.keys(i18n.DICTS.en).sort();
  const ukKeys = Object.keys(i18n.DICTS.uk).sort();
  assert.deepEqual(enKeys, ukKeys, 'EN and UK dictionaries must stay in parity');
  for (const key of enKeys) {
    assert.equal(typeof i18n.DICTS.en[key], 'string');
    assert.ok(i18n.DICTS.en[key].length > 0, `empty EN key: ${key}`);
    assert.equal(typeof i18n.DICTS.uk[key], 'string');
    assert.ok(i18n.DICTS.uk[key].length > 0, `empty UK key: ${key}`);
  }
});

test('t() interpolates variables and langName() localises built-in vs custom tongues', () => {
  i18n.setLang('en');
  assert.equal(i18n.getLang(), 'en');
  assert.equal(i18n.t('session_reconnecting_attempt', { n: 3 }), 'Reconnecting... (attempt 3)');
  assert.equal(i18n.langName({ id: 'infernal', name: 'Infernal' }), 'Infernal');
  assert.equal(i18n.langName('unknown', 'Unknown language'), 'Unknown language');
  assert.equal(i18n.langName({ id: 'custom_123', name: 'Shadow Cant' }), 'Shadow Cant');

  i18n.setLang('uk');
  assert.equal(i18n.getLang(), 'uk');
  assert.equal(i18n.t('session_reconnecting_attempt', { n: 3 }), 'Відновлення з’єднання... (спроба 3)');
  assert.equal(i18n.langName({ id: 'infernal', name: 'Infernal' }), 'Інфернальна');
  assert.equal(i18n.langName('unknown', 'Unknown language'), 'Невідома мова');
  assert.equal(i18n.langName({ id: 'custom_123', name: 'Shadow Cant' }), 'Shadow Cant');
});
