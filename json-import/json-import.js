// SPDX-License-Identifier: MIT
'use strict';

const JSON_IMPORT_FALLBACK = {
  titleSuffix: ' — JSON Import',
  dzTitle: 'Drop a JSON file here',
  dzSub: 'or click to choose a file',
  waiting: 'Waiting for a JSON file…',
  resultSub: 'Accounts imported — you can close this tab.',
  resultEncryptedSub: 'Encrypted data imported. Vault is now locked.',
  invalidJson: 'Invalid JSON file.',
  missingAccounts: 'JSON must be an account array or contain an accounts array.',
  notJsonFile: 'Please choose a JSON file.',
  importing: 'Importing…',
  importFailed: 'Import failed: ',
  importedSummary: '{count} account(s) imported.',

  confirmTitle: "Review Import",
  fileSummary: "File: {name} · Format: {version}",
  legacyFormat: "Legacy",
  accountCount: "Accounts: {count}",
  encryptedAccountCount: "Account count is available after decryption.",
  importModeLabel: "Import Mode",
  importModeMerge: "Add to existing accounts",
  importModeReplace: "Replace existing accounts",
  mergeHint: "Keep existing accounts and add accounts from this file.",
  replaceHint: "Replace all local accounts with accounts from this file.",
  encryptedReplaceHint: "Replace the local vault with this encrypted file and lock it. The file’s passphrase will be required to unlock it.",
  preferencesLabel: "Preferences",
  preferencesKeep: "Keep local preferences",
  preferencesReplace: "Use preferences from this file",
  preferencesReplaceHint: "Apply the language, sync, permission, and theme settings included in this file.",
  preferencesUnavailable: "This file does not contain preferences.",
  filePassphraseLabel: "File Passphrase",
  filePassphrasePlaceholder: "Enter the passphrase used to encrypt this file",
  decryptBtn: "Decrypt File",
  decrypting: "Decrypting…",
  decryptSuccess: "File decrypted. Review the options, then confirm the import.",
  decryptFailed: "Could not decrypt the file. Check its passphrase and try again.",
  localUnlockHint: "Unlock the local vault before importing these accounts.",
  localPassphraseLabel: "Local Vault Passphrase",
  unlockLocalBtn: "Unlock Local Vault",
  localUnlockFailed: "Could not unlock the local vault. Check its passphrase and try again.",
  confirmImportBtn: "Confirm Import",
  cancelImportBtn: "Cancel",
  unsupportedVersion: "Unsupported JSON format version: {version}.",
  invalidPreferences: "The file contains invalid preferences.",
  invalidEncryptedPayload: "The encrypted data is invalid or uses an unsupported format.",
  preferencesApplied: "Preferences from the file were applied.",
  preferencesKept: "Local preferences were kept.",
  invalidAccounts: "The file contains an invalid account.",
  hint: "Supports Vault2FA JSON v1 and v2 exports, legacy encrypted exports, account arrays, and objects containing an accounts array.|Review the import mode and preferences before confirming.",
  lockedHint: "Unlock the local vault on this page, then continue.",
};

const byId = id => document.getElementById(id);
let lang = 'en-US';
let translations = {};
let theme = 'auto';
let hintLanguage = '';
let pending = null;
let generation = 0;
let busy = false;
let completed = null;
let traceId = null;
const t = key => translations[key] || JSON_IMPORT_FALLBACK[key] || key;
const fmt = (key, values = {}) => String(t(key)).replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? ''));
const mode = () => document.querySelector('input[name="importMode"]:checked').value;

