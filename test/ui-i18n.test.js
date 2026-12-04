// The management UI's dictionary (src/ui/static/i18n.js): 简体中文 and English must stay complete and in step.
// The module is a browser script, so it is loaded in a vm context with a stub window, navigator,
// localStorage and document.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const FILE = new URL('../src/ui/static/i18n.js', import.meta.url);

/** Load the module the way a page would, for a browser whose language is `navLang`. */
function load(navLang = 'en-US', saved = null) {
  const store = new Map(saved ? [['bunshin.lang', saved]] : []);
  const document = { documentElement: { lang: '' }, title: '' };
  const localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: (k) => { store.delete(k); } };
  const window = { localStorage };
  const ctx = {
    window,
    document,
    navigator: { language: navLang, languages: [navLang] },
    localStorage,
    console: { warn() {}, error() {}, log() {} },
    Intl, Date, Math, JSON, Number, String, Object, Array, Set, Map,
  };
  vm.runInNewContext(fs.readFileSync(FILE, 'utf8'), ctx, { filename: 'i18n.js' });
  return { I: window.BunshinI18n, document, store };
}

const { I } = load();
const zh = I.dict['zh-CN'];
const en = I.dict.en;
const CJK = /[㐀-鿿　-〿＀-￯]/;
const holes = (s) => new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]));

test('both languages have exactly the same keys', () => {
  const a = Object.keys(zh).sort();
  const b = Object.keys(en).sort();
  assert.deepEqual(a.filter((k) => !(k in en)), [], 'keys missing in English');
  assert.deepEqual(b.filter((k) => !(k in zh)), [], 'keys missing in Chinese');
  assert.ok(a.length > 500, 'the dictionary looks too small: ' + a.length);
});

test('no value is empty, and function values answer for one and for many', () => {
  // The product's latin name is printed next to 影分身 in Chinese only.
  const MAY_BE_EMPTY = new Set(['en:app.sub']);
  for (const [name, d] of [['zh-CN', zh], ['en', en]]) {
    for (const [k, v] of Object.entries(d)) {
      if (typeof v === 'function') {
        for (const n of [1, 2]) {
          const out = v({ n });
          assert.equal(typeof out, 'string', `${name} ${k} with n=${n}`);
          assert.ok(out.trim(), `${name} ${k} gives an empty string for n=${n}`);
        }
      } else {
        assert.equal(typeof v, 'string', `${name} ${k} is not a string`);
        if (!MAY_BE_EMPTY.has((name === 'en' ? 'en:' : 'zh:') + k)) assert.ok(v.trim(), `${name} ${k} is empty`);
      }
    }
  }
});

test('placeholders match between the two languages', () => {
  for (const k of Object.keys(zh)) {
    if (typeof zh[k] !== 'string' || typeof en[k] !== 'string' || !en[k]) continue;
    assert.deepEqual([...holes(zh[k])].sort(), [...holes(en[k])].sort(), `placeholders differ for ${k}`);
  }
});

test('no HTML in any value', () => {
  // "<ID>" or "<file>" in a command to type is fine; tags are not.
  const TAG = /<\/?(a|b|i|u|p|br|em|strong|span|div|code|kbd|img|svg|script|style|small|sub|sup)\b[^>]*>/i;
  for (const d of [zh, en]) for (const [k, v] of Object.entries(d)) if (typeof v === 'string') assert.ok(!TAG.test(v), `markup in ${k}`);
});

