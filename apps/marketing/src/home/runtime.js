// The homepage's live product previews: the hero simulation (workspaces,
// agents, canvas, browser, simulators, pull requests) and the section mocks.
// Plain DOM code over the markup in ./markup. startHome() owns every timer,
// observer and window listener it creates, and its returned function stops
// them all, so the page can unmount (or remount under StrictMode) cleanly.
export function startHome(host) {
  var dead = false, timers = new Set(), intervals = new Set(), observers = [], unlisten = [];
  var setTimeout = function (fn, ms) {
    if (dead) return 0;
    var id = window.setTimeout(function () { timers.delete(id); if (!dead) fn(); }, ms);
    timers.add(id); return id;
  };
  var clearTimeout = function (id) { timers.delete(id); window.clearTimeout(id); };
  var setInterval = function (fn, ms) {
    if (dead) return 0;
    var id = window.setInterval(function () { if (!dead) fn(); }, ms);
    intervals.add(id); return id;
  };
  var clearInterval = function (id) { intervals.delete(id); window.clearInterval(id); };
  var requestAnimationFrame = function (fn) { return dead ? 0 : window.requestAnimationFrame(function (t) { if (!dead) fn(t); }); };
  var observer = function (cb, opts) { var o = new window.IntersectionObserver(cb, opts); observers.push(o); return o; };
  var listen = function (target, type, fn, opts) { target.addEventListener(type, fn, opts); unlisten.push(function () { target.removeEventListener(type, fn, opts); }); };
  var $ = function (id) { return host.querySelector('#' + id); };
  var dsPlace = null;

  var root = document.documentElement, nav = $('nav');
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* Scale each app mock to its column; on phones keep it legible and crop the right side. */
  function fit() {
    document.querySelectorAll('[data-fit]').forEach(function (el) {
      var box = el.parentElement, native = +el.dataset.fit;
      box.classList.remove('crop');
      var w = box.clientWidth, min = window.innerWidth <= 640 ? 0.62 : 0;
      var s = Math.min(1, Math.max(min, w / native));
      el._s = s;
      el.style.transform = 'scale(' + s + ')';
      el.style.marginLeft = Math.max(0, (w - native * s) / 2) + 'px';
      box.style.height = el.offsetHeight * s + 'px';
      box.classList.toggle('crop', native * s > w + 1);
    });
    if (dsPlace) dsPlace();
  }
  fit();
  listen(window, 'resize', fit);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { if (!dead) fit(); });

  listen(window, 'scroll', function () { nav.classList.toggle('scrolled', window.scrollY > 8); }, { passive: true });

  /* Reveal on scroll */
  var rvs = document.querySelectorAll('.rv');
  if (reduce || !('IntersectionObserver' in window)) rvs.forEach(function (el) { el.classList.add('in'); });
  else {
    var ro = observer(function (es) { es.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add('in'); ro.unobserve(e.target); } }); }, { rootMargin: '0px 0px -8% 0px' });
    rvs.forEach(function (el) { ro.observe(el); });
  }

  /* A looping timeline for one mock. It runs only while the mock is on screen. */
  function timeline(win, durs, onStep) {
    var n = durs.length, i = -1, timer = null, running = false;
    var ats = win.querySelectorAll('[data-at]'), shows = win.querySelectorAll('[data-show]');
    function apply(k) {
      i = k; win.dataset.step = k;
      ats.forEach(function (el) { el.classList.toggle('in', k >= +el.dataset.at); });
      shows.forEach(function (el) { var r = el.dataset.show.split('-'); el.classList.toggle('gone', k < +r[0] || k > +r[1]); });
      if (onStep) onStep(k);
    }
    function tick() { var k = (i + 1) % n; apply(k); timer = setTimeout(tick, durs[k]); }
    apply(reduce ? n - 1 : 0);
    return {
      start: function () { if (running || reduce) return; running = true; timer = setTimeout(tick, durs[i]); },
      stop: function () { running = false; clearTimeout(timer); }
    };
  }
  function whenVisible(el, on, off) {
    if (!('IntersectionObserver' in window)) { on(); return; }
    observer(function (es) { es.forEach(function (e) { e.isIntersecting ? on() : off && off(); }); }, { threshold: 0.3 }).observe(el);
  }

  /* Hero: a simulation of the app. Agents work at human speed, and every control answers. */
  (function () {
    var win = $('heroWin'), list = $('hpList'), head = $('hpHead'), chats = $('hpChats'), panes = $('hpPanes'), tabsEl = $('hpTabs'), pageEl = $('hpPage'), wsEl = $('hpWs');
    var input = $('hpInput'), pills = $('hpPills'), sendBtn = $('heroSend'), fx = $('hpFx');
    var LD = '<span class="ld"><i></i><i></i><i></i><i></i></span>';
    var T = 0, visible = false, hover = false, lastTouch = -1e9, W = {}, seq = 0, prNum = 231, menuEl = null, hist = [], hi = -1;
    var S = { view: 'ws', cur: null, sort: 'Last updated', filter: 'All', group: 'Repository', compact: false, expand: false, archived: false,
      dview: 'board', dproj: 'All projects', dq: '', dall: false, cztab: 'mcp', mcp: { GitHub: true, Linear: true, Playwright: false }, skills: [],
      tools: { Browser: true, 'Computer use': false }, create: { repo: 'acme-web', cloud: false, model: 0, perm: false, text: '' } };
    var MODELS = [['a-claude', 'Opus 5.5', 'Medium'], ['a-claude', 'Fable 5.2', 'High'], ['a-codex', 'GPT-6.1 Sol', 'High'], ['a-codex', 'GPT-5.6 Sol', 'Medium'], ['a-cursor', 'Composer 2.5', '']];
    setInterval(function () { if (visible) T += 100; }, 100);
    function wait(ms) { return new Promise(function (res) { if (reduce) return res(); var end = T + ms; (function tick() { if (T >= end) res(); else setTimeout(tick, visible ? 50 : 250); })(); }); }
    function idle(ms) { return T - lastTouch >= ms; }
    function all() { return Object.keys(W).map(function (k) { return W[k]; }); }
    function live() { return all().filter(function (w) { return !w.archived; }); }
    function I(n) { return '<svg class="i"><use href="#i-' + n + '"/></svg>'; }
    function LG(n) { return '<svg class="lg"><use href="#' + n + '"/></svg>'; }
    function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); }
    function hl(s) { return esc(s).replace(/('[^']*'|"[^"]*")|\b(import|from|export|function|const|let|return|await|async|new|class|test|for|if)\b/g, function (m, st) { return '<span class="' + (st ? 'st' : 'kw') + '">' + m + '</span>'; }); }
    function fmt(s) { s = Math.round(s); return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + ('0' + s % 60).slice(-2) + 's'; }
    function cap(s) { s = s.trim(); return s.charAt(0).toUpperCase() + s.slice(1); }
    function slug(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }
    function stat(a, d) { return '<span class="add">+' + a + '</span> <span class="del">−' + d + '</span>'; }

    /* Frames */
    function ck(m, fs) { return '<div class="ck' + (m ? ' m' : '') + '" style="font-size:' + fs + 'px"><div class="ck-top"><span class="ck-logo"></span>Acme<i></i></div><div class="ck-body"><div><h4 data-l>Payment</h4><div class="ck-f"><label>Card number</label><div class="ck-in" data-l>1234 5678 9012 3456</div></div><div class="ck-row"><div class="ck-f"><label>Expiry</label><div class="ck-in" data-l>MM / YY</div></div><div class="ck-f"><label>CVC</label><div class="ck-in" data-l>123</div></div></div><div class="ck-btn" data-l>Pay $48.00</div></div><div class="ck-sum" data-l><b>Order summary</b><div class="ck-li"><span>Pro plan</span><span>$40.00</span></div>' + (m ? '' : '<div class="ck-li"><span>Seats × 2</span><span>$8.00</span></div>') + '<div class="ck-li t"><span>Total</span><span>$48.00</span></div></div></div></div>'; }
    function ob(n, t, d, b) { return '<div class="ob"><div class="ob-art a' + n + '" data-l></div><b data-l>' + t + '</b><p data-l>' + d + '</p><span data-l>' + b + '</span><div class="ob-dots">' + [1, 2, 3].map(function (k) { return '<i' + (k === n ? ' class="on"' : '') + '></i>'; }).join('') + '</div></div>'; }
    function gf(t) { return '<div class="gf"><div class="gf-nav"><i></i>Acme</div><b data-l>' + esc(t) + '</b><p data-l>A first pass at the layout, ready to refine.</p><span data-l>Continue</span><u></u><u style="width:70%"></u></div>'; }
    var FR = {
      checkout: { n: 'Checkout', s: '1280 × 688', k: 1280 / 440, x: 66, y: 62, w: 440, h: 236, html: ck(false, 8.3) },
      mobile: { n: 'Checkout · Mobile', s: '390 × 844', k: 390 / 128, x: 66, y: 330, w: 128, h: 244, html: ck(true, 6.4) },
      button: { n: 'Button', k: 1, x: 226, y: 330, w: 280, h: 104, html: '<div class="bt-row"><span class="bt p" data-l>Primary</span><span class="bt s" data-l>Secondary</span><span class="bt g" data-l>Ghost</span></div>' },
      welcome: { n: 'Welcome', s: '390 × 844', k: 390 / 136, x: 66, y: 60, w: 136, h: 290, html: ob(1, 'Welcome to Acme', 'Set up your team in three short steps.', 'Get started') },
      invite: { n: 'Invite', s: '390 × 844', k: 390 / 136, x: 222, y: 60, w: 136, h: 290, html: ob(2, 'Invite your team', 'Add teammates by email or share a link.', 'Send invites') },
      finish: { n: 'Finish', s: '390 × 844', k: 390 / 136, x: 378, y: 60, w: 136, h: 290, html: ob(3, 'You are all set', 'Your workspace is ready to use.', 'Open Acme') }
    };
    function put(ws, id, o) { ws.items[id] = Object.assign({ kind: 'frame' }, o || FR[id]); ws.frames.push(id); ws.fresh = id; ws.sel = id; ws.layer = null; }
    function slot(ws, w, h) { var slots = [[66, 330], [66, 46], [232, 46], [398, 46], [232, 330], [398, 330], [66, 400], [232, 400], [398, 400], [232, 470], [398, 470], [150, 180]]; for (var i = 0; i < slots.length; i++) { var x = slots[i][0], y = slots[i][1]; if (!ws.frames.some(function (id) { var f = ws.items[id]; return x < f.x + f.w + 8 && x + w + 8 > f.x && y < f.y + f.h + 24 && y + h + 24 > f.y; })) return slots[i]; } return slots[slots.length - 1]; }

    /* Files */
    var html = function (h, p) { return '<main class="page">\n  <h1>' + h + '</h1>\n  <p>' + p + '</p>\n  <button class="button primary">Continue</button>\n</main>'; };
    var CODE = {
      'CheckoutPage.tsx': ["import { LegacyCheckout } from '../legacy/checkout'\n\nexport function CheckoutPage() {\n  return <LegacyCheckout />\n}", "import { PaymentForm } from '../components/PaymentForm'\nimport { OrderSummary } from '../components/OrderSummary'\nimport { useOrder } from '../lib/order'\n\nexport function CheckoutPage() {\n  const order = useOrder()\n  return (\n    <Page title=\"Checkout\">\n      <PaymentForm onSubmit={order.pay} />\n      <OrderSummary items={order.items} />\n    </Page>\n  )\n}"],
      'OrderSummary.tsx': "export function OrderSummary({ items }) {\n  const total = items.reduce((sum, item) => sum + item.price, 0)\n  return <Summary items={items} total={total} />\n}",
      'Button.tsx': "export function Button({ variant = 'primary', ...props }) {\n  return <button className={styles[variant]} {...props} />\n}",
      'Field.tsx': "export function Field({ label, ...props }) {\n  return (\n    <label className=\"field\">\n      <span>{label}</span>\n      <input {...props} />\n    </label>\n  )\n}",
      'PaymentForm.tsx': "import { Button } from './Button'\nimport { Field } from './Field'\n\nexport function PaymentForm({ onSubmit }) {\n  return (\n    <form onSubmit={onSubmit}>\n      <Field label=\"Card number\" name=\"card\" />\n      <Field label=\"Expiry\" name=\"expiry\" />\n      <Button>Pay $48.00</Button>\n    </form>\n  )\n}",
      'order.ts': "export function useOrder() {\n  const items = useCart()\n  return { items, pay: () => api.post('/orders', { items }) }\n}",
      'checkout.html': "<main class=\"checkout\">\n  <form class=\"payment\">\n    <h1>Payment</h1>\n    <label>Card number <input name=\"card\" /></label>\n    <button class=\"button primary\">Pay $48.00</button>\n  </form>\n  <aside class=\"summary\">Order summary</aside>\n</main>",
      'checkout.test.ts': "import { render, screen } from '@testing-library/react'\nimport { CheckoutPage } from '../src/pages/CheckoutPage'\n\ntest('shows the order total', async () => {\n  render(<CheckoutPage />)\n  expect(await screen.findByText('$48.00')).toBeVisible()\n})",
      'auth.test.ts': ["let session = sharedSession\n\ntest('keeps the session after refresh', async () => {\n  await refresh(session)\n  expect(session.user).toBeDefined()\n})", "let idp, session\n\nbeforeEach(async () => {\n  idp = mockIdentityProvider()\n  session = await idp.signIn('maya@acme.dev')\n})\n\ntest('keeps the session after refresh', async () => {\n  await refresh(session)\n  expect(session.user).toBeDefined()\n})"],
      'package.json': "{\n  \"name\": \"acme\",\n  \"scripts\": {\n    \"dev\": \"vite\",\n    \"test\": \"vitest run\"\n  }\n}",
      'rateLimit.ts': "import { RateLimiter } from './limiter'\n\nconst limiter = new RateLimiter({ window: '1m', max: 120 })\n\nexport async function rateLimit(req, res, next) {\n  const ok = await limiter.take(req.ip)\n  if (!ok) return res.status(429).send('Too many requests')\n  next()\n}",
      'limiter.ts': "export class RateLimiter {\n  constructor(private options: { window: string; max: number }) {}\n\n  async take(key: string) {\n    return (await this.store.increment(key)) <= this.options.max\n  }\n}",
      'routes.ts': ["import { Router } from 'express'\n\nexport const routes = Router()\nroutes.get('/v1/orders', listOrders)\nroutes.post('/v1/orders', createOrder)", "import { Router } from 'express'\nimport { rateLimit } from './middleware/rateLimit'\n\nexport const routes = Router()\nroutes.use(rateLimit)\nroutes.get('/v1/orders', listOrders)\nroutes.post('/v1/orders', createOrder)"],
      'routes.test.ts': "test('lists orders', async () => {\n  const res = await get('/v1/orders')\n  expect(res.status).toBe(200)\n})"
    };
    var WEB = ['design/checkout.html', 'src/components/Button.tsx', 'src/components/Field.tsx', 'src/components/PaymentForm.tsx', 'src/lib/order.ts', 'src/pages/CheckoutPage.tsx', 'tests/auth.test.ts', 'tests/checkout.test.ts', 'package.json'];
    var API = ['src/middleware/limiter.ts', 'src/routes.ts', 'tests/routes.test.ts', 'package.json'];
    var GEN = { 'acme-web': [[' ', 5, 'export function CheckoutPage() {'], ['+', 6, '  const { status } = useOrder()'], ['+', 7, "  if (status === 'loading') return <Spinner />"], [' ', 8, '  const order = useOrder()']], 'acme-api': [[' ', 4, 'export const routes = Router()'], ['+', 5, "routes.get('/v1/health', (req, res) => res.send('ok'))"], [' ', 6, "routes.get('/v1/orders', listOrders)"]] };

    function mk(o) {
      var api = o.repo === 'acme-api', cloud = o.place === 'cloud';
      var ws = Object.assign({ state: '', attn: 'Needs input', age: 'now', tab: api || cloud ? 'files' : 'design', nodesign: api || cloud, src: {}, pin: true, frames: [], items: {}, sel: null, layer: null, tool: 'move', paths: (api ? API : WEB).slice(), changed: {}, diff: null, term: [], pr: null, ctx: 10, model: 0, plan: false, atts: [], queue: [], draft: '', t: T + (++seq) }, o);
      ws.file = ws.file || (api ? 'src/routes.ts' : 'src/pages/CheckoutPage.tsx');
      if (!api && !cloud && o.canvas !== false) { put(ws, 'checkout'); put(ws, 'button'); ws.sel = ws.fresh = null; }
      ws.mods = {}; ws.sim = { ios: 0, android: 0 }; ws.web = { url: api ? 'localhost:8787/v1/orders' : 'localhost:3000/checkout', card: '', exp: '', cvc: '', paid: false, hits: 0, load: -1e9 };
      ws.flow = api || cloud ? [] : [ck(true, 8.6), '<div class="paid">' + ob(3, 'Payment complete', 'Order #1042 is confirmed.', 'Done') + '</div>'];
      ws.tx = document.createElement('div'); ws.tx.className = 'tx gone'; chats.appendChild(ws.tx);
      // Follow new messages only while the reader is at the bottom.
      ws.tx.addEventListener('scroll', function () { ws.pin = ws.tx.scrollHeight - ws.tx.scrollTop - ws.tx.clientHeight < 48; });
      W[ws.id] = ws; return ws;
    }
    function edit(ws, path, a, d, rows, isNew) {
      var file = path.split('/').pop();
      if (isNew && ws.paths.indexOf(path) < 0) ws.paths.push(path);
      ws.changed[path] = isNew ? 'A' : 'M';
      ws.diff = (ws.diff || []).filter(function (x) { return x.file !== file; }).concat([{ path: path.slice(0, -file.length), file: file, isNew: isNew, add: '+' + a, del: d ? '−' + d : '', rows: rows }]);
    }
    function stream(ws, lines) { setTab(ws, 'terminal'); (async function () { for (var i = 0; i < lines.length; i++) { ws.term.push(lines[i]); paint(ws, 'terminal'); await wait(i ? 420 : 1200); } })(); }
    function tests(ws, cmd, n) { return ['<span class="p">❯</span> ' + cmd, '', ' <span class="ok">✓</span> tests/' + (ws.repo === 'acme-api' ? 'routes' : 'checkout') + '.test.ts <span class="p">(' + n + ' tests) ' + (90 + n * 7) + 'ms</span>', '', ' Test Files  <span class="ok">1 passed</span> (1)', '      Tests  <span class="ok">' + n + ' passed</span> (' + n + ')', '']; }

    /* Transcript */
    function scroll(ws, force) { if (force) ws.pin = true; if (ws.pin) ws.tx.scrollTop = ws.tx.scrollHeight; }
    function add(ws, h, before) { var t = document.createElement('div'); t.innerHTML = h; var el = t.firstElementChild; el.classList.add('enter'); if (before && before.parentNode === ws.tx) ws.tx.insertBefore(el, before); else ws.tx.appendChild(el); scroll(ws); return el; }
    function user(ws, text, atts, queued) { return add(ws, '<div class="msg-u' + (queued ? ' queued' : '') + '">' + (atts && atts.length ? atts.map(function (a) { return '<span class="attach">' + I(a[0]) + esc(a[1]) + '</span> '; }).join('') + '<br />' : '') + esc(text) + '</div>'); }
    function tool(t) { return '<div class="tool">' + LD + I(t[0]) + t[1] + '<span class="tchip">' + t[2] + '</span>' + (t[3] ? '<small class="num">' + t[3] + '</small>' : '') + '</div>'; }
    function worked(ws, time, rows, before) {
      var h = add(ws, '<div class="tool worked" data-a="fold">' + I('chev-r') + 'Worked for ' + time + '</div>', before), box = document.createElement('div');
      box.className = 'wk-list gone';
      rows.forEach(function (r) { if (typeof r === 'string') box.insertAdjacentHTML('beforeend', r); else { r.classList.remove('enter', 'run'); box.appendChild(r); } });
      h.after(box);
    }
    function files(ws, f) { return add(ws, '<div class="fc"><div class="fc-h"><b>' + f.length + (f.length === 1 ? ' File' : ' Files') + ' Changed</b><span data-a="review">Review</span></div>' + f.map(function (x) { return '<div class="fc-r" data-a="review">' + I('file') + x[0] + '<em class="num"><span class="add">' + x[1] + '</span><span class="del">' + x[2] + '</span></em></div>'; }).join('') + '</div>'); }
    async function say(ws, text, before) { var p = add(ws, '<p class="say"></p>', before), w = text.split(' '); for (var i = 0; i < w.length; i++) { p.textContent += (i ? ' ' : '') + w[i]; scroll(ws); await wait(85); } }
    function setState(ws, s, label) { ws.state = s; if (label) ws.attn = label; if (s === 'done') ws.doneAt = T; refresh(ws); }
    async function run(ws, steps, secs) {
      var turn = [], spent = 0, span = steps.reduce(function (a, s) { return a + (s.ms || 0); }, 0) || 1, last = null;
      ws.stop = false; setState(ws, 'work');
      var tail = add(ws, '<div class="live">' + LD + '<span class="num">0s</span></div>');
      var end = function (s) {
        tail.remove(); if (last) last.classList.remove('run');
        if (turn.length) worked(ws, fmt(ws.stop ? secs * spent / span : secs), turn, turn[0]);
        var f = !ws.stop && (typeof s.done === 'function' ? s.done(ws) : s.done);
        add(ws, '<div class="turn">' + (ws.stop ? 'Stopped' : fmt(secs)) + '<span class="ib">' + I('copy') + '</span><span class="ib">' + I('dots') + '</span></div>');
        if (f && f.length) files(ws, f);
        setState(ws, ws.stop ? '' : 'done');
      };
      for (var k = 0; k < steps.length; k++) {
        var s = steps[k];
        if (last) { last.classList.remove('run'); last = null; }
        // A stopped turn dispatches nothing more: no tool row, no edit.
        if (ws.stop) return end(s);
        if (s.t) { last = add(ws, tool(s.t), tail); last.classList.add('run'); turn.push(last); }
        if (s.fx) s.fx(ws);
        if (s.say) await say(ws, typeof s.say === 'function' ? s.say(ws) : s.say, tail);
        if (s.done || ws.stop) return end(s);
        await wait(s.ms || 0);
        spent += s.ms || 0; tail.lastChild.textContent = fmt(secs * spent / span);
      }
    }

    /* What an agent does with a message */
    function kw(text) { var w = text.replace(/[^a-zA-Z ]/g, '').split(' ').filter(function (x) { return x.length > 3; }); return (w[w.length - 1] || 'handler').toLowerCase(); }
    function build(ws, text) {
      var p = ws.repo === 'acme-api' ? 'src/routes.ts' : 'src/pages/CheckoutPage.tsx', f = p.split('/').pop(), a = 8 + text.length % 30, d = 2 + text.length % 7;
      var r = { secs: 70 + text.length % 60, steps: [
        { t: ['file', 'Read', f], ms: 4200, fx: function () { ws.file = p; setTab(ws, 'files'); } },
        { t: ['search', 'Grep', kw(text), (2 + text.length % 6) + ' matches'], ms: 3800 },
        { t: ['edit', 'Edit', f, stat(a, d)], ms: 5200, fx: function () { edit(ws, p, a, d, GEN[ws.repo]); setTab(ws, 'changes'); } },
        { t: ['term', 'Bash', 'pnpm test'], ms: 6000, fx: function () { stream(ws, tests(ws, 'pnpm test', 12 + text.length % 9)); } },
        { say: 'Done. I made that change in ' + f + ' and the tests pass.' },
        { done: [[f, '+' + a, '−' + d]] }] };
      if (!ws.nodesign && text.length % 2 === 0) r.steps.splice(4, 0, { t: ['globe', 'Browser', ws.web.url], ms: 9800, fx: drive });
      return r;
    }
    function design(ws, text) {
      var title = cap(text.replace(/^(please\s+)?(design|draw|make|create|add|mock up|build)\s+(an?\s+|the\s+)?/i, '').replace(/[.!?]+$/, '')).slice(0, 28) || 'New frame', file = slug(title) + '.html';
      return { secs: 48, steps: [
        { t: ['frame', 'Design', file], ms: 6000, fx: function () { var at = slot(ws, 150, 170); put(ws, 'g' + (++seq), { n: title, k: 390 / 150, x: at[0], y: at[1], w: 150, h: 170, html: gf(title) }); edit(ws, 'design/' + file, 30 + title.length, 0, html(title, 'A first pass at the layout.').split('\n').map(function (l, i) { return ['+', i + 1, l]; }), true); ws.src['design/' + file] = html(title, 'A first pass at the layout.'); setTab(ws, 'design'); } },
        { t: ['globe', 'Browser', 'Capture frame'], ms: 4200 },
        { say: 'The “' + title + '” frame is on the canvas. Select it to adjust it, or attach it to a task to have it built.' },
        { done: [[file, '+' + (30 + title.length), '−0']] }] };
    }
    function prSteps(ws) {
      var n = ++prNum;
      return { secs: 16, steps: [
        { t: ['term', 'Bash', 'git push -u origin ' + ws.name], ms: 3600 },
        { t: ['pr', 'Create pull request', '#' + n], ms: 4200, fx: function () { ws.pr = { num: n, state: 'checks', t: T }; refresh(ws); wait(14000).then(function () { if (ws.pr.state !== 'checks') return; ws.pr.state = 'ready'; ws.pr.t = T; add(ws, '<div class="notif">' + I('check') + 'Checks passed. <b>Ready to merge</b></div>'); refresh(ws); }); } },
        { say: 'Pull request #' + n + ' is open. Its checks are running.' }, { done: [] }] };
    }
    function intent(ws, text) {
      var one = function (s) { return { secs: 3, steps: [{ say: s }, { done: [] }] }; };
      if (ws.place === 'cloud' && /\b(design|draw|mock|sketch|wireframe|frame|canvas|simulator|iphone|android|ios|device|phone|browser|preview|click|localhost)\b/i.test(text)) return one('Cloud workspaces run chat, files, Git and terminals. Design, the browser and simulators need a Local workspace.');
      if (/^\s*(hi|hello|hey|yo)\b/i.test(text)) return one('Hi. Tell me what to build, design or fix in this workspace.');
      if (/\bmerge\b/i.test(text)) return ws.pr && ws.pr.state === 'ready' ? { merge: true } : one(ws.pr ? 'Pull request #' + ws.pr.num + ' is not ready to merge yet.' : 'There is no pull request to merge yet. Ask me to open one.');
      if (/\b(pr|pull request)\b/i.test(text)) return ws.pr ? one('Pull request #' + ws.pr.num + ' is already open.') : prSteps(ws);
      if (/\btests?\b/i.test(text)) return { secs: 24, steps: [{ t: ['term', 'Bash', 'pnpm test'], ms: 5600, fx: function () { stream(ws, tests(ws, 'pnpm test', 20)); } }, { say: 'All 20 tests pass.' }, { done: [] }] };
      if (/\b(simulator|iphone|android|ios|device|phone)\b/i.test(text)) return ws.flow.length ? { secs: 22, steps: [SIM_STEP(ws), { say: 'I ran the app on the iPhone and Android simulators and tapped through the flow. Both behave the same.' }, { done: [] }] } : one('This repository has no app to run in a simulator.');
      if (/\b(browser|preview|click|localhost)\b/i.test(text)) return { secs: 26, steps: [{ t: ['globe', 'Browser', ws.web.url], ms: ws.nodesign ? 2600 : 9800, fx: drive }, { say: ws.nodesign ? 'The endpoint answers 200 and the rate limit counts down as expected.' : 'I filled in the form in the browser and paid a test order. The page works end to end.' }, { done: [] }] };
      if (!ws.nodesign && (/\b(design|draw|mock|sketch|wireframe)\b/i.test(text) || /\b(add|create|make|new)\b.*\b(frame|screen|layout)\b/i.test(text))) return design(ws, text);
      if (/\?\s*$|^\s*(what|how|why|where|which|explain)\b/i.test(text)) { var f = ws.file.split('/').pop(); return { secs: 14, steps: [{ t: ['search', 'Grep', kw(text)], ms: 3400 }, { t: ['file', 'Read', f], ms: 4000, fx: function () { setTab(ws, 'files'); } }, { say: 'I read ' + f + '. That logic lives there and nothing else depends on it. Tell me what to change and I will do it.' }, { done: [] }] }; }
      return build(ws, text);
    }
    async function respond(ws, text) {
      var r, resumed = true;
      if (ws.card) { ws.card.remove(); ws.card = null; r = ws.after; }
      else if (ws.pending) { ws.planEl.querySelector('button').remove(); r = ws.pending; ws.pending = null; }
      else { r = intent(ws, text); resumed = false; }
      if (r.merge) return merge(ws);
      if (ws.plan && !resumed && r.steps.length > 3) {
        ws.pending = r;
        ws.planEl = add(ws, '<div class="plan">Here is the plan.<ol>' + r.steps.filter(function (s) { return s.t; }).map(function (s) { return '<li>' + s.t[1] + ' ' + s.t[2] + '</li>'; }).join('') + '</ol><button type="button" class="bsm" data-a="approve">Approve plan</button></div>');
        return setState(ws, 'attn', 'Plan ready');
      }
      await run(ws, r.steps, r.secs);
    }
    async function post(ws, text, atts) {
      ws.t = T; ws.ctx = Math.min(94, ws.ctx + 5 + text.length / 10);
      if (ws.busy) { ws.queue.push({ text: text, atts: atts, el: user(ws, text, atts, true) }); return; }
      ws.busy = true; user(ws, text, atts); if (ws === S.cur) renderCmp();
      await wait(1000);
      await respond(ws, text);
      free(ws);
    }
    function free(ws) { ws.busy = false; if (ws === S.cur) renderCmp(); if (ws.queue.length) { var q = ws.queue.shift(); q.el.remove(); post(ws, q.text, q.atts); } }
    function ask(ws, q, opts) {
      ws.card = add(ws, '<div class="qc"><div class="qc-h">' + q + I('x') + '</div>' + opts.map(function (o, i) { return '<button class="qo" type="button" data-a="opt" data-v="' + i + '"><span>' + (i + 1) + '</span>' + o + '<span class="cb">' + I('check') + '</span></button>'; }).join('') + '<div class="qo"><span>0</span><span class="ph">Type something…</span></div></div>');
      ws.opts = opts; setState(ws, 'attn', 'Needs input');
    }
    async function answer(ws, i) { if (ws.busy || !ws.card) return; ws.choice = i; ws.card.querySelector('[data-v="' + i + '"]').classList.add('on'); await wait(600); post(ws, ws.opts[i]); }
    async function runPR(ws) { if (ws.busy || ws.pr) return; ws.busy = true; var r = prSteps(ws); await run(ws, r.steps, r.secs); free(ws); }
    async function merge(ws) {
      if (!ws.pr || ws.pr.state !== 'ready') return;
      ws.pr.state = 'merging'; refresh(ws); await wait(1700);
      ws.pr.state = 'merged'; ws.mergedAt = T;
      add(ws, '<div class="notif">' + I('merge') + 'Merged <b>#' + ws.pr.num + '</b> into main</div>');
      refresh(ws); if (ws === S.cur && S.view === 'ws') confetti();
    }
    async function archive(ws) {
      if (ws.archived) { ws.archived = false; return refresh(ws); }
      if (ws === S.cur && S.view === 'ws') { var next = live().filter(function (w) { return w !== ws; })[0]; if (next) go('ws', next.id); }
      var row = list.querySelector('[data-a="ws"][data-v="' + ws.id + '"]');
      if (row && !S.archived) { row.classList.add('leave'); await wait(380); }
      ws.archived = true; refresh(ws);
    }
    function confetti() {
      if (reduce) return;
      var ctx = fx.getContext('2d'), dpr = Math.min(2, window.devicePixelRatio || 1);
      fx.width = 1180 * dpr; fx.height = 700 * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      var cols = ['#4489FF', '#8B5CF6', '#22C55E', '#F59E0B', '#EC4899', '#EBEBEB'], P = [], n = 0, N = 190;
      for (var i = 0; i < 120; i++) { var a = -Math.PI / 2 + (Math.random() - .5) * 1.5, v = 11 + Math.random() * 9; P.push({ x: 590 + (Math.random() - .5) * 60, y: 712, vx: Math.cos(a) * v, vy: Math.sin(a) * v, r: Math.random() * 6.28, vr: (Math.random() - .5) * .3, sw: Math.random() * 6.28, w: 5 + Math.random() * 4, h: 2.5 + Math.random() * 2.5, c: cols[i % cols.length], round: i % 5 === 0, d: Math.floor(Math.random() * 14) }); }
      (function frame() {
        ctx.clearRect(0, 0, 1180, 700); n++;
        P.forEach(function (p) { if (n < p.d) return; p.vx *= .985; p.vy = p.vy * .985 + .24; p.x += p.vx + Math.sin(p.sw += .08) * .4; p.y += p.vy; p.r += p.vr; ctx.save(); ctx.globalAlpha = Math.max(0, Math.min(1, (N - n) / 50)); ctx.translate(p.x, p.y); ctx.rotate(p.r); ctx.scale(1, Math.cos(p.sw * 1.6)); ctx.fillStyle = p.c; if (p.round) { ctx.beginPath(); ctx.arc(0, 0, p.h * .9, 0, 6.28); ctx.fill(); } else ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); ctx.restore(); });
        if (n < N) requestAnimationFrame(frame); else ctx.clearRect(0, 0, 1180, 700);
      })();
    }

    /* Sidebar */
    function lead(ws) { return ws.state === 'work' ? LD : '<span class="dot' + (ws.state === 'attn' ? ' attn' : ws.state === 'done' ? ' done' + (T - ws.doneAt < 1300 ? ' ping' : '') : '') + '"></span>'; }
    function status(ws) { return ws.archived ? 'Archived' : ws.state === 'work' ? '<span class="shimmer">Working</span>' : ws.state === 'attn' ? '<span class="t-attn">' + ws.attn + '</span>' : ws.state === 'done' ? '<span class="t-done">Done</span>' : ws.age; }
    function prMark(ws) { return ws.pr ? '<span class="prm ' + (ws.pr.state === 'merged' ? 't-merged' : 't-open') + '">' + I(ws.pr.state === 'merged' ? 'merge' : 'pr') + '</span>' : ''; }
    function renderList() {
      var rows = all().filter(function (w) { return (S.archived || !w.archived) && (S.filter === 'All' || (S.filter === 'Working' ? w.state === 'work' : w.state === 'attn' || w.state === 'done')); });
      rows.sort(function (a, b) { return S.sort === 'Name' ? (a.name < b.name ? -1 : 1) : b.t - a.t; });
      var h = '<div class="sb-sec">My workspaces <small>' + rows.length + '</small><span class="grow"></span><button type="button" class="ib" style="width:22px;height:22px;margin-right:2px" data-a="viewmenu" aria-label="View options">' + I('filter') + '</button>' + I('chev') + '</div>';
      var row = function (ws) { var cls = 'ws' + (ws === S.cur && S.view === 'ws' ? ' on' : '') + (ws.archived ? ' arc' : '') + (ws.born ? ' enter' : ''); ws.born = false; return '<div class="' + cls + '" role="button" tabindex="0" data-a="ws" data-v="' + ws.id + '"><span class="ws-lead">' + lead(ws) + '</span><span class="ws-b"><span class="ws-top"><span class="ws-n">' + esc(ws.name) + '</span><span class="arch" data-a="arch" data-v="' + ws.id + '" title="' + (ws.archived ? 'Unarchive' : 'Archive') + '">' + I('archive') + '</span></span><span class="ws-m">' + I(ws.place) + status(ws) + prMark(ws) + '</span></span></div>'; };
      if (S.group === 'Repository') ['acme-web', 'acme-api'].forEach(function (g) { var r = rows.filter(function (w) { return w.repo === g; }); if (r.length) h += '<div class="sb-grp"><span class="av">A</span>' + g + ' <small>' + r.length + '</small><span class="gadd" data-a="newin" data-v="' + g + '" title="Create workspace in ' + g + '">' + I('plus') + '</span>' + I('chev') + '</div>' + r.map(row).join(''); });
      else h += rows.map(row).join('');
      list.className = 'sb-list' + (S.compact ? ' compact' : ''); list.innerHTML = h;
      win.querySelectorAll('[data-nav]').forEach(function (b) { b.classList.toggle('on', b.dataset.nav === S.view); });
    }

    /* Chat header and composer */
    function renderHead() {
      var ws = S.cur, p = ws.pr, pr = '';
      if (!p && ws.state === 'done' && ws.diff) pr = '<button type="button" class="prb create" data-a="pr">' + I('pr') + 'Create PR</button>';
      else if (p) pr = p.state === 'checks' ? '<span class="prb checks">' + LD + 'Checks running</span>' : p.state === 'ready' ? '<button type="button" class="prb ready" data-a="merge">' + I('merge') + 'Merge</button>' : p.state === 'merging' ? '<span class="prb merging">' + LD + 'Merging</span>' : '<span class="prb merged">' + I('merge') + 'Merged</span>';
      var key = ws.id + (p ? p.state : pr ? 'create' : '');
      head.innerHTML = I(ws.place) + '<span class="ch-t">' + esc(ws.title) + '</span><span class="grow"></span>' + pr + '<span class="ib">' + I('dots') + '</span><span class="ib">' + I('activity') + '</span><button type="button" class="ib wbt" data-a="wb" aria-label="Show panel">' + I('panel-r') + '</button>';
      if (head._key !== key && head.querySelector('.prb')) head.querySelector('.prb').classList.add('enter');
      head._key = key;
    }
    function renderCmp() {
      var ws = S.cur, m = MODELS[ws.model];
      $('hpModelBtn').innerHTML = LG(m[0]) + '<span>' + m[1] + '</span> <em>' + m[2] + '</em>';
      $('hpPlan').classList.toggle('on', ws.plan);
      $('hpGauge').style.setProperty('--p', Math.round(ws.ctx));
      pills.innerHTML = ws.atts.map(function (a, i) { return '<span class="apill" data-a="unpill" data-v="' + i + '">' + I(a[0]) + esc(a[1]) + I('x') + '</span>'; }).join('');
      var stop = ws.state === 'work' && !input.value.trim();
      sendBtn.classList.toggle('stop', stop); sendBtn.classList.toggle('on', !stop && !!input.value.trim());
      sendBtn.setAttribute('aria-label', stop ? 'Stop' : 'Send');
    }
    function grow(el) { el.style.height = 'auto'; el.style.height = Math.min(100, el.scrollHeight) + 'px'; }
    function submit() {
      var ws = S.cur, text = input.value.trim();
      if (!text) { if (ws.state === 'work') ws.stop = true; return; }
      var atts = ws.atts; ws.atts = []; input.value = ''; grow(input); renderCmp();
      post(ws, text, atts);
    }

    /* Workbench */
    var TABS = [['files', 'Files'], ['design', 'Design'], ['changes', 'Changes'], ['browser', 'Browser'], ['sim', 'Simulator'], ['agents', 'Agents'], ['terminal', 'Terminal']];
    function tabsFor(ws) { return ws.place === 'cloud' ? TABS.filter(function (t) { return t[0] !== 'design' && t[0] !== 'browser' && t[0] !== 'sim'; }) : TABS; }
    function renderTabs() {
      var ws = S.cur;
      tabsEl.innerHTML = tabsFor(ws).map(function (t) { return '<button type="button" role="tab" class="wt' + (ws.tab === t[0] ? ' on' : '') + '" data-a="tab" data-v="' + t[0] + '">' + t[1] + (t[0] === 'changes' && ws.diff ? ' <small>' + ws.diff.length + '</small>' : '') + '</button>'; }).join('') + '<span class="grow"></span><button type="button" class="ib" data-a="wb" aria-label="Hide panel">' + I('panel-r') + '</button>';
    }
    function setTab(ws, name) { var ch = ws.tab !== name; ws.tab = name; if (ws === S.cur && S.view === 'ws') { renderTabs(); renderPane(ch); } }
    function paint(ws, name) { if (ws === S.cur && S.view === 'ws' && ws.tab === name) renderPane(false); }
    function code(name, ws, path) { var c = ws.src[path] != null ? ws.src[path] : CODE[name] || ''; if (typeof c !== 'string') c = c[ws.changed[path] ? 1 : 0]; if (ws.choice) c = c.replace('mockIdentityProvider', 'localProvider'); return c.split('\n').map(function (l, i) { return '<div><u>' + (i + 1) + '</u><span>' + hl(l) + '</span></div>'; }).join(''); }
    function tree(ws) {
      var paths = ws.paths.slice().sort(function (a, b) { var ka = (a.indexOf('/') < 0 ? '1' : '0') + a, kb = (b.indexOf('/') < 0 ? '1' : '0') + b; return ka < kb ? -1 : 1; }), seen = {}, h = '';
      paths.forEach(function (p) {
        var parts = p.split('/'), dir = '';
        parts.forEach(function (part, d) {
          var pad = 'style="padding-left:' + (8 + d * 14) + 'px"';
          if (d < parts.length - 1) { dir += part + '/'; if (!seen[dir]) { seen[dir] = 1; h += '<div class="fs-r" ' + pad + '>' + I('chev') + part + '</div>'; } }
          else h += '<button type="button" class="fs-r' + (p === ws.file ? ' on' : '') + '" data-a="file" data-v="' + p + '" ' + pad + '>' + I('file') + part + (ws.changed[p] ? '<em class="' + (ws.changed[p] === 'A' ? 'add' : 't-attn') + '">' + ws.changed[p] + '</em>' : '') + '</button>';
        });
      });
      return h;
    }
    function pane(ws) {
      if (ws.tab === 'files') { var name = ws.file.split('/').pop(); return '<div class="fs"><div class="fs-tree">' + tree(ws) + '</div><div class="fs-view"><div class="fs-h">' + ws.file.slice(0, -name.length) + '<b>' + name + '</b></div><div class="code">' + code(name, ws, ws.file) + '</div></div></div>'; }
      if (ws.tab === 'design') {
        if (ws.nodesign) return '<div class="empty">' + I('frame') + 'This repository has no Design folder yet.</div>';
        var tl = function (t, ic) { return '<button type="button" class="cvt' + (ws.tool === t ? ' on' : '') + '" data-a="tool" data-v="' + t + '" aria-label="' + t + '">' + I(ic) + '</button>'; };
        return '<div class="cv t-' + ws.tool + '"><div class="cv-tools">' + tl('move', 'pointer') + tl('frame', 'frame') + tl('rect', 'square') + tl('text', 'type') + '<span class="cv-sep"></span><span class="cvt">' + I('palette') + '</span><span class="cvt">' + I('diamond') + '</span></div>' +
          ws.frames.map(function (id) { var f = ws.items[id], st = 'left:' + f.x + 'px;top:' + f.y + 'px;' + (f.kind === 'text' ? '' : 'width:' + f.w + 'px;height:' + f.h + 'px'); return f.kind === 'frame' ? '<div class="fr' + (ws.fresh === id ? ' enter' : '') + (ws.sel === id ? ' on' : '') + '" data-f="' + id + '" style="' + st + '"><span class="fr-n">' + esc(f.n) + '</span>' + (f.html || '') + '</div>' : '<div class="shp' + (f.kind === 'text' ? ' txt' : '') + '" data-f="' + id + '" style="' + st + '">' + (f.kind === 'text' ? 'Text' : '') + '</div>'; }).join('') +
          '<div class="selbox" style="opacity:0"><i></i><i></i><i></i><i></i><b></b></div><div class="dz"></div></div>';
      }
      if (ws.tab === 'changes') {
        if (!ws.diff) return '<div class="empty">' + I('file') + 'No changes yet.</div>';
        return '<div class="chg"><div class="pr-sum">' + ws.diff.length + (ws.diff.length > 1 ? ' files' : ' file') + ' changed</div>' + ws.diff.map(function (d) {
          return '<div class="fcard"><div class="fcard-h" data-a="fold">' + I('chev') + d.path + '<b>' + d.file + '</b>' + (d.isNew ? '<span class="tag-new">New</span>' : '') + '<span class="grow"></span><span class="num" style="font-family:var(--font-sans)"><span class="add">' + d.add + '</span> <span class="del">' + d.del + '</span></span></div>' +
            d.rows.map(function (r) { return '<div class="dl' + (r[0] === '+' ? ' a' : r[0] === '-' ? ' d' : '') + '"><i></i><u>' + r[1] + '</u><span>' + (hl(r[2]) || ' ') + '</span></div>'; }).join('') + '</div>';
        }).join('') + '</div>';
      }
      if (ws.tab === 'browser') return webPane(ws);
      if (ws.tab === 'sim') return simPane(ws);
      if (ws.tab === 'agents') {
        var groups = [['Needs you', function (w) { return w.state === 'attn' || w.state === 'done'; }], ['Working', function (w) { return w.state === 'work'; }], ['Idle', function (w) { return !w.state; }]];
        return '<div class="ag">' + groups.map(function (g) {
          var rows = live().filter(g[1]); if (!rows.length) return '';
          return '<div class="agc"><div class="agc-h">' + g[0] + ' <small>' + rows.length + '</small>' + I('chev') + '</div>' + rows.map(function (w) {
            var mark = w.state === 'work' ? LD : w.state ? '<span class="dot ' + w.state + '"></span>' : '<svg class="lg" style="color:var(--fg1)"><use href="#' + MODELS[w.model][0] + '"/></svg>';
            return '<button type="button" class="agr' + (w === ws ? ' on' : '') + '" data-a="ws" data-v="' + w.id + '"><span class="agr-lead">' + mark + '</span><span class="agr-b"><b>' + esc(w.title) + '</b><span>' + I(w.place) + status(w) + '</span></span><span class="open"></span></button>';
          }).join('') + '</div>';
        }).join('') + '</div>';
      }
      return '<div class="term" data-a="term">' + ws.term.join('\n') + (ws.term.length ? '\n' : '') + '<span class="p">❯</span> <input id="hpTerm" spellcheck="false" autocomplete="off" aria-label="Terminal" /></div>';
    }
    function renderPane(swap) {
      var had = document.activeElement && document.activeElement.id === 'hpTerm';
      panes.innerHTML = '<div class="pane' + (swap ? ' swap' : '') + '" role="tabpanel">' + pane(S.cur) + '</div>';
      S.cur.fresh = null;
      var t = panes.querySelector('.term'); if (t) { t.scrollTop = t.scrollHeight; if (had) $('hpTerm').focus({ preventScroll: true }); }
      if (S.cur.tab === 'design') { applyMods(S.cur); placeSel(false); }
    }
    function shell(ws, c) {
      c = c.trim(); ws.term.push('<span class="p">❯</span> ' + esc(c)); var out;
      if (!c) out = [];
      else if (c === 'clear') { ws.term = []; return paint(ws, 'terminal'); }
      else if (c === 'ls') out = [ws.nodesign ? 'package.json  src  tests' : 'design  package.json  src  tests'];
      else if (c === 'pwd') out = ['~/zeros/workspaces/' + ws.repo + '/' + ws.name];
      else if (/^git status/.test(c)) { var k = Object.keys(ws.changed); out = ['On branch ' + ws.name].concat(k.length ? k.map(function (p) { return '  <span class="' + (ws.changed[p] === 'A' ? 'ok">new file:   ' : 'bad">modified:   ') + p + '</span>'; }) : ['nothing to commit, working tree clean']); }
      else if (/^(pnpm|npm)( run)? test/.test(c)) { ws.term.pop(); return stream(ws, tests(ws, esc(c), 20)); }
      else if (c === 'help') out = ['Try: ls, pwd, git status, pnpm test, clear'];
      else out = ['zsh: command not found: ' + esc(c.split(' ')[0])];
      ws.term = ws.term.concat(out, ['']); paint(ws, 'terminal');
    }

    /* Canvas: select, move and draw */
    function placeSel(glide) {
      var ws = S.cur, cv = panes.querySelector('.cv'), box = cv && cv.querySelector('.selbox'); if (!box) return;
      var f = ws.items[ws.sel]; cv.querySelectorAll('.fr').forEach(function (el) { el.classList.toggle('on', el.dataset.f === ws.sel); });
      if (!f) { box.style.opacity = 0; var z = cv.querySelector('.dz'); z.innerHTML = ''; z._key = null; return; }
      var s = win._s || 1, c = cv.getBoundingClientRect(), el = cv.querySelector('[data-f="' + ws.sel + '"]'), t = ws.layer != null ? el.querySelectorAll('[data-l]')[ws.layer] : el, r = t.getBoundingClientRect();
      var w = r.width / s, h = r.height / s, k = f.k || 1;
      box.className = 'selbox' + (glide ? ' glide' : '');
      box.style.cssText = 'left:' + ((r.left - c.left) / s - 1) + 'px;top:' + ((r.top - c.top) / s - 1) + 'px;width:' + (w + 2) + 'px;height:' + (h + 2) + 'px';
      box.lastChild.textContent = f.kind === 'text' ? 'Text' : ws.layer == null && f.s ? f.s : Math.round(w * k) + ' × ' + Math.round(h * k);
      if (drag && drag.h) box.lastChild.textContent = drag.label;
      overlay(ws);
    }
    /* Design: what is selected, the edits made to it, and the toolbar and handles drawn over it */
    function boxy(n) { var c = getComputedStyle(n); return c.backgroundColor !== 'rgba(0, 0, 0, 0)' || parseFloat(c.borderTopWidth) > 0 || c.boxShadow !== 'none'; }
    function editOf(f, el, lay) { return lay || (f.kind === 'frame' ? el.querySelector('.ck-body') || el.children[1] : null) || el; }
    function selTarget(ws) {
      var cv = panes.querySelector('.cv'), el = cv && ws.sel && cv.querySelector('[data-f="' + ws.sel + '"]'); if (!el) return null;
      var f = ws.items[ws.sel], lay = ws.layer != null ? el.querySelectorAll('[data-l]')[ws.layer] : null;
      return { cv: cv, el: el, f: f, box: lay || el, edit: editOf(f, el, lay), key: ws.sel + ':' + (lay ? ws.layer : 'f'), text: f.kind === 'text' || (!!lay && !boxy(lay)) };
    }
    function applyMods(ws) {
      var cv = panes.querySelector('.cv'); if (!cv) return;
      Object.keys(ws.mods).forEach(function (key) {
        var p = key.split(':'), el = cv.querySelector('[data-f="' + p[0] + '"]'), f = ws.items[p[0]]; if (!el || !f) return;
        var lay = p[1] === 'f' ? null : el.querySelectorAll('[data-l]')[+p[1]], box = lay || el, edit = editOf(f, el, lay), m = ws.mods[key], root = !lay && f.kind === 'frame' && el.children[1];
        if (m.r != null) { box.style.borderRadius = m.r + 'px'; if (root) { root.style.borderRadius = m.r + 'px'; root.style.overflow = 'hidden'; } }
        if (m.ph != null) edit.style.padding = m.pv + 'px ' + m.ph + 'px';
        if (m.g != null) edit.style.gap = m.g + 'px';
        if (lay || f.kind === 'text') { box.style.fontWeight = m.b ? '700' : ''; box.style.fontStyle = m.i ? 'italic' : ''; box.style.textDecoration = m.u ? 'underline' : ''; if (m.fs) box.style.fontSize = m.fs + 'px'; }
        if (m.c) { if (m.bx) (root || box).style.background = m.c; else box.style.color = m.c; }
      });
    }
    function overlay(ws) {
      var t = selTarget(ws), dz = t && t.cv.querySelector('.dz'); if (!dz) return;
      var s = win._s || 1, c = t.cv.getBoundingClientRect(), k = t.f.k || 1, m = ws.mods[t.key] || {}, px = function (v) { return Math.round(v * k); };
      var R = function (n) { var r = n.getBoundingClientRect(); return { x: (r.left - c.left) / s, y: (r.top - c.top) / s, w: r.width / s, h: r.height / s }; };
      var b = R(t.box), cs = getComputedStyle(t.edit), bs = getComputedStyle(t.box), h = '', frame = t.box === t.el, sep = '<span class="sep"></span>', frozen = locked(ws, ws.sel);
      var btn = function (v, inner, on, title) { return '<button type="button" data-a="dt" data-v="' + v + '"' + (on ? ' class="on"' : '') + ' aria-label="' + title + '" title="' + title + '">' + inner + '</button>'; };
      var H = function (id, sx, sy, x, y, cls) { return frozen ? '' : '<i class="hd ' + cls + '" data-h="' + id + '" data-sx="' + sx + '" data-sy="' + sy + '" style="left:' + x + 'px;top:' + y + 'px"></i>'; };
      var tail = sep + btn('lock', I('lock'), m.lock, 'Lock') + sep + btn('chat', I('msg'), false, 'Add to chat') + sep + btn('more', I('dots'), false, 'More');
      if (t.text) h = '<div class="dtb">' + btn('fs', I('type') + 'Geist · <em>' + px(parseFloat(bs.fontSize)) + '</em>' + I('chev'), false, 'Font') + sep + btn('c', '<span class="swt" style="background:' + bs.color + '"></span>', false, 'Colour') + btn('b', '<b>B</b>', m.b, 'Bold') + btn('i', '<i style="font-style:italic;font-family:Georgia,serif">I</i>', m.i, 'Italic') + btn('u', '<u>U</u>', m.u, 'Underline') + btn('link', I('link'), false, 'Link') + sep + btn('list', I('list'), false, 'List') + btn('align', I('align'), false, 'Align') + tail + '</div>';
      else {
        var E = R(t.edit), rad = parseFloat(bs.borderTopLeftRadius) || 0, ph = parseFloat(cs.paddingLeft) || 0, pv = parseFloat(cs.paddingTop) || 0, kids = t.edit.children, zone = drag && drag.h ? drag.h : '';
        var g = /flex|grid/.test(cs.display) && kids.length > 1 && t.edit !== t.el ? parseFloat(cs.columnGap) || parseFloat(cs.rowGap) || 0 : 0, hasGap = g > 0 || m.g != null;
        var name = frame ? t.f.n : t.box.textContent.trim().slice(0, 16) || 'Layer', fill = m.c || (frame && t.f.kind === 'frame' ? '#ffffff' : bs.backgroundColor);
        h = '<div class="dtb">' + btn('name', I(frame && t.f.kind === 'frame' ? 'frame' : 'square') + esc(name), false, 'Layer') + sep + btn('c', '<span class="swt" style="background:' + fill + '"></span>', false, 'Fill') + btn('r', I('radius') + '<em>' + px(rad) + '</em>', false, 'Radius') + (t.f.kind === 'rect' ? '' : btn('p', I('pad') + '<em>' + px(ph) + '</em>', false, 'Padding')) + (hasGap ? btn('g', I('gap') + '<em>' + px(g) + '</em>', false, 'Gap') : '') + tail + '</div>';
        var d0 = Math.min(Math.max(rad, 8), Math.min(b.w, b.h) / 2);
        [[1, 1], [-1, 1], [1, -1], [-1, -1]].slice(0, Math.min(b.w, b.h) < 34 ? 1 : 4).forEach(function (q) { h += H('r', q[0] * .5, q[1] * .5, q[0] > 0 ? b.x + d0 : b.x + b.w - d0, q[1] > 0 ? b.y + d0 : b.y + b.h - d0, 'r'); });
        if (E.w > 46 && E.h > 26 && t.f.kind !== 'rect') {
          var ax = Math.max(ph, 6) / 2, ay = Math.max(pv, 6) / 2;
          h += H('pl', 1, 0, E.x + ax, E.y + E.h / 2, 'p h') + H('pr', -1, 0, E.x + E.w - ax, E.y + E.h / 2, 'p h') + H('pt', 0, 1, E.x + E.w / 2, E.y + ay, 'p v') + H('pb', 0, -1, E.x + E.w / 2, E.y + E.h - ay, 'p v');
          if (zone[0] === 'p') h += '<i class="pz" style="left:' + E.x + 'px;top:' + E.y + 'px;width:' + E.w + 'px;height:' + E.h + 'px;border-width:' + pv + 'px ' + ph + 'px"></i>';
        }
        if (hasGap) {
          var A = R(kids[0]), B = R(kids[1]), hor = B.x >= A.x + A.w - 1;
          h += hor ? H('g', 1, 0, (A.x + A.w + B.x) / 2, E.y + E.h / 2, 'p h g') : H('g', 0, 1, E.x + E.w / 2, (A.y + A.h + B.y) / 2, 'p v g');
          if (zone === 'g') h += '<i class="pz gz" style="' + (hor ? 'left:' + (A.x + A.w) + 'px;top:' + E.y + 'px;width:' + (B.x - A.x - A.w) + 'px;height:' + E.h + 'px' : 'left:' + E.x + 'px;top:' + (A.y + A.h) + 'px;width:' + E.w + 'px;height:' + (B.y - A.y - A.h) + 'px') + '"></i>';
        }
      }
      dz.innerHTML = h;
      var tb = dz.querySelector('.dtb'), tw = tb.offsetWidth, top = frame ? Math.max(4, b.y - 58) : b.y - 46;
      if (top < 4) top = b.y + b.h + 30;
      tb.style.left = Math.max(48, Math.min(t.cv.clientWidth - tw - 8, b.x + b.w / 2 - tw / 2)) + 'px'; tb.style.top = top + 'px';
      if (dz._key !== t.key && !drag) tb.classList.add('in');
      dz._key = t.key;
    }
    function locked(ws, id) { var m = ws.mods[id + ':f']; return !!(m && m.lock); }
    function dtAct(v) {
      var ws = S.cur, t = selTarget(ws); if (!t) return;
      var m = ws.mods[t.key] = ws.mods[t.key] || {}, k = t.f.k || 1, cs = getComputedStyle(t.edit), PAL = ['#1f1f1f', '#2F6FEB', '#8B5CF6', '#EC4899', '#F59E0B', '#f1efeb'];
      if (v === 'b' || v === 'i' || v === 'u' || v === 'lock') m[v] = !m[v];
      else if (v === 'c') { m.ci = ((m.ci == null ? -1 : m.ci) + 1) % (t.text ? 5 : 6); m.c = PAL[m.ci]; m.bx = !t.text; }
      else if (v === 'fs') { m.fs0 = m.fs0 || parseFloat(getComputedStyle(t.box).fontSize); m.fn = ((m.fn || 0) + 1) % 3; m.fs = m.fs0 * [1, 1.15, 1.3][m.fn]; }
      else if (v === 'r') { var br = t.box.getBoundingClientRect(), mx = Math.min(br.width, br.height) / (win._s || 1) / 2, r0 = m.r != null ? m.r : parseFloat(getComputedStyle(t.box).borderTopLeftRadius) || 0; m.r = r0 >= mx - .5 ? 0 : Math.min(mx, r0 + 8 / k); }
      else if (v === 'p') { if (m.ph == null) { m.ph = parseFloat(cs.paddingLeft) || 0; m.pv = parseFloat(cs.paddingTop) || 0; } var over = m.ph * k >= 40; m.ph = over ? 0 : m.ph + 8 / k; m.pv = over ? 0 : m.pv + 8 / k; }
      else if (v === 'g') { var g0 = m.g != null ? m.g : parseFloat(cs.columnGap) || parseFloat(cs.rowGap) || 0; m.g = g0 * k >= 48 ? 0 : g0 + 8 / k; }
      else if (v === 'chat') { ws.atts.push(['frame', t.f.n]); renderCmp(); return input.focus({ preventScroll: true }); }
      else return;
      applyMods(ws); placeSel(false);
    }

    /* Browser and simulators: pages you can use, and that an agent can drive */
    function vis(ws, tab) { return ws === S.cur && S.view === 'ws' && ws.tab === tab; }
    function drv(ws, k) { return ws.driving === k ? '<span class="drv">' + LD + MODELS[ws.model][1] + ' is driving</span>' : ''; }
    function acur(ws) { var p = ws.driving && ws.ptr; return '<span class="acur" style="' + (p ? 'left:' + p.x + 'px;top:' + p.y + 'px' : 'opacity:0;left:62%;top:78%') + '"><svg viewBox="0 0 24 24"><path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z"/></svg><b>' + MODELS[ws.model][1] + '</b></span>'; }
    function shop(ws) {
      var b = ws.web, fld = function (k, label, ph) { return '<div class="ck-f"><label>' + label + '</label><input class="ck-in" data-w="' + k + '" placeholder="' + ph + '" value="' + esc(b[k]).replace(/"/g, '&quot;') + '" aria-label="' + label + '" autocomplete="off" /></div>'; };
      if (b.paid) return '<div class="shop done"><span class="ok-ic">' + I('check') + '</span><h4>Payment complete</h4><p>Order #1042 is confirmed. A receipt is on its way.</p><button type="button" class="ck-btn" data-a="unpay" style="width:auto;padding:0 1.4em">Back to checkout</button></div>';
      return '<div class="ck shop"><div class="ck-top"><span class="ck-logo"></span>Acme<i></i></div><div class="ck-body"><div><h4>Payment</h4>' + fld('card', 'Card number', '1234 5678 9012 3456') + '<div class="ck-row">' + fld('exp', 'Expiry', 'MM / YY') + fld('cvc', 'CVC', '123') + '</div><button type="button" class="ck-btn" data-a="pay">Pay $48.00</button></div><div class="ck-sum"><b>Order summary</b><div class="ck-li"><span>Pro plan</span><span>$40.00</span></div><div class="ck-li"><span>Seats × 2</span><span>$8.00</span></div><div class="ck-li t"><span>Total</span><span>$48.00</span></div></div></div></div>';
    }
    function webPane(ws) {
      var b = ws.web, body = ws.nodesign ? '<pre class="bw-json">' + esc(JSON.stringify({ orders: [{ id: 1042, total: 48, status: 'paid' }, { id: 1041, total: 20, status: 'paid' }], rateLimit: { limit: 120, remaining: 120 - b.hits } }, null, 2)) + '</pre>' : shop(ws);
      return '<div class="bw"><div class="bw-bar"><span class="ib">' + I('left') + '</span><span class="ib">' + I('right') + '</span><button type="button" class="ib" data-a="reload" aria-label="Reload">' + I('reload') + '</button><span class="bw-url">' + I('globe') + b.url + '</span>' + drv(ws, 'web') + '</div><div class="bw-load' + (T - b.load < 1000 ? ' go' : '') + '"></div><div class="bw-view" data-ptr>' + body + acur(ws) + '</div></div>';
    }
    function simPane(ws) {
      if (!ws.flow.length) return '<div class="empty">' + I('phone') + 'This repository has no app to run in a simulator.</div>';
      var dev = function (id, name, os) { return '<div class="dev ' + id + '"><div class="dev-s"><i class="dev-n"></i><div class="dev-v" data-dev="' + id + '">' + ws.flow[ws.sim[id]] + '</div></div><span class="dev-l">' + name + '<small>' + os + '</small></span></div>'; };
      return '<div class="bw"><div class="bw-bar"><span class="bw-run"><i></i>Acme is running on 2 devices</span><span class="grow"></span>' + drv(ws, 'sim') + '</div><div class="sim-in" data-ptr>' + dev('ios', 'iPhone 17 Pro', 'iOS 26') + dev('android', 'Pixel 10', 'Android 16') + acur(ws) + '</div></div>';
    }
    function spot(ws, sel) {
      var host = ws === S.cur && S.view === 'ws' && panes.querySelector('[data-ptr]'), el = host && host.querySelector(sel); if (!el) return null;
      var s = win._s || 1, h = host.getBoundingClientRect(), r = el.getBoundingClientRect();
      return { host: host, x: (r.left + r.width / 2 - h.left) / s, y: (r.top + r.height * .6 - h.top) / s };
    }
    async function point(ws, sel) { var p = spot(ws, sel); if (p) { ws.ptr = p; var c = p.host.querySelector('.acur'); if (c) c.style.cssText = 'left:' + p.x + 'px;top:' + p.y + 'px'; } await wait(820); }
    function ripple(ws, sel) { var p = spot(ws, sel); if (!p) return; var i = document.createElement('i'); i.className = 'rip'; i.style.left = p.x + 'px'; i.style.top = p.y + 'px'; p.host.appendChild(i); setTimeout(function () { i.remove(); }, 650); }
    async function drive(ws) {
      var b = ws.web; ws.driving = 'web'; ws.ptr = null; b.paid = false; b.card = b.exp = b.cvc = ''; b.load = T; setTab(ws, 'browser');
      await wait(1100);
      if (ws.nodesign) { b.hits++; b.load = T; paint(ws, 'browser'); await wait(1000); }
      else {
        var fill = async function (k, val) { await point(ws, '[data-w="' + k + '"]'); for (var i = 1; i <= val.length; i++) { b[k] = val.slice(0, i); var el = vis(ws, 'browser') && panes.querySelector('[data-w="' + k + '"]'); if (el) el.value = b[k]; await wait(55); } await wait(250); };
        await fill('card', '4242 4242 4242 4242'); await fill('exp', '12 / 28'); await fill('cvc', '123');
        await point(ws, '[data-a="pay"]'); ripple(ws, '[data-a="pay"]'); await wait(300); b.paid = true; paint(ws, 'browser'); await wait(1300);
      }
      ws.driving = null; ws.ptr = null; paint(ws, 'browser');
    }
    async function simTap(ws, id, agent) {
      var v = '.dev-v[data-dev="' + id + '"]', sel = v + ' .ob>span,' + v + ' .ck-btn';
      if (agent) await point(ws, sel);
      ripple(ws, sel); await wait(agent ? 280 : 150);
      ws.sim[id] = (ws.sim[id] + 1) % ws.flow.length;
      var el = vis(ws, 'sim') && panes.querySelector(v); if (el) { el.innerHTML = ws.flow[ws.sim[id]]; el.firstElementChild.classList.add('slide'); }
    }
    async function simDrive(ws) {
      if (!ws.flow.length) return; ws.driving = 'sim'; ws.ptr = null; ws.sim = { ios: 0, android: 0 }; setTab(ws, 'sim');
      await wait(1300);
      for (var n = 1; n < ws.flow.length; n++) for (var d = 0; d < 2; d++) { await simTap(ws, d ? 'android' : 'ios', true); await wait(650); }
      await wait(500); ws.driving = null; ws.ptr = null; paint(ws, 'sim');
    }
    var SIM_STEP = function (ws) { return { t: ['phone', 'Simulator', 'iPhone 17 Pro, Pixel 10'], ms: ws.flow.length > 2 ? 9200 : 6200, fx: simDrive }; };

    /* Summary island */
    function renderIsl(enter) {
      var el = $('hpIsl'), ws = S.cur, on = S.view === 'ws' && win.classList.contains('wb-shut');
      el.classList.toggle('gone', !on); if (!on) return;
      var a = 0, d = 0, ts = null, p = ws.pr; (ws.diff || []).forEach(function (x) { a += parseInt(x.add.slice(1), 10) || 0; d += parseInt(x.del.slice(1), 10) || 0; });
      for (var i = ws.term.length - 1; i >= 0 && !ts; i--) ts = /Tests\s+<span class="(ok|bad)">(\d+) (\w+)/.exec(ws.term[i]);
      var row = function (tab, ic, label, right) { return '<button type="button" class="isl-r" data-a="isl" data-v="' + tab + '">' + I(ic) + label + (right ? '<small>' + right + '</small>' : '') + '</button>'; };
      var git = !p ? (ws.diff ? '<button type="button" class="bsm" data-a="pr"' + (ws.state === 'done' ? '' : ' disabled') + '>' + I('pr') + 'Create PR</button><small>' + ws.diff.length + (ws.diff.length > 1 ? ' changed files' : ' changed file') + '</small>' : '<small>No changes yet</small>')
        : p.state === 'ready' ? '<button type="button" class="prb ready" data-a="merge">' + I('merge') + 'Merge</button><small>#' + p.num + ' · checks passed</small>' : '<small>#' + p.num + ' · ' + (p.state === 'merged' ? 'merged' : p.state === 'merging' ? 'merging' : 'checks running') + '</small>';
      el.innerHTML = '<div class="isl-h">' + I('branch') + '<b>' + esc(ws.name) + '</b></div><div class="isl-l">Environment</div>' + (ws.place === 'cloud' ? row('files', 'cloud', 'Zeros Cloud', '<i class="pulse"></i>Running') : row('browser', 'globe', 'Dev server', '<i class="pulse"></i>' + ws.web.url.split('/')[0])) + row('terminal', 'term', 'Test suite', ts ? '<span class="' + (ts[1] === 'ok' ? 't-open' : 't-fail') + '">' + ts[2] + ' ' + ts[3] + '</span>' : 'Not run') +
        '<div class="isl-sep"></div>' + row('changes', 'code', 'Changes', ws.diff ? '<span class="add">+' + a + '</span> <span class="del">−' + d + '</span>' : '') + (ws.place === 'cloud' ? '' : row('design', 'frame', 'Design', ws.nodesign ? '' : ws.frames.length + ' frames') + row('sim', 'phone', 'Simulator', ws.flow.length ? '2 devices' : '')) + row('files', 'file', 'Files') +
        '<div class="isl-sep"></div><div class="isl-l">Git status</div><div class="isl-g">' + git + '</div>';
      if (enter) { el.classList.remove('enter'); void el.offsetWidth; el.classList.add('enter'); }
    }

    var drag = null;
    panes.addEventListener('pointerdown', function (e) {
      var cv = e.target.closest('.cv'); if (!cv || e.target.closest('.cv-tools') || e.button) return;
      var ws = S.cur, s = win._s || 1, c = cv.getBoundingClientRect(), x = (e.clientX - c.left) / s, y = (e.clientY - c.top) / s;
      if (e.target.closest('.dtb')) return;
      var hd = e.target.closest('[data-h]');
      if (hd) {
        if (locked(ws, ws.sel)) { e.preventDefault(); return; }
        var st = selTarget(ws), m = ws.mods[st.key] = ws.mods[st.key] || {}, hs = getComputedStyle(st.edit), h = hd.dataset.h, br = st.box.getBoundingClientRect();
        if (h[0] === 'p' && m.ph == null) { m.ph = parseFloat(hs.paddingLeft) || 0; m.pv = parseFloat(hs.paddingTop) || 0; }
        if (h === 'g' && m.g == null) m.g = parseFloat(hs.columnGap) || parseFloat(hs.rowGap) || 0;
        if (h === 'r' && m.r == null) m.r = parseFloat(getComputedStyle(st.box).borderTopLeftRadius) || 0;
        drag = { h: h, x: x, y: y, cv: cv, key: st.key, k: st.f.k || 1, sx: +hd.dataset.sx, sy: +hd.dataset.sy, v: h === 'r' ? m.r : h === 'g' ? m.g : h === 'pl' || h === 'pr' ? m.ph : m.pv, max: h === 'r' ? Math.min(br.width, br.height) / s / 2 : 64, label: '' };
        drag.label = (h === 'r' ? 'Radius ' : h === 'g' ? 'Gap ' : 'Padding ') + Math.round(drag.v * drag.k);
        placeSel(false); e.preventDefault(); return;
      }
      if (ws.tool === 'text') { put(ws, 's' + (++seq), { kind: 'text', n: 'Text', x: x, y: y - 10, w: 30, h: 20 }); ws.fresh = null; ws.tool = 'move'; return renderPane(false); }
      if (ws.tool !== 'move') { var d = document.createElement('div'); d.className = 'draw'; cv.appendChild(d); drag = { draw: d, x: x, y: y, cv: cv }; }
      else {
        var el = e.target.closest('[data-f]');
        if (!el) { ws.sel = null; ws.layer = null; return placeSel(false); }
        var id = el.dataset.f, f = ws.items[id], lay = e.target.closest('[data-l]'), deep = ws.sel === id && lay ? [].indexOf.call(el.querySelectorAll('[data-l]'), lay) : null;
        if (ws.sel !== id) { ws.sel = id; ws.layer = null; placeSel(false); }
        drag = { id: id, el: el, ox: x - f.x, oy: y - f.y, cv: cv, deep: deep, moved: false, x: x, y: y, lock: locked(ws, id) };
      }
      e.preventDefault();
    });
    listen(window, 'pointermove', function (e) {
      if (!drag) return;
      var ws = S.cur, s = win._s || 1, c = drag.cv.getBoundingClientRect(), x = (e.clientX - c.left) / s, y = (e.clientY - c.top) / s;
      if (drag.h) {
        var m = ws.mods[drag.key], v = Math.max(0, Math.min(drag.max, drag.v + (x - drag.x) * drag.sx + (y - drag.y) * drag.sy)), h = drag.h;
        if (h === 'r') m.r = v; else if (h === 'g') m.g = v; else if (h === 'pl' || h === 'pr') m.ph = v; else m.pv = v;
        drag.label = (h === 'r' ? 'Radius ' : h === 'g' ? 'Gap ' : 'Padding ') + Math.round(v * drag.k);
        applyMods(ws); return placeSel(false);
      }
      if (drag.draw) { drag.draw.style.cssText = 'left:' + Math.min(x, drag.x) + 'px;top:' + Math.min(y, drag.y) + 'px;width:' + Math.abs(x - drag.x) + 'px;height:' + Math.abs(y - drag.y) + 'px'; drag.x2 = x; drag.y2 = y; return; }
      if (drag.lock || (!drag.moved && Math.abs(x - drag.x) + Math.abs(y - drag.y) < 4)) return;
      drag.moved = true; ws.layer = null;
      var f = ws.items[drag.id]; f.x = Math.round(x - drag.ox); f.y = Math.round(y - drag.oy);
      drag.el.style.left = f.x + 'px'; drag.el.style.top = f.y + 'px'; placeSel(false);
    });
    listen(window, 'pointerup', function () {
      if (!drag) return; var ws = S.cur, d = drag; drag = null;
      if (d.h) return placeSel(false);
      if (d.draw) {
        var w = Math.abs((d.x2 || d.x) - d.x), h = Math.abs((d.y2 || d.y) - d.y), frame = ws.tool === 'frame'; d.draw.remove();
        if (w > 8 && h > 8) { var n = ws.frames.filter(function (id) { return /^s/.test(id); }).length + 1; put(ws, 's' + (++seq), { kind: frame ? 'frame' : 'rect', n: frame ? 'Frame ' + n : 'Rectangle', x: Math.min(d.x, d.x2), y: Math.min(d.y, d.y2), w: w, h: h, html: '' }); ws.fresh = null; }
        ws.tool = 'move'; return renderPane(false);
      }
      if (!d.moved && d.deep != null && d.deep >= 0) { ws.layer = d.deep; placeSel(true); }
    });

    /* Pages */
    function colOf(w) { return w.pr && w.pr.state === 'merged' ? 3 : w.pr ? 2 : w.state ? 1 : 0; }
    function pageHome() {
      var ws = all().filter(function (w) { return (S.dall || !w.archived) && (S.dproj === 'All projects' || w.repo === S.dproj) && (!S.dq || (w.name + ' ' + w.title).toLowerCase().indexOf(S.dq.toLowerCase()) >= 0); });
      var cols = [['Backlog', 'b'], ['In progress', 'p'], ['In review', 'r'], ['Done', 'd']];
      var h = '<div class="pg"><div class="pg-h"><h3>Dashboard</h3><span class="seg"><button type="button" class="' + (S.dview === 'board' ? 'on' : '') + '" data-a="dview" data-v="board" aria-label="Board" style="padding:0 6px">' + I('board') + '</button><button type="button" class="' + (S.dview === 'list' ? 'on' : '') + '" data-a="dview" data-v="list" aria-label="List" style="padding:0 6px">' + I('list') + '</button></span></div>' +
        '<div class="pg-bar"><label class="srch">' + I('search') + '<input id="hpSearch" placeholder="Search workspaces…" value="' + esc(S.dq) + '" aria-label="Search workspaces" /></label><span class="grow"></span><button type="button" class="wt" data-a="dall">' + I('check') + (S.dall ? 'Showing all' : 'Hiding archived') + '</button><span class="wt">' + I('sort') + 'Last active</span><span class="wt">' + I('sliders') + 'Display</span></div>' +
        '<div class="pg-bar">' + ['All projects', 'acme-web', 'acme-api'].map(function (p) { return '<button type="button" class="chipx' + (S.dproj === p ? ' on' : '') + '" data-a="dproj" data-v="' + p + '">' + (p === 'All projects' ? '' : '<span class="av">A</span>') + p + '</button>'; }).join('') + '</div>';
      var card = function (w) { return '<button type="button" class="cardx" data-a="ws" data-v="' + w.id + '"><span><span class="av">A</span>' + esc(w.name) + '<span class="sti ' + cols[colOf(w)][1] + ' end"></span></span><b>' + esc(w.title) + '</b><span>' + w.repo + (w.diff ? ' <span class="add">' + w.diff[0].add + '</span>' : '') + '<span class="end">You</span></span><span>' + I(w.place) + status(w) + '</span></button>'; };
      if (S.dview === 'board') h += '<div class="board">' + cols.map(function (c, i) { var r = ws.filter(function (w) { return colOf(w) === i; }); return '<div><div class="col-h"><span class="sti ' + c[1] + '"></span>' + c[0] + ' <small>' + r.length + '</small></div>' + r.map(card).join('') + '</div>'; }).join('') + '</div>';
      else h += '<div>' + ws.map(function (w) { return '<button type="button" class="lrow" data-a="ws" data-v="' + w.id + '"><span class="sti ' + cols[colOf(w)][1] + '"></span><b>' + esc(w.title) + '</b>' + w.repo + ' · ' + esc(w.name) + '<small>' + status(w) + '</small></button>'; }).join('') + '</div>';
      return h + '</div>';
    }
    function pageCreate() {
      var c = S.create, m = MODELS[c.model];
      return '<div class="pg"><div class="cr"><canvas class="dither" id="hpDither" aria-hidden="true"></canvas><div class="cr-in"><div class="cr-top"><button type="button" class="wt" data-a="crepo" style="color:var(--fg1)">' + c.repo + I('chev') + '</button><span class="wt">' + I(c.cloud ? 'cloud' : 'laptop') + 'main' + I('chev') + '</span><span class="grow"></span><span class="seg"><button type="button" class="' + (c.cloud ? '' : 'on') + '" data-a="cplace" data-v="0" aria-label="Local" style="padding:0 8px">' + I('laptop') + '</button><button type="button" class="' + (c.cloud ? 'on' : '') + '" data-a="cplace" data-v="1" aria-label="Cloud" style="padding:0 8px">' + I('cloud') + '</button></span></div>' +
        '<div class="cmp"><textarea id="hpNew" rows="1" placeholder="What do you want to work on?" aria-label="Describe the task">' + esc(c.text) + '</textarea><div class="cmp-row"><span class="ib">' + I('plus') + '</span><button type="button" class="model" data-a="cmodel">' + LG(m[0]) + '<span>' + m[1] + '</span> <em>' + m[2] + '</em></button><button type="button" class="ib' + (c.perm ? ' on' : '') + '" data-a="cperm" aria-label="Permission mode">' + I('shield') + '</button><span class="grow"></span><button type="button" class="bsm" id="hpCreate" data-a="csubmit"' + (c.text.trim() ? '' : ' disabled') + '>Create' + I('enter') + '</button></div></div></div></div></div>';
    }
    function pageCustomize() {
      var mcp = S.cztab === 'mcp';
      return '<div class="pg"><div class="cz"><h3>Customize</h3><p>Tools and skills for your agents.</p><span class="seg"><button type="button" class="' + (mcp ? 'on' : '') + '" data-a="cztab" data-v="mcp">MCP servers</button><button type="button" class="' + (mcp ? '' : 'on') + '" data-a="cztab" data-v="skills">Skills</button></span><div class="czc">' +
        (mcp ? Object.keys(S.mcp).map(function (k) { return '<button type="button" class="czr" data-a="mcp" data-v="' + k + '">' + I('blocks') + k + '<small>' + (S.mcp[k] ? 'Connected' : 'Off') + '</small><span class="tg' + (S.mcp[k] ? ' on' : '') + '"></span></button>'; }).join('')
          : (S.skills.length ? S.skills.map(function (k) { return '<div class="czr">' + I('file') + k + '<small>Used in new chats</small></div>'; }).join('') : '<div class="czr" style="color:var(--fg2)">No skills yet.</div>') + (S.skills.length < 3 ? '<button type="button" class="czr add" data-a="skill">' + I('plus') + 'New skill</button>' : '')) + '</div></div></div>';
    }
    var ditherOn = null;
    /* The Island Z: the cells the resting mark lights on its 4 × 4 grid, each with the order it fills in. */
    var ZC = [[0, 0, 4], [2, 0, 0], [3, 0, 6], [2, 1, 2], [1, 2, 7], [0, 3, 1], [1, 3, 5], [3, 3, 3]];
    var ZP = [[68, 137, 255], [139, 92, 246], [236, 72, 153], [245, 158, 11]];
    function dither() {
      var c = $('hpDither'); if (!c || !visible) return;
      var w = c.parentElement.offsetWidth, h = c.parentElement.offsetHeight, dpr = Math.min(2, window.devicePixelRatio || 1);
      if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
      var ctx = c.getContext('2d'), t = T / 1000, dark = window.matchMedia('(prefers-color-scheme: dark)').matches, cell = 5, gap = 1, step = 72;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
      for (var gy = 0, row = 0; gy < h + step; gy += step * .866, row++) for (var gx = (row % 2) * step / 2 - step / 2; gx < w + step; gx += step) {
        var n = (Math.sin(gx * .006 + t * .28) + Math.sin(gy * .009 - t * .21) + Math.sin((gx + gy) * .004 + t * .16)) / 6 + .5;
        var lit = Math.round(Math.max(0, Math.min(1, n * 1.7 - .55)) * 8); if (!lit) continue;
        var u = Math.max(0, Math.min(2.999, (gx / w * .8 + gy / h * .2 + Math.sin(t * .1) * .1) * 3)), j = Math.floor(u), f = u - j, A = ZP[j], B = ZP[j + 1];
        ctx.fillStyle = 'rgba(' + Math.round(A[0] + (B[0] - A[0]) * f) + ',' + Math.round(A[1] + (B[1] - A[1]) * f) + ',' + Math.round(A[2] + (B[2] - A[2]) * f) + ',' + (dark ? .26 : .22) + ')';
        for (var k = 0; k < ZC.length; k++) if (ZC[k][2] < lit) ctx.fillRect(gx + ZC[k][0] * (cell + gap), gy + ZC[k][1] * (cell + gap), cell, cell);
      }
    }
    function renderPage(swap) {
      clearInterval(ditherOn); ditherOn = null;
      var keep = document.activeElement && document.activeElement.id, pos = keep && document.activeElement.selectionStart;
      pageEl.innerHTML = '<div class="pane' + (swap ? ' swap' : '') + '">' + (S.view === 'home' ? pageHome() : S.view === 'create' ? pageCreate() : pageCustomize()) + '</div>';
      if (keep && $(keep) && pageEl.contains($(keep))) { $(keep).focus({ preventScroll: true }); try { $(keep).setSelectionRange(pos, pos); } catch (e) {} }
      var ta = $('hpNew'); if (ta) grow(ta);
      if (S.view === 'create' && !reduce) { dither(); ditherOn = setInterval(dither, 120); }
    }
    function createWs(text, o) {
      var title = cap(text.split(/[.!?\n]/)[0]).slice(0, 44), ws = mk({ id: 'w' + (++seq), repo: o.repo, name: slug(title).split('-').slice(0, 4).join('-') || 'new-workspace', title: title, place: o.cloud ? 'cloud' : 'laptop', model: o.model, born: true });
      post(ws, text); return ws;
    }
    function submitCreate() { var c = S.create, t = c.text.trim(); if (!t) return; c.text = ''; go('ws', createWs(t, c).id); }

    /* Menus */
    function menuHtml(kind) {
      var tg = function (k, label, ic, on) { return '<button type="button" class="mi" data-a="m" data-v="' + k + '">' + I(ic) + label + '<span class="tg' + (on ? ' on' : '') + '"></span></button>'; };
      var cy = function (k, label, ic, val) { return '<button type="button" class="mi" data-a="m" data-v="' + k + '">' + I(ic) + label + '<small>' + val + I('chev-r') + '</small></button>'; };
      if (kind === 'view') return '<div class="ml">View</div>' + cy('sort', 'Sort', 'sort', S.sort) + cy('filter', 'Filter', 'filter', S.filter) + cy('group', 'Group', 'rows', S.group) + '<div class="msep"></div>' + tg('compact', 'Compact view', 'rows', S.compact) + tg('expand', 'Expand child workspaces', 'list', S.expand) + tg('archived', 'Show archived', 'archive', S.archived);
      if (kind === 'attach') return '<button type="button" class="mi" data-a="m" data-v="aframe"' + (frameToAttach(S.cur) ? '' : ' disabled title="This workspace has no frames yet"') + '>' + I('frame') + 'Attach a frame</button><button type="button" class="mi" data-a="m" data-v="afile">' + I('file') + 'Attach a file</button><button type="button" class="mi" data-a="m" data-v="aws">' + I('branch') + 'Link a workspace</button>';
      return '<div class="ml">Tools</div>' + Object.keys(S.tools).map(function (k) { return tg('t:' + k, k, k === 'Browser' ? 'globe' : 'pointer', S.tools[k]); }).join('');
    }
    function closeMenu() { if (menuEl) { menuEl.remove(); menuEl = null; } }
    function openMenu(kind, anchor) {
      if (menuEl && menuEl._kind === kind) return closeMenu();
      closeMenu(); var m = document.createElement('div'); m.className = 'hp-menu'; m._kind = kind; m.innerHTML = menuHtml(kind); win.appendChild(m);
      var s = win._s || 1, a = anchor.getBoundingClientRect(), w = win.getBoundingClientRect();
      m.style.left = (kind === 'view' ? (a.right - w.left) / s + 12 : Math.min((a.left - w.left) / s, 1180 - m.offsetWidth - 8)) + 'px';
      m.style.top = (kind === 'view' ? (a.top - w.top) / s - 6 : (a.top - w.top) / s - m.offsetHeight - 8) + 'px';
      menuEl = m;
    }
    function frameToAttach(ws) { var id = ws.items[ws.sel] ? ws.sel : ws.frames.filter(function (f) { return ws.items[f]; })[0]; return !ws.nodesign && id ? ws.items[id] : null; }
    function menuAct(v) {
      var ws = S.cur, cyc = function (k, o) { S[k] = o[(o.indexOf(S[k]) + 1) % o.length]; };
      if (v === 'sort') cyc('sort', ['Last updated', 'Name']); else if (v === 'filter') cyc('filter', ['All', 'Needs you', 'Working']); else if (v === 'group') cyc('group', ['Repository', 'None']);
      else if (v === 'compact' || v === 'expand' || v === 'archived') S[v] = !S[v];
      else if (v.slice(0, 2) === 't:') S.tools[v.slice(2)] = !S.tools[v.slice(2)];
      else { var o = live().filter(function (w) { return w !== ws; })[0], fr = frameToAttach(ws); if (v === 'aframe' && !fr) return; ws.atts.push(v === 'aframe' ? ['frame', fr.n] : v === 'afile' ? ['file', ws.file.split('/').pop()] : ['branch', o ? o.name : 'main']); closeMenu(); renderCmp(); return input.focus({ preventScroll: true }); }
      if (menuEl) menuEl.innerHTML = menuHtml(menuEl._kind); renderList();
    }

    /* Navigation */
    function refresh(ws) { if (!S.cur) return; renderList(); if (S.view === 'ws') { if (ws === S.cur) { renderHead(); renderCmp(); renderTabs(); renderIsl(); } if (S.cur.tab === 'agents') renderPane(false); } else if (S.view === 'home') renderPage(false); }
    function show(swap) {
      var ws = S.cur, page = S.view !== 'ws';
      wsEl.classList.toggle('gone', page); pageEl.classList.toggle('gone', !page);
      $('hpBack').disabled = hi <= 0; $('hpFwd').disabled = hi >= hist.length - 1;
      renderList();
      if (page) { renderIsl(); return renderPage(swap); }
      clearInterval(ditherOn); ditherOn = null;
      all().forEach(function (w) { w.tx.classList.toggle('gone', w !== ws); });
      if (swap) { ws.tx.classList.remove('enter'); void ws.tx.offsetWidth; ws.tx.classList.add('enter'); }
      scroll(ws, true); input.value = ws.draft; grow(input);
      renderHead(); renderCmp(); renderTabs(); renderPane(swap); renderIsl();
    }
    function go(view, id, keep) {
      closeMenu(); if (S.cur) S.cur.draft = S.view === 'ws' ? input.value : S.cur.draft;
      var same = S.view === view && (!id || S.cur === W[id]);
      S.view = view; if (id) S.cur = W[id];
      if (!keep && !same) { hist = hist.slice(0, hi + 1); hist.push([view, S.cur.id]); hi = hist.length - 1; }
      show(!same);
    }
    function step(d) { var h = hist[hi + d]; if (!h) return; hi += d; go(h[0], h[1], true); }
    function collapse(cls, panel, toggle) {
      var shut = win.classList.toggle(cls), el = win.querySelector(panel);
      if (shut && el.contains(document.activeElement)) { var t = win.querySelector(toggle); if (t) t.focus({ preventScroll: true }); }
      el.inert = shut;
    }
    function toggleWb() { collapse('wb-shut', '.wb', '.ch-h [data-a="wb"]'); renderIsl(true); }
    function toggleSb() { collapse('sb-shut', '.sb', '.hp-chrome [data-a="sb"]'); }

    win.addEventListener('click', function (e) {
      if (menuEl && !menuEl.contains(e.target) && !e.target.closest('[data-a="viewmenu"],[data-a="attach"],[data-a="tools"]')) closeMenu();
      var tap = e.target.closest('.dev-v .ob>span,.dev-v .ck-btn'); if (tap) return simTap(S.cur, tap.closest('.dev-v').dataset.dev);
      var t = e.target.closest('[data-a]'); if (!t || !win.contains(t)) return;
      var a = t.dataset.a, v = t.dataset.v, ws = S.cur;
      if (a === 'ws') go('ws', v);
      else if (a === 'arch') { e.stopPropagation(); archive(W[v]); }
      else if (a === 'home' || a === 'customize' || a === 'create') go(a);
      else if (a === 'newin') { S.create.repo = v; go('create'); }
      else if (a === 'back') step(-1); else if (a === 'fwd') step(1);
      else if (a === 'sb') toggleSb(); else if (a === 'wb') toggleWb();
      else if (a === 'viewmenu' || a === 'attach' || a === 'tools') openMenu(a === 'viewmenu' ? 'view' : a, t);
      else if (a === 'm') menuAct(v);
      else if (a === 'tab') setTab(ws, v);
      else if (a === 'file') { ws.file = v; renderPane(false); }
      else if (a === 'tool') { ws.tool = v; renderPane(false); }
      else if (a === 'dt') dtAct(v);
      else if (a === 'isl') { toggleWb(); setTab(ws, v); }
      else if (a === 'reload') { ws.web.load = T; ws.web.paid = false; if (ws.nodesign) ws.web.hits++; paint(ws, 'browser'); }
      else if (a === 'pay') { ripple(ws, '[data-a="pay"]'); setTimeout(function () { ws.web.paid = true; paint(ws, 'browser'); }, 240); }
      else if (a === 'unpay') { ws.web.paid = false; ws.web.card = ws.web.exp = ws.web.cvc = ''; paint(ws, 'browser'); }
      else if (a === 'opt') answer(ws, +v);
      else if (a === 'approve') post(ws, 'Approved. Go ahead.');
      else if (a === 'fold') { if (t.classList.contains('worked')) { t.classList.toggle('unfolded'); t.nextElementSibling.classList.toggle('gone'); } else t.parentElement.classList.toggle('shut'); }
      else if (a === 'review') { if (win.classList.contains('wb-shut')) toggleWb(); setTab(ws, 'changes'); }
      else if (a === 'send') submit();
      else if (a === 'model') { var n; do { n = Math.floor(Math.random() * MODELS.length); } while (n === ws.model); ws.model = n; renderCmp(); t.classList.remove('flip'); void t.offsetWidth; t.classList.add('flip'); refresh(ws); }
      else if (a === 'plan') { ws.plan = !ws.plan; renderCmp(); input.focus({ preventScroll: true }); }
      else if (a === 'unpill') { ws.atts.splice(+v, 1); renderCmp(); }
      else if (a === 'pr') runPR(ws); else if (a === 'merge') merge(ws);
      else if (a === 'term') { var ti = $('hpTerm'); if (ti) ti.focus({ preventScroll: true }); }
      else if (a === 'dview') { S.dview = v; renderPage(false); } else if (a === 'dproj') { S.dproj = v; renderPage(false); } else if (a === 'dall') { S.dall = !S.dall; renderPage(false); }
      else if (a === 'crepo') { S.create.repo = S.create.repo === 'acme-web' ? 'acme-api' : 'acme-web'; renderPage(false); }
      else if (a === 'cplace') { S.create.cloud = v === '1'; renderPage(false); }
      else if (a === 'cmodel') { S.create.model = (S.create.model + 1 + Math.floor(Math.random() * (MODELS.length - 1))) % MODELS.length; renderPage(false); }
      else if (a === 'cperm') { S.create.perm = !S.create.perm; renderPage(false); }
      else if (a === 'csubmit') submitCreate();
      else if (a === 'cztab') { S.cztab = v; renderPage(false); } else if (a === 'mcp') { S.mcp[v] = !S.mcp[v]; renderPage(false); }
      else if (a === 'skill') { S.skills.push(['review-checklist', 'release-notes', 'design-critique'][S.skills.length]); renderPage(false); }
    });
    win.addEventListener('input', function (e) {
      var t = e.target;
      if (t === input) { grow(input); renderCmp(); }
      else if (t.id === 'hpNew') { S.create.text = t.value; grow(t); $('hpCreate').disabled = !t.value.trim(); }
      else if (t.id === 'hpSearch') { S.dq = t.value; renderPage(false); }
      else if (t.dataset.w) S.cur.web[t.dataset.w] = t.value;
    });
    win.addEventListener('keydown', function (e) {
      var t = e.target;
      if (e.key === 'Escape') { closeMenu(); return; }
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && !e.shiftKey && (t === input || t.id === 'hpNew')) { e.preventDefault(); if (t === input) submit(); else submitCreate(); }
      else if (e.key === 'Enter' && t.id === 'hpTerm') { var c = t.value; t.value = ''; shell(S.cur, c); }
      else if ((e.key === 'Enter' || e.key === ' ') && t.dataset && t.dataset.a === 'ws') { e.preventDefault(); go('ws', t.dataset.v); }
    });
    listen(window, 'keydown', function (e) {
      var ws = S.cur; if (!hover || !ws || S.view !== 'ws' || ws.tab !== 'design' || /INPUT|TEXTAREA/.test(document.activeElement.tagName) || e.metaKey || e.ctrlKey) return;
      var tools = { v: 'move', f: 'frame', r: 'rect', t: 'text' };
      if (tools[e.key]) { ws.tool = tools[e.key]; renderPane(false); }
      else if ((e.key === 'Backspace' || e.key === 'Delete') && ws.sel) { e.preventDefault(); if (locked(ws, ws.sel)) return; ws.frames = ws.frames.filter(function (id) { return id !== ws.sel; }); delete ws.items[ws.sel]; ws.sel = null; renderPane(false); }
    });
    ['pointerdown', 'keydown', 'input'].forEach(function (n) { win.addEventListener(n, function () { lastTouch = T; }, true); });
    win.addEventListener('pointerenter', function () { hover = true; });
    win.addEventListener('pointerleave', function () { hover = false; });

    /* The world: what happens by itself, at human speed */
    var POOL = [['Add CSV export to orders', 'acme-web', false, 2], ['Design a pricing page', 'acme-web', false, 1], ['Speed up the search endpoint', 'acme-api', true, 4], ['Polish the settings page', 'acme-web', false, 0], ['Add retries to webhooks', 'acme-api', true, 3], ['Design the invite flow', 'acme-web', false, 0]];
    var hopN = 0, pi = 0, nextWorld = 12000, nextView = 30000, nextSpawn = 48000, vi = 0, ghost = false;
    function mine(ws) { return ws === S.cur && S.view === 'ws' && !idle(20000); }
    async function press(sel, fn) { var el = win.querySelector(sel); if (!el || !idle(22000)) return false; el.classList.add('press'); await wait(360); el.classList.remove('press'); if (!idle(22000)) return false; if (fn) fn(el); return true; }
    function world() {
      var a = all(), ws;
      if ((ws = a.filter(function (w) { return !w.archived && w.pr && w.pr.state === 'merged' && T - w.mergedAt > 22000 && !mine(w); })[0])) return archive(ws);
      if ((ws = a.filter(function (w) { return w.pr && w.pr.state === 'ready' && T - w.pr.t > 24000 && !mine(w); })[0])) return ghostMerge(ws);
      if ((ws = a.filter(function (w) { return !w.archived && w.state === 'done' && !w.pr && w.diff && !w.busy && T - w.doneAt > 20000 && !mine(w); })[0])) return runPR(ws);
      if ((ws = a.filter(function (w) { return w.card && !w.busy && T - w.t > 80000 && !mine(w); })[0])) return answer(ws, 0);
      if (T >= nextSpawn && a.filter(function (w) { return !w.archived && w.state === 'work'; }).length < 2 && live().length < 6) { nextSpawn = T + 50000; var p = POOL[pi++ % POOL.length]; createWs(p[0], { repo: p[1], cloud: p[2], model: p[3] }); renderList(); }
    }
    async function ghostMerge(ws) {
      if (ghost || !idle(22000) || S.view !== 'ws') return merge(ws);
      ghost = true;
      if (ws !== S.cur) { await press('[data-a="ws"][data-v="' + ws.id + '"]', function () { go('ws', ws.id); }); await wait(1800); }
      if (ws === S.cur && idle(22000)) await press('.prb.ready');
      ghost = false; nextView = T + 24000; merge(ws);
    }
    var VIEW = [
      async function watch() { if (S.view !== 'ws') return go('ws', S.cur.id); var c = live().filter(function (w) { return w !== S.cur && (w.state === 'work' || w.state === 'attn'); })[0]; if (c) await press('[data-a="ws"][data-v="' + c.id + '"]', function () { go('ws', c.id); }); },
      async function hop() { var ws = S.cur; if (S.view !== 'ws' || win.classList.contains('wb-shut')) return; var l = ['browser', 'changes', 'sim', 'design', 'terminal', 'files', 'agents'].filter(function (t) { return t !== ws.tab && (t !== 'changes' || ws.diff) && (t !== 'terminal' || ws.term.length) && (t !== 'design' || !ws.nodesign) && (t !== 'sim' || ws.flow.length) && tabsFor(ws).some(function (x) { return x[0] === t; }); }), t = l[hopN++ % l.length]; if (t) await press('[data-a="tab"][data-v="' + t + '"]', function () { setTab(ws, t); }); },
      async function view() { if (!(await press('[data-a="viewmenu"]', function (el) { openMenu('view', el); }))) return; await wait(1500); await press('.hp-menu [data-v="compact"]', function () { menuAct('compact'); }); await wait(1700); if (idle(22000)) closeMenu(); },
      async function make() {
        if (live().length >= 6) return; var p = POOL[pi++ % POOL.length];
        if (!(await press('[data-a="create"]', function () { S.create.repo = p[1]; S.create.cloud = false; S.create.text = ''; go('create'); }))) return;
        await wait(1300);
        for (var i = 1; i <= p[0].length; i++) { var ta = $('hpNew'); if (!ta || !idle(22000)) return; ta.value = S.create.text = p[0].slice(0, i); $('hpCreate').disabled = false; await wait(60 + Math.random() * 90); }
        await wait(800);
        if (p[2]) { await press('[data-a="cplace"][data-v="1"]', function () { S.create.cloud = true; renderPage(false); }); await wait(900); }
        nextSpawn = T + 50000; await press('#hpCreate', submitCreate);
      },
      async function dash() { if (!(await press('[data-a="home"]', function () { go('home'); }))) return; await wait(6000); var ws = live().filter(function (w) { return w.state === 'work'; })[0] || live()[0]; if (ws && S.view === 'home') await press('.cardx[data-v="' + ws.id + '"]', function () { go('ws', ws.id); }); },
      async function fold() { if (S.view !== 'ws') return; if (!(await press('.wb-tabs [data-a="wb"]', toggleWb))) return; await wait(5600); if (win.classList.contains('wb-shut') && idle(22000)) await press('.ch-h [data-a="wb"]', toggleWb); }
    ];
    var ORDER = [0, 1, 2, 0, 3, 1, 2, 4, 5];
    async function director() {
      for (;;) {
        await wait(1000);
        if (T >= nextWorld) { nextWorld = T + 9000 + Math.random() * 5000; world(); }
        if (!ghost && !menuEl && idle(22000) && T >= nextView) { ghost = true; try { await VIEW[ORDER[vi++ % ORDER.length]](); } catch (e) {} ghost = false; nextView = T + 24000 + Math.random() * 8000; }
      }
    }

    /* The opening scene */
    (function seed() {
      var rate = mk({ id: 'rate', repo: 'acme-api', name: 'rate-limit-middleware', title: 'Rate limit middleware', place: 'cloud', model: 4, age: '12m', tab: 'changes', ctx: 38 });
      user(rate, 'Add rate limiting to the public API routes.');
      worked(rate, '1m 36s', [tool(['file', 'Read', 'routes.ts']), tool(['edit', 'Edit', 'rateLimit.ts', stat(64, 0)]), tool(['term', 'Bash', 'pnpm test api'])]);
      add(rate, '<p class="say">Public routes now allow 120 requests a minute for each address and answer 429 after that. The tests cover the limit.</p>');
      add(rate, '<div class="turn">1m 36s<span class="ib">' + I('copy') + '</span><span class="ib">' + I('dots') + '</span></div>');
      files(rate, [['rateLimit.ts', '+64', '−0'], ['routes.ts', '+3', '−0']]);
      add(rate, '<div class="notif">' + I('check') + 'Checks passed. <b>Ready to merge</b></div>');
      edit(rate, 'src/middleware/rateLimit.ts', 64, 0, CODE['rateLimit.ts'].split('\n').map(function (l, i) { return ['+', i + 1, l]; }), true);
      edit(rate, 'src/routes.ts', 3, 0, [[' ', 1, "import { Router } from 'express'"], ['+', 2, "import { rateLimit } from './middleware/rateLimit'"], [' ', 3, ''], [' ', 4, 'export const routes = Router()'], ['+', 5, 'routes.use(rateLimit)']]);
      rate.term = tests(rate, 'pnpm test api', 17); rate.state = 'done'; rate.doneAt = 0; rate.pr = { num: 230, state: 'ready', t: 0 };

      var onboard = mk({ id: 'onboard', repo: 'acme-web', name: 'onboarding-screens', title: 'Onboarding screens', place: 'laptop', model: 0, canvas: false, ctx: 22 });
      var auth = mk({ id: 'auth', repo: 'acme-web', name: 'fix-auth-flake', title: 'Fix flaky auth test', place: 'laptop', model: 2, tab: 'terminal', file: 'tests/auth.test.ts', ctx: 31 });
      auth.term = ['<span class="p">❯</span> pnpm test auth --repeat 20', '', ' <span class="bad">✗</span> tests/auth.test.ts <span class="p">&gt; keeps the session after refresh</span>', '   <span class="bad">AssertionError</span>: expected session.user to be defined', '', ' Test Files  <span class="bad">1 failed</span> (1)', '      Tests  <span class="bad">1 failed</span> | 79 passed (80)', ''];
      user(auth, 'The auth test fails about one run in five. Find out why and fix it.');
      worked(auth, '1m 48s', [tool(['search', 'Grep', 'sharedSession', '4 matches']), tool(['file', 'Read', 'auth.test.ts']), tool(['term', 'Bash', 'pnpm test auth --repeat 20'])]);
      add(auth, '<p class="say">The test shares one session across cases, so the order they run in decides whether it passes. I need one decision before I change it.</p>');
      auth.after = { secs: 54, steps: [
        { t: ['edit', 'Edit', 'auth.test.ts', stat(18, 6)], ms: 4800, fx: function (ws) { edit(ws, 'tests/auth.test.ts', 18, 6, [['-', 1, 'let session = sharedSession'], ['+', 1, 'let idp, session'], [' ', 2, ''], ['+', 3, 'beforeEach(async () => {'], ['+', 4, '  idp = ' + (ws.choice ? 'localProvider' : 'mockIdentityProvider') + '()'], ['+', 5, "  session = await idp.signIn('maya@acme.dev')"], ['+', 6, '})'], ['+', 7, ''], [' ', 8, "test('keeps the session after refresh', async () => {"], [' ', 9, '  await refresh(session)'], [' ', 10, '  expect(session.user).toBeDefined()'], [' ', 11, '})']]); setTab(ws, 'changes'); } },
        { t: ['term', 'Bash', 'pnpm test auth --repeat 20'], ms: 6800, fx: function (ws) { stream(ws, ['<span class="p">❯</span> pnpm test auth --repeat 20', '', ' <span class="ok">✓</span> tests/auth.test.ts <span class="p">(4 tests) × 20</span>', '', ' Test Files  <span class="ok">1 passed</span> (1)', '      Tests  <span class="ok">80 passed</span> (80)', '']); } },
        { say: function (ws) { return 'Each test now signs in through ' + (ws.choice ? 'the local provider with a fresh session' : 'its own mocked identity provider') + '. It passed 20 runs in a row.'; } },
        { done: function (ws) { return [['auth.test.ts', '+18', '−6'], [(ws.choice ? 'localProvider' : 'mockIdentityProvider') + '.ts', '+22', '−0']]; } }] };
      ask(auth, 'How should the test get a session?', ['Mock the identity provider', 'Use the local provider']);

      var checkout = mk({ id: 'checkout', repo: 'acme-web', name: 'checkout-redesign', title: 'Checkout redesign', place: 'laptop', model: 0, ctx: 26 });
      user(checkout, 'Build the checkout page from this frame. Reuse our Button and Field components.', [['frame', 'Checkout']]);
      checkout.busy = true; checkout.sel = 'checkout';
      run(checkout, [
        { t: ['file', 'Read', 'checkout.html'], ms: 3800 },
        { t: ['search', 'Grep', 'PaymentForm', '6 matches'], ms: 3400 },
        { t: ['edit', 'Edit', 'CheckoutPage.tsx', stat(124, 38)], ms: 5400, fx: function (ws) {
          edit(ws, 'src/pages/CheckoutPage.tsx', 124, 38, [[' ', 8, "import { PaymentForm } from '../components/PaymentForm'"], ['+', 9, "import { OrderSummary } from '../components/OrderSummary'"], ['+', 10, "import { useOrder } from '../lib/order'"], [' ', 11, ''], [' ', 12, 'export function CheckoutPage() {'], ['-', 13, '  return <LegacyCheckout />'], ['+', 13, '  const order = useOrder()'], ['+', 14, '  return ('], ['+', 15, '    <Page title="Checkout">'], ['+', 16, '      <PaymentForm onSubmit={order.pay} />'], ['+', 17, '      <OrderSummary items={order.items} />'], ['+', 18, '    </Page>'], ['+', 19, '  )'], [' ', 20, '}']]);
          edit(ws, 'src/components/OrderSummary.tsx', 41, 0, CODE['OrderSummary.tsx'].split('\n').map(function (l, i) { return ['+', i + 1, l]; }), true);
          put(ws, 'mobile'); setTab(ws, 'design'); } },
        { t: ['term', 'Bash', 'pnpm test checkout'], ms: 6400, fx: function (ws) { stream(ws, ['<span class="p">❯</span> pnpm test checkout', '', ' <span class="ok">✓</span> tests/checkout.test.ts <span class="p">(14 tests) 412ms</span>', ' <span class="ok">✓</span> tests/order.test.ts <span class="p">(6 tests) 96ms</span>', '', ' Test Files  <span class="ok">2 passed</span> (2)', '      Tests  <span class="ok">20 passed</span> (20)', '']); } },
        { t: ['globe', 'Browser', 'localhost:3000/checkout'], ms: 9800, fx: drive },
        SIM_STEP(checkout),
        { say: 'The checkout page now matches the frame. I reused Button and Field, paid a test order in the browser, and ran it on both simulators.' },
        { done: [['CheckoutPage.tsx', '+124', '−38'], ['OrderSummary.tsx', '+41', '−0'], ['checkout.test.ts', '+36', '−12'], ['checkout.css', '+9', '−6']] }
      ], 192).then(function () { free(checkout); });

      user(onboard, 'Design three onboarding screens for new teams.');
      onboard.busy = true; onboard.flow = [FR.welcome.html, FR.invite.html, FR.finish.html];
      var fr = function (id) { return function (ws) { put(ws, id); edit(ws, 'design/onboarding/' + id + '.html', 40 + id.length, 0, html(FR[id].n, 'Onboarding step.').split('\n').map(function (l, i) { return ['+', i + 1, l]; }), true); ws.src['design/onboarding/' + id + '.html'] = html(FR[id].n, 'Onboarding step.'); setTab(ws, 'design'); }; };
      run(onboard, [
        { t: ['file', 'Read', 'checkout.html'], ms: 7000 },
        { t: ['frame', 'Design', 'welcome.html'], ms: 9000, fx: fr('welcome') },
        { t: ['frame', 'Design', 'invite.html'], ms: 9000, fx: fr('invite') },
        { t: ['frame', 'Design', 'finish.html'], ms: 8500, fx: fr('finish') },
        SIM_STEP(onboard),
        { say: 'Three screens are on the canvas, and I tapped through them on the iPhone and Android simulators. Attach one to a task when you want it built.' },
        { done: [['welcome.html', '+47', '−0'], ['invite.html', '+46', '−0'], ['finish.html', '+46', '−0']] }
      ], 140).then(function () { free(onboard); });

      S.cur = checkout; hist = [['ws', 'checkout']]; hi = 0; show(false);
    })();
    whenVisible(win, function () { visible = true; }, function () { visible = false; });
    if (!reduce) director();
  })();

  /* Agents: pick a conversation */
  var agWin = $('agWin'), rows = [].slice.call(agWin.querySelectorAll('.agr[data-pick]')), agAuto = null, agHover = false, agAt = 0;
  function pick(row) {
    rows.forEach(function (r) { r.classList.toggle('on', r === row); });
    agWin.querySelectorAll('.pv').forEach(function (p) { p.classList.toggle('on', p.dataset.pv === row.dataset.pick); });
    $('agTitle').textContent = row.dataset.title;
    $('agLogo').firstElementChild.setAttribute('href', '#' + row.dataset.logo);
    $('agModelLogo').firstElementChild.setAttribute('href', '#' + row.dataset.logo);
    $('agModel').textContent = row.dataset.model;
    $('agEffort').textContent = row.dataset.effort;
    agAt = rows.indexOf(row);
  }
  rows.forEach(function (r) { r.addEventListener('click', function () { pick(r); }); });
  agWin.addEventListener('pointerenter', function () { agHover = true; });
  agWin.addEventListener('pointerleave', function () { agHover = false; });
  agWin.querySelectorAll('button.qo').forEach(function (o) {
    o.addEventListener('click', function () { agWin.querySelectorAll('button.qo').forEach(function (x) { x.classList.toggle('on', x === o); }); });
  });
  var order = [0, 2, 1];
  whenVisible(agWin, function () {
    if (reduce || agAuto) return;
    agAuto = setInterval(function () { if (!agHover) pick(rows[order[(order.indexOf(agAt) + 1) % order.length]]); }, 4600);
  }, function () { clearInterval(agAuto); agAuto = null; });
  var timerEl = agWin.querySelector('[data-timer]'), secs = +timerEl.dataset.timer;
  if (!reduce) setInterval(function () { secs = secs >= 190 ? 134 : secs + 1; timerEl.textContent = Math.floor(secs / 60) + 'm ' + ('0' + secs % 60).slice(-2) + 's'; }, 1000);

  /* Design: select a layer, read and scrub its values */
  var T = {
    title: { name: 'Payment', kind: 'Text', icon: 'i-type', w: '143', wm: 'Hug', h: '34', hm: 'Hug', radius: 0, typo: true, weight: 'Semibold', size: '28', fill: '--color-text', sw: '#1f1f1f', crumb: 'Checkout › Form › Payment',
      css: [['font', '600 28px/34px Geist'], ['letter-spacing', '-0.015em'], ['color', 'var(--color-text)']] },
    button: { name: 'Pay button', kind: 'Button', icon: 'i-square', w: '560', wm: 'Fill', h: '48', hm: 'Fixed', radius: 8, typo: true, weight: 'Medium', size: '16', fill: '--color-primary', sw: '#1f1f1f', crumb: 'Checkout › Form › Pay button',
      css: [['display', 'flex'], ['height', '48px'], ['border-radius', '8px'], ['background', 'var(--color-primary)'], ['color', 'var(--color-on-primary)']] },
    card: { name: 'Order summary', kind: 'Frame', icon: 'i-frame', w: '448', wm: 'Fill', h: '212', hm: 'Hug', radius: 12, typo: false, fill: '--color-surface', sw: '#f6f4f1', crumb: 'Checkout › Order summary',
      css: [['display', 'flex'], ['flex-direction', 'column'], ['padding', '24px'], ['border-radius', '12px'], ['background', 'var(--color-surface)']] }
  };
  var dsWin = $('dsWin'), dsCanvas = $('dsCanvas'), dsSel = $('dsSel'), dsCur = 'title', btnR = 8, scrub = null, dsHover = false, dsAuto = null, dsKeys = ['title', 'button', 'card'];
  function place() {
    var el = dsCanvas.querySelector('[data-sel="' + dsCur + '"]'), s = dsWin._s || 1, r = el.getBoundingClientRect(), c = dsCanvas.getBoundingClientRect();
    dsSel.style.left = (r.left - c.left) / s - 1 + 'px'; dsSel.style.top = (r.top - c.top) / s - 1 + 'px';
    dsSel.style.width = r.width / s + 2 + 'px'; dsSel.style.height = r.height / s + 2 + 'px'; dsSel.style.opacity = 1;
  }
  dsPlace = place;
  function css() {
    var t = T[dsCur];
    $('dsCss').innerHTML = '<span class="s">.' + t.name.toLowerCase().replace(/ /g, '-') + '</span> {\n' + t.css.map(function (p) {
      var v = p[0] === 'border-radius' && dsCur === 'button' ? btnR + 'px' : p[1];
      return '  <span class="k">' + p[0] + '</span>: <span class="v">' + v + '</span>;';
    }).join('\n') + '\n}';
  }
  function setRadius(v) {
    btnR = v; dsCanvas.style.setProperty('--btn-r', v * 0.375 + 'px');
    if (dsCur === 'button') { $('dsRadius').textContent = v; css(); }
  }
  function select(key, animate) {
    clearInterval(scrub); $('dsRadiusFld').classList.remove('hot');
    dsCur = key; var t = T[key];
    $('dsName').textContent = t.name; $('dsKind').textContent = t.kind; $('dsKindIcon').firstElementChild.setAttribute('href', '#' + t.icon);
    $('dsW').textContent = t.w; $('dsWm').textContent = t.wm; $('dsH').textContent = t.h; $('dsHm').textContent = t.hm;
    $('dsRadius').textContent = key === 'button' ? btnR : t.radius;
    $('dsTypo').classList.toggle('gone', !t.typo);
    if (t.typo) { $('dsWeight').textContent = t.weight; $('dsSize').textContent = t.size; }
    $('dsFill').textContent = t.fill; $('dsSw').style.background = t.sw; $('dsCrumb').textContent = t.crumb;
    $('dsBadge').textContent = t.w + ' ' + t.wm + ' × ' + t.h + ' ' + t.hm;
    css(); place();
    if (key === 'button' && animate && !reduce) {
      var to = btnR === 8 ? 16 : 8;
      setTimeout(function () {
        if (dsCur !== 'button') return;
        $('dsRadiusFld').classList.add('hot');
        scrub = setInterval(function () {
          if (btnR === to) { clearInterval(scrub); setTimeout(function () { $('dsRadiusFld').classList.remove('hot'); }, 500); return; }
          setRadius(btnR + (to > btnR ? 1 : -1));
        }, 90);
      }, 800);
    }
  }
  dsCanvas.querySelectorAll('[data-sel]').forEach(function (el) { el.addEventListener('click', function () { select(el.dataset.sel, true); }); });
  $('dsSeg').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    $('dsSeg').querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
    $('dsStyle').classList.toggle('gone', b.dataset.view !== 'style');
    $('dsCss').classList.toggle('gone', b.dataset.view !== 'css');
  });
  dsWin.addEventListener('pointerenter', function () { dsHover = true; });
  dsWin.addEventListener('pointerleave', function () { dsHover = false; });
  setRadius(8); select('title', false);
  whenVisible(dsWin, function () {
    place();
    if (reduce || dsAuto) return;
    dsAuto = setInterval(function () { if (!dsHover) select(dsKeys[(dsKeys.indexOf(dsCur) + 1) % 3], true); }, 3600);
  }, function () { clearInterval(dsAuto); dsAuto = null; });

  /* Cloud: one night, with the Mac asleep */
  var clock = ['11:42 PM', '12:35 AM', '1:50 AM', '3:10 AM', '4:45 AM', '6:20 AM', '7:30 AM'];
  var elapsed = ['12m 04s', '1h 05m', '2h 20m', '3h 40m', '', '', ''];
  var cpu = [62, 71, 48, 66, 9, 7, 6], mem = [41, 44, 39, 46, 22, 21, 21], cost = ['0.21', '0.38', '0.52', '0.71', '0.84', '0.84', '0.84'];
  var cwRows = [].slice.call(document.querySelectorAll('#cloudWin .ws[data-cw]'));
  var LD = '<span class="ld"><i></i><i></i><i></i><i></i></span>';
  var cloudTl = timeline($('cloudWin'), [1600, 1500, 1500, 1500, 1800, 1500, 5200], function (k) {
    $('cloudClock').textContent = clock[k];
    $('hoursBar').style.width = k / 6 * 100 + '%';
    var awake = k === 6;
    $('macState').textContent = awake ? 'Your Mac is awake' : 'Your Mac is asleep';
    $('macIcon').firstElementChild.setAttribute('href', awake ? '#i-sun' : '#i-moon');
    $('cloudToast').classList.toggle('in', awake);
    $('cloudElapsed').textContent = elapsed[k];
    $('cwCpu').textContent = '4 cores · ' + cpu[k] + '% used'; $('cwCpuBar').style.width = cpu[k] + '%';
    $('cwMem').textContent = '8 GB · ' + mem[k] + '% used'; $('cwMemBar').style.width = mem[k] + '%';
    $('cwCost').textContent = '$' + cost[k] + ' · estimated';
    cwRows.forEach(function (row) {
      var p = row.dataset.cw.split(':'), state = k >= +p[0] ? p[1] : 'work';
      if (row._state === state) return; row._state = state;
      row.querySelector('.ws-lead').innerHTML = state === 'work' ? LD : '<span class="dot ' + state + '"></span>';
      var st = row.querySelector('.st');
      st.className = 'st ' + (state === 'work' ? 'shimmer' : 't-' + state);
      st.textContent = state === 'work' ? 'Working' : state === 'done' ? 'Done' : 'Needs input';
    });
  });
  whenVisible($('cloudWin'), cloudTl.start, cloudTl.stop);

  /* Review: diff, then checks */
  var prTabs = $('prTabs'), rvHover = false, rvAuto = null, checksRun = [];
  function runChecks() {
    checksRun.forEach(clearTimeout); checksRun = [];
    var list = [].slice.call(document.querySelectorAll('#prChecksList .chk')), done = 0;
    $('prChecksSum').textContent = 'Running 4 checks';
    list.forEach(function (c) {
      c.firstElementChild.outerHTML = LD;
      checksRun.push(setTimeout(function () {
        c.firstElementChild.outerHTML = '<svg class="i ok"><use href="#i-check"/></svg>';
        if (++done === list.length) $('prChecksSum').textContent = 'All 4 checks passed';
      }, reduce ? 0 : +c.dataset.ms));
    });
  }
  function tab(name) {
    prTabs.querySelectorAll('[data-tab]').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === name); });
    $('prOverview').classList.toggle('gone', name !== 'overview');
    $('prChecks').classList.toggle('gone', name !== 'checks');
    if (name === 'checks') runChecks();
  }
  prTabs.addEventListener('click', function (e) { var b = e.target.closest('[data-tab]'); if (b) tab(b.dataset.tab); });
  $('prViewed').addEventListener('click', function () { this.classList.toggle('on'); });
  $('rvWin').addEventListener('pointerenter', function () { rvHover = true; });
  $('rvWin').addEventListener('pointerleave', function () { rvHover = false; });
  whenVisible($('rvWin'), function () {
    var stage = $('reviewStage');
    if (!stage.classList.contains('inview')) { stage.classList.add('inview'); setTimeout(function () { $('prViewed').classList.add('on'); }, reduce ? 0 : 2400); }
    if (reduce || rvAuto) return;
    rvAuto = setInterval(function () { if (!rvHover) tab($('prChecks').classList.contains('gone') ? 'checks' : 'overview'); }, 6500);
  }, function () { clearInterval(rvAuto); rvAuto = null; });

  return function stop() {
    dead = true;
    timers.forEach(function (id) { window.clearTimeout(id); });
    intervals.forEach(function (id) { window.clearInterval(id); });
    observers.forEach(function (o) { o.disconnect(); });
    unlisten.forEach(function (off) { off(); });
  };
}
