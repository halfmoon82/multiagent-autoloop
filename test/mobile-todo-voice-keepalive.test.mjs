// mobile-input-voice-and-keepalive（Wave 1 · Surface 2）回归测试：
// 覆盖：① 待办语音口述 + isVoiceActive + 页内结案/暂停说明条（零 window.prompt）+ 待办与会话问题卡跨 >=15 次定时刷新原地钉住；
// ② nomoto-todo-draft:<consoleOrigin>:<cardId> sessionStorage 草稿写穿、软刷新恢复、离线提交失败保留、200/409/切控制台/解绑自动清理；
// ③ 已解锁且已渲染内容或有草稿时进入 unreachable/断网保持 contentEl.hidden=false 并展示 [data-keepalive-banner]，锁屏门禁不泄露，重连静默同步不毁编辑节点；
// ④ 设计基线 Surface 2 verifier 全项通过。
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadDesignManifest } from '../src/design-baseline.mjs';
import { consoleTokenKey } from '../mobile/app/www/shell.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WWW_DIR = path.join(REPO_ROOT, 'mobile', 'app', 'www');
const MOBILE_SRC_DIR = path.join(REPO_ROOT, 'mobile', 'src');

function createServedMirror() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mobile-keepalive-www-'));
  mkdirSync(path.join(dir, 'pages'), { recursive: true });
  symlinkSync(MOBILE_SRC_DIR, path.join(dir, 'src'));
  symlinkSync(path.join(WWW_DIR, 'vendor'), path.join(dir, 'vendor'));
  for (const name of readdirSync(WWW_DIR)) {
    if (name.endsWith('.mjs')) copyFileSync(path.join(WWW_DIR, name), path.join(dir, name));
  }
  for (const name of readdirSync(path.join(WWW_DIR, 'pages'))) {
    if (name.endsWith('.mjs')) copyFileSync(path.join(WWW_DIR, 'pages', name), path.join(dir, 'pages', name));
  }
  return dir;
}

function createFakeStorage() {
  const map = new Map();
  const storage = {
    get length() { return map.size; },
    key(index) { return [...map.keys()][index] ?? null; },
    getItem(key) { return map.has(String(key)) ? map.get(String(key)) : null; },
    setItem(key, value) {
      const k = String(key);
      const v = String(value);
      map.set(k, v);
      Object.defineProperty(storage, k, { value: v, enumerable: true, configurable: true, writable: true });
    },
    removeItem(key) {
      const k = String(key);
      map.delete(k);
      delete storage[k];
    },
    clear() {
      for (const k of [...map.keys()]) delete storage[k];
      map.clear();
    },
  };
  return storage;
}

function attrToCamel(attr) {
  return attr.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}
function camelToAttr(prop) {
  return prop.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
}

function matchesSingleSelector(el, rawSel) {
  if (!el || el.nodeType !== 1) return false;
  let sel = rawSel.trim();
  if (!sel) return false;
  // Parse tag, #id, .class, [attr] / [attr="val"]
  const attrRe = /\[([a-zA-Z0-9_:-]+)(?:="([^"]*)")?\]/g;
  let m;
  while ((m = attrRe.exec(sel)) !== null) {
    const [, name, expected] = m;
    const has = el.hasAttribute(name);
    if (!has) return false;
    if (expected !== undefined && el.getAttribute(name) !== expected) return false;
  }
  sel = sel.replace(attrRe, '');
  const idMatch = /#([a-zA-Z0-9_:-]+)/.exec(sel);
  if (idMatch && el.id !== idMatch[1]) return false;
  sel = sel.replace(/#[a-zA-Z0-9_:-]+/g, '');
  const classes = [...sel.matchAll(/\.([a-zA-Z0-9_:-]+)/g)].map(item => item[1]);
  if (classes.length) {
    const list = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
    for (const cls of classes) if (!list.has(cls)) return false;
  }
  sel = sel.replace(/\.[a-zA-Z0-9_:-]+/g, '').trim();
  if (sel && sel !== '*' && el.tagName.toLowerCase() !== sel.toLowerCase()) return false;
  return true;
}

function matchesSelectorChain(el, chainStr) {
  const parts = chainStr.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  if (!matchesSingleSelector(el, parts[parts.length - 1])) return false;
  let cursor = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    while (cursor && !matchesSingleSelector(cursor, parts[i])) cursor = cursor.parentElement;
    if (!cursor) return false;
    cursor = cursor.parentElement;
  }
  return true;
}

