// SPDX-License-Identifier: MIT
'use strict';

// Run with `node --test tests/transfer.test.cjs`; no browser or dependencies needed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const record = (id = 'same', label = 'Example') => ({ id, label, issuer: 'Example', secret: 'JBSWY3DPEHPK3PXP', type: 'totp', algorithm: 'SHA1', digits: 6, period: 30 });
const serialize = value => JSON.parse(JSON.stringify(value));
function environment(){
  const local = {}, session = {}, sync = {}, alarms = new Map();
  let failKey = null, handler;
  const area = store => ({
    async get(keys){
      const result = {};
      for(const key of keys == null ? Object.keys(store) : typeof keys === 'string' ? [keys] : keys)
        if(Object.hasOwn(store, key)) result[key] = serialize(store[key]);
      return result;
    },
    async set(items){
      if(failKey && Object.hasOwn(items, failKey)){ failKey = null; throw new Error('Simulated storage failure'); }
      Object.assign(store, serialize(items));
    },
    async remove(keys){ for(const key of typeof keys === 'string' ? [keys] : keys) delete store[key]; },
  });
  const noopEvent = { addListener(){} };
  const browser = {
    storage: { local: area(local), session: area(session), sync: area(sync), onChanged: noopEvent },
    runtime: { id: 'test-addon', getURL: name => 'moz-extension://test/' + name,
      onMessage: { addListener(fn){ handler = fn; } }, onInstalled: noopEvent, onStartup: noopEvent },
    i18n: { getUILanguage: () => 'de-DE' },
    alarms: { async clear(name){ alarms.delete(name); }, create(name, value){ alarms.set(name, value); }, async get(name){ return alarms.get(name); }, onAlarm: noopEvent },
    tabs: { async query(){ return []; }, onUpdated: noopEvent },
    contextMenus: { async remove(){}, create(){}, onClicked: noopEvent },
  };
  const context = vm.createContext({ browser, console: { info(){} }, crypto: webcrypto, TextEncoder, TextDecoder,
    Uint8Array, Uint8ClampedArray, ArrayBuffer, URL, URLSearchParams, atob, btoa,
    setTimeout, clearTimeout,
    fetch: async url => ({ ok: true, text: async () => read(url.replace('moz-extension://test/', '')) }),
  });
  context.window = context;
  // qr-background.js and autofill-background.js are also module names ending in background.js.
  for(const name of JSON.parse(read('manifest.json')).background.scripts.filter(name => !name.includes('polyfill') && name !== 'background/background.js'))
    vm.runInContext(read(name), context, { filename: name });
  return { local, session, sync, alarms, context, browser,
    fail(key){ failKey = key; },
    call(name, ...args){ context.__args = args; return vm.runInContext(name + '(...__args)', context); },
    route(message, sender = { id: 'test-addon', url: 'moz-extension://test/json-import/json-import.html' }){
      if(!handler) vm.runInContext(read('background/background.js'), context);
      return new Promise(resolve => handler(message, sender, resolve));
    },
  };
}
const plainFile = (accounts, preferences) => JSON.stringify({ format: 'vault2fa-accounts', version: 2, accounts, ...(preferences ? { preferences } : {}) });
async function encryptedFile(env, accounts = [record('file')]){
  const salt = btoa(String.fromCharCode(...webcrypto.getRandomValues(new Uint8Array(16))));
  const key = await env.call('deriveKey', 'file-passphrase', salt);
  return env.call('encryptJson', accounts, key, salt);
}

test('v2 export includes only portable preferences', async () => {
  const e = environment();
  e.local.accounts = [record()];
  e.local.syncSettings = { enabled: true, sessionId: 'group', intervalMinutes: 7, lastUploadedAt: 123 };
  e.local.debugSettings = { enabled: true };
  const exported = await e.call('buildJsonTransferExport');
  assert.equal(exported.version, 2);
  assert.equal(exported.preferences.uiLanguage, 'de-DE');
  assert.equal(exported.preferences.syncSettings.intervalMinutes, 7);
  assert.equal(exported.preferences.syncSettings.lastUploadedAt, undefined);
  assert.equal(exported.preferences.debugSettings, undefined);
});

test('raw arrays, unversioned objects and v1 remain readable; unknown versions fail', async () => {
  const e = environment();
  for(const file of [[record()], { accounts: [record()] }, { version: 1, accounts: [record()] }]){
    const result = await e.call('inspectJsonTransfer', { rawText: JSON.stringify(file) });
    assert.equal(result.count, 1);
  }
  await assert.rejects(e.call('inspectJsonTransfer', { rawText: '{"version":3,"accounts":[]}' }), { code: 'UNSUPPORTED_VERSION' });
  assert.throws(() => e.call('parseJsonImportAccounts', '{"version":3,"accounts":[]}'), { code: 'UNSUPPORTED_VERSION' });
});

test('inspection does not import or apply preferences; malformed entries cannot partially import', async () => {
  const e = environment(); e.local.accounts = [record('local')];
  const before = serialize(e.local);
  await e.call('inspectJsonTransfer', { rawText: plainFile([record()], { uiTheme: 'light' }) });
  assert.deepEqual(e.local, before);
  await assert.rejects(e.call('importJsonTransfer', { mode: 'replace', rawText: plainFile([record(), { label: 'broken' }]) }), { code: 'INVALID_ACCOUNTS' });
  assert.deepEqual(e.local, before);
});

