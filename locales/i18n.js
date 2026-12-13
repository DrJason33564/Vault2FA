// SPDX-License-Identifier: MIT
'use strict';

(() => {
  if(window.Vault2FALocales) return;
  const cache = new Map();
  let localeIndexPromise = null;
  const DEFAULT_LOCALE_ID = 'en-US';

  function normalizeLanguage(value){
    return String(value || '').trim().replace(/_/g, '-').split('-')[0].toLowerCase();
  }

  function localeIdFromLanguage(language){
    const raw = normalizeLocaleCandidate(language);
    const aliases = { en: 'en-US', zh: 'zh-CN', de: 'de-DE', es: 'es-ES', ru: 'ru-RU', pt: 'pt-PT' };
    return aliases[raw] || raw || DEFAULT_LOCALE_ID;
  }

  // Hints opt into alternatives; other translation values keep literal pipes.
  function pickHint(value, fallback = ''){
    const choices = String(value || '').split('|').map(text => text.trim()).filter(Boolean);
    if(!choices.length) return String(fallback || '').split('|').map(text => text.trim()).find(Boolean) || '';
    return choices[Math.floor(Math.random() * choices.length)];
  }

  function decodeValue(raw){
    return String(raw || '')
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\=/g, '=')
      .replace(/\\\\/g, '\\');
  }

  function parseLangText(text){
    const sections = {};
    let current = null;
    for(const lineRaw of String(text || '').split(/\r?\n/)){
      const line = lineRaw.trim();
      if(!line || line.startsWith(';') || line.startsWith('#')) continue;
      const sectionMatch = line.match(/^\[([^\]]+)\]$/);
      if(sectionMatch){
        current = sectionMatch[1].trim();
        if(!sections[current]) sections[current] = {};
        continue;
      }
      const eq = line.indexOf('=');
      if(eq < 0 || !current) continue;
      const key = line.slice(0, eq).trim();
      const value = decodeValue(line.slice(eq + 1));
      if(key) sections[current][key] = value;
    }
    return sections;
  }

  function parseLangConfigText(text){
    const ids = [];
    for(const rawLine of String(text || '').split(/\r?\n/)){
      const line = rawLine.trim();
      if(!line || line.startsWith('#') || line.startsWith(';')) continue;
      const localeId = normalizeLocaleCandidate(line.replace(/\.lang$/i, ''));
      if(localeId) ids.push(localeId);
    }
    return Array.from(new Set(ids));
  }

  async function listLocaleIdsViaConfig(){
    try {
      const url = browser.runtime.getURL('locales/lang.conf');
      const resp = await fetch(url);
      if(!resp || !resp.ok) return [];
      const text = await resp.text();
      return parseLangConfigText(text);
    } catch (_) {
      return [];
    }
  }

  function normalizeLocaleCandidate(value){
    const raw = String(value || '').trim().replace(/_/g, '-');
    if(!raw) return '';
    try { return Intl.getCanonicalLocales(raw)[0] || ''; }
    catch (_) { return ''; }
  }

  async function matchLocale(value){
    const ids = await discoverLocaleIds();
    const candidate = normalizeLocaleCandidate(value);
    const exact = ids.find(id => id.toLowerCase() === candidate.toLowerCase());
    if(exact) return exact;
    const language = normalizeLanguage(candidate);
    const preferred = localeIdFromLanguage(language);
    return ids.find(id => id === preferred)
      || ids.find(id => normalizeLanguage(id) === language)
      || DEFAULT_LOCALE_ID;
  }

  async function discoverLocaleIds(){
    if(localeIndexPromise) return localeIndexPromise;
    localeIndexPromise = (async () => {
      const localeIds = await listLocaleIdsViaConfig();
      const finalList = localeIds.length ? localeIds : [DEFAULT_LOCALE_ID];
      try {
        console.info('[Vault2FA][i18n] discovered locale ids from lang.conf:', finalList);
      } catch (_) {}
      return finalList;
    })();
    return localeIndexPromise;
  }

  async function loadLocaleById(localeId){
    if(cache.has(localeId)) return cache.get(localeId);
    const url = browser.runtime.getURL(`locales/${localeId}.lang`);
    const promise = fetch(url)
      .then(resp => {
        if(!resp || !resp.ok) throw new Error(`Failed to load locale file: ${localeId}`);
        return resp.text();
      })
      .then(parseLangText)
      .catch(() => ({}));
    cache.set(localeId, promise);
    return promise;
  }

  let initializationPromise = null;
  async function getPreferredLocaleId(){
    const stored = await browser.storage.local.get('uiLanguage');
    if(stored.uiLanguage) return matchLocale(stored.uiLanguage);
    if(!initializationPromise){
      initializationPromise = (async () => {
        const detected = browser.i18n && browser.i18n.getUILanguage
          ? browser.i18n.getUILanguage() : (globalThis.navigator && navigator.language);
        const localeId = await matchLocale(detected);
        // Recheck after async discovery so a user choice/import always wins.
        const latest = await browser.storage.local.get('uiLanguage');
        if(latest.uiLanguage) return matchLocale(latest.uiLanguage);
        await browser.storage.local.set({ uiLanguage: localeId });
        return localeId;
      })().finally(() => { initializationPromise = null; });
    }
    return initializationPromise;
  }

  async function getSection(sectionName, language){
    const localeId = language ? localeIdFromLanguage(language) : await getPreferredLocaleId();
    const data = await loadLocaleById(localeId);
    return Object.assign({}, (data && data[sectionName]) || {});
  }

  async function getAvailableLanguages(){
    const localeIds = await discoverLocaleIds();
    const list = [];
    for(const localeId of localeIds){
      const parsed = await loadLocaleById(localeId);
      const info = (parsed && parsed.Information) || {};
      const language = (parsed && parsed.Language) || {};
      if(!language.LOCALE_ID && !localeId) continue;
      list.push({
        localeId: language.LOCALE_ID || localeId,
        language: language.LANGUAGE || localeId,
        translator: info.TRANSLATOR || '',
        version: info.VERSION || '',
      });
    }
    return list;
  }

  window.Vault2FALocales = {
    DEFAULT_LOCALE_ID,
    normalizeLanguage,
    matchLocale,
    pickHint,
    localeIdFromLanguage,
    loadLocaleById,
    getPreferredLocaleId,
    getSection,
    discoverLocaleIds,
    getAvailableLanguages,
  };
})();
