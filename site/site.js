/* Scroll position picks a beat; CSS does the moving. */
(() => {
'use strict';
const RM = matchMedia('(prefers-reduced-motion: reduce)').matches;
const $ = (s) => document.querySelector(s), $$ = (s) => [...document.querySelectorAll(s)];
const cl = (v) => Math.min(1, Math.max(0, v));
const ease = (t) => (t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2), seg = (p, a, b) => ease(cl((p - a) / (b - a)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const up = (t) => t.charAt(0).toUpperCase() + t.slice(1);
const root = document.documentElement, pin5 = $('#pin5'), pin6 = $('#pin6'), seam = $('.seam'), F5 = ['cream', 'cobalt', 'ink', 'cream', 'cobalt', 'ink'], c0 = $('#c0'), c1 = $('#c1'), c5 = $('#c5'), c6 = $('#c6a'), pin = $('#pin'), bar = $('#bar');
const caps = $$('#caps>div'), caps5 = $$('#caps5>div'), sc = $$('.sc'), timed = $$('#c1 [data-t]'), say = $('#say'), tg = $('#tg'), av = $('#av');
const prog = (el) => cl(-el.getBoundingClientRect().top / (el.offsetHeight - innerHeight));
const BEATS = [[0, '{N}?'], [.1, 'could be them.'], [.3, 'new phone, maybe?'], [.36, '“Read me your number.”'], [.44, '“48213, 90572.” “Same.”'],
  [.54, '“33164, 70925.” “Same.”'], [.64, '“15840, 62791.” “Same.”'], [.8, ''], [.93, '✓ It’s really {N}.']];
let who = 'your friend', phase = -1, beat = -1, shot = -1, buzzed = false, queued = false;

function apply() {
  queued = false;
  const q0 = cl((prog(c0) - .08) / .92), set = (k, v) => c0.style.setProperty(k, v.toFixed(4)), cu = seg(q0, .36, .64);
  set('--hk', seg(q0, .03, .3)); set('--rv', seg(q0, .14, .3)); set('--cu', cu); set('--th', seg(q0, .4, .56));
  set('--p0', seg(q0, .5, 1)); set('--lg', seg(q0, .64, .82)); seam.style.setProperty('--sp', (scrollY / (root.scrollHeight - innerHeight)).toFixed(4));
  pin6.style.setProperty('--p0', (1 - seg(prog(c6), .05, .6)).toFixed(4));
  const p = prog(c1), rl = seg(p, .74, .92);
  const P = p < .36 ? 0 : p < .8 ? 1 : 2;
  if (P !== phase) { phase = P; pin.dataset.ph = P; caps.forEach((c, k) => c.classList.toggle('on', k === P)); }
  pin.style.setProperty('--rl', rl.toFixed(3));
  timed.forEach((el) => { const t = +el.dataset.t; el.classList.toggle('on', p >= t && p < +(el.dataset.u || 9)); el.classList.toggle('ok', p >= t + .05); });
  let b = 0; BEATS.forEach((x, i) => { if (p >= x[0]) b = i; });
  if (b !== beat) { beat = b; say.textContent = BEATS[b][1].replace('{N}', b ? who : up(who)); }
  const v = p >= .8; tg.textContent = v ? 'checked' : 'not checked'; tg.classList.toggle('v', v); av.classList.toggle('v', v);
  if (v && !buzzed) { buzzed = true; if (navigator.vibrate && navigator.userActivation?.hasBeenActive) navigator.vibrate(20); }
  if (p < .7) buzzed = false;
  const s = Math.min(caps5.length - 1, Math.floor(prog(c5) * caps5.length));
  if (s !== shot) { shot = s; pin5.dataset.s = s; sc.forEach((x, k) => x.classList.toggle('on', k <= s)); caps5.forEach((x, k) => x.classList.toggle('on', k === s)); }
  search(); middle();
  /* The bar takes the colour of whatever is under it, and goes solid over sections that scroll. */
  const under = [['c0', cu > .5 ? 'cobalt' : 'cream'], ['c1', rl > .5 ? 'cobalt' : 'ink'], ['c2', 'cream', 1], ['c3', 'ink', 1], ['c5', F5[s]], ['c6a', 'cobalt'], ['get', 'cobalt', 1], ['c7', 'cream', 1]]
    .find(([id]) => { const r = document.getElementById(id).getBoundingClientRect(); return r.top <= 28 && r.bottom > 28; });
  if (under) { bar.dataset.f = under[1]; bar.classList.toggle('solid', !!under[2] || document.getElementById(under[0]).getBoundingClientRect().bottom < innerHeight - 1); }
}
const queue = () => { if (!queued) { queued = true; requestAnimationFrame(apply); } };
addEventListener('scroll', queue, { passive: true }); addEventListener('resize', queue);

/* The name the visitor types is used everywhere on the page. It never leaves the browser. */
const nm = $('#nm'), msg = $('#msg'), but = $('#but');
const generic = ['', 'your friend', 'a friend', 'anyone'];
const names = () => {
  const v = nm.textContent.trim(); who = generic.includes(v.toLowerCase()) ? 'your friend' : v;
  $$('[data-n]').forEach((e) => { e.textContent = e.dataset.n === 'c' ? up(who) : who; });
  $$('[data-ni]').forEach((e) => { e.textContent = who === 'your friend' ? 'F' : [...who][0].toUpperCase(); });
  $('#xn').textContent = who === 'your friend' ? 'your friends’ names' : 'that you call them ' + who;
  beat = -1;
};

/* Opening: the message stays the same while the name changes. */
let skip = false, live = false, fresh = true;
if (nm.contentEditable !== 'plaintext-only') nm.contentEditable = 'true';
const swap = (t) => { nm.textContent = t; nm.classList.remove('sw'); void nm.offsetWidth; nm.classList.add('sw'); };
const selAll = () => getSelection().selectAllChildren(nm);
const reveal = () => { skip = true; msg.classList.add('in'); but.classList.add('in'); nm.classList.remove('demo'); nm.classList.add('edit'); };
const settle = () => { reveal(); if (!live) nm.textContent = 'Anyone'; };
async function film() {
  await sleep(350); if (skip) return; msg.classList.add('in');
  await sleep(1100);
  for (const t of ['Mum', 'Alex', 'Dad', 'Your boss', 'You']) { if (skip) return; swap(t); await sleep(480); }
  if (skip) return; nm.classList.add('demo', 'edit'); await sleep(500);
  while (nm.textContent.length && !skip) { nm.textContent = nm.textContent.slice(0, -1); await sleep(90); }
  for (const c of 'Anyone') { if (skip) return; nm.textContent += c; await sleep(90); }
  await sleep(700); if (skip) return; but.classList.add('in'); nm.classList.remove('demo');
}
nm.addEventListener('focus', () => { fresh = true; reveal(); if (!live) nm.textContent = 'Your friend'; selAll(); setTimeout(() => { if (fresh) selAll(); }, 0); });
nm.addEventListener('input', () => {
  fresh = false; live = true; reveal();
  const t = nm.textContent.replace(/\n/g, '');
  if (t.length > 16) { nm.textContent = t.slice(0, 16); selAll(); getSelection().collapseToEnd(); }
  names(); apply();
});
nm.addEventListener('blur', () => { if (!nm.textContent.trim()) { live = false; nm.textContent = 'Anyone'; } });
nm.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); nm.blur(); } });
nm.addEventListener('paste', (e) => { e.preventDefault(); document.execCommand('insertText', false, (e.clipboardData.getData('text') || '').replace(/\s+/g, ' ').slice(0, 16)); });
addEventListener('scroll', () => { if (!skip && prog(c0) > .04) settle(); }, { passive: true });