test('merge preserves existing accounts and gives conflicting ids new values', async () => {
  const e = environment(); e.local.accounts = [record()];
  await e.call('importJsonTransfer', { mode: 'merge', rawText: plainFile([record(), record()]) });
  assert.equal(e.local.accounts.length, 3);
  assert.equal(new Set(e.local.accounts.map(a => a.id)).size, 3);
});

test('plaintext replacement preserves local encryption and resets ordering', async () => {
  const e = environment(); e.local.accounts = [record('old')];
  await e.call('enableEncryption', 'local-passphrase');
  const salt = e.local.accountsEncrypted.salt;
  await e.call('importJsonTransfer', { mode: 'replace', rawText: plainFile([record('new')]) });
  assert.equal(e.local.vaultSettings.encryptionEnabled, true);
  assert.equal(e.local.accountsEncrypted.salt, salt);
  assert.equal((await e.call('getLocalAccounts'))[0].id, 'new');
  assert.deepEqual(e.local.accountSettings, { sequence: {} });
});

test('encrypted merge uses file key without replacing the local key', async () => {
  const e = environment(); e.local.accounts = [record('local')];
  await e.call('enableEncryption', 'different-local-passphrase');
  const localSalt = e.local.accountsEncrypted.salt;
  const payload = await encryptedFile(e);
  const text = JSON.stringify({ version: 2, encryptedPayload: payload, preferences: { uiTheme: 'light' } });
  const info = await e.call('inspectJsonTransfer', { rawText: text, passphrase: 'file-passphrase' });
  assert.equal(info.count, 1);
  await e.call('importJsonTransfer', { rawText: text, mode: 'merge', passphrase: 'file-passphrase', applyPreferences: true });
  assert.equal(e.local.accountsEncrypted.salt, localSalt);
  assert.equal((await e.call('getLocalAccounts')).length, 2);
  assert.equal(e.local.uiTheme, 'light');
});

test('wrong file passphrase leaves storage and local unlock state intact', async () => {
  const e = environment(); e.local.accounts = [record('local')];
  const payload = await encryptedFile(e);
  const before = serialize(e.local);
  await assert.rejects(e.call('importJsonTransfer', { rawText: JSON.stringify(payload), mode: 'merge', passphrase: 'wrong' }), { code: 'DECRYPT_FAILED' });
  assert.deepEqual(e.local, before);
});

test('encrypted replacement clears session unlock keys and auto-lock alarm', async () => {
  const e = environment(); e.local.accounts = [record('local')];
  await e.call('enableEncryption', 'local-passphrase');
  e.alarms.set('vaultAutoLock', {});
  const payload = await encryptedFile(e);
  const result = await e.call('importJsonTransfer', { mode: 'replace', rawText: JSON.stringify(payload) });
  assert.equal(result.importedEncrypted, true);
  assert.equal(result.importedCount, null);
  assert.deepEqual(e.local.accounts, []);
  assert.deepEqual(e.session, {});
  assert.equal(e.alarms.has('vaultAutoLock'), false);
  await assert.rejects(e.call('getLocalAccounts'), { code: 'NEED_UNLOCK' });
  await e.call('unlockVault', 'file-passphrase');
  assert.equal((await e.call('getLocalAccounts'))[0].id, 'file');
});

test('plaintext and encrypted merges require a locked local vault to be unlocked', async () => {
  const e = environment(); e.local.accounts = [record()];
  await e.call('enableEncryption', 'local-passphrase'); await e.call('lockVault');
  const before = serialize(e.local);
  await assert.rejects(e.call('importJsonTransfer', { mode: 'replace', rawText: plainFile([record('new')]) }), { code: 'NEED_UNLOCK' });
  const encrypted = await encryptedFile(e);
  await assert.rejects(e.call('importJsonTransfer', { mode: 'merge', rawText: JSON.stringify(encrypted), passphrase: 'file-passphrase' }), { code: 'NEED_UNLOCK' });
  assert.deepEqual(e.local, before);
});

test('preference keep, partial application, unknown keys, and validation', async () => {
  const e = environment(); e.local.uiTheme = 'dark'; e.local.uiLanguage = 'en-US';
  const rawText = plainFile([], { uiTheme: 'light', featureSettings: { autofillEnabled: false }, debugSettings: { enabled: true } });
  await e.call('importJsonTransfer', { mode: 'merge', rawText, applyPreferences: false });
  assert.equal(e.local.uiTheme, 'dark');
  await e.call('importJsonTransfer', { mode: 'merge', rawText, applyPreferences: true });
  assert.equal(e.local.uiTheme, 'light'); assert.equal(e.local.uiLanguage, 'en-US');
  assert.equal(e.local.featureSettings.autofillEnabled, false);
  assert.equal(e.local.featureSettings.rightclickEnabled, true);
  assert.equal(e.local.debugSettings, undefined);
  for(const preferences of [{ uiTheme: 'invalid' }, { syncSettings: { enabled: true, sessionId: '' } }, { featureSettings: { autofillEnabled: 'false' } }])
    await assert.rejects(e.call('importJsonTransfer', { mode: 'merge', rawText: plainFile([], preferences), applyPreferences: true }), { code: 'INVALID_PREFERENCES' });
});

test('a failed preference write restores accounts, preferences, and unlock state', async () => {
  const e = environment(); e.local.accounts = [record('old')]; e.local.uiTheme = 'dark'; e.local.uiLanguage = 'en-US';
  const before = serialize(e.local); e.fail('uiTheme');
  await assert.rejects(e.call('importJsonTransfer', { mode: 'replace', rawText: plainFile([record('new')], { uiTheme: 'light' }), applyPreferences: true }), /Simulated storage failure/);
  assert.deepEqual(e.local, before);
});

