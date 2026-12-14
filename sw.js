importScripts('sync.js');
const CACHE = 'motive-v16';
const FILES = ['./', 'index.html', 'manifest.webmanifest', 'sync.js', 'quotes.js', 'pano.html', 'manifest-pano.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('motive-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// Önce ağ, olmazsa önbellek: güncellemeler hemen gelir, internetsiz de çalışır
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.location.origin)) return;
  e.respondWith(
    fetch(e.request.url, { cache: 'no-cache', credentials: 'same-origin' }).then(r => {  // HTTP önbelleğini atla, hep en yeni sürüm
      const copy = r.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html')))
  );
});

// ---------- Push bildirimleri ----------
// Sunucu boş (payload'sız) push gönderir; mesajı uygulamanın IndexedDB'ye yazdığı özetten burada kurarız.
function kv(key, val) { // val verilirse yazar, yoksa okur
  return new Promise(res => {
    const r = indexedDB.open('motive', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onerror = () => res(null);
    r.onsuccess = () => {
      try {
        const st = r.result.transaction('kv', val === undefined ? 'readonly' : 'readwrite').objectStore('kv');
        const g = val === undefined ? st.get(key) : st.put(val, key);
        g.onsuccess = () => res(val === undefined ? g.result || null : true);
        g.onerror = () => res(null);
      } catch (e) { res(null); }
    };
  });
}
const readSnap = () => kv('snap');
const pad = n => String(n).padStart(2, '0');
const dkey = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());

const pick = (a, seed) => a[Math.abs(seed) % a.length];
function quoteOf(s, seed) {
  const q = s && s.quotes && s.quotes.length ? pick(s.quotes, seed) : null;
  return q ? `“${q[0]}”${q[1] && q[1] !== '—' ? ' — ' + q[1] : ''}` : '';
}

// Bu push neden geldi? Saatli hatırlatma, namaz, dürtme ve saatlik bildirimlerden zamanı gelenlerin hepsi.
function buildMessages(s) {
  const now = new Date(), h = now.getHours(), mi = now.getMinutes(), t = dkey(now), out = [];
  if (s && s.testAt && Date.now() - s.testAt < 5 * 60 * 1000)
    return [{ title: '✅ Bildirimler çalışıyor!', body: 'Seçtiğin saatlerde burada olacağım 💪', url: './', tag: 'test' }];

  // saatli görev/rutin hatırlatmaları (son 8 dakikada saati gelenler)
  if (s && s.rem) for (const k in s.rem) {
    const d = (now - new Date(k + ':00')) / 60000;
    if (d >= -1 && d <= 8) {
      const at = k.slice(11), nagInfo = s.nag || {}, mins = x => { const [a, b] = x.split(':').map(Number); return a * 60 + b; };
      // ısrarcı olanlar: kaçıncı tekrar olduğuna göre sertleşen tek bildirim
      // su: ilerlemeyi söyleyen ayrı ısrar
      for (const x of s.rem[k].filter(x => nagInfo[x] && nagInfo[x].water)) {
        const h = (s.habits || []).find(h => h.n === x && h.g);
        if (h && !(s.date === t && h.d)) out.push(waterNag(h, s.date === t ? h.a || 0 : 0, Math.max(1, Math.floor((mins(at) - mins(nagInfo[x].at)) / nagInfo[x].every) + 1), s.tone || 'brutal', now.getDate() * 24 + now.getHours(), k));
      }
      const nags = s.rem[k].filter(x => nagInfo[x] && !nagInfo[x].water).map(x => ({ x, lvl: Math.max(1, Math.floor((mins(at) - mins(nagInfo[x].at)) / nagInfo[x].every) + 1) }));
      if (nags.length) out.push(nagMessage(nags, s.tone || 'brutal', at, now.getDate() * 24 + now.getHours(), k));
      const list = s.rem[k].filter(x => !nagInfo[x]);
      if (list.length) out.push({ title: `⏰ ${at} · ${list[0]}`, body: list.length > 1 ? `Ayrıca: ${list.slice(1).join(', ')}. Bitirince işaretle, +10 XP 💪` : pick(['Zamanı geldi! Bitirince işaretle, +10 XP 💪', 'Şimdi tam sırası. Ertelemek yok 🚀', 'Hatırlattım 🙂 Yaptıysan işaretle, seriyi büyüt 🔥'], mi + list[0].length), url: './', tag: 'rem-' + k });
    }
  }
  const p = prayerMessage(s, now, t);
  if (p) out.push(p);
  const n = (s && s.notif) || {};
  if (mi < 10 && Array.isArray(n.nudge) && n.nudge.includes(h)) out.push(nudgeMessage(s, now, t));
  if (mi < 10 && ['morn', 'mid', 'sum'].some(k => n.on && n.on[k] && n[k] === h)) out.push(buildMessage(s));
  return out.length ? out : [buildMessage(s)];
}

