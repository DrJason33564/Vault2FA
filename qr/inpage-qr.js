// SPDX-License-Identifier: MIT
'use strict';

(() => {
  if(window.__vault2faInpageQrLoaded) return;
  window.__vault2faInpageQrLoaded = true;
  const FALLBACK = {
    title: 'Vault <em>2FA</em> — QR Scanner', closeBtn: 'Close',
    loadingFromImage: 'Loading image from web page…', scanning: 'Scanning…',
    qrLibFail: 'QR decoder failed to load.', qrEmpty: 'No QR code data was found.',
    scanFail: 'Could not scan QR image: ', addFail: 'Could not add account: ',
    loadImageFail: 'Could not load the selected image: ', unknownAccount: 'Account',
    resultSub: 'Accounts added to Vault 2FA.',
  };
  let root, body, closeButton, title;
  let translations = {};
  let generation = 0;
  let state = null;
  let anchorImage = null;
  let lastContextImage = null;
  let positionFrame = null;
  let anchorObserver = null;
  let activeToken = null;
  let preferenceGeneration = 0;
  const t = key => translations[key] || FALLBACK[key] || key;
  function releaseToken(){
    if(activeToken) void request({ action: 'cancelContextQr', token: activeToken }).catch(() => {});
    activeToken = null;
  }
  function close(){
    generation++;
    releaseToken();
    if(positionFrame !== null) cancelAnimationFrame(positionFrame);
    if(anchorObserver) anchorObserver.disconnect();
    if(root) root.remove();
    root = null; body = null; title = null; closeButton = null;
    state = null; anchorImage = null; positionFrame = null;
  }
  function matchesImage(image, source){
    return image && image.tagName === 'IMG' && (image.currentSrc === source || image.src === source);
  }
  function findImage(source){
    // A retained context target disambiguates repeated images on subsequent scans.
    if(lastContextImage && lastContextImage.isConnected && matchesImage(lastContextImage, source)) return lastContextImage;
    const images = Array.from(document.images).filter(image => matchesImage(image, source));
    return images.find(image => image.matches(':hover'))
      || images.find(image => {
        const rect = image.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
      }) || images[0] || null;
  }
  function positionPopup(){
    positionFrame = null;
    if(!root) return;
    if(!anchorImage){
      root.style.position = 'fixed'; root.style.top = '16px'; root.style.left = 'auto'; root.style.right = '16px';
      return;
    }
    root.style.position = 'absolute'; root.style.right = 'auto';
    if(!anchorImage.isConnected){ close(); return; }
    const rect = anchorImage.getBoundingClientRect();
    const width = root.getBoundingClientRect().width;
    const viewport = document.documentElement.clientWidth;
    const left = Math.max(8, Math.min(rect.left, viewport - width - 8));
    // Document coordinates keep the popup below the image, including near the viewport bottom.
    root.style.top = `${rect.bottom + window.scrollY + 8}px`;
    root.style.left = `${left + window.scrollX}px`;
  }
  function schedulePosition(){
    if(root && anchorImage && positionFrame === null) positionFrame = requestAnimationFrame(positionPopup);
  }
  function show(key, suffix = '', kind = ''){
    state = { key, suffix, kind };
    if(body){ body.textContent = t(key) + suffix; body.className = 'vault2fa-qr__body ' + (kind ? 'vault2fa-qr__' + kind : ''); }
  }
  async function preferences(){
    const update = ++preferenceGeneration;
    const popup = root;
    const stored = await browser.storage.local.get('uiTheme');
    const locale = await window.Vault2FALocales.getPreferredLocaleId();
    const nextTranslations = await window.Vault2FALocales.getSection('qr-scanner', locale);
    if(!root || root !== popup || update !== preferenceGeneration) return;
    translations = nextTranslations;
    root.lang = locale;
    root.dataset.theme = ['light', 'dark'].includes(stored.uiTheme) ? stored.uiTheme
      : matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    const parts = t('title').split('<em>2FA</em>');
    const accent = document.createElement('em'); accent.textContent = '2FA';
    if(parts.length === 2) title.replaceChildren(document.createTextNode(parts[0]), accent, document.createTextNode(parts[1]));
    else title.textContent = t('title').replace(/<\/?em>/g, '');
    closeButton.title = t('closeBtn');
    closeButton.setAttribute('aria-label', t('closeBtn'));
    if(state) show(state.key, state.suffix, state.kind);
  }
  function ensurePopup(){
    if(root) return;
    root = document.createElement('section');
    root.id = 'vault2fa-inpage-qr'; root.className = 'vault2fa-autofill';
    root.setAttribute('role', 'dialog'); root.setAttribute('aria-labelledby', 'vault2fa-qr-title');
    const header = document.createElement('div'); header.className = 'vault2fa-autofill__header';
    title = document.createElement('strong'); title.id = 'vault2fa-qr-title'; title.className = 'vault2fa-autofill__title';
    closeButton = document.createElement('button'); closeButton.type = 'button'; closeButton.textContent = '×';
    closeButton.className = 'vault2fa-qr__close'; closeButton.addEventListener('click', close);
    body = document.createElement('div'); body.setAttribute('role', 'status'); body.setAttribute('aria-live', 'polite');
    header.append(title, closeButton); root.append(header, body); document.documentElement.append(root);
  }
  async function request(message){
    const response = await browser.runtime.sendMessage(message);
    if(!response || response.success === false) throw new Error(response && response.error || t('addFail'));
    return response;
  }
  async function scan(message){
    const current = ++generation;
    releaseToken();
    activeToken = message.token;
    state = null;
    anchorImage = findImage(message.imageUrl);
    ensurePopup();
    if(anchorObserver) anchorObserver.disconnect();
    if(anchorImage && typeof ResizeObserver === 'function'){
      anchorObserver = new ResizeObserver(schedulePosition);
      anchorObserver.observe(anchorImage);
      anchorObserver.observe(root);
    }
    positionPopup();
    let stage = 'scanFail';
    try {
      await preferences();
      if(current !== generation) return;
      show('loadingFromImage');
      stage = 'loadImageFail';
      let blob;
      try {
        const response = await fetch(message.imageUrl, { credentials: 'include' });
        if(!response.ok) throw new Error('Image unavailable.');
        blob = await response.blob();
        if(!blob.type.startsWith('image/')) throw new Error('Not an image resource.');
      } catch (_) {
        // The background fetch uses only the URL saved by the context-menu click.
        const image = await request({ action: 'getContextQrImage', token: message.token });
        blob = new Blob([Uint8Array.from(atob(image.data), ch => ch.charCodeAt(0))], { type: image.type });
      }
      if(current !== generation) return;
      stage = 'scanFail'; show('scanning');
      const payload = await window.Vault2FAQrDecoder.decodeQrText(blob, { translate: t });
      if(current !== generation) return;
      if(!payload){ show('qrEmpty', '', 'error'); return; }
      stage = 'addFail';
      const response = await request({ action: 'addAccountsFromQrPayload', payload, token: message.token });
      if(current !== generation) return;
      activeToken = null;
      // Only names/counts enter page DOM, never the decoded URI or secret.
      const names = response.accounts.map(account => [account.issuer, account.label].filter(Boolean).join(' — ') || t('unknownAccount'));
      show('resultSub', '\n' + names.join('\n'), 'success');
    } catch(error){ if(current === generation) show(stage, error.message, 'error'); }
  }
  browser.runtime.onMessage.addListener(message => {
    if(!message || message.action !== 'openInpageQrScanner') return false;
    void scan(message);
    return false;
  });
  document.addEventListener('contextmenu', event => {
    lastContextImage = event.composedPath().find(node => node && node.tagName === 'IMG') || null;
  }, true);
  window.addEventListener('scroll', schedulePosition, true);
  window.addEventListener('resize', schedulePosition);
  document.addEventListener('keydown', event => { if(event.key === 'Escape' && root) close(); }, true);
  browser.storage.onChanged.addListener((changes, area) => {
    if(area === 'local' && (changes.uiLanguage || changes.uiTheme)) preferences().catch(() => {});
  });
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => preferences().catch(() => {}));
})();