test('commits are serialized; merge does not lose concurrent imports', async () => {
  const e = environment(); e.local.accounts = [];
  await Promise.all(['a', 'b'].map(id => e.call('importJsonTransfer', { mode: 'merge', rawText: plainFile([record(id)]) })));
  assert.deepEqual(e.local.accounts.map(a => a.id), ['a', 'b']);
});

test('invalid encrypted header is rejected before replacing the local vault', async () => {
  const e = environment(); e.local.accounts = [record()];
  const payload = await encryptedFile(e); payload.iterations = 1;
  await assert.rejects(e.call('importJsonTransfer', { mode: 'replace', rawText: JSON.stringify(payload) }), { code: 'INVALID_ENCRYPTED_PAYLOAD' });
  assert.equal(e.local.accounts.length, 1);
});

test('sync encrypted replacement uses the same session-cleaning helper', async () => {
  const e = environment(); e.local.accounts = [record('local')];
  await e.call('enableEncryption', 'local-passphrase');
  const payload = await encryptedFile(e);
  e.sync['session:test'] = { version: 1, mode: 'encryptedPayload', chunkCount: 1 };
  e.sync['session:test:chunk:0'] = JSON.stringify(payload);
  await e.call('downloadFromSync', 'test', { allowEncrypted: true });
  assert.deepEqual(e.session, {});
  await assert.rejects(e.call('getLocalAccounts'), { code: 'NEED_UNLOCK' });
});

test('QR import returns summaries and rejects unbound page requests', async () => {
  const e = environment(); e.local.accounts = [];
  const response = await e.call('addAccountsFromQrPayload', { payload: 'otpauth://totp/Test:account?secret=JBSWY3DPEHPK3PXP&issuer=Test' }, { id: 'test-addon', url: 'moz-extension://test/qr/qr.html' });
  assert.equal(response.importedCount, 1);
  assert.equal(response.accounts[0].secret, undefined);
  await assert.rejects(e.call('addAccountsFromQrPayload', { payload: 'anything' }, { url: 'https://example.com', id: 'test-addon' }), /Permission denied/);
});

test('language matching, first-run persistence and existing choice', async () => {
  const e = environment(); const locales = e.context.Vault2FALocales;
  for(const [input, expected] of [['de','de-DE'],['es-MX','es-ES'],['zh-Hant-TW','zh-CN'],['pt-BR','pt-BR'],['pt','pt-PT'],['zz-ZZ','en-US']])
    assert.equal(await locales.matchLocale(input), expected);
  assert.equal(await locales.getPreferredLocaleId(), 'de-DE'); assert.equal(e.local.uiLanguage, 'de-DE');
  e.local.uiLanguage = 'ru-RU'; assert.equal(await locales.getPreferredLocaleId(), 'ru-RU');
});

test('hint alternatives filter empty entries and respect deterministic random boundaries', () => {
  const e = environment(); const pick = e.context.Vault2FALocales.pickHint;
  vm.runInContext('Math.random = () => 0', e.context);
  assert.equal(pick(' | first | | second | '), 'first');
  vm.runInContext('Math.random = () => 0.9999', e.context);
  assert.equal(pick('first|second'), 'second');
  assert.equal(pick('single'), 'single');
  assert.equal(pick(' || ', 'fallback|other'), 'fallback');
});

test('debug redaction never retains file/local passphrases or raw import JSON', () => {
  const e = environment();
  const redacted = e.call('redactSecrets', { passphrase: 'private', filePassphrase: 'private', request: { rawText: 'sensitive', payload: 'otpauth://sensitive' } });
  assert.equal(JSON.stringify(redacted).includes('private'), false);
  assert.equal(JSON.stringify(redacted).includes('sensitive'), false);
});

test('router restricts transfer actions to extension pages', async () => {
  const e = environment();
  const result = await e.route({ action: 'importAccountsFromJson', mode: 'replace', rawText: plainFile([]) }, { id: 'test-addon', url: 'https://example.com' });
  assert.equal(result.code, 'PERMISSION_DENIED');
  assert.equal(e.local.accounts, undefined);
});

