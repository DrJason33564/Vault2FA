// SPDX-License-Identifier: MIT
'use strict';

async function getOtpAuthUriForAccountResponse(accountIdRaw){
  const accountId = String(accountIdRaw || '').trim();
  if(!accountId) throw new Error('Account ID is required.');
  const accounts = await getLocalAccounts();
  const account = accounts.find(item => String(item && item.id || '') === accountId);
  if(!account) throw new Error('Account was not found.');
  const uri = buildOtpAuthUriForAccount(account);
  await touchVaultActivity();
  await appendDebugInfo('QR export URI generated', {
    accountId,
    account: {
      id: accountId,
      type: account.type === 'hotp' ? 'hotp' : 'totp',
      issuer: String(account.issuer || ''),
      label: String(account.label || ''),
      algorithm: String(account.algorithm || 'SHA1'),
      digits: Number(account.digits || 6),
      period: account.period != null ? Number(account.period) : undefined,
      counter: account.counter != null ? Number(account.counter) : undefined,
    },
  });
  return {
    success: true,
    uri,
    account: {
      id: accountId,
      type: account.type === 'hotp' ? 'hotp' : 'totp',
      issuer: String(account.issuer || ''),
      label: String(account.label || ''),
    },
  };
}

async function openQrPreviewForAccount(accountIdRaw){
  const accountId = String(accountIdRaw || '').trim();
  if(!accountId) throw new Error('Account ID is required.');
  const previewUrl = browser.runtime.getURL('qr/preview.html') + '#id=' + encodeURIComponent(accountId);
  await browser.tabs.create({ url: previewUrl });
  return { success: true };
}

// Short-lived capabilities bind webpage requests to an actual context-menu click.
const contextQrRequests = new Map();
async function openInpageQrScanner(info, tab){
  if(!info || !info.srcUrl || !(await getFeatureSettings()).rightclickEnabled) return;
  if(!tab || typeof tab.id !== 'number' || shouldSkipInjectionUrl(tab.url)){
    await openQrScannerForImageUrl(info.srcUrl);
    return;
  }
  const frameId = Number.isInteger(info.frameId) ? info.frameId : 0;
  const target = { tabId: tab.id, frameIds: [frameId] };
  try {
    await browser.scripting.insertCSS({ target, files: ['autofill/autofill.css', 'qr/inpage-qr.css'] });
    await browser.scripting.executeScript({ target, files: [
      'third-party/polyfill.min.js', 'locales/i18n.js', 'third-party/jsQR.js', 'qr/decoder.js', 'qr/inpage-qr.js',
    ] });
    for(const [key, value] of contextQrRequests){
      if(value.expires < Date.now() || (value.tabId === tab.id && value.frameId === frameId)) contextQrRequests.delete(key);
    }
    const token = crypto.randomUUID();
    contextQrRequests.set(token, { tabId: tab.id, frameId, imageUrl: info.srcUrl, expires: Date.now() + 300000 });
    await browser.tabs.sendMessage(tab.id, { action: 'openInpageQrScanner', token, imageUrl: info.srcUrl }, { frameId });
  } catch (_) {
    await openQrScannerForImageUrl(info.srcUrl);
  }
}

function matchesContextQrSender(entry, sender){
  return entry && sender && sender.id === browser.runtime.id && sender.tab
    && sender.tab.id === entry.tabId && (sender.frameId || 0) === entry.frameId;
}

function cancelContextQr(message, sender){
  if(matchesContextQrSender(contextQrRequests.get(message.token), sender)) contextQrRequests.delete(message.token);
  return { success: true };
}

async function authorizeContextQr(message, sender){
  const entry = contextQrRequests.get(message.token);
  if(!matchesContextQrSender(entry, sender) || entry.expires < Date.now()
    || !(await getFeatureSettings()).rightclickEnabled){
    throw new Error('QR scan request expired or permission denied.');
  }
  return entry;
}

async function getContextQrImage(message, sender){
  const entry = await authorizeContextQr(message, sender);
  if(!/^(https?:|data:image\/)/i.test(entry.imageUrl)) throw new Error('Unsupported image URL.');
  const response = await fetch(entry.imageUrl);
  if(!response.ok) throw new Error('Could not load image.');
  const type = response.headers.get('content-type') || '';
  if(!type.startsWith('image/')) throw new Error('Not an image resource.');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if(bytes.length > 16 * 1024 * 1024) throw new Error('Image is too large.');
  return { success: true, type, data: b64FromBytes(bytes) };
}

function addAccountsFromQrPayload(message, sender){
  return queueVaultOperation(async () => {
    const entry = message.token ? await authorizeContextQr(message, sender) : null;
    if(!entry && (!sender || sender.id !== browser.runtime.id
      || !String(sender.url || '').startsWith(browser.runtime.getURL('')))) throw new Error('Permission denied.');
    const parsed = parseAccountsForImportData(message.payload || '');
    if(!parsed.accounts.length) throw new Error('No QR code data was found.');
    const existing = await getLocalAccounts();
    // Closing/replacing a popup can invalidate a request while it waits in this queue.
    if(entry && (contextQrRequests.get(message.token) !== entry || entry.expires < Date.now()))
      throw new Error('QR scan request expired or cancelled.');
    await setLocalAccounts(mergeImportedAccounts(existing, parsed.accounts));
    // Keep a failed request retryable; consume only after successful persistence.
    if(entry) contextQrRequests.delete(message.token);
    await appendDebugInfoSafely('QR accounts imported', {
      importedCount: parsed.accounts.length, failedCount: parsed.fail, totalAccounts: existing.length + parsed.accounts.length,
    });
    return { success: true, importedCount: parsed.accounts.length, failedCount: parsed.fail,
      accounts: parsed.accounts.map(({ id, issuer, label }) => ({ id, issuer, label })) };
  });
}