test('English has no Chinese text, and Chinese is translated', () => {
  // Words that are the same in both languages on purpose.
  const SAME = /^[\s\d{}\w#%°×·./:+\-()<>…—@~*'"$=,]*$/;
  const NAMES = new Set(['hdr.lang.zh', 'set.lang.zh']);
  for (const k of Object.keys(en)) {
    if (typeof en[k] !== 'string') continue;
    if (!NAMES.has(k) && en[k] !== '简体中文' && en[k] !== '中文') assert.ok(!CJK.test(en[k]), `Chinese characters in the English value of ${k}: ${en[k]}`);
    if (typeof zh[k] === 'string' && zh[k] === en[k]) assert.ok(SAME.test(zh[k]) || NAMES.has(k) || zh[k] === '简体中文' || zh[k] === '中文', `${k} is not translated: ${zh[k]}`);
  }
});

test('every code, capability, mode and level the page can meet has its text', () => {
  const need = [];
  for (const c of ['locked', 'bad_passphrase', 'not_initialized', 'bad_request', 'not_found', 'exists', 'too_large', 'unreachable', 'timeout', 'rejected', 'unavailable', 'failed', 'internal', 'bad_method', 'bad_token', 'bad_host', 'bad_origin', 'network', 'other', 'no_permission', 'still_running', 'conflicts']) need.push('err.' + c);
  for (const r of ['no_manage', 'unknown_peer', 'key_in_use', 'bad_key', 'bad_id', 'bad_time', 'bad_path', 'too_old', 'bad_value']) need.push('err.reason.' + r);
  for (const n of ['timeout', 'refused', 'dns', 'no_route', 'auth', 'hostkey', 'jump', 'closed', 'no_bunshin', 'refused_by_gate', 'unknown']) {
    need.push('err.net.' + n);
    // a text that names the address needs a variant for when the address is not known
    if (/\{host\}/.test(String(zh['err.net.' + n]) + String(en['err.net.' + n]))) need.push('err.net.' + n + '.nohost');
  }
  for (const r of ['not_granted', 'expired', 'suspended', 'not_supported', 'unknown_peer', 'protected_path', 'path_not_allowed', 'no_one_to_confirm', 'confirm_timeout', 'confirm_denied', 'failed']) need.push('log.reason.' + r);
  for (const c of ['read', 'write', 'run', 'admin', 'screen', 'input', 'transfer', 'forward', 'relay', 'manage']) need.push('cap.' + c + '.name', 'cap.' + c + '.short', 'cap.' + c + '.desc');
  for (const m of ['auto', 'confirm', 'deny']) need.push('mode.' + m, 'mode.' + m + '.long');
  for (const l of ['full', 'limited', 'readonly', 'none']) need.push('level.' + l);
  for (const p of ['overview', 'machines', 'perms', 'logs', 'settings']) need.push('nav.' + p);
  for (const o of ['windows', 'linux', 'macos']) need.push('os.' + o);
  const missing = need.filter((k) => !(k in zh) || !(k in en));
  assert.deepEqual(missing, []);
});

test('the three modes read 自动 / 确认 / 拒绝 and Allow / Ask / Deny', () => {
  assert.deepEqual(['auto', 'confirm', 'deny'].map((m) => zh['mode.' + m]), ['自动', '确认', '拒绝']);
  assert.deepEqual(['auto', 'confirm', 'deny'].map((m) => en['mode.' + m]), ['Allow', 'Ask', 'Deny']);
});

test('the first language follows the browser; a saved choice wins; switching is remembered', () => {
  assert.equal(load('zh-CN').I.getLang(), 'zh-CN');
  assert.equal(load('zh-TW').I.getLang(), 'zh-CN');
  assert.equal(load('en-GB').I.getLang(), 'en');
  assert.equal(load('fr-FR').I.getLang(), 'en');
  assert.equal(load('en-US', 'zh-CN').I.getLang(), 'zh-CN');
  const x = load('en-US');
  let told = null;
  x.I.onChange((l) => { told = l; });
  x.I.setLang('zh-CN');
  assert.equal(x.I.getLang(), 'zh-CN');
  assert.equal(told, 'zh-CN');
  assert.equal(x.store.get('bunshin.lang'), 'zh-CN');
  assert.equal(x.document.documentElement.lang, 'zh-CN');
  assert.equal(x.document.title, zh['app.title']);
  assert.equal(x.I.t('nav.perms'), '权限');
  x.I.setLang('en');
  assert.equal(x.I.t('nav.perms'), 'Permissions');
  assert.equal(x.document.documentElement.lang, 'en');
  x.I.setLang('de'); // not offered: ignored
  assert.equal(x.I.getLang(), 'en');
});

test('placeholders are filled, plurals follow the count, unknown keys do not throw', () => {
  const x = load('en-US');
  assert.ok(!/\{/.test(x.I.t('err.unreachable', { machine: '3090', net: '' })));
  const one = x.I.t('n.cores', { n: 1 });
  const many = x.I.t('n.cores', { n: 16 });
  assert.match(one, /1/);
  assert.match(many, /16/);
  assert.notEqual(one.replace('1', ''), many.replace('16', ''), 'English singular and plural should differ');
  assert.equal(typeof x.I.t('no.such.key'), 'string');
  assert.equal(x.I.has('no.such.key'), false);
  assert.equal(x.I.has('nav.logs'), true);
});