/* Chapters 2 and 3 are held on screen while scrolling plays them. On very short screens they simply scroll past. */
const c2 = $('#c2'), c3 = $('.run'), pin3 = $('#pin3');
const short = matchMedia('(max-height:539px),(max-width:700px) and (max-height:639px)'), held = () => !short.matches;
const play = (el, line) => (held(el) ? prog(el) : +(el.getBoundingClientRect().top < innerHeight * line));

/* Chapter 2: the name types itself, and nobody is found. */
const q = $('#q'), nores = $('#nores'), inv = $('#inv');
let typed = false;
q.addEventListener('input', () => { typed = true; queue(); });
function search() {
  const p = play(c2, .3), n = up(who);
  if (!typed) { const v = n.slice(0, Math.round(n.length * cl((p - .06) / .3))); if (q.value !== v) q.value = v; }
  nores.classList.toggle('on', typed || p > .42); inv.classList.toggle('on', p > .64);
}

/* Chapter 3: a real key exchange with Web Crypto, and a real person in the middle of it. */
const wire = $('#wire'), v3 = $('#v3'), w3 = $('#w3'), e3 = $('#e3'), r3 = $('#r3'), pk = $('#pk'), m3 = $('#m3');
const te = new TextEncoder(), td = new TextDecoder(), hx = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const gen = () => crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
const der = (a, b) => crypto.subtle.deriveKey({ name: 'ECDH', public: b.publicKey }, a.privateKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
const pub = async (k) => hx(await crypto.subtle.exportKey('raw', k.publicKey));
async function number(a, b) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode((await Promise.all([pub(a), pub(b)])).sort().join(''))));
  return [0, 3, 6, 9, 12, 15].map((i) => String(((h[i] << 16) | (h[i + 1] << 8) | h[i + 2]) % 100000).padStart(5, '0')).join(' ');
}
const enc = (k, iv, d) => crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, d), dec = (k, iv, d) => crypto.subtle.decrypt({ name: 'AES-GCM', iv }, k, d);
const iv12 = () => crypto.getRandomValues(new Uint8Array(12));
let mitm = false, S = null, turn = 0;
async function session() {
  const [you, them, eve] = await Promise.all([gen(), gen(), mitm ? gen() : null]), a = eve || them, b = eve || you;
  const s = { send: await der(you, a), recv: await der(them, b) };
  if (eve) { s.in = await der(eve, you); s.out = await der(eve, them); }
  $('#cy').textContent = await number(you, a); $('#cm').textContent = await number(them, b);
  return s;
}
const verdict = () => { v3.classList.toggle('bad', mitm); v3.textContent = mitm ? 'The numbers don’t match. That’s not a private line.' : 'The numbers match. It’s really ' + who + '.'; };
const glide = (from, to) => {
  const w = pk.parentElement.clientWidth - pk.offsetWidth;
  return pk.animate([{ transform: `translateX(${w * from}px)`, opacity: 1 }, { transform: `translateX(${w * to}px)`, opacity: 1 }], { duration: RM ? 1 : 850, easing: 'cubic-bezier(.5,0,.3,1)', fill: 'forwards' }).finished;
};
async function send() {
  const me = ++turn, stop = () => me !== turn;
  S ||= await session(); if (stop()) return; verdict();
  const text = $('#t3').value.trim() || 'hi', iv = iv12(), ct = await enc(S.send, iv, te.encode(text));
  let iv2 = iv, ct2 = ct, seen = '';
  if (S.in) { const pt = await dec(S.in, iv, ct); seen = td.decode(pt); iv2 = iv12(); ct2 = await enc(S.out, iv2, pt); }
  const got = td.decode(await dec(S.recv, iv2, ct2)); if (stop()) return;
  r3.textContent = '...'; e3.textContent = ''; w3.textContent = hx(iv) + hx(ct); pk.textContent = hx(ct).slice(0, 14);
  await glide(0, .5); if (stop()) return;
  if (seen) { pk.textContent = seen; e3.textContent = 'They read it: “' + seen + '”'; await sleep(RM ? 0 : 900); if (stop()) return; pk.textContent = hx(ct2).slice(0, 14); }
  await glide(.5, 1); if (stop()) return;
  r3.textContent = got; pk.getAnimations().forEach((x) => x.cancel());
}
const can = !!(window.crypto && crypto.subtle);
function put(on) {
  mitm = on; S = null; wire.dataset.m = on ? 1 : 0; m3.setAttribute('aria-pressed', on);
  m3.textContent = on ? 'Take them out' : 'Put someone in the middle'; $('#midt').textContent = on ? 'What goes over the line' : 'What our server sees'; send();
}
/* Scrolling sends the message, then drops someone in the middle. The button does the same by hand. */
let stage = 0;
function middle() {
  const p = play(c3, 0), s = held(c3) ? (p < .2 ? 0 : p < .56 ? 1 : 2) : (wire.getBoundingClientRect().top < innerHeight * .7 ? 1 : 0);
  if (s === stage) return;
  stage = s; pin3.dataset.s = s;
  if (can && s) put(s === 2);
}
if (can) {
  $('#f3').addEventListener('submit', (e) => { e.preventDefault(); send(); });
  m3.addEventListener('click', () => put(!mitm));
} else { v3.textContent = 'This browser can’t run the demo. The idea still holds: encryption alone doesn’t tell you who’s there.'; $('#s3').disabled = m3.disabled = true; }

/* The last message gets its answer once it is on screen. */
new IntersectionObserver((e, o) => { if (e.some((x) => x.isIntersecting)) { o.disconnect(); $('#c7').classList.add('on'); } }, { threshold: .7 }).observe($('#m7'));

/* The last message is the invitation. */
$('#share').addEventListener('click', async () => {
  const text = 'hi, it’s me. really. Come talk to me on K3ncrypt: https://shonnay.github.io/k3ncrypt/', out = $('#ok7');
  if (navigator.share) { try { await navigator.share({ text }); return; } catch (err) { if (err.name === 'AbortError') return; } }
  try { await navigator.clipboard.writeText(text); out.textContent = 'Copied. Paste it to ' + who + '.'; } catch { out.textContent = text; }
});

names(); nm.textContent = RM ? 'Anyone' : 'Your friend';
RM ? settle() : film();
apply();
})();