test('all language packs contain new page keys and consistent placeholders', async () => {
  const e = environment();
  const extract = (file, name) => {
    const source = read(file);
    const start = source.indexOf('const ' + name + ' = ') + ('const ' + name + ' = ').length;
    return vm.runInNewContext('(' + source.slice(start, source.indexOf('\n};', start) + 2) + ')');
  };
  const fallback = extract('json-import/json-import.js', 'JSON_IMPORT_FALLBACK');
  const placeholders = value => [...String(value).matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort().join(',');
  for(const locale of read('locales/lang.conf').trim().split(/\r?\n/)){
    const section = await e.context.Vault2FALocales.getSection('json-import', locale);
    for(const key of Object.keys(fallback)){
      assert.ok(section[key], locale + ': missing ' + key);
      assert.equal(placeholders(section[key]), placeholders(fallback[key]), locale + ': placeholders for ' + key);
    }
    const qr = await e.context.Vault2FALocales.getSection('qr-scanner', locale);
    assert.ok(qr.closeBtn); assert.ok(qr.hint.includes('|'));
  }
});

// A minimal DOM harness verifies page state transitions without launching a browser.
function importPage(env){
  const nodes = new Map();
  for(const match of read('json-import/json-import.html').matchAll(/<(\w+)\b([^>]*\bid="([^"]+)"[^>]*)>/g)){
    const attrs = match[2], id = match[3];
    const classes = new Set();
    nodes.set(id, { id, tagName: match[1].toUpperCase(), value: /value="([^"]*)"/.exec(attrs)?.[1] || '',
      type: /type="([^"]*)"/.exec(attrs)?.[1], name: /name="([^"]*)"/.exec(attrs)?.[1],
      hidden: /\bhidden\b/.test(attrs), checked: /\bchecked\b/.test(attrs), disabled: false,
      textContent: '', dataset: { i18n: /data-i18n="([^"]*)"/.exec(attrs)?.[1] },
      classList: { add(value){ classes.add(value); }, remove(value){ classes.delete(value); }, contains(value){ return classes.has(value); } },
      addEventListener(){},
    });
  }
  const select = query => {
    if(query === 'input,button') return [...nodes.values()].filter(el => ['INPUT','BUTTON'].includes(el.tagName));
    if(query === '[data-i18n]') return [...nodes.values()].filter(el => el.dataset.i18n);
    if(query === 'input[name="importMode"]') return [nodes.get('modeMerge'), nodes.get('modeReplace')];
    if(query === 'input[name="preferences"]') return [nodes.get('preferencesKeep'), nodes.get('preferencesReplace')];
    throw new Error('Unhandled selector ' + query);
  };
  const pageBrowser = { ...env.browser, runtime: { ...env.browser.runtime, sendMessage: message => env.route(message) } };
  const context = vm.createContext({ browser: pageBrowser, console, matchMedia: () => ({ matches: false, addEventListener(){} }),
    document: { getElementById: id => nodes.get(id), querySelectorAll: select,
      querySelector: () => nodes.get(nodes.get('modeReplace').checked ? 'modeReplace' : 'modeMerge'),
      documentElement: { dataset: {} }, title: '' },
    window: { Vault2FALocales: env.context.Vault2FALocales, addEventListener(){} },
  });
  vm.runInContext(read('json-import/json-import.js'), context);
  return { nodes, context,
    run(code){ return vm.runInContext(code, context); },
    async choose(rawText, name = 'test.json'){ context.__file = { name, type: 'application/json', async text(){ return rawText; } }; await vm.runInContext('chooseFile(__file)', context); },
  };
}

test('import page reviews before writing, and hint stays stable during re-render', async () => {
  const e = environment(); e.local.uiLanguage = 'en-US'; e.local.accounts = [record('old')];
  const page = importPage(e); await page.run('localeReady');
  const hint = page.nodes.get('pageHint').textContent;
  await page.choose(plainFile([record('new')], { uiTheme: 'light' }));
  assert.equal(e.local.accounts.length, 1);
  assert.equal(page.nodes.get('review').hidden, false);
  assert.equal(page.nodes.get('confirmImport').disabled, false);
  await page.run('applyPreferences()');
  assert.equal(page.nodes.get('pageHint').textContent, hint);
  await page.run('confirmImport()');
  assert.equal(e.local.accounts.length, 2);
  assert.equal(e.local.uiTheme, undefined);
  assert.equal(page.nodes.get('review').hidden, true);
  assert.equal(page.nodes.get('result').classList.contains('show'), true);
});

test('encrypted page import cannot merge before successful decryption; cancel clears transient secrets', async () => {
  const e = environment(); e.local.uiLanguage = 'en-US'; e.local.accounts = [record('local')];
  const payload = await encryptedFile(e);
  const page = importPage(e); await page.run('localeReady');
  await page.choose(JSON.stringify(payload));
  assert.equal(page.nodes.get('confirmImport').disabled, true);
  page.nodes.get('filePassphrase').value = 'wrong'; await page.run('decryptFile()');
  assert.equal(page.nodes.get('confirmImport').disabled, true);
  assert.equal(e.local.accounts.length, 1);
  page.nodes.get('filePassphrase').value = 'file-passphrase'; await page.run('decryptFile()');
  assert.equal(page.nodes.get('confirmImport').disabled, false);
  assert.equal(page.nodes.get('filePassphrase').value, '');
  assert.equal(page.nodes.get('fileDecrypt').hidden, true);
  page.run('reset()');
  assert.equal(page.run('pending'), null);
  assert.equal(e.local.accounts.length, 1);
});

test('import page switches encrypted replacement to no-passphrase confirmation', async () => {
  const e = environment(); e.local.uiLanguage = 'en-US';
  const page = importPage(e); await page.run('localeReady');
  await page.choose(JSON.stringify(await encryptedFile(e)));
  page.nodes.get('modeReplace').checked = true;
  page.run('render()');
  assert.equal(page.nodes.get('fileDecrypt').hidden, true);
  assert.equal(page.nodes.get('confirmImport').disabled, false);
  await page.run('confirmImport()');
  assert.equal(e.local.vaultSettings.encryptionEnabled, true);
  assert.equal((await e.call('getVaultStatus')).unlocked, false);
});

test('Firefox and Chromium load the transfer module before the router', () => {
  const firefox = JSON.parse(read('manifest.json')).background.scripts;
  assert.ok(firefox.indexOf('background/json-transfer.js') < firefox.indexOf('background/background.js'));
  const chromium = read('background/service-worker.js');
  assert.ok(chromium.indexOf("'json-transfer.js'") < chromium.indexOf("'background.js'"));
  for(const manifest of ['manifest.json', 'manifest.chromium.json']){
    const resources = JSON.parse(read(manifest)).web_accessible_resources[0].resources;
    assert.ok(resources.includes('locales/lang.conf'));
  }
});

