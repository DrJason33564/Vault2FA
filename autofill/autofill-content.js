// SPDX-License-Identifier: MIT
'use strict';

(() => {
  if(window.__vault2faAutofillLoaded) return;
  window.__vault2faAutofillLoaded = true;
  const browserApi = browser;
  const state = {
    dropdown: null,
    activeInput: null,
    accounts: [],
    timer: null,
    theme: 'auto',
    language: window.Vault2FALocales ? window.Vault2FALocales.DEFAULT_LOCALE_ID : 'en-US',
    locked: false,
    unlockPassphrase: '',
    unlockError: '',
    repositionFrame: null,
    lastContextInput: null,
  };
  const OTP_HINTS = ['otp','2fa','totp','token','code','verification','authenticator','mfa','one-time','one time','two-factor','2-step','two step'];
  const DEFAULT_LOCALE_ID = window.Vault2FALocales ? window.Vault2FALocales.DEFAULT_LOCALE_ID : 'en-US';
  const I18N = {};
  const AUTOFILL_FALLBACK = {
    titleMain: 'Vault',
    titleAccent: '2FA',
    subtitle: 'Select a code to autofill',
    accountFallback: 'Account',
    hotp: 'Counter-based (HOTP)',
    locked: '🔒Vault2FA is locked.',
    unlockPlaceholder: 'Fill in passphrase here then press ENTER',
  };

  function byId(id){ return document.getElementById(id); }
  function t(key){
    return (I18N[state.language] && I18N[state.language][key])
      || (I18N[DEFAULT_LOCALE_ID] && I18N[DEFAULT_LOCALE_ID][key])
      || AUTOFILL_FALLBACK[key]
      || key;
  }
  function currentTheme(){
    if(state.theme === 'light' || state.theme === 'dark') return state.theme;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  function timerLevel(remaining){
    if(remaining == null) return '';
    if(remaining <= 5) return 'urgent';
    if(remaining <= 10) return 'warn';
    return '';
  }
  function setNodeState(el, baseClass, stateClass){
    if(!el) return;
    const value = (baseClass + (stateClass ? ' ' + stateClass : '')).trim();
    if(typeof el.className === 'string') el.className = value;
    else el.setAttribute('class', value);
  }
  function resolveLocaleId(value){ return window.Vault2FALocales ? window.Vault2FALocales.localeIdFromLanguage(value) : DEFAULT_LOCALE_ID; }
  async function applyAutofillLocale(localeId){
    if(!window.Vault2FALocales) return;
    const target = String(localeId || '').trim() || DEFAULT_LOCALE_ID;
    const section = await window.Vault2FALocales.getSection('autofill', target);
    I18N[target] = Object.assign({}, I18N[target] || {}, section || {});
  }
  async function loadPreferences(){
    try {
      const result = await browserApi.storage.local.get(['uiTheme', 'uiLanguage']);
      state.theme = result.uiTheme || 'auto';
      state.language = await window.Vault2FALocales.getPreferredLocaleId();
      if(window.Vault2FALocales){
        await applyAutofillLocale(state.language);
      }
      if(state.dropdown){
        state.dropdown.dataset.theme = currentTheme();
        if(state.dropdown.style.display === 'block' && !state.locked) renderDropdown();
      }
    } catch(_) {}
  }
  const preferencesReady = loadPreferences();

  function isSupportedTextInput(input){
    if(!input || !input.tagName) return false;
    if(input.tagName === 'TEXTAREA') return !input.disabled && !input.readOnly;
    if(input.tagName !== 'INPUT') return false;
    if(['hidden','submit','button','checkbox','radio','file','image','reset','range','color'].includes(String(input.type || '').toLowerCase())) return false;
    return !input.disabled && !input.readOnly;
  }
  function isOtpInput(input){
    if(!isSupportedTextInput(input) || input.tagName !== 'INPUT') return false;
    const parts = [input.name, input.id, input.placeholder, input.className, input.getAttribute('aria-label'), input.getAttribute('autocomplete')]
      .filter(Boolean).join(' ').toLowerCase();
    if(OTP_HINTS.some(token => parts.includes(token))) return true;
    const labels = [];
    if(input.id){
      const forLabel = document.querySelector(`label[for="${CSS.escape(input.id)}"]`);
      if(forLabel) labels.push(forLabel.textContent || '');
    }
    let parent = input.parentElement;
    while(parent && labels.length < 2){
      if(parent.tagName === 'LABEL') labels.push(parent.textContent || '');
      parent = parent.parentElement;
    }
    const labelText = labels.join(' ').toLowerCase();
    return OTP_HINTS.some(token => labelText.includes(token));
  }
  function ensureDropdown(){
    if(state.dropdown) return state.dropdown;
    const root = document.createElement('div');
    root.id = 'vault2fa-autofill';
    root.className = 'vault2fa-autofill';
    root.dataset.theme = currentTheme();
    root.style.display = 'none';
    document.documentElement.appendChild(root);
    state.dropdown = root;
    return root;
  }
  function isInsideDropdown(node){
    return !!(state.dropdown && node && state.dropdown.contains(node));
  }
  function positionDropdown(input){
    const dd = ensureDropdown();
    if(!input || isInsideDropdown(input) || !input.isConnected || typeof input.getBoundingClientRect !== 'function') return false;
    const rect = input.getBoundingClientRect();
    if(!rect || (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.left === 0)) return false;
    dd.style.top = `${rect.bottom + 6}px`;
    dd.style.left = `${rect.left}px`;
    dd.style.minWidth = `${Math.max(220, rect.width)}px`;
    return true;
  }
  function stopTimer(){ if(state.timer){ clearInterval(state.timer); state.timer = null; } }
  async function tick(){
    if(!state.dropdown || state.dropdown.style.display !== 'block' || !state.activeInput) return;
    await refreshVisibleAccounts();
    updateItemTimers();
  }
  function startTimer(){
    stopTimer();
    state.timer = setInterval(() => { tick().catch(() => {}); }, 1000);
  }
  function hideDropdown(){
    if(state.dropdown) state.dropdown.style.display = 'none';
    state.activeInput = null;
    state.accounts = [];
    state.locked = false;
    state.unlockPassphrase = '';
    state.unlockError = '';
    if(state.repositionFrame){
      cancelAnimationFrame(state.repositionFrame);
      state.repositionFrame = null;
    }
    stopTimer();
  }
  async function requestCode(account){
    const response = await browserApi.runtime.sendMessage({
      action: 'generateCodeForAutofillById',
      id: account.id,
      hostname: window.location.hostname || '',
    });
    if(!response || !response.code) throw new Error('Failed to generate code.');
    return response.code;
  }
  function setNativeInputValue(input, value){
    const proto = input && input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if(descriptor && typeof descriptor.set === 'function') descriptor.set.call(input, value);
    else input.value = value;
  }
  function fireInputEvents(input){
    try {
      input.dispatchEvent(new InputEvent('beforeinput', { bubbles:true, cancelable:true, inputType:'insertText', data:String(input.value || '') }));
    } catch(_) {}
    input.dispatchEvent(new Event('input', { bubbles:true, composed:true }));
    input.dispatchEvent(new Event('change', { bubbles:true, composed:true }));
    input.dispatchEvent(new KeyboardEvent('keyup', { bubbles:true, composed:true, key:'Enter' }));
  }
  async function fillAccount(account){
    if(!state.activeInput) return;
    const input = state.activeInput;
    const code = await requestCode(account);
    input.focus();
    setNativeInputValue(input, code);
    fireInputEvents(input);
    hideDropdown();
  }
  function buildHeader(){
    const header = document.createElement('div');
    header.className = 'vault2fa-autofill__header';
    const title = document.createElement('div');
    title.className = 'vault2fa-autofill__title';
    title.replaceChildren();
    title.appendChild(document.createTextNode(`${t('titleMain')} `));
    const accent = document.createElement('em');
    accent.textContent = t('titleAccent');
    title.appendChild(accent);
    const sub = document.createElement('div');
    sub.className = 'vault2fa-autofill__sub';
    sub.textContent = t('subtitle');
    const left = document.createElement('div');
    left.append(title, sub);
    header.append(left);
    return header;
  }
  function accountLabel(account){
    return [account.issuer || '', account.label || ''].filter(Boolean).join(' · ');
  }
  function itemTimerTemplate(account){
    if(account.type === 'hotp'){
      const text = document.createElement('span');
      text.className = 'vault2fa-autofill__hotp';
      text.textContent = t('hotp');
      return text;
    }
    const wrap = document.createElement('div');
    wrap.className = 'vault2fa-autofill__timer';
    wrap.dataset.accountId = String(account.id);
    const ringId = `vault2fa-autofill-timer-ring-${String(account.id).replace(/\W/g, '_')}`;
    const textId = `vault2fa-autofill-timer-text-${String(account.id).replace(/\W/g, '_')}`;
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const bg = document.createElementNS(svgNS, 'circle');
    bg.setAttribute('class', 'vault2fa-autofill__timer-bg');
    bg.setAttribute('cx', '12');
    bg.setAttribute('cy', '12');
    bg.setAttribute('r', '10');
    const ring = document.createElementNS(svgNS, 'circle');
    ring.id = ringId;
    ring.setAttribute('class', 'vault2fa-autofill__timer-ring');
    ring.setAttribute('cx', '12');
    ring.setAttribute('cy', '12');
    ring.setAttribute('r', '10');
    svg.append(bg, ring);
    const text = document.createElement('span');
    text.id = textId;
    text.textContent = '30';
    wrap.append(svg, text);
    return wrap;
  }
  function updateItemTimers(){
    for(const account of state.accounts){
      if(account.type === 'hotp') continue;
      const timer = state.dropdown && state.dropdown.querySelector(`.vault2fa-autofill__timer[data-account-id="${CSS.escape(String(account.id))}"]`);
      if(!timer) continue;
      const text = timer.querySelector('span');
      const ring = timer.querySelector('.vault2fa-autofill__timer-ring');
      const remaining = Number(account.remaining || 0);
      const period = Math.max(1, Number(account.codePeriod || account.period || 30));
      const level = timerLevel(remaining);
      const circumference = 2 * Math.PI * 10;
      if(text) text.textContent = String(remaining);
      if(ring){
        ring.style.strokeDashoffset = String(circumference * (1 - remaining / period));
        setNodeState(ring, 'vault2fa-autofill__timer-ring', level);
      }
    }
  }
  async function unlockFromLockedInput(passphraseInput, errEl){
    if(!passphraseInput) return;
    const passphrase = passphraseInput.value;
    state.unlockError = '';
    if(errEl){
      errEl.textContent = '';
      errEl.style.display = 'none';
    }
    try {
      const response = await browserApi.runtime.sendMessage({ action: 'unlockVault', passphrase });
      if(!response || response.success === false) throw new Error(response && response.error ? response.error : 'Failed to unlock vault.');
      state.locked = false;
      state.unlockPassphrase = '';
      state.unlockError = '';
      await refreshVisibleAccounts();
      renderDropdown();
    } catch(err){
      if(errEl){
        state.unlockError = err && err.message ? err.message : String(err);
        errEl.textContent = state.unlockError;
        errEl.style.display = 'block';
      }
    }
  }
  function showLockedDropdown(input){
    const dd = ensureDropdown();
    const shouldRestoreUnlockFocus = document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('vault2fa-autofill__unlock-input');
    dd.replaceChildren();
    dd.dataset.theme = currentTheme();
    const header = buildHeader();
    const locked = document.createElement('div');
    locked.className = 'vault2fa-autofill__locked';
    const lockedText = document.createElement('div');
    lockedText.textContent = t('locked');
    const passphraseInput = document.createElement('input');
    passphraseInput.className = 'vault2fa-autofill__unlock-input';
    passphraseInput.type = 'password';
    passphraseInput.placeholder = t('unlockPlaceholder');
    passphraseInput.autocomplete = 'current-password';
    passphraseInput.value = state.unlockPassphrase;
    const err = document.createElement('div');
    err.className = 'vault2fa-autofill__unlock-error';
    err.textContent = state.unlockError;
    err.style.display = state.unlockError ? 'block' : 'none';
    passphraseInput.addEventListener('input', () => {
      state.unlockPassphrase = passphraseInput.value;
      state.unlockError = '';
      err.textContent = '';
      err.style.display = 'none';
    });
    passphraseInput.addEventListener('keydown', ev => {
      ev.stopPropagation();
      if(ev.key !== 'Enter') return;
      ev.preventDefault();
      unlockFromLockedInput(passphraseInput, err).catch(() => {});
    });
    passphraseInput.addEventListener('click', ev => { ev.stopPropagation(); });
    locked.append(lockedText, passphraseInput, err);
    dd.append(header, locked);
    state.activeInput = input;
    state.accounts = [];
    state.locked = true;
    if(!positionDropdown(input)){
      hideDropdown();
      return;
    }
    dd.style.display = 'block';
    if(shouldRestoreUnlockFocus){
      try { passphraseInput.focus({ preventScroll: true }); } catch(_) { passphraseInput.focus(); }
    }
    stopTimer();
  }
  function renderDropdown(){
    if(!state.activeInput) return;
    if(state.locked) return showLockedDropdown(state.activeInput);
    const accounts = state.accounts;
    if(!accounts.length) return hideDropdown();
    const dd = ensureDropdown();
    dd.replaceChildren();
    dd.dataset.theme = currentTheme();
    dd.appendChild(buildHeader());
    for(const account of accounts){
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'vault2fa-autofill__item';

      const body = document.createElement('div');
      body.className = 'vault2fa-autofill__item-body';
      const textWrap = document.createElement('div');
      textWrap.className = 'vault2fa-autofill__item-text';
      const title = document.createElement('span');
      title.className = 'vault2fa-autofill__item-title';
      title.textContent = account.label || account.issuer || t('accountFallback');
      const sub = document.createElement('span');
      sub.className = 'vault2fa-autofill__item-sub';
      const patterns = Array.isArray(account.autofillPatterns) ? account.autofillPatterns : [];
      sub.textContent = patterns.length ? `${account.issuer || ''}${account.issuer ? ' · ' : ''}${patterns.join(', ')}` : accountLabel(account);
      textWrap.append(title, sub);
      body.append(textWrap, itemTimerTemplate(account));
      btn.append(body);

      btn.addEventListener('mousedown', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        fillAccount(account).catch(() => hideDropdown());
      });
      dd.appendChild(btn);
    }
    positionDropdown(state.activeInput);
    dd.style.display = 'block';
    updateItemTimers();
    startTimer();
  }
  async function lookupAccounts(hostname){
    const response = await browserApi.runtime.sendMessage({ action: 'getAccountsForAutofill', hostname });
    return {
      locked: !!(response && response.locked),
      accounts: response && Array.isArray(response.accounts) ? response.accounts : [],
    };
  }
  async function refreshVisibleAccounts(){
    if(!state.activeInput || !state.dropdown || state.dropdown.style.display !== 'block') return;
    const hostname = window.location.hostname || '';
    const response = await lookupAccounts(hostname);
    if(response.locked){
      state.accounts = [];
      if(!state.locked){
        state.locked = true;
        renderDropdown();
      } else {
        stopTimer();
      }
      return;
    }
    state.locked = false;
    state.accounts = response.accounts;
    if(!state.accounts.length){
      hideDropdown();
      return;
    }
    const idSet = new Set(Array.from(state.dropdown.querySelectorAll('.vault2fa-autofill__timer[data-account-id]')).map(el => el.dataset.accountId));
    const shouldRerender = idSet.size !== state.accounts.filter(acc => acc.type !== 'hotp').length;
    if(shouldRerender) renderDropdown();
  }
  async function showAutofillForInput(input){
    await preferencesReady.catch(() => {});
    if(isInsideDropdown(input) || !isSupportedTextInput(input)) return false;
    state.activeInput = input;
    try {
      const response = await lookupAccounts(window.location.hostname || '');
      if(response.locked){
        showLockedDropdown(input);
        return true;
      }
      state.locked = false;
      state.accounts = response.accounts;
      if(state.accounts.length) renderDropdown();
      else hideDropdown();
      return true;
    } catch(_) {
      hideDropdown();
      return false;
    }
  }
  async function onFocusIn(event){
    await preferencesReady.catch(() => {});
    const input = event.target;
    if(isInsideDropdown(input) || !isOtpInput(input)) return;
    await showAutofillForInput(input);
  }
  function rememberContextInput(event){
    const target = event.target;
    state.lastContextInput = isSupportedTextInput(target) ? target : null;
  }
  function onDocClick(event){
    if(!state.dropdown || state.dropdown.style.display !== 'block') return;
    if(state.dropdown.contains(event.target) || event.target === state.activeInput) return;
    hideDropdown();
  }
  function onReposition(){
    if(!state.dropdown || !state.activeInput || state.dropdown.style.display !== 'block' || state.repositionFrame) return;
    state.repositionFrame = requestAnimationFrame(() => {
      state.repositionFrame = null;
      if(!state.dropdown || !state.activeInput || state.dropdown.style.display !== 'block') return;
      if(!positionDropdown(state.activeInput)) hideDropdown();
    });
  }

  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('contextmenu', rememberContextInput, true);
  document.addEventListener('click', onDocClick, true);
  window.addEventListener('scroll', onReposition, true);
  window.addEventListener('resize', onReposition);
  if(browserApi.runtime && browserApi.runtime.onMessage){
    browserApi.runtime.onMessage.addListener((message) => {
      if(!message || message.action !== 'openAutofillPopupHere') return false;
      const input = isSupportedTextInput(state.lastContextInput) && state.lastContextInput.isConnected
        ? state.lastContextInput
        : document.activeElement;
      showAutofillForInput(input).catch(() => hideDropdown());
      return false;
    });
  }
  if(browserApi.storage && browserApi.storage.onChanged){
    browserApi.storage.onChanged.addListener((changes, area) => {
      if(area !== 'local') return;
      let changed = false;
      if(changes.uiTheme){
        state.theme = changes.uiTheme.newValue || 'auto';
        changed = true;
      }
      if(changes.uiLanguage){
        state.language = resolveLocaleId(changes.uiLanguage.newValue);
        applyAutofillLocale(state.language).catch(() => {});
        changed = true;
      }
      if(changed && state.dropdown && state.dropdown.style.display === 'block' && !state.locked) renderDropdown();
    });
  }
  if(window.matchMedia){
    const media = window.matchMedia('(prefers-color-scheme: light)');
    const onTheme = () => {
      if(state.dropdown) state.dropdown.dataset.theme = currentTheme();
    };
    if(media.addEventListener) media.addEventListener('change', onTheme); else if(media.addListener) media.addListener(onTheme);
  }
})();