function matchesAnySelector(el, selector) {
  return String(selector || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .some(chain => matchesSelectorChain(el, chain));
}

function createFakeEnv({ origin = 'https://console.alpha.test' } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const mutationObservers = new Set();
  const sessionStorage = createFakeStorage();
  const localStorage = createFakeStorage();

  class FakeMutationObserver {
    constructor(cb) {
      this._cb = cb;
      this._targets = [];
    }
    observe(target, opts = {}) {
      this._targets.push({ target, opts });
      mutationObservers.add(this);
    }
    disconnect() {
      this._targets = [];
      mutationObservers.delete(this);
    }
  }
  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  function notifyAttrMutation(el, attrName) {
    for (const obs of [...mutationObservers]) {
      const hit = obs._targets.some(t => t.target === el && t.opts?.attributes
        && (!Array.isArray(t.opts.attributeFilter) || t.opts.attributeFilter.includes(attrName)));
      if (hit) queueMicrotask(() => obs._cb([{ type: 'attributes', target: el, attributeName: attrName }], obs));
    }
  }

  class FakeEvent {
    constructor(type, init = {}) {
      this.type = String(type);
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = init.cancelable !== false;
      this.detail = init.detail ?? null;
      this.key = init.key ?? '';
      this.shiftKey = Boolean(init.shiftKey);
      this.isComposing = Boolean(init.isComposing);
      this.defaultPrevented = false;
      this._stopped = false;
      this._immediateStopped = false;
      this.target = null;
      this.currentTarget = null;
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    stopPropagation() { this._stopped = true; }
    stopImmediatePropagation() { this._stopped = true; this._immediateStopped = true; }
  }

  class FakeCustomEvent extends FakeEvent {
    constructor(type, init = {}) { super(type, init); }
  }

  class FakeElement {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = String(tagName || 'div').toUpperCase();
      this._id = '';
      this._className = '';
      this._hidden = false;
      this._disabled = false;
      this.value = '';
      this.checked = false;
      this.type = '';
      this.title = '';
      this.placeholder = '';
      this.open = false;
      this.scrollTop = 0;
      this.scrollHeight = 100;
      this.clientHeight = 100;
      this.offsetHeight = 40;
      this.style = { setProperty() {}, removeProperty() {}, cssText: '' };
      this._attrs = new Map();
      this._children = [];
      this.parentElement = null;
      this._listeners = new Map();
      this._text = '';
      const self = this;
      this.dataset = new Proxy({}, {
        get(_, prop) {
          if (typeof prop !== 'string') return undefined;
          const attr = `data-${camelToAttr(prop)}`;
          return self._attrs.has(attr) ? self._attrs.get(attr) : undefined;
        },
        set(_, prop, val) {
          self.setAttribute(`data-${camelToAttr(String(prop))}`, String(val));
          return true;
        },
        deleteProperty(_, prop) {
          self.removeAttribute(`data-${camelToAttr(String(prop))}`);
          return true;
        },
        has(_, prop) {
          return typeof prop === 'string' && self._attrs.has(`data-${camelToAttr(prop)}`);
        },
      });
      this.classList = {
        add: (...names) => {
          const set = new Set(String(self._className || '').split(/\s+/).filter(Boolean));
          for (const n of names) if (n) set.add(n);
          self._className = [...set].join(' ');
        },
        remove: (...names) => {
          const set = new Set(String(self._className || '').split(/\s+/).filter(Boolean));
          for (const n of names) set.delete(n);
          self._className = [...set].join(' ');
        },
        toggle: (name, force) => {
          const set = new Set(String(self._className || '').split(/\s+/).filter(Boolean));
          const shouldAdd = force === undefined ? !set.has(name) : Boolean(force);
          if (shouldAdd) set.add(name); else set.delete(name);
          self._className = [...set].join(' ');
          return shouldAdd;
        },
        contains: name => new Set(String(self._className || '').split(/\s+/).filter(Boolean)).has(name),
      };
    }
    get parentNode() { return this.parentElement; }
    get id() { return this._id; }
    set id(v) { this._id = String(v ?? ''); if (this._id) this._attrs.set('id', this._id); else this._attrs.delete('id'); }
    get className() { return this._className; }
    set className(v) { this._className = String(v ?? ''); if (this._className) this._attrs.set('class', this._className); else this._attrs.delete('class'); }
    get hidden() { return this._hidden; }
    set hidden(v) {
      const next = Boolean(v);
      const changed = this._hidden !== next;
      this._hidden = next;
      if (this._hidden) this._attrs.set('hidden', '');
      else this._attrs.delete('hidden');
      if (changed) notifyAttrMutation(this, 'hidden');
    }
    get disabled() { return this._disabled; }
    set disabled(v) { this._disabled = Boolean(v); if (this._disabled) this._attrs.set('disabled', ''); else this._attrs.delete('disabled'); }
    get children() { return this._children.filter(c => c.nodeType === 1); }
    get childNodes() { return [...this._children]; }
    get childElementCount() { return this.children.length; }
    get firstChild() { return this._children[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get nextSibling() {
      if (!this.parentElement) return null;
      const list = this.parentElement._children;
      const idx = list.indexOf(this);
      return idx >= 0 && idx + 1 < list.length ? list[idx + 1] : null;
    }
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const list = this.parentElement.children;
      const idx = list.indexOf(this);
      return idx >= 0 && idx + 1 < list.length ? list[idx + 1] : null;
    }
    get textContent() {
      if (!this._children.length) return this._text;
      return this._children.map(c => c.textContent || '').join('');
    }
    set textContent(v) {
      for (const c of this._children) c.parentElement = null;
      this._children = [];
      this._text = String(v ?? '');
    }
    setAttribute(name, value) {
      const k = String(name);
      const v = String(value);
      this._attrs.set(k, v);
      if (k === 'id') this._id = v;
      else if (k === 'class') this._className = v;
      else if (k === 'hidden') this._hidden = true;
      else if (k === 'disabled') this._disabled = true;
      else if (k === 'value') this.value = v;
      else if (k === 'type') this.type = v;
      else if (k === 'placeholder') this.placeholder = v;
      notifyAttrMutation(this, k);
    }
    getAttribute(name) {
      const k = String(name);
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    hasAttribute(name) { return this._attrs.has(String(name)); }
    removeAttribute(name) {
      const k = String(name);
      this._attrs.delete(k);
      if (k === 'id') this._id = '';
      else if (k === 'class') this._className = '';
      else if (k === 'hidden') this._hidden = false;
      else if (k === 'disabled') this._disabled = false;
      notifyAttrMutation(this, k);
    }
    _adopt(node) {
      const item = typeof node === 'string' ? document.createTextNode(node) : node;
      if (!item) return null;
      if (item.parentElement) item.parentElement.removeChild(item);
      item.parentElement = this;
      return item;
    }
    appendChild(child) {
      if (this._text && !this._children.length) {
        const txt = document.createTextNode(this._text);
        txt.parentElement = this;
        this._children.push(txt);
        this._text = '';
      }
      const item = this._adopt(child);
      if (item) this._children.push(item);
      return item;
    }
    append(...items) { for (const item of items) if (item != null) this.appendChild(item); }
    prepend(...items) {
      if (this._text && !this._children.length) {
        const txt = document.createTextNode(this._text);
        txt.parentElement = this;
        this._children.push(txt);
        this._text = '';
      }
      const adopted = items.filter(x => x != null).map(x => this._adopt(x));
      this._children.unshift(...adopted);
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      const item = this._adopt(newNode);
      const idx = this._children.indexOf(refNode);
      if (idx === -1) this._children.push(item);
      else this._children.splice(idx, 0, item);
      return item;
    }
    replaceChild(newNode, oldNode) {
      const idx = this._children.indexOf(oldNode);
      if (idx === -1) return oldNode;
      const item = this._adopt(newNode);
      oldNode.parentElement = null;
      this._children[idx] = item;
      return oldNode;
    }
    removeChild(child) {
      const idx = this._children.indexOf(child);
      if (idx >= 0) {
        this._children.splice(idx, 1);
        child.parentElement = null;
      }
      return child;
    }
    remove() { if (this.parentElement) this.parentElement.removeChild(this); }
    before(...items) {
      if (!this.parentElement) return;
      for (const item of items) this.parentElement.insertBefore(item, this);
    }
    after(...items) {
      if (!this.parentElement) return;
      const ref = this.nextSibling;
      for (const item of items) this.parentElement.insertBefore(item, ref);
    }
    replaceChildren(...items) {
      for (const c of this._children) c.parentElement = null;
      this._children = [];
      this._text = '';
      this.append(...items);
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(selector) { return matchesAnySelector(this, selector); }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    querySelectorAll(selector) {
      const out = [];
      const visit = node => {
        for (const child of node.children || []) {
          if (matchesAnySelector(child, selector)) out.push(child);
          visit(child);
        }
      };
      visit(this);
      return out;
    }
    focus() { document.activeElement = this; }
    blur() { if (document.activeElement === this) document.activeElement = document.body; }
    scrollIntoView() {}
    scrollTo() {}
    showModal() { this.open = true; }
    close() { this.open = false; }
    getBoundingClientRect() { return { top: 0, left: 0, bottom: 40, right: 300, width: 300, height: 40 }; }
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const once = Boolean(opts?.once);
      const list = this._listeners.get(type) || [];
      list.push({ fn, capture, once });
      this._listeners.set(type, list);
    }
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = this._listeners.get(type) || [];
      this._listeners.set(type, list.filter(entry => !(entry.fn === fn && entry.capture === capture)));
    }
    dispatchEvent(ev) {
      const event = ev instanceof FakeEvent ? ev : new FakeEvent(ev?.type || 'unknown', ev);
      event.target = this;
      const pathNodes = [];
      let cur = this;
      while (cur) { pathNodes.push(cur); cur = cur.parentElement; }
      const ancestors = pathNodes.slice(1).reverse(); // root -> parent
      // Document capture
      runListeners(docListeners, document, event, true);
      for (const anc of ancestors) {
        if (event._stopped) break;
        runElementListeners(anc, event, true);
      }
      if (!event._stopped) {
        runElementListeners(this, event, true);
        if (!event._immediateStopped) runElementListeners(this, event, false);
      }
      if (event.bubbles && !event._stopped) {
        for (const anc of pathNodes.slice(1)) {
          if (event._stopped) break;
          runElementListeners(anc, event, false);
        }
        if (!event._stopped) runListeners(docListeners, document, event, false);
      }
      return !event.defaultPrevented;
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
    }
  }

  function runElementListeners(el, event, capture) {
    const list = [...(el._listeners.get(event.type) || [])];
    event.currentTarget = el;
    for (const entry of list) {
      if (entry.capture !== capture) continue;
      if (entry.once) el.removeEventListener(event.type, entry.fn, entry.capture);
      entry.fn.call(el, event);
      if (event._immediateStopped) break;
    }
  }

  function runListeners(store, targetObj, event, capture) {
    const list = [...(store.get(event.type) || [])];
    event.currentTarget = targetObj;
    for (const entry of list) {
      if (entry.capture !== capture) continue;
      if (entry.once) {
        const cur = store.get(event.type) || [];
        store.set(event.type, cur.filter(item => item !== entry));
      }
      entry.fn.call(targetObj, event);
      if (event._immediateStopped) break;
    }
  }

  const documentElement = new FakeElement('html');
  documentElement.outerHTML = '<!doctype html><html><head></head><body></body></html>';
  const body = new FakeElement('body');
  documentElement.appendChild(body);

  const document = {
    documentElement,
    body,
    scrollingElement: documentElement,
    activeElement: body,
    visibilityState: 'visible',
    hidden: false,
    createElement: tag => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: text => ({
      nodeType: 3,
      textContent: String(text ?? ''),
      parentElement: null,
    }),
    getElementById(id) { return documentElement.querySelector(`#${id}`); },
    querySelector(sel) { return documentElement.querySelector(sel); },
    querySelectorAll(sel) { return documentElement.querySelectorAll(sel); },
    getSelection: () => ({ isCollapsed: true, anchorNode: null, focusNode: null }),
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const once = Boolean(opts?.once);
      const list = docListeners.get(type) || [];
      list.push({ fn, capture, once });
      docListeners.set(type, list);
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = docListeners.get(type) || [];
      docListeners.set(type, list.filter(item => !(item.fn === fn && item.capture === capture)));
    },
    dispatchEvent(ev) {
      const event = ev instanceof FakeEvent ? ev : new FakeEvent(ev?.type || 'unknown', ev);
      event.target = document;
      runListeners(docListeners, document, event, true);
      if (!event._stopped) runListeners(docListeners, document, event, false);
      return !event.defaultPrevented;
    },
  };

  const parsedOrigin = new URL(origin);
  const window = {
    document,
    sessionStorage,
    localStorage,
    innerHeight: 844,
    innerWidth: 390,
    scrollTo() {},
    scrollBy() {},
    location: {
      href: `${origin}/mobile/`,
      origin: parsedOrigin.origin,
      pathname: '/mobile/',
      search: '',
      hash: '',
      reloadCalls: 0,
      reload() { this.reloadCalls += 1; },
    },
    history: {
      replaceState(_s, _t, url) {
        if (typeof url === 'string') window.location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : '';
      },
    },
    navigator: { onLine: true, maxTouchPoints: 1 },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    prompt() { throw new Error('严禁调用 window.prompt'); },
    getComputedStyle: () => ({ overflowY: 'visible', lineHeight: '20px', paddingTop: '4px', paddingBottom: '4px' }),
    requestAnimationFrame: cb => { setTimeout(() => cb(Date.now()), 0); return 1; },
    cancelAnimationFrame() {},
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const once = Boolean(opts?.once);
      const list = winListeners.get(type) || [];
      list.push({ fn, capture, once });
      winListeners.set(type, list);
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = winListeners.get(type) || [];
      winListeners.set(type, list.filter(item => !(item.fn === fn && item.capture === capture)));
    },
    dispatchEvent(ev) {
      const event = ev instanceof FakeEvent ? ev : new FakeEvent(ev?.type || 'unknown', ev);
      event.target = window;
      runListeners(winListeners, window, event, true);
      if (!event._stopped) runListeners(winListeners, window, event, false);
      return !event.defaultPrevented;
    },
  };

  // Mount mobile shell DOM skeleton matching index.html
  const appRoot = document.createElement('div');
  appRoot.className = 'app';
  const lockScreen = document.createElement('section');
  lockScreen.id = 'lock-screen';
  const bindCard = document.createElement('div');
  bindCard.id = 'bind-card';
  for (const [id, tag] of [
    ['base-url', 'input'], ['bind-name', 'input'], ['bind-payload', 'input'],
    ['scan-bind', 'button'], ['album-bind', 'button'], ['scan-cancel', 'button'],
    ['scan-video', 'video'], ['scan-status', 'p'], ['bind-submit', 'button'], ['bind-status', 'p'],
  ]) {
    const el = document.createElement(tag);
    el.id = id;
    bindCard.appendChild(el);
  }
  const unlockCard = document.createElement('div');
  unlockCard.id = 'unlock-card';
  unlockCard.hidden = true;
  const unlockBtn = document.createElement('button');
  unlockBtn.id = 'unlock';
  const lockError = document.createElement('p');
  lockError.id = 'lock-error';
  unlockCard.append(unlockBtn, lockError);
  lockScreen.append(bindCard, unlockCard);

  const appMain = document.createElement('main');
  appMain.id = 'app-main';
  appMain.hidden = true;
  const header = document.createElement('header');
  header.className = 'app-header';
  for (const [id, tag] of [
    ['device-name', 'small'], ['console-indicator', 'button'],
    ['connection-status', 'span'], ['project-filter-root', 'div'], ['open-settings', 'button'],
  ]) {
    const el = document.createElement(tag);
    el.id = id;
    header.appendChild(el);
  }
  const content = document.createElement('div');
  content.className = 'content';
  for (const pageName of ['core', 'rules', 'rounds', 'todos', 'sessions', 'artifacts', 'dag', 'admin', 'settings']) {
    const p = document.createElement('div');
    p.id = `page-${pageName}`;
    p.className = 'page';
    p.dataset.page = pageName;
    if (pageName !== 'core') p.hidden = true;
    if (pageName === 'admin') {
      for (const [aid, tag, text] of [['connection-error', 'p', ''], ['reconnect', 'button', '重新连接'], ['rebind', 'button', '重新绑定 / 退出']]) {
        const sub = document.createElement(tag);
        sub.id = aid;
        if (text) sub.textContent = text;
        p.appendChild(sub);
      }
    }
    if (pageName === 'settings') {
      for (const sid of ['page-devices', 'notify-root', 'font-touch-root']) {
        const sub = document.createElement('div');
        sub.id = sid;
        p.appendChild(sub);
      }
    }
    content.appendChild(p);
  }
  const voiceRoot = document.createElement('div');
  voiceRoot.id = 'voice-root';
  const tabBar = document.createElement('nav');
  tabBar.id = 'tab-bar';
  for (const tabName of ['core', 'rules', 'sessions', 'rounds', 'todos', 'admin']) {
    const btn = document.createElement('button');
    btn.className = 'tab';
    btn.dataset.tab = tabName;
    if (tabName === 'todos') {
      const badge = document.createElement('span');
      badge.className = 'tab-badge';
      badge.dataset.tabBadge = 'todos';
      badge.hidden = true;
      btn.appendChild(badge);
    }
    tabBar.appendChild(btn);
  }
  appMain.append(header, content, voiceRoot, tabBar);
  const toast = document.createElement('div');
  toast.id = 'toast';
  toast.hidden = true;
  appRoot.append(lockScreen, appMain, toast);
  body.appendChild(appRoot);

  return { window, document, sessionStorage, localStorage, FakeElement, FakeEvent, FakeCustomEvent, FakeMutationObserver, FakeResizeObserver };
}