// ---------- Kişisel dürtme motoru ----------
// Alışkanlığın adına göre soru sorar ("Spor yaptın mı bugün?"), aynı hedefi/mesajı art arda tekrarlamaz.
const CATS = [
  { re: /spor|koş|yürü|gym|fitness|antrenman|egzersiz|şınav|mekik|bisiklet|yüzme|pilates|yoga|ağırlık|kardiyo/i,
    t: ['🏃 Spor yaptın mı bugün?', '👟 Hadi kalk, hareket zamanı!', '💪 Bugün spor var, unutmadın değil mi?', '🔥 Kaslar seni bekliyor'],
    b: ['Ayakkabıları giy, 20 dakika bile yeter.', 'Bitince kendini çok daha iyi hissedeceksin. Söz.', 'Bahane yok: 10 şınav + 10 mekikle başla, gerisi gelir.', 'Hareket = enerji. Yaptıysan işaretle, serin büyüsün.'] },
  { re: /kitap|okuma|\boku\b|sayfa/i,
    t: ['📖 Bugün kitap okudun mu?', '📚 Kitabın seni bekliyor', '📖 10 sayfa, 10 dakika?'],
    b: ['10 sayfa bile sayılır. Telefonu bırak, kitabı al 🙂', 'Her sayfa seni dünden biraz daha ileri taşır.', 'Ekran yerine birkaç sayfa: zihnin dinlensin.'] },
  { re: /\bsu\b|su iç|litre/i,
    t: ['💧 Su içtin mi?', '💧 Bir bardak su molası'],
    b: ['Şimdi bir bardak iç, beynin teşekkür edecek.', 'Yorgunluğun yarısı susuzluktan. Hadi bir bardak!'] },
  { re: /kur'?an|kuran|zikir|tesbih|cüz|tefsir|hadis|dua/i,
    t: ["📿 Bugün Kur'an okudun mu?", '🤲 Biraz manevi mola?'],
    b: ['Birkaç sayfa bile kalbe huzur verir.', "“Kalpler ancak Allah'ı anmakla huzur bulur.” (Ra'd, 28)"] },
  { re: /meditasyon|nefes|şükür|günlük yaz|journal/i,
    t: ['🧘 5 dakika kendine?', '🧘 Nefes molası'],
    b: ['Gözlerini kapat, 10 derin nefes. Hepsi bu.', 'Zihnini topla, günün geri kalanı daha kolay akar.'] },
  { re: /ingilizce|almanca|arapça|\bdil\b|kelime|duolingo|english/i,
    t: ['🗣️ Bugün dil çalıştın mı?', '🧠 10 yeni kelime?'],
    b: ['Günde 15 dakika, bir yılda koca bir fark.', 'Baykuş bile seni bekliyor 🦉 Kısa bir ders yeter.'] },
  { re: /ders|çalış|ödev|sınav|kurs|proje|kod/i,
    t: ['🎯 Bugün çalıştın mı?', '📚 Çalışma zamanı'],
    b: ['Bir pomodoro aç, 25 dakika sadece buna odaklan 🍅', 'Küçük ama her gün. Başarının sırrı bu.'] },
  { re: /uyku|erken yat|erken kalk/i,
    t: ['😴 Uyku düzeni unutulmasın'],
    b: ['Ekranı erken kapat, yarın enerjik uyan.'] },
];
const catOf = n => CATS.find(c => c.re.test(n));
const streakTxt = s => s >= 7 ? ` ${s} günlük efsane serin var 🔥 Bugün ${s + 1} olsun!` : s > 0 ? ` ${s} günlük serin var, bugün ${s + 1} olsun 🔥` : '';