function qrPixels(text, invert = false){
  const element = { childNodes: [{ offsetWidth: 256, offsetHeight: 256, style: {} }] };
  const context = vm.createContext({ navigator: { userAgent: 'test' },
    document: { documentElement: { tagName: 'html' }, createElement: () => ({ style: {} }) } });
  context.window = context;
  vm.runInContext(read('third-party/qrcode.min.js'), context);
  const code = new context.QRCode(element, { text, width: 256, height: 256 })._oQRCode;
  const scale = 6, margin = 4, count = code.getModuleCount();
  const size = (count + margin * 2) * scale;
  const data = new Uint8ClampedArray(size * size * 4);
  for(let y = 0; y < size; y++) for(let x = 0; x < size; x++){
    const row = Math.floor(y / scale) - margin, col = Math.floor(x / scale) - margin;
    let dark = row >= 0 && row < count && col >= 0 && col < count && code.isDark(row, col);
    if(invert) dark = !dark;
    const i = (y * size + x) * 4;
    data[i] = data[i + 1] = data[i + 2] = dark ? 0 : 255; data[i + 3] = 255;
  }
  return { width: size, height: size, data };
}

test('shared decoder reads normal and inverted OTP QR pixels using the vendored libraries', async () => {
  const payload = 'otpauth://totp/Test:sample?secret=JBSWY3DPEHPK3PXP&issuer=Test';
  for(const invert of [false, true]){
    const fixture = qrPixels(payload, invert);
    const context = vm.createContext({ crypto: webcrypto, Uint8ClampedArray,
      document: { createElement: () => ({ getContext: () => ({ drawImage(){}, getImageData: () => fixture }) }) },
      createImageBitmap: async () => ({ width: fixture.width, height: fixture.height, close(){} }),
    });
    context.window = context;
    vm.runInContext(read('third-party/jsQR.js'), context);
    vm.runInContext(read('qr/decoder.js'), context);
    assert.equal(await context.Vault2FAQrDecoder.decodeQrText({}), payload);
  }
});

test('context QR capabilities enforce tab, frame, expiry, and feature settings', async () => {
  const e = environment();
  vm.runInContext("contextQrRequests.set('ticket', { tabId: 5, frameId: 2, expires: Date.now() + 10000, imageUrl: 'https://example.com/qr.png' })", e.context);
  const sender = { id: 'test-addon', tab: { id: 5 }, frameId: 2 };
  assert.equal((await e.call('authorizeContextQr', { token: 'ticket' }, sender)).tabId, 5);
  await assert.rejects(e.call('authorizeContextQr', { token: 'ticket' }, { ...sender, frameId: 0 }), /permission denied/);
  e.local.featureSettings = { rightclickEnabled: false };
  await assert.rejects(e.call('authorizeContextQr', { token: 'ticket' }, sender), /permission denied/);
  e.local.featureSettings.rightclickEnabled = true;
  vm.runInContext("contextQrRequests.get('ticket').expires = 0", e.context);
  await assert.rejects(e.call('authorizeContextQr', { token: 'ticket' }, sender), /expired/);
});


test('Chinese translations omit terminal full stops in paragraphs and hint alternatives', () => {
  for(const line of read('locales/zh-CN.lang').split(/\r?\n/)){
    if(!line.includes('=')) continue;
    const value = line.slice(line.indexOf('=') + 1);
    for(const part of value.split(/\||\\n/)) assert.equal(part.trim().endsWith('。'), false, line);
  }
});

test('in-page QR popup follows its image below and stays inside horizontal viewport edges', async () => {
  let listener;
  const events = {}, frames = [], elements = [];
  let bounds = { left: 180, top: 150, bottom: 230, width: 100, height: 80 };
  const image = { tagName: 'IMG', src: 'https://example.com/qr.png', currentSrc: 'https://example.com/qr.png',
    isConnected: true, matches: () => true, getBoundingClientRect: () => bounds };
  const other = { ...image, matches: () => false, getBoundingClientRect: () => ({ ...bounds, bottom: 999 }) };
  const element = () => {
    const node = { style: {}, dataset: {}, append(){}, replaceChildren(){}, setAttribute(){},
      addEventListener(){}, getBoundingClientRect: () => ({ width: 320 }), remove(){ this.removed = true; } };
    elements.push(node); return node;
  };
  const context = vm.createContext({
    innerHeight: 600, scrollY: 120, scrollX: 10,
    document: { images: [other, image], documentElement: { clientWidth: 400, append(){} },
      createElement: element, createTextNode: text => ({ textContent: text }), addEventListener(){} },
    browser: { runtime: { onMessage: { addListener(fn){ listener = fn; } } },
      storage: { local: { async get(){ return {}; } }, onChanged: { addListener(){} } } },
    Vault2FALocales: { async getPreferredLocaleId(){ return 'en-US'; }, async getSection(){ return {}; } },
    matchMedia: () => ({ matches: false, addEventListener(){} }),
    addEventListener: (event, handler) => { events[event] = handler; },
    requestAnimationFrame: callback => { frames.push(callback); return frames.length; }, cancelAnimationFrame(){},
    fetch: () => new Promise(() => {}),
  });
  context.window = context;
  vm.runInContext(read('qr/inpage-qr.js'), context);
  listener({ action: 'openInpageQrScanner', imageUrl: image.src, token: 'ticket' });
  const popup = elements.find(node => node.id === 'vault2fa-inpage-qr');
  assert.equal(popup.style.top, '358px');
  assert.equal(popup.style.left, '82px');
  await new Promise(resolve => setImmediate(resolve));
  bounds = { ...bounds, left: -20, bottom: 350 };
  context.scrollY = 100;
  events.scroll(); frames.shift()();
  assert.equal(popup.style.top, '458px');
  assert.equal(popup.style.left, '18px');
  image.isConnected = false;
  events.resize(); frames.shift()();
  assert.equal(popup.removed, true);
});


