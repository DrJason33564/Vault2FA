// SPDX-License-Identifier: MIT
'use strict';

function jsonTransferError(code, detail){
  return Object.assign(new Error(detail || code), { code });
}

// Export only portable choices, never sync timestamps, keys, or unlock state.
async function getTransferPreferences(){
  const ui = await browser.storage.local.get(['uiLanguage', 'uiTheme']);
  const sync = await getSyncSettings();
  const features = await getFeatureSettings();
  const { settings: clockSyncSettings } = await getClockSyncInfo();
  return {
    uiLanguage: ui.uiLanguage || await window.Vault2FALocales.getPreferredLocaleId(),
    uiTheme: ui.uiTheme || 'auto',
    syncSettings: {
      enabled: sync.enabled, sessionId: sync.sessionId,
      intervalMinutes: sync.intervalMinutes, useEncryptedPayload: sync.useEncryptedPayload,
    },
    featureSettings: {
      autofillEnabled: features.autofillEnabled, rightclickEnabled: features.rightclickEnabled,
      rightclickAutofillEnabled: features.rightclickAutofillEnabled,
    },
    clockSyncSettings,
  };
}

async function validateTransferPreferences(value){
  if(!value || typeof value !== 'object' || Array.isArray(value)) throw jsonTransferError('INVALID_PREFERENCES');
  const result = {};
  if(Object.hasOwn(value, 'uiLanguage')){
    if(typeof value.uiLanguage !== 'string' || !(await window.Vault2FALocales.discoverLocaleIds()).includes(value.uiLanguage))
      throw jsonTransferError('INVALID_PREFERENCES');
    result.uiLanguage = value.uiLanguage;
  }
  if(Object.hasOwn(value, 'uiTheme')){
    if(!['auto', 'light', 'dark'].includes(value.uiTheme)) throw jsonTransferError('INVALID_PREFERENCES');
    result.uiTheme = value.uiTheme;
  }
  for(const [section, boolKeys] of [
    ['syncSettings', ['enabled', 'useEncryptedPayload']],
    ['featureSettings', ['autofillEnabled', 'rightclickEnabled', 'rightclickAutofillEnabled']],
  ]){
    if(!Object.hasOwn(value, section)) continue;
    const incoming = value[section];
    if(!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw jsonTransferError('INVALID_PREFERENCES');
    const next = {};
    for(const key of boolKeys){
      if(!Object.hasOwn(incoming, key)) continue;
      if(typeof incoming[key] !== 'boolean') throw jsonTransferError('INVALID_PREFERENCES');
      next[key] = incoming[key];
    }
    if(section === 'syncSettings'){
      if(Object.hasOwn(incoming, 'sessionId')){
        if(typeof incoming.sessionId !== 'string') throw jsonTransferError('INVALID_PREFERENCES');
        next.sessionId = incoming.sessionId.trim();
      }
      if(Object.hasOwn(incoming, 'intervalMinutes')){
        if(!Number.isInteger(incoming.intervalMinutes) || incoming.intervalMinutes < 1) throw jsonTransferError('INVALID_PREFERENCES');
        next.intervalMinutes = normalizeSyncIntervalMinutes(incoming.intervalMinutes);
      }
      const effective = Object.assign({}, await getSyncSettings(), next);
      if(effective.enabled && !effective.sessionId) throw jsonTransferError('INVALID_PREFERENCES');
    }
    result[section] = next;
  }
  if(Object.hasOwn(value, 'clockSyncSettings')){
    const clockSyncSettings = validateClockSyncTransferSettings(value.clockSyncSettings);
    if(Object.keys(clockSyncSettings).length) result.clockSyncSettings = clockSyncSettings;
  }
  return result;
}

function validateClockSyncTransferSettings(incoming){
  if(!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw jsonTransferError('INVALID_PREFERENCES');
  const normalized = normalizeClockSyncSettings(incoming);
  const result = {};
  for(const [key, setting] of Object.entries(normalized)){
    if(!Object.hasOwn(incoming, key)) continue;
    const value = incoming[key];
    const valid = key === 'sources'
      ? Array.isArray(value) && value.length === setting.length && setting.every((id, index) => id === value[index])
      : value === setting;
    if(!valid) throw jsonTransferError('INVALID_PREFERENCES');
    result[key] = setting;
  }
  return result;
}

async function applyTransferPreferences(preferences){
  const ui = {};
  for(const key of ['uiLanguage', 'uiTheme']) if(Object.hasOwn(preferences, key)) ui[key] = preferences[key];
  if(Object.keys(ui).length) await browser.storage.local.set(ui);
  if(preferences.syncSettings) await setSyncSettings(preferences.syncSettings);
  if(preferences.featureSettings) await setFeatureSettings(preferences.featureSettings);
  if(preferences.clockSyncSettings){
    const { settings } = await getClockSyncInfo();
    await writeClockSyncSettings({ ...settings, ...preferences.clockSyncSettings });
  }
}

async function buildJsonTransferExport(options = {}){
  const payload = {
    format: 'vault2fa-accounts', version: 2, exportedAt: new Date().toISOString(),
    preferences: await getTransferPreferences(),
  };
  if(options.encrypted){
    if(!(await getVaultSettings()).encryptionEnabled) throw jsonTransferError('NEED_ENCRYPTION_FIRST');
    const encryptedPayload = await getEncryptedPayload();
    validateImportedPayload(encryptedPayload);
    payload.encryptedPayload = encryptedPayload;
  } else {
    payload.accounts = (await getLocalAccounts()).map(normalizeStoredAccountRecord);
  }
  return payload;
}

function normalizeJsonTransferAccounts(source){
  try { return source.map(normalizeImportedAccountRecord); }
  catch (_) { throw jsonTransferError('INVALID_ACCOUNTS'); }
}

// Preview and commit intentionally decrypt independently; both use the same validation.
async function decryptJsonTransferAccounts(file, passphrase){
  return normalizeJsonTransferAccounts(await decryptImportedAccounts(file.encryptedPayload, passphrase));
}

// Both preview and commit use the same parser; preview never changes storage.
function parseJsonTransfer(rawText){
  let parsed;
  try { parsed = JSON.parse(rawText); }
  catch (_) { throw jsonTransferError('INVALID_JSON'); }
  if(!parsed || typeof parsed !== 'object') throw jsonTransferError('MISSING_ACCOUNTS');
  const legacyEncrypted = hasPayloadHeaderFields(parsed);
  if(!legacyEncrypted && Object.hasOwn(parsed, 'version') && ![1, 2].includes(parsed.version))
    throw jsonTransferError('UNSUPPORTED_VERSION', String(parsed.version));
  if(parsed.format && parsed.format !== 'vault2fa-accounts') throw jsonTransferError('INVALID_JSON');
  const hasEncryptedPayload = legacyEncrypted || Object.hasOwn(parsed, 'encryptedPayload');
  const encryptedPayload = legacyEncrypted ? parsed : parsed.encryptedPayload;
  if(hasEncryptedPayload){
    if(!legacyEncrypted && (parsed.version !== 2 || Object.hasOwn(parsed, 'accounts'))) throw jsonTransferError('INVALID_JSON');
    validateImportedPayload(encryptedPayload);
  }
  const source = Array.isArray(parsed) ? parsed : parsed.accounts;
  if(!encryptedPayload && !Array.isArray(source)) throw jsonTransferError('MISSING_ACCOUNTS');
  let accounts = null;
  if(!hasEncryptedPayload) accounts = normalizeJsonTransferAccounts(source);
  const hasPreferences = parsed.version === 2 && Object.hasOwn(parsed, 'preferences');
  if(hasPreferences && (!parsed.preferences || typeof parsed.preferences !== 'object' || Array.isArray(parsed.preferences)))
    throw jsonTransferError('INVALID_PREFERENCES');
  return {
    version: legacyEncrypted ? 1 : (parsed.version || null),
    encryptedPayload, accounts,
    preferences: hasPreferences ? parsed.preferences : null,
  };
}

async function logJsonTransfer(event, message, details = {}){
  const traceId = typeof message.traceId === 'string' && /^[a-z0-9-]{1,80}$/i.test(message.traceId)
    ? message.traceId : null;
  await appendDebugInfoSafely('JSON import backend: ' + event, {
    source: 'json-transfer', traceId, ...details,
  });
}

async function inspectJsonTransfer(message){
  const startedAt = Date.now();
  let stage = 'parse';
  await logJsonTransfer('Inspection started', message, {
    textLength: typeof message.rawText === 'string' ? message.rawText.length : 0,
    decryptRequested: !!message.passphrase,
  });
  try {
    const file = parseJsonTransfer(message.rawText);
    stage = 'preferences_validation';
    const preferences = file.preferences !== null ? await validateTransferPreferences(file.preferences) : null;
    await logJsonTransfer('File validated', message, {
      version: file.version, encrypted: !!file.encryptedPayload,
      hasPreferences: preferences !== null, preferenceFields: preferences ? Object.keys(preferences) : [],
    });
    if(file.encryptedPayload && message.passphrase){
      stage = 'file_decryption';
      await logJsonTransfer('File decryption started', message);
      file.accounts = await decryptJsonTransferAccounts(file, message.passphrase);
      await logJsonTransfer('File decryption completed', message, { accountCount: file.accounts.length });
    }
    const result = {
      success: true, version: file.version, encrypted: !!file.encryptedPayload,
      count: file.accounts ? file.accounts.length : null,
      hasPreferences: file.preferences !== null,
    };
    await logJsonTransfer('Inspection completed', message, { ...result, elapsedMs: Date.now() - startedAt });
    return result;
  } catch(error){
    await logJsonTransfer('Inspection failed', message, { stage, ...getDebugErrorInfo(error), elapsedMs: Date.now() - startedAt });
    throw error;
  }
}

function importJsonTransfer(message){
  const queuedAt = Date.now();
  // Serialize commits so two open import pages cannot overwrite each other's merge.
  return queueVaultOperation(async () => {
    const startedAt = Date.now();
    const progress = { stage: 'validation', rollback: 'not_needed' };
    await logJsonTransfer('Commit started', message, {
      mode: ['merge', 'replace'].includes(message.mode) ? message.mode : 'invalid',
      applyPreferences: !!message.applyPreferences, queueWaitMs: startedAt - queuedAt,
    });
    try {
      const response = await commitJsonTransfer(message, progress);
      await logJsonTransfer('Commit completed', message, { ...response, elapsedMs: Date.now() - startedAt });
      return response;
    } catch(error){
      await logJsonTransfer('Commit failed', message, { ...progress, ...getDebugErrorInfo(error), elapsedMs: Date.now() - startedAt });
      throw error;
    }
  });
}

async function refreshJsonTransferRuntime(refreshClockSync){
  if(refreshClockSync){
    const { settings, state } = await getClockSyncInfo();
    await scheduleClockSyncAlarm(settings, state);
  }
  await scheduleNextSyncAutoUploadAlarm();
  await setupContextMenus();
  await refreshAutofillInjectionForOpenTabs();
}

async function commitJsonTransfer(message, progress){
  if(!['merge', 'replace'].includes(message.mode)) throw jsonTransferError('IMPORT_MODE_REQUIRED');
  const file = parseJsonTransfer(message.rawText);
  const preferences = message.applyPreferences && file.preferences !== null
    ? await validateTransferPreferences(file.preferences) : null;
  const replaceEncrypted = !!file.encryptedPayload && message.mode === 'replace';
  await logJsonTransfer('Import plan validated', message, {
    version: file.version, encrypted: !!file.encryptedPayload, replaceEncrypted,
    preferencesApplied: !!preferences, preferenceFields: preferences ? Object.keys(preferences) : [],
  });
  if(file.encryptedPayload && !replaceEncrypted){
    progress.stage = 'file_decryption';
    await logJsonTransfer('Merge decryption started', message);
    file.accounts = await decryptJsonTransferAccounts(file, message.passphrase);
    await logJsonTransfer('Merge decryption completed', message, { accountCount: file.accounts.length });
  }
  let accounts = file.accounts;
  if(!replaceEncrypted){
    progress.stage = 'local_accounts_read';
    const existing = message.mode === 'merge' ? await getLocalAccounts() : [];
    // Keep local encryption even for a plaintext replacement.
    await requireUnlockedCrypto();
    accounts = mergeImportedAccounts(existing, accounts);
    await logJsonTransfer('Account list prepared', message, {
      existingCount: existing.length, importedCount: file.accounts.length, totalAccounts: accounts.length,
      reassignedIds: accounts.slice(existing.length).filter((account, index) => account.id !== file.accounts[index].id).length,
    });
  }
  const persist = () => persistJsonTransfer(message, progress, {
    accounts, encryptedPayload: file.encryptedPayload, preferences, replaceEncrypted,
  });
  // Serialize the clock settings snapshot, write and rollback with the clock module.
  if(preferences?.clockSyncSettings) await queueClockSyncOperation(persist);
  else await persist();
  return {
    success: true, importedEncrypted: replaceEncrypted,
    importedCount: replaceEncrypted ? null : file.accounts.length,
    totalAccounts: replaceEncrypted ? null : accounts.length,
    preferencesApplied: !!preferences,
  };
}

async function persistJsonTransfer(message, progress, { accounts, encryptedPayload, preferences, replaceEncrypted }){
  progress.stage = 'storage_snapshot';
  const refreshClockSync = !!preferences?.clockSyncSettings;
  const keys = [ACCOUNTS_KEY, ENCRYPTED_ACCOUNTS_KEY, VAULT_SETTINGS_KEY, SYNC_SETTINGS_KEY,
    FEATURE_SETTINGS_KEY, 'uiLanguage', 'uiTheme', 'accountSettings'];
  if(refreshClockSync) keys.push(CLOCK_SYNC_SETTINGS_KEY);
  const before = await browser.storage.local.get(keys);
  const previousUnlock = await loadSessionUnlockState();
  try {
    progress.stage = 'accounts_write';
    await logJsonTransfer('Account persistence started', message, {
      storageMode: replaceEncrypted ? 'replace_encrypted_vault' : before[VAULT_SETTINGS_KEY] && before[VAULT_SETTINGS_KEY].encryptionEnabled ? 'local_encrypted' : 'local_plaintext',
    });
    if(replaceEncrypted) await replaceEncryptedVault(encryptedPayload, { refresh: false });
    else await setLocalAccounts(accounts, { refresh: false });
    await logJsonTransfer('Account persistence completed', message, { vaultLocked: replaceEncrypted });
    if(message.mode === 'replace'){
      progress.stage = 'ordering_reset';
      await browser.storage.local.set({ accountSettings: { sequence: {} } });
      await logJsonTransfer('Account ordering reset', message);
    }
    if(preferences){
      progress.stage = 'preferences_write';
      await logJsonTransfer('Preference application started', message, { preferenceFields: Object.keys(preferences) });
      await applyTransferPreferences(preferences);
      await logJsonTransfer('Preference application completed', message);
    } else {
      await logJsonTransfer('Local preferences retained', message);
    }
    progress.stage = 'runtime_refresh';
    await refreshJsonTransferRuntime(refreshClockSync);
    await logJsonTransfer('Runtime settings refreshed', message, { immediateUpload: false });
  } catch (error) {
    // Storage has no transaction API: restore touched keys if any write fails.
    progress.rollback = 'started';
    await logJsonTransfer('Rollback started', message, { failedStage: progress.stage, ...getDebugErrorInfo(error) });
    try {
      await browser.storage.local.set(before);
      await browser.storage.local.remove(keys.filter(key => !Object.hasOwn(before, key)));
      await persistSessionUnlockState(previousUnlock);
      await scheduleVaultAutoLock();
      await refreshJsonTransferRuntime(refreshClockSync);
      progress.rollback = 'completed';
      await logJsonTransfer('Rollback completed', message);
    } catch(rollbackError){
      progress.rollback = 'failed';
      await logJsonTransfer('Rollback failed', message, { failedStage: progress.stage, ...getDebugErrorInfo(rollbackError) });
      throw rollbackError;
    }
    throw error;
  }
}