// Log only deliberate metadata; file contents, account records and user inputs stay out.
async function debugInfo(event, details = {}){
  try {
    await browser.runtime.sendMessage({ action: 'appendDebugInfo', message: 'JSON import page: ' + event,
      context: { source: 'json-import-page', traceId, ...details } });
  } catch (_) { /* A logging failure must never block the import UI. */ }
}
function debugError(error){
  const errorCode = error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
    ? error.code : 'UNKNOWN_ERROR';
  return { errorCode };
}
function reviewDetails(){
  return {
    version: pending ? pending.version : null, encrypted: !!(pending && pending.encrypted),
    accountCount: pending ? pending.count : null, mode: mode(),
    applyPreferences: !!(pending && pending.hasPreferences && byId('preferencesReplace').checked),
    fileDecrypted: !!(pending && pending.passphrase), localLocked: !!(pending && pending.localLocked),
  };
}
async function request(message){
  const response = await browser.runtime.sendMessage({ ...message, traceId });
  if(!response || response.success === false) throw Object.assign(new Error(response && response.error || 'Request failed.'), { code: response && response.code });
  return response;
}
function showError(error){
  const keys = { INVALID_JSON: 'invalidJson', MISSING_ACCOUNTS: 'missingAccounts',
    INVALID_ACCOUNTS: 'invalidAccounts', DECRYPT_FAILED: 'decryptFailed', LOCAL_UNLOCK_FAILED: 'localUnlockFailed', NOT_JSON: 'notJsonFile',
    INVALID_PREFERENCES: 'invalidPreferences', INVALID_ENCRYPTED_PAYLOAD: 'invalidEncryptedPayload', NEED_UNLOCK: 'lockedHint' };
  byId('err').textContent = error.code === 'UNSUPPORTED_VERSION'
    ? fmt('unsupportedVersion', { version: error.message })
    : t(keys[error.code] || 'importFailed') + (keys[error.code] ? '' : error.message);
  byId('err').classList.add('show');
  byId('status').textContent = '';
}
function clearError(){ byId('err').classList.remove('show'); byId('err').textContent = ''; }
function applyTheme(){
  const light = theme === 'light' || (theme === 'auto' && matchMedia('(prefers-color-scheme: light)').matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
}
function render(){
  const file = pending;
  byId('review').hidden = !file;
  if(!file) return;
  const encryptedMerge = file.encrypted && mode() === 'merge';
  byId('fileSummary').textContent = fmt('fileSummary', { name: file.name, version: file.version || t('legacyFormat') });
  byId('accountCount').textContent = file.count === null ? t('encryptedAccountCount') : fmt('accountCount', { count: file.count });
  byId('modeHint').textContent = t(mode() === 'merge' ? 'mergeHint' : file.encrypted ? 'encryptedReplaceHint' : 'replaceHint');
  byId('preferencesOptions').hidden = !file.hasPreferences;
  byId('preferencesHint').textContent = t(file.hasPreferences ? 'preferencesReplaceHint' : 'preferencesUnavailable');
  byId('fileDecrypt').hidden = !encryptedMerge || !!file.passphrase;
  byId('localUnlock').hidden = !(file.localLocked && ! (file.encrypted && mode() === 'replace'));
  byId('confirmImport').disabled = busy || (encryptedMerge && !file.passphrase)
    || (file.localLocked && !(file.encrypted && mode() === 'replace'));
}
function setBusy(value){
  busy = value;
  // Freeze all controls during async work, including choosing another file.
  document.querySelectorAll('input,button').forEach(el => { el.disabled = value; });
  render();
}
async function applyPreferences(){
  const settings = await browser.storage.local.get('uiTheme');
  theme = settings.uiTheme || 'auto';
  const nextLanguage = await window.Vault2FALocales.getPreferredLocaleId();
  translations = await window.Vault2FALocales.getSection('json-import', nextLanguage);
  lang = nextLanguage;
  document.documentElement.lang = lang;
  document.title = 'Vault 2FA' + t('titleSuffix');
  byId('pageTitle').textContent = document.title;
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  byId('filePassphrase').placeholder = t('filePassphrasePlaceholder');
  if(hintLanguage !== lang){
    byId('pageHint').textContent = window.Vault2FALocales.pickHint(t('hint'), JSON_IMPORT_FALLBACK.hint);
    hintLanguage = lang;
  }
  if(!pending && !completed) byId('status').textContent = t('waiting');
  if(completed) renderResult();
  render();
  applyTheme();
}
function reset(reason = 'cancelled'){
  if(pending || completed) void debugInfo('Review cleared', { reason, hadPending: !!pending, hadCompleted: !!completed });
  traceId = null;
  generation++;
  pending = null;
  completed = null;
  byId('filePassphrase').value = '';
  byId('localPassphrase').value = '';
  byId('fileInput').value = '';
  byId('result').classList.remove('show');
  byId('status').textContent = t('waiting');
  clearError();
  render();
}
async function chooseFile(file, source = 'file_picker'){
  if(busy || !file) return;
  reset('file_replaced');
  traceId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  const startedAt = Date.now();
  void debugInfo('File selected', { selectionSource: source, fileSize: Number.isFinite(file.size) ? file.size : null, jsonExtension: /\.json$/i.test(file.name || '') });
  const current = generation;
  if(!/\.json$/i.test(file.name || '') && !/json/i.test(file.type || '')){
    void debugInfo('File rejected', { errorCode: 'NOT_JSON' });
    showError({ code: 'NOT_JSON' });
    return;
  }
  setBusy(true);
  try {
    const rawText = await file.text();
    await debugInfo('File read completed', { textLength: rawText.length });
    const info = await request({ action: 'inspectJsonImport', rawText });
    const vault = await request({ action: 'getVaultStatus' });
    if(current !== generation) return;
    pending = Object.assign(info, { rawText, name: file.name, passphrase: '', localLocked: vault.encryptionEnabled && !vault.unlocked });
    byId('modeMerge').checked = true;
    byId('preferencesKeep').checked = true;
    byId('status').textContent = '';
    await debugInfo('Review ready', { ...reviewDetails(), elapsedMs: Date.now() - startedAt });
  } catch(error){
    await debugInfo('File inspection failed', { ...debugError(error), elapsedMs: Date.now() - startedAt });
    if(current === generation) showError(error);
  }
  finally { setBusy(false); }
}
async function decryptFile(){
  if(busy || !pending) return;
  clearError();
  setBusy(true);
  byId('status').textContent = t('decrypting');
  pending.passphrase = '';
  const startedAt = Date.now();
  await debugInfo('File decryption started', reviewDetails());
  try {
    const passphrase = byId('filePassphrase').value;
    if(!passphrase) throw { code: 'DECRYPT_FAILED' };
    const info = await request({ action: 'inspectJsonImport', rawText: pending.rawText, passphrase });
    pending.passphrase = passphrase;
    pending.count = info.count;
    byId('filePassphrase').value = '';
    byId('status').textContent = t('decryptSuccess');
    await debugInfo('File decryption completed', { accountCount: pending.count, elapsedMs: Date.now() - startedAt });
  } catch(error){
    await debugInfo('File decryption failed', { ...debugError(error), elapsedMs: Date.now() - startedAt });
    showError(error);
  }
  finally { setBusy(false); }
}
async function unlockLocal(){
  if(busy || !pending) return;
  clearError(); setBusy(true);
  const startedAt = Date.now();
  await debugInfo('Local vault unlock started');
  try {
    await request({ action: 'unlockVault', passphrase: byId('localPassphrase').value });
    pending.localLocked = false;
    byId('status').textContent = '';
    await debugInfo('Local vault unlock completed', { elapsedMs: Date.now() - startedAt });
  } catch(error){
    await debugInfo('Local vault unlock failed', { ...debugError(error), elapsedMs: Date.now() - startedAt });
    showError({ code: 'LOCAL_UNLOCK_FAILED' });
  }
  finally { byId('localPassphrase').value = ''; setBusy(false); }
}
function renderResult(){
  byId('resultName').textContent = completed.importedEncrypted ? t('resultEncryptedSub') : fmt('importedSummary', { count: completed.importedCount });
  byId('resultSub').textContent = completed.importedEncrypted ? '' : t('resultSub');
  byId('preferencesResult').textContent = t(completed.preferencesApplied ? 'preferencesApplied' : 'preferencesKept');
  byId('result').classList.add('show');
}
async function confirmImport(){
  if(busy || !pending || byId('confirmImport').disabled) return;
  clearError(); setBusy(true);
  byId('status').textContent = t('importing');
  const startedAt = Date.now();
  let stage = 'submit';
  await debugInfo('Import confirmed', reviewDetails());
  try {
    completed = await request({ action: 'importAccountsFromJson', rawText: pending.rawText,
      mode: mode(), applyPreferences: pending.hasPreferences && byId('preferencesReplace').checked,
      passphrase: pending.passphrase });
    await debugInfo('Import completed', { importedEncrypted: completed.importedEncrypted, importedCount: completed.importedCount, totalAccounts: completed.totalAccounts, preferencesApplied: completed.preferencesApplied, elapsedMs: Date.now() - startedAt });
    stage = 'result_display';
    pending = null;
    byId('filePassphrase').value = '';
    byId('status').textContent = '';
    await applyPreferences();
  } catch(error){
    if(error.code === 'NEED_UNLOCK' && pending) pending.localLocked = true;
    await debugInfo(completed ? 'Result refresh failed' : 'Import failed', { stage, ...debugError(error), committed: !!completed, elapsedMs: Date.now() - startedAt });
    if(completed) renderResult();
    else showError(error);
  } finally { setBusy(false); }
}
byId('fileInput').addEventListener('change', event => chooseFile(event.target.files[0]));
for(const name of ['dragenter', 'dragover']) byId('dz').addEventListener(name, event => { event.preventDefault(); if(!busy) byId('dz').classList.add('drag-over'); });
byId('dz').addEventListener('dragleave', () => byId('dz').classList.remove('drag-over'));
byId('dz').addEventListener('drop', event => { event.preventDefault(); byId('dz').classList.remove('drag-over'); chooseFile(event.dataTransfer.files[0], 'drop'); });
document.querySelectorAll('input[name="importMode"]').forEach(el => el.addEventListener('change', () => {
  pending.passphrase = '';
  byId('filePassphrase').value = '';
  clearError(); byId('status').textContent = ''; render();
  void debugInfo('Import mode changed', reviewDetails());
}));
document.querySelectorAll('input[name="preferences"]').forEach(el => el.addEventListener('change', () => {
  void debugInfo('Preference choice changed', reviewDetails());
}));
byId('decryptFile').addEventListener('click', decryptFile);
byId('unlockLocal').addEventListener('click', unlockLocal);
byId('confirmImport').addEventListener('click', confirmImport);
byId('cancelImport').addEventListener('click', () => reset('cancelled'));
for(const [id, action] of [['filePassphrase', decryptFile], ['localPassphrase', unlockLocal]])
  byId(id).addEventListener('keydown', event => { if(event.key === 'Enter'){ event.preventDefault(); action(); } });
browser.storage.onChanged.addListener((changes, area) => {
  if(area !== 'local') return;
  if(changes.uiLanguage || changes.uiTheme) applyPreferences().catch(showError);
  if(changes.vaultSettings && pending) request({ action: 'getVaultStatus' }).then(vault => {
    if(pending){ pending.localLocked = vault.encryptionEnabled && !vault.unlocked; render(); }
  }).catch(showError);
});
matchMedia('(prefers-color-scheme: light)').addEventListener('change', applyTheme);
const localeReady = applyPreferences();
setBusy(true);
localeReady.then(() => {
  setBusy(false);
  void debugInfo('Page ready', { language: lang, theme });
}).catch(error => {
  setBusy(false);
  void debugInfo('Page initialization failed', debugError(error));
  showError(error);
});
window.addEventListener('pagehide', () => {
  if(pending) void debugInfo('Page closed with pending review', reviewDetails());
  pending = null;
});