test('file decryption and local unlock each hide only their completed input section', async () => {
  const e = environment(); e.local.uiLanguage = 'en-US'; e.local.accounts = [record('local')];
  await e.call('enableEncryption', 'local-passphrase');
  await e.call('lockVault');
  const page = importPage(e); await page.run('localeReady');
  await page.choose(JSON.stringify(await encryptedFile(e)));
  assert.equal(page.nodes.get('fileDecrypt').hidden, false);
  assert.equal(page.nodes.get('localUnlock').hidden, false);
  page.nodes.get('filePassphrase').value = 'wrong';
  await page.run('decryptFile()');
  assert.equal(page.nodes.get('fileDecrypt').hidden, false);
  page.nodes.get('filePassphrase').value = 'file-passphrase';
  await page.run('decryptFile()');
  assert.equal(page.nodes.get('fileDecrypt').hidden, true);
  assert.equal(page.nodes.get('localUnlock').hidden, false);
  assert.equal(page.nodes.get('confirmImport').disabled, true);
  page.nodes.get('localPassphrase').value = 'local-passphrase';
  await page.run('unlockLocal()');
  assert.equal(page.nodes.get('fileDecrypt').hidden, true);
  assert.equal(page.nodes.get('localUnlock').hidden, true);
  assert.equal(page.nodes.get('confirmImport').disabled, false);
});


test('enabled debug correlates page/backend import events without recording secrets or preferences values', async () => {
  const e = environment(); e.local.uiLanguage = 'en-US'; e.local.accounts = [record('local')];
  e.local.debugSettings = { enabled: true };
  await e.call('enableEncryption', 'private-local-phrase');
  await e.call('lockVault');
  const encryptedPayload = await encryptedFile(e, [record('file', 'private-account-label')]);
  const rawText = JSON.stringify({ version: 2, encryptedPayload, preferences: {
    syncSettings: { enabled: false, sessionId: 'private-sync-id' }, uiTheme: 'light',
  } });
  const page = importPage(e); await page.run('localeReady');
  await page.choose(rawText, 'private-filename.json');
  page.nodes.get('filePassphrase').value = 'wrong-private-phrase';
  await page.run('decryptFile()');
  page.nodes.get('filePassphrase').value = 'file-passphrase';
  await page.run('decryptFile()');
  page.nodes.get('localPassphrase').value = 'private-local-phrase';
  await page.run('unlockLocal()');
  page.nodes.get('preferencesReplace').checked = true;
  await page.run('confirmImport()');
  const log = await e.call('getDebugLogText');
  for(const event of ['Review ready', 'File decryption failed', 'File decryption completed',
    'Local vault unlock completed', 'Import confirmed', 'Import completed',
    'Import plan validated', 'Account persistence completed', 'Preference application completed', 'Commit completed'])
    assert.ok(log.includes(event), event);
  const pageLine = log.split('\n').find(line => line.includes('Review ready'));
  const trace = JSON.parse(pageLine.slice(pageLine.indexOf('{'))).traceId;
  assert.ok(trace);
  const backendLine = log.split('\n').find(line => line.includes('JSON import backend: Commit completed'));
  assert.equal(JSON.parse(backendLine.slice(backendLine.indexOf('{'))).traceId, trace);
  for(const secret of ['private-local-phrase', 'file-passphrase', 'wrong-private-phrase',
    'private-account-label', 'private-sync-id', 'private-filename', 'JBSWY3DPEHPK3PXP', encryptedPayload.data, rawText])
    assert.equal(log.includes(secret), false, 'Sensitive content leaked: ' + secret.slice(0, 24));
});

test('debug records failed import stage and successful rollback', async () => {
  const e = environment(); e.local.uiLanguage = 'en-US'; e.local.debugSettings = { enabled: true };
  e.local.accounts = [record('original')];
  e.fail('uiTheme');
  await assert.rejects(e.call('importJsonTransfer', { traceId: 'rollback-test', mode: 'replace',
    rawText: plainFile([record('new')], { uiTheme: 'light' }), applyPreferences: true }), /Simulated storage failure/);
  const log = await e.call('getDebugLogText');
  assert.ok(log.includes('Rollback started'));
  assert.ok(log.includes('Rollback completed'));
  assert.ok(log.includes('Commit failed'));
  assert.ok(log.includes('"stage":"preferences_write"'));
  assert.ok(log.includes('"rollback":"completed"'));
  assert.equal(e.local.accounts[0].id, 'original');
});

test('untrusted JSON error details do not enter the generic router error log', async () => {
  const e = environment(); e.local.debugSettings = { enabled: true };
  const response = await e.route({ action: 'inspectJsonImport', traceId: 'invalid-version',
    rawText: JSON.stringify({ version: 'private-version-content', accounts: [] }) });
  assert.equal(response.code, 'UNSUPPORTED_VERSION');
  const log = await e.call('getDebugLogText');
  assert.ok(log.includes('Inspection failed'));
  assert.ok(log.includes('UNSUPPORTED_VERSION'));
  assert.equal(log.includes('private-version-content'), false);
});