const L = ml => (ml / 1000).toLocaleString('tr-TR', { maximumFractionDigits: 2 }) + ' L';
function habitMsg(h, seed, hour, fresh) {
  if (h.g) { // miktarlı su hedefi
    const a = fresh ? h.a || 0 : 0, left = Math.ceil((h.g - a) / 250);
    return { title: pick([`💧 Su: ${L(a)} / ${L(h.g)}`, '💧 Su içtin mi?', `💧 ${left} bardak kaldı`], seed),
      body: (a ? (a >= h.g / 2 ? `Yarıyı geçtin, ${L(h.g - a)} kaldı.` : `Güzel başlangıç, ${L(h.g - a)} kaldı.`) : 'Bugün daha hiç su eklemedin.') +
        ' Şimdi bir bardak iç, uygulamada “+bardak”a bas 🥛' + streakTxt(h.s), url: './?tab=habits' };
  }
  const c = catOf(h.n);
  const title = c ? pick(c.t, seed) : pick([`🔥 «${h.n}» bugün yapıldı mı?`, `⏳ «${h.n}» hâlâ bekliyor`, `💪 «${h.n}» için 5 dakikan var mı?`], seed);
  let body = c ? pick(c.b, seed + 1) : pick(['Yaptıysan işaretle, yapmadıysan tam zamanı.', 'Küçük bir adım bile seriyi korur.', 'Şimdi yaparsan akşam rahat edersin.'], seed + 1);
  if (!fresh) body = 'Bugün uygulamayı hiç açmadın. ' + body;
  else if (hour >= 20) body = 'Gün bitmeden: ' + body;
  return { title, body: body + streakTxt(h.s), url: './?tab=habits' };
}