function installGlobals(env, fetchImpl) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const timeouts = new Set();
  const intervals = new Set();
  const trackedSetTimeout = (fn, ms, ...args) => {
    const id = realSetTimeout((...a) => { timeouts.delete(id); fn(...a); }, ms, ...args);
    timeouts.add(id);
    return id;
  };
  const trackedClearTimeout = id => { timeouts.delete(id); realClearTimeout(id); };
  const trackedSetInterval = (fn, ms, ...args) => {
    const id = realSetInterval(fn, ms, ...args);
    intervals.add(id);
    return id;
  };
  const trackedClearInterval = id => { intervals.delete(id); realClearInterval(id); };

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    history: globalThis.history,
    navigator: globalThis.navigator,
    sessionStorage: globalThis.sessionStorage,
    localStorage: globalThis.localStorage,
    Element: globalThis.Element,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    CSS: globalThis.CSS,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
    prompt: globalThis.prompt,
    fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };
  globalThis.window = env.window;
  globalThis.document = env.document;
  globalThis.history = env.window.history;
  Object.defineProperty(globalThis, 'navigator', { value: env.window.navigator, configurable: true, writable: true });
  globalThis.sessionStorage = env.sessionStorage;
  globalThis.localStorage = env.localStorage;
  globalThis.Element = env.FakeElement;
  globalThis.Event = env.FakeEvent;
  globalThis.CustomEvent = env.FakeCustomEvent;
  globalThis.MutationObserver = env.FakeMutationObserver;
  globalThis.ResizeObserver = env.FakeResizeObserver;
  globalThis.CSS = { escape: v => String(v) };
  globalThis.requestAnimationFrame = env.window.requestAnimationFrame;
  globalThis.getComputedStyle = env.window.getComputedStyle;
  globalThis.prompt = env.window.prompt;
  globalThis.setTimeout = trackedSetTimeout;
  globalThis.clearTimeout = trackedClearTimeout;
  globalThis.setInterval = trackedSetInterval;
  globalThis.clearInterval = trackedClearInterval;
  if (fetchImpl) globalThis.fetch = fetchImpl;
  return () => {
    for (const id of timeouts) realClearTimeout(id);
    for (const id of intervals) realClearInterval(id);
    timeouts.clear();
    intervals.clear();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
    }
  };
}