test('debug stays silent when disabled and logger failures cannot block page imports or responses', async () => {
  const e = environment(); e.local.uiLanguage = 'en-US';
  await e.call('importJsonTransfer', { mode: 'merge', rawText: plainFile([record('silent')]) });
  assert.equal(e.local.debugInfoLog, undefined);
  e.local.debugSettings = { enabled: true };
  vm.runInContext("appendDebugInfo = async () => { throw new Error('Log storage unavailable'); }", e.context);
  const page = importPage(e); await page.run('localeReady');
  await page.choose(plainFile([record('logged-failure')]));
  await page.run('confirmImport()');
  assert.equal(e.local.accounts.length, 2);
  assert.equal(page.nodes.get('result').classList.contains('show'), true);
  const rejected = await e.route({ action: 'inspectJsonImport', rawText: 'broken json' });
  assert.equal(rejected.code, 'INVALID_JSON');
});

test('concurrent debug appends retain every event', async () => {
  const e = environment(); e.local.debugSettings = { enabled: true };
  await Promise.all(Array.from({ length: 12 }, (_, index) => e.call('appendDebugInfo', 'Concurrent event ' + index)));
  const lines = (await e.call('getDebugLogText')).trim().split('\n');
  assert.equal(lines.length, 12);
  for(let index = 0; index < 12; index++) assert.ok(lines[index].endsWith('Concurrent event ' + index));
});


test('debug distinguishes rollback failure from the original write failure', async () => {
  const e = environment(); e.local.uiLanguage = 'en-US'; e.local.uiTheme = 'dark';
  e.local.debugSettings = { enabled: true }; e.local.accounts = [record('old')];
  const originalSet = e.browser.storage.local.set;
  e.browser.storage.local.set = async items => {
    if(Object.hasOwn(items, 'uiTheme')) throw new Error('Preference storage unavailable');
    return originalSet(items);
  };
  await assert.rejects(e.call('importJsonTransfer', { mode: 'replace', traceId: 'rollback-failure',
    rawText: plainFile([record('new')], { uiTheme: 'light' }), applyPreferences: true }), /Preference storage unavailable/);
  const log = await e.call('getDebugLogText');
  assert.ok(log.includes('Rollback started'));
  assert.ok(log.includes('Rollback failed'));
  assert.ok(log.includes('"rollback":"failed"'));
  assert.equal(log.includes('Rollback completed'), false);
});


test('encrypted JSON export does not decrypt or emit a plaintext account array', async () => {
  const e = environment(); e.local.uiLanguage = 'en-US'; e.local.accounts = [record('encrypted')];
  await e.call('enableEncryption', 'export-passphrase');
  const encryptedPayload = serialize(e.local.accountsEncrypted);
  await e.call('lockVault');
  vm.runInContext("getLocalAccounts = async () => { throw new Error('Unexpected plaintext access'); }", e.context);
  const exported = await e.call('buildJsonTransferExport', { encrypted: true });
  assert.equal(exported.version, 2);
  assert.equal(exported.accounts, undefined);
  assert.deepEqual(serialize(exported.encryptedPayload), encryptedPayload);
  assert.equal(exported.preferences.uiLanguage, 'en-US');
});

test('invalid encrypted exports fail instead of falling back to plaintext', async () => {
  const e = environment(); e.local.vaultSettings = { encryptionEnabled: true };
  e.local.accountsEncrypted = { broken: true };
  await assert.rejects(e.call('buildJsonTransferExport', { encrypted: true }), { code: 'INVALID_ENCRYPTED_PAYLOAD' });
});

test('explicit null preferences or encrypted payloads are rejected before import', async () => {
  const e = environment(); e.local.accounts = [record('keep')];
  for(const file of [{ version: 2, accounts: [], preferences: null }, { version: 2, encryptedPayload: null }]){
    await assert.rejects(e.call('inspectJsonTransfer', { rawText: JSON.stringify(file) }));
    await assert.rejects(e.call('importJsonTransfer', { mode: 'replace', rawText: JSON.stringify(file) }));
  }
  assert.equal(e.local.accounts[0].id, 'keep');
});

test('JSON and QR imports share a queue and retain both concurrent additions', async () => {
  const e = environment(); e.local.uiLanguage = 'en-US'; e.local.accounts = [];
  await Promise.all([
    e.call('importJsonTransfer', { mode: 'merge', rawText: plainFile([record('json')]) }),
    e.call('addAccountsFromQrPayload', { payload: 'otpauth://totp/QR:qr?secret=JBSWY3DPEHPK3PXP&issuer=QR' },
      { id: 'test-addon', url: 'moz-extension://test/qr/qr.html' }),
  ]);
  assert.equal(e.local.accounts.length, 2);
  assert.equal(e.local.accounts[0].id, 'json');
  assert.equal(e.local.accounts[1].label, 'qr');
});

function contextTicket(e, token = 'ticket'){
  e.context.__ticket = token;
  vm.runInContext("contextQrRequests.set(__ticket, { tabId: 5, frameId: 2, expires: Date.now() + 10000 })", e.context);
  return { id: 'test-addon', tab: { id: 5 }, frameId: 2 };
}
const contextQrMessage = () => ({ token: 'ticket', payload: 'otpauth://totp/QR:qr?secret=JBSWY3DPEHPK3PXP&issuer=QR' });