// ---------- Israrcı hatırlatma: yapılana kadar her tekrarda sertleşir ----------
const NAG_TOPIC = [
  { re: /kreatin|protein|whey/i, e: '💊', b: ['Kas istiyorsun ama bir kaşık tozu içemiyorsun. Ayıp lan.', 'Bir ölçek toz, bir bardak su. Bu kadar. Kalk.'], k: ['Bir ölçek, bir bardak su. 10 saniye 💪', 'Kaslar teşekkür edecek, hadi 💪'] },
  { re: /vitamin|hap|takviye|omega|magnezyum|\bd3\b|ilaç/i, e: '💊', b: ['Bir hap yutmak bu kadar zor mu lan?', 'Su bardağı yanında, hap kutusu yanında. Bahanen ne?'], k: ['Bir hap, bir yudum su. Hemen hallolur 🙂', 'Sağlığın için 5 saniye 🙂'] },
  { re: /çanta|spor|gym|salon/i, e: '🎒', b: ["Havlu, kıyafet, su, kulaklık. 2 dakika lan.", "Sonra 'çanta yok' diye spora gitmeyeceksin değil mi? 🤡"], k: ['Havlu, kıyafet, su, kulaklık. 2 dakika 🎒', 'Hazır çanta = bahanesiz spor 💪'] },
];
const NAG_TONE = {
  brutal: {
    t: [x => `${x.e} ${x.x}`, x => `👀 «${x.x}» hâlâ yapılmadı`, x => `😤 Oğlum, «${x.x}»!`, x => `🤬 ${x.lvl}. kez söylüyorum amk`,
        x => `🔥 Hâlâ mı lan?! (${x.lvl}. uyarı)`, x => `💀 ${x.lvl}. uyarı: «${x.x}»`, x => `🤡 Bahane üretme: «${x.x}»`],
    b: [['Saati geldi. Kalk, hallet. 10 saniye sürüyor.', 'Hadi şampiyon, şimdi yap şunu.'],
        ['Bir saattir bekliyorum lan.', 'Görmezden gelme, gördüğünü biliyorum.'],
        ['Hedeflerin büyük ama bu kadarını yapamıyorsun. Ayıp lan.', 'Telefon elinde, bunu yapmıyorsun. Hadi ya.'],
        ['Yapmadan susmayacağım. Kalk.', 'Kalk ve yap. Şimdi.'],
        ['Ben bıkmam, sen bıkarsın.', 'Bunu yapamayan adam o hedeflere nasıl ulaşacak? Kalk amk.', 'Gün bitiyor, sen hâlâ yatıyorsun. Yazık lan.']],
    end: ' Yaptıysan işaretle, susarım.',
  },
  kanka: {
    t: [x => `${x.e} ${x.x}`, x => `👀 «${x.x}» hâlâ bekliyor`, x => `🙃 Hadi ama, «${x.x}»!`, x => `🙏 ${x.lvl}. kez hatırlatıyorum`, x => `😄 Vazgeçmem: «${x.x}» (${x.lvl}. hatırlatma)`],
    b: [['Zamanı geldi, hadi hallet 💪', 'Şimdi yaparsan aklında kalmaz 🙂'],
        ['Bir saat oldu, unutmuş olabilir misin? 🙂', 'Küçük bir iş, hemen biter.'],
        ['Hadi kanka, 1 dakikanı al.', 'Hedeflerine bir adım daha 🚀'],
        ['Yapana kadar hatırlatacağım 🙂'],
        ['Bugün bitmeden yapalım, söz mü? 🤝']],
    end: ' Yaptıysan işaretle 🙂',
  },
};
function nagMessage(items, tone, at, seed, key) {
  const T = NAG_TONE[tone] || NAG_TONE.brutal;
  const main = items.slice().sort((a, b) => b.lvl - a.lvl)[0];
  const topic = NAG_TOPIC.find(c => c.re.test(main.x));
  main.e = topic ? topic.e : '⏰';
  const li = Math.min(main.lvl, T.t.length) - 1;
  const title = main.lvl >= T.t.length ? pick(T.t.slice(T.b.length - 1), seed)(main) : T.t[li](main);
  // 2. ve 3. tekrarda konuya özel laf, diğerlerinde genel
  const topicLines = topic && (tone === 'kanka' ? topic.k : topic.b);
  let body = (topicLines && (main.lvl === 2 || main.lvl === 3)) ? pick(topicLines, seed) : pick(T.b[Math.min(main.lvl, T.b.length) - 1], seed);
  if (main.lvl >= 4) body = `«${main.x}». ` + body;
  const others = items.filter(x => x !== main).map(x => `«${x.x}»`);
  if (others.length) body += ` Ayrıca ${others.join(', ')} de bekliyor.`;
  return { title, body: body + T.end, url: './', tag: 'nag-' + key };
}