function fakeSpeech() {
  const speech = {
    starts: 0,
    stops: 0,
    onPartialCb: null,
    onFinalCb: null,
    onErrorCb: null,
    isAvailable: () => Promise.resolve(true),
    start: () => { speech.starts += 1; return Promise.resolve(true); },
    stop: () => { speech.stops += 1; return Promise.resolve(true); },
    onPartial(cb) { speech.onPartialCb = cb; },
    onFinal(cb) { speech.onFinalCb = cb; },
    onError(cb) { speech.onErrorCb = cb; },
  };
  return speech;
}

const flush = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
};

// 离线计时统一（PRD R1）：把 Date.now 往后拨，模拟连续失败已满约 15 秒，返回还原函数。
const shiftNow = () => {
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  return { advance(ms) { offset += ms; }, restore() { Date.now = realNow; } };
};

function makeHubState({ cards = [], rules = [] } = {}) {
  return {
    state: {
      seq: 1,
      totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
      spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
      cards,
      runs: [],
      lines: [{ name: 'rule-alpha', paused: false }],
      timers: [],
    },
    rules: {
      rules: rules.length ? rules : [
        { id: 'rule-alpha', name: 'rule-alpha', project: '/repo/alpha', agent: 'codex', paused: false, when: { cron: '*/5 * * * *' } },
      ],
      agents: { codex: { name: 'Codex' } },
      sources: {},
    },
    dagRuns: { runs: [] },
    serial: { chains: [] },
    projects: { projects: [{ path: '/repo/alpha', name: 'alpha' }] },
    archive: { archived: [] },
    'project-usage': { projects: [] },
    'source-audits': { active: [], pendingCards: [], history: [] },
  };
}

