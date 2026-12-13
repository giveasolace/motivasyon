// Motive Pano · Google Takvim bağlantısı
// Bu kod senin Google hesabında çalışır ve takvimini SADECE OKUR.
// Adresi ve anahtarı bilen etkinliklerini görebilir; ikisini de kimseyle paylaşma.
const ANAHTAR = '__ANAHTAR__';

function doGet(e) {
  const p = (e && e.parameter) || {};
  const yanit = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  if (ANAHTAR.length < 20 || p.key !== ANAHTAR) return yanit({ error: 'anahtar' });
  const from = new Date(Number(p.from)), to = new Date(Number(p.to));
  if (!(from < to) || to - from > 100 * 86400000) return yanit({ error: 'tarih' });
  const tz = Session.getScriptTimeZone(), gun = d => Utilities.formatDate(d, tz, 'yyyy-MM-dd');
  const events = [];
  CalendarApp.getAllCalendars().filter(c => c.isSelected()).forEach(c => {
    const renk = c.getColor();
    c.getEvents(from, to).forEach(x => {
      if (x.getMyStatus() === CalendarApp.GuestStatus.NO) return; // reddettiğin davetler
      const o = { t: x.getTitle() || '(Başlıksız)', c: renk };
      if (x.isAllDayEvent()) { o.d1 = gun(x.getAllDayStartDate()); o.d2 = gun(x.getAllDayEndDate()); } // d2: bitişin ertesi günü
      else { o.s = x.getStartTime().getTime(); o.e = x.getEndTime().getTime(); }
      events.push(o);
    });
  });
  return yanit({ events: events.slice(0, 1000) });
}