function waterNag(h, a, lvl, tone, seed, key) {
  const left = Math.max(1, Math.ceil((h.g - a) / 250)), p = `${L(a)} / ${L(h.g)}`;
  const B = [
    [`💧 Su vakti · ${p}`, ['Bir bardak iç, 30 saniye sürer.', 'Şişeyi yanına al, yudum yudum.']],
    [`👀 Su hâlâ ${p}`, [`${left} bardak kaldı lan. Şişeyi yanına al.`, 'İki saattir bir yudum mu içmedin?']],
    [`😤 Oğlum su iç! (${p})`, [`Böbreklerin sana küsecek. ${left} bardak kaldı.`, 'Baş ağrısı, yorgunluk… sebebi belli. İç şunu.']],
    [`🤬 ${lvl}. kez: SU amk`, [`Gün bitiyor, ${p}'de kaldın. Kalk bir şişe dik.`, `${left} bardak. Bahane yok. Şimdi.`]],
  ];
  const K = [
    [`💧 Su vakti · ${p}`, ['Bir bardak iç 🙂', 'Yudum yudum, hadi 💧']],
    [`💧 Su: ${p}`, [`${left} bardak kaldı, devam 💪`, 'Bir bardak daha?']],
    [`🙃 Suyu unutma (${p})`, [`${left} bardak kaldı kanka.`, 'Şişeyi yanına al 🙂']],
    [`🙏 ${lvl}. hatırlatma: su`, [`Gün bitmeden ${left} bardak 🙂`]],
  ];
  const [title, bodies] = (tone === 'kanka' ? K : B)[Math.min(lvl, 4) - 1];
  return { title, body: pick(bodies, seed) + (tone === 'kanka' ? ' İçince +bardak’a bas.' : ' İçince +bardak’a bas, susarım.'), url: './?tab=habits', tag: 'nagw-' + key };
}

function nudgeMessage(s, now, t) {
  const h = now.getHours(), seed = now.getDate() * 24 + h, fresh = !!(s && s.date === t);
  const last = (s && s._last) || {};
  const habits = (s && s.habits) || [];
  const cands = [];
  // yapılmamış iyi alışkanlıklar (uygulama açılmadıysa tümü "yapılmamış" sayılır)
  for (const x of habits) if (x.k === 'good' && (!fresh || !x.d)) cands.push({ id: 'h:' + x.n, w: 3 + Math.min(x.s, 10) / 5, m: () => habitMsg(x, seed, h, fresh) });
  if (fresh) for (const [i, x] of (s.pend || []).entries()) cands.push({ id: 't:' + x, w: i ? 1.5 : 2.5, m: () => ({
    title: pick([`📝 «${x}» hâlâ bekliyor`, `🎯 Sıradaki iş: ${x}`, `⏱️ «${x}» için 25 dakika?`], seed),
    body: pick(['Bir pomodoro aç, bitir, rahatla 🍅', 'Başlamak işin yarısı. Hadi!', 'Bitince +10 XP. Erteleme, şimdi hallet 💪'], seed + 1) + (s.done ? ` Bugün ${s.done} iş bitirdin bile 👏` : ''),
    url: './' }) });
  // kaçamaklar: akşam, henüz "temiz" işaretlenmediyse
  if (h >= 19) for (const x of habits) if (x.k === 'avoid' && (!fresh || !x.d)) cands.push({ id: 'a:' + x.n, w: 4, m: () => ({
    title: pick([`🛡️ «${x.n}»: bugün temiz mi?`, `🚫 «${x.n}» ile aran nasıl bugün?`], seed),
    body: x.s ? `${x.s} temiz günün var! Uzak durduysan işaretle, seri ${x.s + 1} olsun.` : 'Uzak durduysan “temiz” işaretle 💪 Her temiz gün bir zafer.',
    url: './?tab=habits' }) });

  let m;
  // son 3 dürtmede sorulanları atla, kalanlardan en önemliyi seç (küçük bir rastgelelikle): sırayla hepsini sorar
  const recent = Array.isArray(last.ids) ? last.ids : [];
  let pool = cands.filter(c => !recent.slice(0, 3).includes(c.id));
  if (!pool.length) pool = cands.filter(c => c.id !== recent[0]);
  if (!pool.length) pool = cands;
  if (pool.length) {
    const c = pool.map((c, i) => ({ c, v: c.w + ((seed + i * 5) % 3) * 0.4 })).sort((a, b) => b.v - a.v)[0].c;
    m = c.m(); m.id = c.id;
  }
  else if (!fresh) m = { title: pick(['👋 Bugün seni görmedim', '🌱 Küçük bir adım?'], seed), body: 'Uygulamayı aç, bugün için tek bir hedef koy. Küçük adım, büyük seri.', url: './' };
  else if (s.total) m = { title: pick(['🌟 Bugün full!', '🏆 Hepsi tamam!', '🎉 Bugün harikasın'], seed),
    body: `Tüm işler bitti.${s.xpLeft ? ` Bir sonraki seviyeye ${s.xpLeft} XP kaldı.` : ''} ${quoteOf(s, seed)}`.trim(), url: './' };
  else m = { title: '📅 Bugün plan boş', body: 'Bugün için 1 hedef koy, sonra beni bekle 😉 ' + quoteOf(s, seed), url: './?tab=plan' };
  m.tag = 'nudge';
  return m;
}