test('待办语音口述、isVoiceActive、页内结案/暂停说明（零 window.prompt）与跨 >=15 次刷新原地钉住', async t => {
  const served = createServedMirror();
  t.after(() => rmSync(served, { recursive: true, force: true }));

  const origin = 'https://console.alpha.test';
  const env = createFakeEnv({ origin });
  const speech = fakeSpeech();
  env.window.AutoloopSpeech = speech;

  const posted = [];
  let pollTick = 0;
  const cards = [
    { id: 101, state: 'open', title: '是否开启体验名额上限？', text: '请选择或口述说明', options: ['开启上限', '暂不限制'], project: '/repo/alpha' },
    { id: 102, state: 'open', title: '次要事项 #0', text: '后台会持续更新本卡标题', options: ['同意', '延后'], project: '/repo/alpha' },
  ];

  const restore = installGlobals(env, async (url, init = {}) => {
    const u = new URL(String(url));
    posted.push({ pathname: u.pathname, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  t.after(restore);

  env.document.getElementById('app-main').hidden = false;
  env.document.getElementById('page-todos').hidden = false;

  const badges = [];
  const ctx = {
    client: {
      origin,
      tokenStore: { async get() { return 'dev-tok-1'; } },
      async api(key) {
        const snap = makeHubState({
          cards: cards.map(c => (c.id === 102 ? { ...c, title: `次要事项 #${pollTick}` } : { ...c })),
        });
        if (key in snap) return snap[key];
        throw new Error(`unexpected api key ${key}`);
      },
    },
    state: { connection: 'online', canShowMain: () => true },
    hooks: {
      attachVoice() {},
      notify: { setBadge(n) { badges.push(n); }, refresh() {} },
      tabs: { setTodoBadge() {} },
      projectFilter: { current: () => null, onChange: () => () => {} },
      consoles: { current: () => origin },
    },
  };

  const voiceMod = await import(`${pathToFileURL(path.join(served, 'pages', 'voice.mjs')).href}?t=${Date.now()}`);
  const coreMod = await import(`${pathToFileURL(path.join(served, 'pages', 'core.mjs')).href}?t=${Date.now()}`);
  voiceMod.mount(ctx);
  coreMod.mount(ctx);
  await flush(10);

  assert.equal(typeof ctx.hooks.isVoiceActive, 'function', 'voice.mjs 必须暴露 ctx.hooks.isVoiceActive');

  const card101 = () => env.document.querySelector('[data-card-id="101"]');
  const card102 = () => env.document.querySelector('[data-card-id="102"]');
  assert.ok(card101(), '首轮渲染待办卡 101');
  const origCardEl = card101();
  const origTextarea = origCardEl.querySelector('[data-card-text]');
  const voiceBtn = origCardEl.querySelector('[data-voice-trigger]');
  assert.ok(origTextarea, '待办卡包含回答框');
  assert.ok(voiceBtn, '待办卡挂载语音口述按钮 [data-voice-trigger]');

  const refreshTodos = async count => {
    for (let i = 0; i < count; i += 1) {
      pollTick += 1;
      let tracked = null;
      env.window.dispatchEvent(new env.FakeCustomEvent('autoloop:tab-refresh', {
        detail: { tab: 'todos', source: 'auto', track: p => { tracked = p; } },
      }));
      if (tracked) await tracked;
      await flush(4);
    }
  };

  // ① 回答框聚焦打字期间：连续 16 次定时刷新（>30s），原节点引用与焦点 100% 不变，旁卡照常更新
  origTextarea.focus();
  origTextarea.value = '正在输入第一段草稿';
  origTextarea.dispatchEvent(new env.FakeEvent('input', { bubbles: true }));
  await refreshTodos(16);
  assert.equal(card101(), origCardEl, '聚焦打字跨 16 次刷新：卡片 DOM 引用不变');
  assert.equal(card101().querySelector('[data-card-text]'), origTextarea, '聚焦打字跨 16 次刷新：textarea 引用不变');
  assert.equal(env.document.activeElement, origTextarea, '聚焦打字跨 16 次刷新：焦点未丢失');
  assert.equal(origTextarea.value, '正在输入第一段草稿');
  assert.match(card102().textContent, /次要事项 #16/, '非编辑卡片在同轮刷新中照常增量更新');

  // ② IME 组词（compositionstart..compositionend）期间（即便焦点短暂移开）：连续 15 次刷新不替换
  origTextarea.blur();
  origTextarea.dispatchEvent(new env.FakeEvent('compositionstart', { bubbles: true }));
  await refreshTodos(15);
  assert.equal(card101().querySelector('[data-card-text]'), origTextarea, 'IME 组词跨 15 次刷新：textarea 引用不变');
  origTextarea.dispatchEvent(new env.FakeEvent('compositionend', { bubbles: true }));

  // ②.b 指针按压（pointerdown..pointerup）期间：刷新不抽走正在按压的卡片节点
  const opt0 = origCardEl.querySelector('[data-card-option="0"]');
  opt0.dispatchEvent(new env.FakeEvent('pointerdown', { bubbles: true }));
  await refreshTodos(3);
  assert.equal(card101(), origCardEl, '指针按压期间刷新保留原卡片节点');
  opt0.dispatchEvent(new env.FakeEvent('pointerup', { bubbles: true }));

  // ③ 语音口述 listening + transcribing 期间（焦点不在 textarea）：连续 16 次刷新不替换
  assert.equal(ctx.hooks.isVoiceActive(origTextarea), false);
  voiceBtn.click();
  await flush(6);
  assert.equal(ctx.hooks.isVoiceActive(origTextarea), true, 'listening 态 isVoiceActive(textarea) === true');
  assert.equal(ctx.hooks.isVoiceActive(origCardEl), true, 'listening 态 isVoiceActive(cardEl) === true');
  speech.onPartialCb('口述半句预览');
  await refreshTodos(8);
  assert.equal(card101().querySelector('[data-card-text]'), origTextarea, '语音 listening 跨 8 次刷新不替换');

  // 再次点语音按钮进入 transcribing 态
  voiceBtn.click();
  await flush(6);
  assert.equal(ctx.hooks.isVoiceActive(origTextarea), true, 'transcribing 态 isVoiceActive(textarea) === true');
  await refreshTodos(8);
  assert.equal(card101().querySelector('[data-card-text]'), origTextarea, '语音 transcribing 再跨 8 次刷新（累计 16 次）不替换');

  speech.onFinalCb('补充语音结论');
  await flush(6);
  assert.equal(ctx.hooks.isVoiceActive(origTextarea), false, '转写落草稿后 isVoiceActive 回到 false');
  assert.match(origTextarea.value, /补充语音结论/, '语音识别结果合并进待办回答框且不自动提交');
  assert.equal(posted.filter(p => p.pathname.endsWith('/answer')).length, 0, '语音落稿不自动提交');

  // ④ 页内结案说明展开条 [data-inline-prompt]：零 window.prompt，展开期间跨 15 次刷新不销毁
  const resolveBtn = origCardEl.querySelector('[data-card-quick="resolve"]');
  assert.ok(resolveBtn, '存在结案按钮');
  resolveBtn.click();
  await flush(2);
  const resolvePrompt = origCardEl.querySelector('[data-inline-prompt]');
  assert.ok(resolvePrompt, '点结案展开页内说明条 [data-inline-prompt]，不调 window.prompt');
  const resolveInput = resolvePrompt.querySelector('input, textarea');
  assert.ok(resolveInput, '页内说明条含输入框');
  resolveInput.value = '现场已核实无需调整';
  resolveInput.dispatchEvent(new env.FakeEvent('input', { bubbles: true }));
  await refreshTodos(15);
  assert.equal(card101().querySelector('[data-inline-prompt]'), resolvePrompt, '[data-inline-prompt] 展开跨 15 次刷新不销毁');
  assert.equal(resolveInput.value, '现场已核实无需调整');

  // 点确认结案 → 发送 reason 到 /api/mobile/cards/101/resolve
  const confirmResolve = resolvePrompt.querySelector('[data-inline-prompt-confirm]') || resolvePrompt.querySelector('button.primary');
  assert.ok(confirmResolve, '页内说明条含确认按钮');
  confirmResolve.click();
  await flush(8);
  const resolveReq = posted.find(p => p.pathname === '/api/mobile/cards/101/resolve');
  assert.ok(resolveReq, '确认结案发出 resolve 请求');
  assert.equal(resolveReq.body?.reason, '现场已核实无需调整');

  // ⑤ 规则暂停同样使用 [data-inline-prompt]，零 window.prompt
  const ruleCard = env.document.querySelector('[data-rule-name="rule-alpha"]');
  assert.ok(ruleCard, '渲染规则卡');
  const pauseBtn = ruleCard.querySelector('[data-rule-action="pause"]');
  assert.ok(pauseBtn, '存在暂停按钮');
  pauseBtn.click();
  await flush(2);
  const pausePrompt = ruleCard.querySelector('[data-inline-prompt]');
  assert.ok(pausePrompt, '点规则暂停展开页内说明条 [data-inline-prompt]');
  const pauseInput = pausePrompt.querySelector('input, textarea');
  pauseInput.value = '夜间维护暂停半小时';
  const confirmPause = pausePrompt.querySelector('[data-inline-prompt-confirm]') || pausePrompt.querySelector('button.primary');
  confirmPause.click();
  await flush(8);
  const pauseReq = posted.find(p => p.pathname === '/api/mobile/rules/rule-alpha/pause');
  assert.ok(pauseReq, '确认暂停发出 pause 请求');
  assert.equal(pauseReq.body?.reason, '夜间维护暂停半小时');
});

test('会话问题卡 renderQuestion：聚焦、IME 组词与 isVoiceActive 期间跨 >=15 次刷新原地保留节点', async t => {
  const served = createServedMirror();
  t.after(() => rmSync(served, { recursive: true, force: true }));

  const origin = 'https://console.alpha.test';
  const env = createFakeEnv({ origin });
  const speech = fakeSpeech();
  env.window.AutoloopSpeech = speech;

  let questionCards = [
    { id: 301, state: 'open', title: '请补充灰度名单说明', text: '直接输入文字即可', options: [], lane: 'scheduling:sess-1', project: '/repo/alpha' },
  ];

  const restore = installGlobals(env, async url => {
    const u = new URL(String(url));
    if (u.pathname === '/api/mobile/api/sessions') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sessions: [{ id: 'sess-1', title: '调度会话 1', kind: 'scheduling', hubSubject: 'scheduling:sess-1', project: '/repo/alpha', status: 'idle', messages: [] }],
        }),
      };
    }
    if (u.pathname === '/api/mobile/api/session-archives') {
      return { ok: true, status: 200, json: async () => ({ sessions: [] }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  t.after(restore);

  const appMain = env.document.getElementById('app-main');
  appMain.hidden = false;
  const pageSessions = env.document.getElementById('page-sessions');
  pageSessions.hidden = false;

  const ctx = {
    client: {
      origin,
      tokenStore: { async get() { return 'dev-tok-1'; } },
      async api(key) {
        if (key === 'projects') return { projects: [{ path: '/repo/alpha', name: 'alpha' }] };
        if (key === 'state') return { cards: questionCards };
        return {};
      },
    },
    state: { connection: 'online', canShowMain: () => true },
    hooks: {
      attachVoice() {},
      notify: { setBadge() {}, refresh() {} },
      projectFilter: { current: () => null, onChange: () => () => {} },
      pushView() {},
      popView() {},
      currentView: () => null,
      haptic: { tap() {}, success() {} },
    },
  };

  const voiceMod = await import(`${pathToFileURL(path.join(served, 'pages', 'voice.mjs')).href}?s=${Date.now()}`);
  const sessionsMod = await import(`${pathToFileURL(path.join(served, 'pages', 'sessions.mjs')).href}?s=${Date.now()}`);
  voiceMod.mount(ctx);
  sessionsMod.mount(ctx);
  await flush(12);

  // 点击进入会话详情页
  const rowBtn = pageSessions.querySelector('.sessions-item[data-session-id="sess-1"]');
  assert.ok(rowBtn, '会话列表已渲染会话项');
  rowBtn.click();
  await flush(10);

  const qInput = pageSessions.querySelector('.sessions-question-input');
  assert.ok(qInput, '详情页渲染问题卡输入框 .sessions-question-input');
  qInput.focus();
  qInput.value = '灰度先放 20 人';
  qInput.dispatchEvent(new env.FakeEvent('input', { bubbles: true }));

  // 聚焦打字 + IME 组词 + 语音口述各连续刷新，总计 >= 18 次刷新
  for (let i = 0; i < 6; i += 1) {
    env.window.dispatchEvent(new env.FakeEvent('online'));
    await flush(6);
  }
  assert.equal(pageSessions.querySelector('.sessions-question-input'), qInput, '聚焦期间刷新保留原问题输入框节点');
  assert.equal(env.document.activeElement, qInput);

  qInput.blur();
  qInput.dispatchEvent(new env.FakeEvent('compositionstart', { bubbles: true }));
  for (let i = 0; i < 6; i += 1) {
    env.window.dispatchEvent(new env.FakeEvent('online'));
    await flush(6);
  }
  assert.equal(pageSessions.querySelector('.sessions-question-input'), qInput, 'IME 组词期间刷新保留原问题输入框节点');
  qInput.dispatchEvent(new env.FakeEvent('compositionend', { bubbles: true }));

  await ctx.hooks.attachVoice(qInput);
  await flush(4);
  assert.equal(ctx.hooks.isVoiceActive(qInput), true);
  for (let i = 0; i < 6; i += 1) {
    questionCards = []; // 即便远端将该卡结案，口述中途也不抽走节点
    env.window.dispatchEvent(new env.FakeEvent('online'));
    await flush(6);
  }
  assert.equal(pageSessions.querySelector('.sessions-question-input'), qInput, '语音口述期间跨刷新（含远端变化）保留原问题输入框节点');
  assert.equal(qInput.value, '灰度先放 20 人');
});

test('sessionStorage 待办草稿：写穿、跨软刷新恢复、离线提交失败保留、409 已办结与切控制台/解绑自动清除', async t => {
  const served = createServedMirror();
  t.after(() => rmSync(served, { recursive: true, force: true }));

  const origin = 'https://console.alpha.test';
  const draftKey = `nomoto-todo-draft:${origin}:201`;
  const env = createFakeEnv({ origin });

  let networkOffline = false;
  let answerStatus = 200;
  let answerBody = { ok: true };
  const cards = [
    { id: 201, state: 'open', title: '发布窗口选择', text: '选时间并可附备注', options: ['今晚 22:00', '明早 09:00'], project: '/repo/alpha' },
  ];

  const restore = installGlobals(env, async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith('/answer')) {
      if (networkOffline) throw new TypeError('Failed to fetch');
      return { ok: answerStatus >= 200 && answerStatus < 300, status: answerStatus, json: async () => answerBody };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  t.after(restore);

  env.document.getElementById('app-main').hidden = false;
  env.document.getElementById('page-todos').hidden = false;

  const makeCtx = () => ({
    client: {
      origin,
      tokenStore: { async get() { return 'dev-tok-2'; } },
      async api(key) {
        const snap = makeHubState({ cards });
        return snap[key] ?? {};
      },
    },
    state: { get connection() { return networkOffline ? 'offline' : 'online'; }, canShowMain: () => true },
    hooks: {
      attachVoice() {},
      isVoiceActive: () => false,
      notify: { setBadge() {}, refresh() {} },
      tabs: { setTodoBadge() {} },
      projectFilter: { current: () => null, onChange: () => () => {} },
      consoles: { current: () => origin },
    },
  });

  // 第一次挂载：选择第 2 项并输入备注，验证同步写穿 sessionStorage
  const coreMod1 = await import(`${pathToFileURL(path.join(served, 'pages', 'core.mjs')).href}?d1=${Date.now()}`);
  coreMod1.mount(makeCtx());
  await flush(10);

  let card = env.document.querySelector('[data-card-id="201"]');
  card.querySelector('[data-card-option="1"]').click();
  const ta1 = card.querySelector('[data-card-text]');
  ta1.value = '提前通知值班同学';
  ta1.dispatchEvent(new env.FakeEvent('input', { bubbles: true }));

  const rawSaved = env.sessionStorage.getItem(draftKey);
  assert.ok(rawSaved, `草稿应同步写入 sessionStorage 键 ${draftKey}`);
  const parsedSaved = JSON.parse(rawSaved);
  assert.equal(parsedSaved.text, '提前通知值班同学');
  assert.equal(parsedSaved.choice, 1);

  // 模拟软刷新：清空页面容器并重新 mount core.mjs，应自动从 sessionStorage 恢复文本与已选选项
  for (const id of ['page-core', 'page-rules', 'page-rounds', 'page-todos']) {
    env.document.getElementById(id).replaceChildren();
  }
  const coreMod2 = await import(`${pathToFileURL(path.join(served, 'pages', 'core.mjs')).href}?d2=${Date.now() + 1}`);
  const ctx2 = makeCtx();
  coreMod2.mount(ctx2);
  await flush(10);

  card = env.document.querySelector('[data-card-id="201"]');
  assert.equal(card.querySelector('[data-card-text]').value, '提前通知值班同学', '软刷新后恢复文字草稿');
  assert.equal(card.querySelector('[data-card-option="1"]').getAttribute('aria-pressed'), 'true', '软刷新后恢复已选选项');

  // 离线点提交失败：原样保留草稿与选项，并就地提示恢复连接后重提
  networkOffline = true;
  env.window.navigator.onLine = false;
  card.querySelector('[data-card-submit]').click();
  await flush(6);
  assert.ok(env.sessionStorage.getItem(draftKey), '离线提交失败不得清除 sessionStorage 草稿');
  assert.equal(card.querySelector('[data-card-text]').value, '提前通知值班同学');
  assert.equal(card.querySelector('[data-card-option="1"]').getAttribute('aria-pressed'), 'true');
  assert.equal(card.querySelector('[data-card-error]').hidden, false);
  assert.match(card.querySelector('[data-card-error]').textContent, /草稿.*保留|恢复.*连接/);

  // 恢复联网后遇到 409 idempotent 已办结：立即清除该卡 sessionStorage 草稿并温和收口
  networkOffline = false;
  env.window.navigator.onLine = true;
  answerStatus = 409;
  answerBody = { id: 201, state: 'decided', idempotent: true };
  card.querySelector('[data-card-submit]').click();
  await flush(8);
  assert.equal(env.sessionStorage.getItem(draftKey), null, '409 idempotent 已办结立即清除 sessionStorage 草稿');

  // 切换控制台或解绑钩子：按控制台 origin 立即清理对应草稿，且不误删其他控制台草稿
  env.sessionStorage.setItem(`nomoto-todo-draft:${origin}:209`, JSON.stringify({ text: '待清草稿', choice: 0 }));
  env.sessionStorage.setItem('nomoto-todo-draft:https://console.beta.test:209', JSON.stringify({ text: '另一台控制台草稿', choice: 1 }));
  ctx2.hooks.todos.clearDrafts(origin);
  assert.equal(env.sessionStorage.getItem(`nomoto-todo-draft:${origin}:209`), null, '切换/解绑当前控制台清理对应草稿');
  assert.ok(env.sessionStorage.getItem('nomoto-todo-draft:https://console.beta.test:209'), '不误删其他控制台键');
});

test('app.mjs 保活横幅与安全门禁：锁屏不泄露，已渲染进入 unreachable 保持 contentEl.hidden=false 与 [data-keepalive-banner]，重连静默同步且解绑清草稿', async t => {
  const served = createServedMirror();
  t.after(() => rmSync(served, { recursive: true, force: true }));

  const origin = 'https://console.alpha.test';
  const env = createFakeEnv({ origin });
  let storedToken = 'bound-device-token';
  env.window.AutoloopSecureStorage = {
    async get() { return storedToken; },
    async set(v) { storedToken = v; },
    async remove() { storedToken = null; },
  };
  env.window.AutoloopBiometric = { async verify() { return true; } };

  let serverDown = false;
  const serverCards = [
    { id: 401, state: 'open', title: '断网前已加载的待办', text: '测试断网保活', options: ['方案 A', '方案 B'], project: '/repo/alpha' },
  ];

  const restore = installGlobals(env, async url => {
    if (serverDown) throw new TypeError('Failed to fetch');
    const u = new URL(String(url), origin);
    if (u.pathname === '/api/mobile/session') {
      return { ok: true, status: 200, json: async () => ({ device: { name: '主人手机' }, consoleName: '公司' }) };
    }
    if (u.pathname.startsWith('/api/mobile/api/')) {
      const key = u.pathname.replace('/api/mobile/api/', '');
      const snap = makeHubState({ cards: serverCards });
      return { ok: true, status: 200, json: async () => (snap[key] ?? {}) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  t.after(restore);

  await import(`${pathToFileURL(path.join(served, 'app.mjs')).href}?app=${Date.now()}`);
  await flush(15);

  const lockScreen = env.document.getElementById('lock-screen');
  const appMain = env.document.getElementById('app-main');
  const contentEl = env.document.querySelector('.content');

  // 安全门禁：解锁前绝不展示主界面或保活横幅
  assert.equal(lockScreen.hidden, false, '未解锁时显示锁屏门禁');
  assert.equal(appMain.hidden, true, '未解锁时隐藏 appMain');
  const earlyBanner = env.document.querySelector('[data-keepalive-banner]');
  if (earlyBanner) assert.equal(earlyBanner.hidden, true, '未解锁时不展示保活横幅');

  // 解锁并渲染待办页
  env.document.getElementById('unlock').click();
  await flush(20);
  assert.equal(appMain.hidden, false, '解锁后进入主界面');
  env.document.querySelector('[data-tab="todos"]').click();
  await flush(10);

  const card401 = env.document.querySelector('[data-card-id="401"]');
  assert.ok(card401, '首屏已渲染待办卡 401');
  const pinnedTextarea = card401.querySelector('[data-card-text]');
  pinnedTextarea.focus();
  pinnedTextarea.value = '电梯断网期间继续写的草稿';
  pinnedTextarea.dispatchEvent(new env.FakeEvent('input', { bubbles: true }));
  assert.ok(env.sessionStorage.getItem(`nomoto-todo-draft:${origin}:401`), '草稿已写入 sessionStorage');

  // 模拟连续断联直至进入 unreachable（触发 >= 6 次探测失败）
  const clock = shiftNow();
  t.after(() => clock.restore());
  serverDown = true;
  for (let i = 0; i < 6; i += 1) {
    env.document.getElementById('reconnect').click();
    await flush(6);
  }

  const keepaliveBanner = env.document.querySelector('[data-keepalive-banner]');
  assert.ok(keepaliveBanner, '存在 [data-keepalive-banner] 非阻塞重连横幅');
  assert.equal(keepaliveBanner.hidden, true, '连续失败不足 15 秒不出保活横幅');
  assert.equal(contentEl.hidden, false, '不足 15 秒内容照常显示');
  // 满约 15 秒仍无成功响应：再探测一次后才亮出横幅。
  clock.advance(16000);
  env.document.getElementById('reconnect').click();
  await flush(6);
  assert.equal(keepaliveBanner.hidden, false, '进入 unreachable 后展示 [data-keepalive-banner]');
  assert.match(keepaliveBanner.textContent, /控制台没有回应/, '满 15 秒控制台无响应按原因提示');
  assert.equal(contentEl.hidden, false, '已有首屏内容或未提交草稿时，进入 unreachable 仍保持 contentEl.hidden === false');
  assert.match(keepaliveBanner.textContent, /立即重试/, '横幅包含立即重试');
  assert.match(keepaliveBanner.textContent, /切换控制台/, '横幅包含切换控制台');
  assert.equal(env.document.querySelector('[data-card-id="401"] [data-card-text]').value, '电梯断网期间继续写的草稿');

  // 恢复联网并点击横幅内「立即重试」：reloadAfterReconnect 静默同步新列表且不破坏钉住的编辑节点
  serverDown = false;
  serverCards.push({ id: 402, state: 'open', title: '重连后新增的待办', text: '静默同步进来', options: ['好', '稍后'], project: '/repo/alpha' });
  const retryBtn = [...keepaliveBanner.querySelectorAll('button')].find(btn => /立即重试/.test(btn.textContent));
  assert.ok(retryBtn, '横幅内有可点击的立即重试按钮');
  // 重新聚焦编辑框验证重连同步不毁正在编辑的节点
  pinnedTextarea.focus();
  retryBtn.click();
  await flush(16);

  assert.equal(keepaliveBanner.hidden, true, '恢复连接后收起 [data-keepalive-banner]');
  assert.equal(contentEl.hidden, false);
  assert.equal(env.document.querySelector('[data-card-id="401"] [data-card-text]'), pinnedTextarea, '重连同步后钉住的 textarea 引用不变');
  assert.equal(pinnedTextarea.value, '电梯断网期间继续写的草稿');
  assert.ok(env.document.querySelector('[data-card-id="402"]'), '重连后静默同步出新增待办卡 402');

  // 解绑（双击 #rebind 确认）：回锁屏拦截并清理该控制台 sessionStorage 待办草稿
  const rebindBtn = env.document.getElementById('rebind');
  rebindBtn.click();
  rebindBtn.click();
  await flush(10);
  assert.equal(appMain.hidden, true, '解绑后立即回锁屏隐藏主界面');
  assert.equal(env.sessionStorage.getItem(`nomoto-todo-draft:${origin}:401`), null, '解绑时立即清理对应控制台待办草稿');
});

test('设计基线 d7de69de… Surface 2（mobile-input-voice-and-keepalive）verifier 全部通过', async t => {
  const manifestPath = 'docs/design/2026-12-17-app-reliability-and-vpn/design-manifest.json';
  const designBaseline = loadDesignManifest({ projectRoot: REPO_ROOT, manifestPath });
  assert.equal(designBaseline.designDigest, 'd7de69de2c4d188a28cd1a29b9c7894b2d8b2ceecda67dfd12667ee43b178d75');
  const { verify } = await import(pathToFileURL(path.join(REPO_ROOT, designBaseline.manifest.verifierPath)).href);
  const evidenceDir = mkdtempSync(path.join(os.tmpdir(), 'surface2-design-verify-'));
  t.after(() => rmSync(evidenceDir, { recursive: true, force: true }));

  const result = await verify({
    worktree: REPO_ROOT,
    evidenceDir,
    designBaseline,
    contract: { surfaceIds: ['mobile-input-voice-and-keepalive'] },
  });
  assert.equal(result.ok, true, `Surface 2 verifier 应全绿：${JSON.stringify(result.checks)}`);
  assert.equal(result.checks.length, 4);
  for (const check of result.checks) assert.equal(check.ok, true, `${check.id}: ${check.detail}`);
});

test('边界加固：冷启动首连失败不被偏好 checkbox 默认 value="on" 误判为已渲染内容；多控制台离线横幅可展开切换列表；并发写操作结案说明不串单', async t => {
  const served = createServedMirror();
  t.after(() => rmSync(served, { recursive: true, force: true }));

  // 1) 冷启动未曾成功连接且无草稿，但设置区存在真实浏览器默认 value="on" 的 checkbox：进入 unreachable 应展示完整重连面板而非保活空壳
  {
    const origin = 'https://console.cold.test';
    const backup = 'https://console.backup.test';
    const env = createFakeEnv({ origin });
    const prefCheckbox = env.document.createElement('input');
    prefCheckbox.type = 'checkbox';
    prefCheckbox.value = 'on'; // HTMLInputElement checkbox 默认 value
    env.document.getElementById('notify-root').appendChild(prefCheckbox);

    const store = new Map([
      ['consoles', JSON.stringify([{ origin, name: '主控', peerId: 'cold-peer', lanOrigin: origin }, { origin: backup, name: '备用', peerId: 'backup-peer', lanOrigin: backup }])],
      ['current-console', origin],
      [consoleTokenKey(origin, 'cold-peer'), 'tok-cold'],
      [consoleTokenKey(backup, 'backup-peer'), 'tok-backup'],
    ]);
    env.window.AutoloopConsoleStorage = {
      async nativeGet({ key }) { return { value: store.get(key) ?? null }; },
      async nativeSet({ key, value }) { store.set(key, String(value)); return { ok: true }; },
      async nativeRemove({ key }) { store.delete(key); return { ok: true }; },
      async nativeSessionGet() { return { unlocked: true }; },
      async nativeSessionSet() { return { ok: true }; },
    };

    let serverDown = true;
    const restore1 = installGlobals(env, async url => {
      if (serverDown) throw new TypeError('Failed to fetch');
      const u = new URL(String(url), origin);
      if (u.pathname === '/api/mobile/session') {
        return { ok: true, status: 200, json: async () => ({ device: { name: '主人手机' }, consoleName: '主控' }) };
      }
      return { ok: true, status: 200, json: async () => (makeHubState()[u.pathname.replace('/api/mobile/api/', '')] ?? {}) };
    });
    const clock = shiftNow();
    try {
      env.window.location.hash = '#enter';
      await import(`${pathToFileURL(path.join(served, 'app.mjs')).href}?cold=${Date.now()}`);
      await flush(20);
      // 页面模块挂载后再挂入真实浏览器默认 value="on" 的偏好 checkbox，确认不被误判为输入草稿
      const lateCheckbox = env.document.createElement('input');
      lateCheckbox.type = 'checkbox';
      lateCheckbox.value = 'on';
      env.document.getElementById('notify-root').appendChild(lateCheckbox);
      for (let i = 0; i < 6; i += 1) {
        env.document.getElementById('reconnect').click();
        await flush(6);
      }
      assert.equal(env.document.getElementById('reconnect-panel').hidden, true, '首连失败不足 15 秒不出重连面板');
      clock.advance(16000);
      env.document.getElementById('reconnect').click();
      await flush(6);

      const keepaliveBanner = env.document.querySelector('[data-keepalive-banner]');
      const reconnectPanel = env.document.getElementById('reconnect-panel');
      const contentEl = env.document.querySelector('.content');
      assert.equal(keepaliveBanner.hidden, true, '冷启动无已加载内容且无草稿时不应被 checkbox value="on" 误触发保活横幅');
      assert.equal(reconnectPanel.hidden, false, '冷启动不可达应正常展示完整重连面板');
      assert.equal(contentEl.hidden, true, '冷启动无内容时隐藏空主内容区');

      // 一旦连上具备首屏内容，再进入 offline（尚未满 5 次退避 unreachable）时：横幅可立即打开多控制台切换面板
      serverDown = false;
      env.document.getElementById('reconnect-now').click();
      await flush(16);
      assert.equal(contentEl.hidden, false);

      serverDown = true;
      env.window.dispatchEvent(new env.FakeEvent('offline'));
      await flush(4);
      assert.equal(keepaliveBanner.hidden, true, '系统断网不足 15 秒不出横幅，内容照常');
      assert.equal(contentEl.hidden, false);
      clock.advance(16000);
      env.window.dispatchEvent(new env.FakeEvent('offline'));
      await flush(4);
      assert.equal(keepaliveBanner.hidden, false, '已加载内容后断网满约 15 秒展示非阻塞保活横幅');
      assert.match(keepaliveBanner.textContent, /手机网络不通/, '系统断网按原因提示手机网络不通');
      const switchBtn = env.document.getElementById('keepalive-switch');
      switchBtn.click();
      await flush(4);
      assert.equal(reconnectPanel.hidden, false, 'offline 态点击保活横幅「切换控制台」应能立即展开控制台切换面板');
      assert.equal(contentEl.hidden, false, '展开切换面板期间仍不隐藏已有主内容区');
    } finally {
      clock.restore();
      restore1();
    }
  }

  // 2) 并发写操作：结案说明等待异步 tokenStore.get() 期间若并发发出另一张卡 answer，reason 绝不串进 answer 请求体
  {
    const origin = 'https://console.race.test';
    const env = createFakeEnv({ origin });
    const posted = [];
    let releaseResolveToken = null;
    let holdNextToken = false;

    const restore2 = installGlobals(env, async (url, init = {}) => {
      const u = new URL(String(url));
      posted.push({ pathname: u.pathname, body: init.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });
    t.after(restore2);

    env.document.getElementById('app-main').hidden = false;
    env.document.getElementById('page-todos').hidden = false;

    const cards = [
      { id: 501, state: 'open', title: '结案卡', text: '带结案说明', options: ['A', 'B'], project: '/repo/alpha' },
      { id: 502, state: 'open', title: '并发回答卡', text: '并发提交选项', options: ['同意', '拒绝'], project: '/repo/alpha' },
    ];
    const ctx = {
      client: {
        origin,
        tokenStore: {
          async get() {
            if (holdNextToken) {
              holdNextToken = false;
              await new Promise(resolve => { releaseResolveToken = resolve; });
            }
            return 'tok-race';
          },
        },
        async api(key) {
          return makeHubState({ cards })[key] ?? {};
        },
      },
      state: { connection: 'online', canShowMain: () => true },
      hooks: {
        attachVoice() {},
        isVoiceActive: () => false,
        notify: { setBadge() {}, refresh() {} },
        tabs: { setTodoBadge() {} },
        projectFilter: { current: () => null, onChange: () => () => {} },
        consoles: { current: () => origin },
      },
    };

    const coreMod = await import(`${pathToFileURL(path.join(served, 'pages', 'core.mjs')).href}?race=${Date.now()}`);
    coreMod.mount(ctx);
    await flush(10);

    const card501 = env.document.querySelector('[data-card-id="501"]');
    const card502 = env.document.querySelector('[data-card-id="502"]');
    card501.querySelector('[data-card-quick="resolve"]').click();
    await flush(2);
    const prompt501 = card501.querySelector('[data-inline-prompt]');
    prompt501.querySelector('input').value = '仅属于 501 的结案备注';
    holdNextToken = true;
    prompt501.querySelector('[data-inline-prompt-confirm]').click();
    await flush(2);
    assert.equal(typeof releaseResolveToken, 'function', '501 结案正在等待异步 tokenStore.get');

    // 此时并发提交 502 的选项回答
    card502.querySelector('[data-card-option="0"]').click();
    card502.querySelector('[data-card-submit]').click();
    await flush(6);

    releaseResolveToken();
    await flush(8);

    const ans502 = posted.find(p => p.pathname === '/api/mobile/cards/502/answer');
    const res501 = posted.find(p => p.pathname === '/api/mobile/cards/501/resolve');
    assert.ok(ans502 && res501, '两笔并发请求均已发出');
    assert.equal(ans502.body?.reason, undefined, '501 的结案 reason 绝不可泄漏到并发的 502 answer 请求体');
    assert.equal(res501.body?.reason, '仅属于 501 的结案备注', '501 自身仍准确携带结案说明');
  }
});
