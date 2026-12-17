// Motive ↔ masaüstü panosu eşitlemesi. Ana uygulama, pano ve service worker birlikte kullanır.
// Eşleştirme kodu hem kutunun adresini hem şifre anahtarını üretir; sunucu yalnızca şifreli metin görür.
(function (root) {
  const URL_ = 'https://motive-push.giveasolace.workers.dev';
  const ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const pad = n => String(n).padStart(2, '0');
  const dkey = (d = new Date()) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  // ---------- kod ve şifreleme ----------
  function newCode() {
    let s = '';
    while (s.length < 16) for (const x of crypto.getRandomValues(new Uint8Array(24))) if (x < 248 && s.length < 16) s += ABC[x % 31];
    return s.match(/.{4}/g).join('-');
  }
  // elle yazılan kodu düzelt: küçük harf, boşluk, eksik tire; geçersizse ''
  function normCode(v) {
    const s = String(v || '').replace(/[ıİi]/g, 'I').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return s.length === 16 && [...s].every(c => ABC.includes(c)) ? s.match(/.{4}/g).join('-') : '';
  }
  const sha = async t => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
  const b64 = u => { let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode(...u.subarray(i, i + 8192)); return btoa(s); };
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const boxId = async code => [...await sha('motive-sync-id:' + code)].map(b => pad2(b)).join('').slice(0, 32);
  const pad2 = b => b.toString(16).padStart(2, '0');
  const keyOf = async code => crypto.subtle.importKey('raw', await sha('motive-sync-key:' + code), 'AES-GCM', false, ['encrypt', 'decrypt']);
  async function enc(code, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyOf(code), new TextEncoder().encode(JSON.stringify(obj)));
    return b64(iv) + '.' + b64(new Uint8Array(ct));
  }
  async function dec(code, data) {
    const [iv, ct] = data.split('.').map(unb64);
    return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await keyOf(code), ct)));
  }

  // ---------- sunucu ----------
  async function call(path, body, ms = 12000) {
    const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
    try {
      const txt = body && JSON.stringify(body);
      const r = await fetch(URL_ + path, txt ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: txt, signal: c.signal, keepalive: txt.length < 60000 } : { signal: c.signal, cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { const e = new Error(j.error || 'HTTP ' + r.status); e.status = r.status; throw e; }
      return j;
    } finally { clearTimeout(t); }
  }
  // → {v, at, state|null, ops:[{...işlem, _k}]}; state yalnızca v değiştiyse gelir
  async function read(code, v, ms) {
    const j = await call(`/sync?id=${await boxId(code)}&v=${encodeURIComponent(v || '')}`, null, ms);
    const ops = [];
    for (const o of j.ops || []) { try { ops.push(Object.assign(await dec(code, o.data), { _k: o.k })); } catch (e) { ops.push({ bad: true, _k: o.k }); } }
    return { v: j.v, at: j.at, state: j.state ? await dec(code, j.state) : null, ops };
  }
  const putState = async (code, s) => call('/sync/state', { id: await boxId(code), data: await enc(code, s) });
  const sendOp = async (code, op) => call('/sync/op', { id: await boxId(code), data: await enc(code, op) });
  async function ack(code, keys) { const id = await boxId(code); for (let i = 0; i < keys.length; i += 100) await call('/sync/ack', { id, keys: keys.slice(i, i + 100) }); }
  const wipe = async code => call('/sync/delete', { id: await boxId(code) });

  // ---------- ortak kurallar ----------
  const WD_DAY = k => new Date(k + 'T12:00').getDay();
  const routineOnKey = (r, k) => r.on && (!r.wd || !r.wd.length || r.wd.includes(WD_DAY(k)));

  // "15:30 doktor", "doktor 15.30", "saat 9 spor" → {text, at:'HH:MM'}
  function parseAt(v, at) {
    let m = v.match(/^(?:saat\s*)?([01]?\d|2[0-3])[:.]([0-5]\d)\s+(.+)$/i);
    if (m && !/^(tl|₺|lira|kg|km|gr|dk)\b/i.test(m[3])) return { text: m[3].trim(), at: pad(+m[1]) + ':' + m[2] };
    m = v.match(/^saat\s*([01]?\d|2[0-3])\s+(.+)$/i);
    if (m) return { text: m[2].trim(), at: pad(+m[1]) + ':00' };
    m = v.match(/^(.+?)\s+(?:saat\s*)?([01]?\d|2[0-3])[:.]([0-5]\d)$/i);
    if (m && !/(tl|₺)\s*$/i.test(m[1])) return { text: m[1].trim(), at: pad(+m[2]) + ':' + m[3] };
    return { text: v, at: at || '' };
  }

  // Panoda yapılan bir işlemi verilen duruma uygular. Pano kendi ekranı için, telefon asıl kayıt için kullanır.
  // xp(gün, puan, görev, alışkanlık, odakDk) sadece telefonda verilir. Dönüş: bir şey değiştiyse true.
  //  {t:'task', tid, rid, text, day, on, v}  day: görevin günü, on: işaretlendiği gün
  //  {t:'habit', hid, text, day, v} · {t:'water', hid, text, day, ml, v} · {t:'add', tid, text, at, day} · {t:'cal', url}
  //  {t:'focus', day, min}: panoda biten odak turu (telefon durumunda sync.ver >= 2 ise gönderilir)
  //  {t:'gym', day}: Antrenman uygulamasında biten antrenman (sync.ver >= 3)
  function applyOp(S, op, xp = () => {}) {
    if (op.t === 'cal') { S.sync ||= {}; S.sync.cal = op.url || ''; return true; }
    if (op.t === 'focus') { if (!(op.min > 0)) return false; xp(op.day, 25, 0, null, op.min); return true; }
    if (op.t === 'gym') { xp(op.day, 50); return true; }
    if (op.t === 'add') {
      if (S.tasks.some(x => x.id === op.tid)) return false;
      const x = { id: op.tid, text: op.text, done: false, day: op.day, created: op.ts || Date.now() }; if (op.at) x.at = op.at;
      S.tasks.push(x); return true;
    }
    if (op.t === 'task') {
      let x = S.tasks.find(x => x.id === op.tid) || (op.rid && (S.tasks.find(x => x.rid === op.rid && x.day === op.day)
        || S.tasks.find(x => x.from === 'r' && x.text === op.text && x.day === op.day)));
      if (!x) { // telefon o gün hiç açılmadıysa rutinin görevi de oluşmamıştır
        if (!op.rid || !op.v) return false;
        x = { id: uid(), text: op.text, rid: op.rid, done: false, day: op.day, created: op.ts || Date.now() }; S.tasks.push(x);
      }
      if (!!x.done === !!op.v) return false;
      if (op.v) { x.done = true; x.doneOn = op.on; xp(op.on, 10, 1); }
      else { const d = x.doneOn || op.on; x.done = false; delete x.doneOn; xp(d, -10, -1); }
      return true;
    }
    const h = S.habits.find(h => h.id === op.hid); if (!h) return false;
    const set = v => {
      if (!!h.days[op.day] === v) return false;
      if (v) {
        h.days[op.day] = true; if (h.slips) delete h.slips[op.day];
        // telefon bu işi "yapılmadı" sanıp ertesi güne taşıdıysa o kopyayı kaldır
        S.tasks = S.tasks.filter(x => x.done || !(x.from === 'h' && x.text === h.name && x.day === op.day));
      } else delete h.days[op.day];
      for (const x of S.tasks) if (x.hid === h.id && x.day === op.day) { x.done = v; if (v) x.doneOn = op.day; else delete x.doneOn; }
      xp(op.day, v ? 15 : -15, 0, v ? h : null);
      return true;
    };
    if (op.t === 'habit') return set(!!op.v);
    if (op.t === 'water' && h.goal) {
      h.amt ||= {}; h.alog ||= {}; let ml = op.ml;
      if (ml < 0) { const last = (h.alog[op.day] || []).pop(); if (!last) return false; ml = -last; } else (h.alog[op.day] ||= []).push(ml);
      h.amt[op.day] = Math.max(0, (h.amt[op.day] || 0) + ml);
      set(h.amt[op.day] >= h.goal); return true;
    }
    return false;
  }

  // Hatırlatma listesinden ({'YYYY-MM-DDTHH:MM':[metin]}) panoda yapılanları çıkarır, panoda eklenenleri ekler
  function remWith(rem, ops) {
    const done = new Map(), out = {};
    for (const o of ops) if (o.t !== 'add' && 'v' in o) done.set(o.day + '|' + o.text, o.v);
    const put = (k, x) => { if (!done.get(k.slice(0, 10) + '|' + x) && !(out[k] ||= []).includes(x)) out[k].push(x); };
    for (const k in rem || {}) for (const x of rem[k]) put(k, x);
    for (const o of ops) if (o.t === 'add' && o.at) put(o.day + 'T' + o.at, o.text);
    for (const k in out) if (!out[k].length) delete out[k];
    return out;
  }

  // Bir günün görev hatırlatmalarını sıraya dizer: her bildirimde tek görev, sıradaki en az QUEUE_GAP dk sonra.
  //  items: [{text, at:'HH:MM', every?, until?}]  every varsa yapılana kadar tekrarlar (until: son dakika), yoksa tek seferlik
  //  fixed: [{m, gap}] sıradakilerin uzak duracağı diğer bildirimler (günün dakikası)
  //  prev: önceki plan, now: 'YYYY-MM-DDTHH:MM'. prev'in now'a kadarki kısmı gönderilmiş sayılır; sıra oradan sürer
  // → {'YYYY-MM-DDTHH:MM': {x: metin, n: kaçıncı hatırlatma, g: ardından bırakılacak boşluk}} (geçmiş kısım dahil)
  const QUEUE_GAP = 60, EXACT_GAP = 30, DAY_END = 23 * 60 + 55;
  function planDay({ day, items, fixed = [], prev = {}, now = '' }) {
    const min = s => +s.slice(0, 2) * 60 + +s.slice(3, 5), key = m => day + 'T' + pad(Math.floor(m / 60)) + ':' + pad(m % 60);
    const nowM = now.slice(0, 10) === day ? min(now.slice(11)) : now.slice(0, 10) > day ? 1440 : -1;
    const out = {}, sent = {}, used = []; // sent: metin → {n, m}
    const put = (m, x, g) => { const n = ((sent[x] || {}).n || 0) + 1; sent[x] = { n, m }; out[key(m)] = { x, n, g }; used.push({ m, g }); };
    const old = Object.keys(prev).filter(k => k.slice(0, 10) === day).sort().map(k => ({ m: min(k.slice(11)), ...prev[k] }));
    for (const o of old) if (o.m <= nowM) put(o.m, o.x, o.g);
    const ahead = old.filter(o => o.m > nowM), next = Math.min(nowM + EXACT_GAP, ...ahead.filter(o => o.g === QUEUE_GAP).map(o => o.m));

    const queue = [], exact = {}, seen = new Set();
    for (const it of items) {
      const at = min(it.at), id = it.every ? it.text : it.text + '|' + at; if (seen.has(id)) continue; seen.add(id);
      const q = { x: it.text, at, every: it.every || 0, until: it.every ? it.until || 23 * 60 : DAY_END, from: at > nowM ? at : next };
      if (it.every) queue.push(q);
      else if (at > nowM) (exact[at] ||= []).push(q);
      else if (!(sent[q.x] && sent[q.x].m >= at) && ahead.some(o => o.x === q.x)) queue.push(q); // sırası gelmeden saati geçmiş
    }
    const exacts = Object.entries(exact).map(([m, l]) => { queue.push(...l.slice(1)); return { m: +m, x: l[0].x, g: l.length > 1 ? QUEUE_GAP : EXACT_GAP }; });
    const free = m => fixed.every(f => Math.abs(m - f.m) >= f.gap) && used.every(u => m >= u.m + u.g) && exacts.every(e => m > e.m ? m >= e.m + e.g : m <= e.m - EXACT_GAP);
    const lastOf = q => !q.every ? -2 : sent[q.x] ? sent[q.x].m : -1; // önce tek seferlikler, sonra hiç hatırlatılmamış olanlar
    for (let m = nowM + 1; m <= DAY_END; m++) {
      if (!queue.length || !free(m)) continue;
      const q = queue.filter(q => m >= q.from && m <= q.until && (lastOf(q) < 0 || m >= lastOf(q) + q.every)).sort((a, b) => lastOf(a) - lastOf(b) || a.at - b.at)[0];
      if (!q) continue;
      put(m, q.x, QUEUE_GAP);
      if (!q.every) queue.splice(queue.indexOf(q), 1);
    }
    for (const e of exacts) put(e.m, e.x, e.g);
    for (const q of queue) if (!q.every) { let m = Math.max(q.at, nowM + 1); while (m < 1440 && out[key(m)]) m++; if (m < 1440) put(m, q.x, QUEUE_GAP); } // gün doldu: yine de kaybolmasın
    return out;
  }

  root.MSync = { URL: URL_, pad, dkey, addDays, uid, newCode, normCode, call, read, putState, sendOp, ack, wipe, routineOnKey, parseAt, applyOp, remWith, planDay };
})(self);