function prayerMessage(s, now, t) {
  const h = now.getHours();
  // Namaz: vakit girdi / vakit çıkmadan hatırlatma
  const pr = s && s.notif && s.notif.pr;
  if (s && s.pon && s.pdays && pr && (pr.on || pr.pre) && s.pdays[t]) {
    const v = s.pdays[t], m = h * 60 + now.getMinutes(), done = s.date === t ? (s.pdone || []) : [];
    const hmm = x => { const [a, b] = String(x).split(':').map(Number); return a * 60 + b; };
    const PN = [['sabah', 'Sabah', 'imsak', 'gunes'], ['ogle', 'Öğle', 'ogle', 'ikindi'], ['ikindi', 'İkindi', 'ikindi', 'aksam'], ['aksam', 'Akşam', 'aksam', 'yatsi'], ['yatsi', 'Yatsı', 'yatsi', null]];
    if (pr.on) for (const [, l, st, en] of PN) {
      const d = m - hmm(v[st]);
      if (d >= -1 && d <= 7) return { tag: 'pr', title: `🕌 ${l} vakti girdi`, body: `${v[st]}${en ? ' – ' + v[en] : ''} · ${s.pstreak ? `5 vakit serin ${s.pstreak} gün, bozma 💪` : 'Haydi, vaktinde kılalım 🤲'}`, url: './' };
    }
    if (pr.pre) for (const [k, l, , en] of PN) {
      if (!en) continue; const left = hmm(v[en]) - m;
      if (left >= 22 && left <= 38) return done.includes(k)
        ? { tag: 'pr', title: `✅ ${l} namazını kıldın`, body: 'Allah kabul etsin 🌿', url: './' }
        : { tag: 'pr', title: `⏰ ${l} vaktinin çıkmasına ${left} dk`, body: 'Henüz işaretlemedin. Kıldıysan işaretle, kılmadıysan tam zamanı 🤲', url: './' };
    }
  }
  return null;
}

function buildMessage(s) {
  const now = new Date(), h = now.getHours(), t = dkey(now);
  const n = (s && s.notif) || { sum: 22, morn: 9, mid: 16, on: { sum: true, morn: true, mid: true } };
  const types = ['morn', 'mid', 'sum'].filter(k => n.on && n.on[k]);
  const type = types.find(k => n[k] === h) || types.filter(k => n[k] <= h).sort((a, b) => n[b] - n[a])[0] || 'sum';
  const fresh = s && s.date === t;

  if (type === 'morn') {
    let cnt = 0, first = '';
    if (fresh) { cnt = s.total - s.done; first = s.first; }
    else if (s) { const p = (s.plan && s.plan[t]) || { n: 0, r: [], first: '' }; cnt = p.n + p.r.length + (s.carry || 0); first = p.first || p.r[0] || ''; }
    return {
      title: '☀️ Günaydın!',
      body: (cnt ? `Bugün ${cnt} işin var${first ? ', ilki: ' + first : ''}. Hadi başlayalım!` : 'Bugün için plan yok. 1 dakikada günü planla 📅')
        + (s && s.habits && s.habits.some(x => x.k === 'good') ? '\n🔥 Bugün: ' + s.habits.filter(x => x.k === 'good').map(x => x.n).join(', ') : '') + (quoteOf(s, now.getDate()) ? '\n' + quoteOf(s, now.getDate()) : ''),
      url: './', tag: 'motive'
    };
  }
  if (type === 'mid' && s && s.habits) return nudgeMessage(s, now, t);
  if (type === 'mid') {
    if (!s || !s.hTotal) {
      const left = fresh ? s.total - s.done : 0;
      return { title: '⏰ Gün yarılandı', body: left ? `${left} görev bekliyor. Bir pomodoro ile bitir 🍅` : 'Kısa bir odak seansına ne dersin? 🍅', url: './' };
    }
    const pend = fresh ? s.hPending : s.hTotal;
    return pend
      ? { title: '🔥 Serin tehlikede', body: `${pend} alışkanlık bugün seni bekliyor. Zinciri kırma!`, url: './' }
      : { title: '💪 Alışkanlıklar tamam', body: 'Bugünün tüm alışkanlıklarını yaptın. Harikasın!', url: './' };
  }
  if (!fresh) return { title: '🌙 Günün özeti', body: 'Bugün uygulamayı hiç açmadın. Yarını planlamak için 1 dakikan var mı?', url: './?ozet=1' };
  return { title: '🌙 Günün özeti', body: `${s.done}/${s.total} görev · ${s.m} dk odak · +${Math.max(0, s.x)} XP${s.aTotal ? ` · 🚫 ${s.aClean}/${s.aTotal} temiz` : ''}. Yarını planla →`, url: './?ozet=1' };
}