test('QR ticket remains retryable after storage failure and is consumed after success', async () => {
  const e = environment(); e.local.accounts = []; const sender = contextTicket(e);
  e.fail('accounts');
  await assert.rejects(e.call('addAccountsFromQrPayload', contextQrMessage(), sender), /Simulated storage failure/);
  await e.call('authorizeContextQr', { token: 'ticket' }, sender);
  await e.call('addAccountsFromQrPayload', contextQrMessage(), sender);
  assert.equal(e.local.accounts.length, 1);
  await assert.rejects(e.call('authorizeContextQr', { token: 'ticket' }, sender), /permission denied/);
});

test('duplicate concurrent QR ticket submissions can import only once', async () => {
  const e = environment(); e.local.accounts = []; const sender = contextTicket(e);
  const results = await Promise.allSettled([
    e.call('addAccountsFromQrPayload', contextQrMessage(), sender),
    e.call('addAccountsFromQrPayload', contextQrMessage(), sender),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(e.local.accounts.length, 1);
});

test('cancelling an in-page QR popup invalidates its queued import', async () => {
  const e = environment(); e.local.accounts = []; const sender = contextTicket(e);
  let release;
  e.context.__blocker = () => new Promise(resolve => { release = resolve; });
  const blocker = e.call('queueVaultOperation', e.context.__blocker);
  await new Promise(resolve => setImmediate(resolve));
  const queued = e.call('addAccountsFromQrPayload', contextQrMessage(), sender);
  e.call('cancelContextQr', { token: 'ticket' }, sender);
  release(); await blocker;
  await assert.rejects(queued, /permission denied/);
  assert.equal(e.local.accounts.length, 0);
});

test('restoring auto-lock scheduling retains the original unlock deadline', async () => {
  const e = environment(); e.local.accounts = [record()];
  await e.call('enableEncryption', 'timer-passphrase');
  const unlockedAt = Date.now() - 5 * 60000;
  e.local.vaultSettings.autoLockEnabled = true;
  e.local.vaultSettings.autoLockMinutes = 15;
  e.local.vaultSettings.lastUnlockedAt = unlockedAt;
  await e.call('scheduleVaultAutoLock');
  assert.equal(e.alarms.get('vaultAutoLock').when, unlockedAt + 15 * 60000);
});

test('re-injecting i18n retains its existing namespace and caches', () => {
  const e = environment(); const locales = e.context.Vault2FALocales;
  vm.runInContext(read('locales/i18n.js'), e.context);
  assert.equal(e.context.Vault2FALocales, locales);
});


test('JSON import refreshes injection once after accounts and preferences are ready', async () => {
  const e = environment(); e.local.uiLanguage = 'en-US'; e.local.accounts = [];
  const snapshots = [];
  e.browser.tabs.query = async () => { snapshots.push({ count: e.local.accounts.length, theme: e.local.uiTheme }); return []; };
  await e.call('importJsonTransfer', { mode: 'merge', applyPreferences: true,
    rawText: plainFile([record('new')], { uiTheme: 'light' }) });
  assert.deepEqual(snapshots, [{ count: 1, theme: 'light' }]);
});

test('a successful import still displays success when its subsequent UI preference reload fails', async () => {
  const e = environment(); e.local.uiLanguage = 'en-US'; e.local.accounts = [];
  const page = importPage(e); await page.run('localeReady');
  await page.choose(plainFile([record('new')]));
  page.run("applyPreferences = async () => { throw new Error('Locale refresh unavailable'); }");
  await page.run('confirmImport()');
  assert.equal(e.local.accounts.length, 1);
  assert.equal(page.nodes.get('result').classList.contains('show'), true);
  assert.equal(page.nodes.get('err').classList.contains('show'), false);
});


test('an older QR initialization failure cannot overwrite a newer scan status', async () => {
  let listener, rejectFirst;
  let localeLoads = 0;
  const nodes = [], sent = [];
  const context = vm.createContext({
    document: { images: [], documentElement: { append(){} }, addEventListener(){},
      createTextNode: text => ({ textContent: text }),
      createElement: () => {
        const node = { style: {}, dataset: {}, append(){}, replaceChildren(){}, addEventListener(){},
          setAttribute(key, value){ this[key] = value; } };
        nodes.push(node); return node;
      } },
    browser: { runtime: { onMessage: { addListener(fn){ listener = fn; } },
      async sendMessage(message){ sent.push(message); return { success: true }; } },
      storage: { local: { async get(){ return {}; } }, onChanged: { addListener(){} } } },
    Vault2FALocales: { async getPreferredLocaleId(){ return 'en-US'; },
      getSection(){ return ++localeLoads === 1 ? new Promise((resolve, reject) => { rejectFirst = reject; }) : Promise.resolve({}); } },
    matchMedia: () => ({ matches: false, addEventListener(){} }), addEventListener(){},
    fetch: () => new Promise(() => {}),
  });
  context.window = context;
  vm.runInContext(read('qr/inpage-qr.js'), context);
  listener({ action: 'openInpageQrScanner', imageUrl: 'https://example.com/first.png', token: 'first' });
  await new Promise(resolve => setImmediate(resolve));
  listener({ action: 'openInpageQrScanner', imageUrl: 'https://example.com/second.png', token: 'second' });
  await new Promise(resolve => setImmediate(resolve));
  rejectFirst(new Error('Old locale load failed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(nodes.find(node => node.role === 'status').textContent, 'Loading image from web page…');
  assert.deepEqual(serialize(sent), [{ action: 'cancelContextQr', token: 'first' }]);
});