// Masaüstü panosunda yapılıp bu telefona henüz işlenmemiş işleri özete kat (en fazla 2,5 sn; olmazsa eldeki özetle devam)
async function withPano(s) {
  try {
    const sy = s && await kv('sync'); if (!sy || !sy.code) return s;
    const seen = new Set(sy.applied || []), t = MSync.dkey();
    const all = await Promise.race([MSync.read(sy.code, 'sw', 2500), new Promise((_, r) => setTimeout(() => r(new Error('zaman')), 2500))]);
    const ops = all.ops.filter(o => !o.bad && o.id && !seen.has(o.id) && seen.add(o.id));
    if (!ops.length) return s;
    s.rem = MSync.remWith(s.rem, ops);
    if (s.date !== t && ops.some(o => o.day === t || o.on === t)) { // telefonda bugün açılmadı ama pano kullanılıyor: özeti bugüne çevir
      const p = (s.plan && s.plan[t]) || { n: 0, r: [], first: '' };
      s.date = t; s.total = p.n + p.r.length; s.done = 0; s.first = p.first || p.r[0] || ''; s.pend = p.first ? [p.first] : []; s.m = 0; s.x = 0;
      for (const h of s.habits || []) { h.d = false; h.a = 0; }
    }
    for (const o of ops) {
      if (o.day !== t && o.on !== t) continue;
      const h = (s.habits || []).find(h => h.n === o.text);
      if (o.t === 'habit' && h) h.d = !!o.v;
      if (o.t === 'water' && h) { h.a = Math.max(0, (h.a || 0) + o.ml); h.d = !!o.v; }
      if (o.t === 'task' && o.v) s.pend = (s.pend || []).filter(x => x !== o.text);
    }
  } catch (e) {}
  return s;
}

self.addEventListener('push', e => {
  e.waitUntil(Promise.all([readSnap().then(withPano), kv('lastNudge')]).then(([s, last]) => {
    if (s) s._last = last || {};
    const ms = buildMessages(s), n = ms.find(m => m.tag === 'nudge');
    return Promise.all([n ? kv('lastNudge', { ids: [n.id || '', ...((s && s._last && s._last.ids) || [])].slice(0, 5), title: n.title, at: Date.now() }) : null, ...ms.map(m =>
      self.registration.showNotification(m.title, { body: m.body, icon: 'icon-192.png', badge: 'icon-192.png', tag: m.tag || 'motive', data: { url: m.url } }))]);
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    if (cs.length) {
      const c = cs[0];
      if (url.includes('ozet')) c.postMessage('ozet');
      const tab = new URL(url).searchParams.get('tab'); if (tab) c.postMessage('tab:' + tab);
      return c.focus();
    }
    return self.clients.openWindow(url);
  }));
});
