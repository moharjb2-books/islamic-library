#!/usr/bin/env python3
"""Apply the audiobooks section to miniapp/index.html (idempotent, anchored).

Run from the repo root:  python3 scripts/apply_audio_miniapp.py
"""
import io, re, sys

P = 'miniapp/index.html'
s = io.open(P, encoding='utf-8').read()

if 'renderAudioList' in s:
    print('already applied')
    sys.exit(0)


def sub(old, new, why):
    global s
    if old not in s:
        raise SystemExit('anchor missing: ' + why)
    s = s.replace(old, new, 1)


CSS = """/* ---------- audiobooks ---------- */
.acover { position: relative; width: 64px; height: 86px; border-radius: 10px; overflow: hidden;
  flex: 0 0 auto; display: flex; align-items: center; justify-content: center;
  color: #fff; font-family: 'Thmanyah Serif', serif; font-size: 27px;
  box-shadow: inset 0 -6px 14px rgba(0,0,0,.15); }
.acover img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.acover.big { width: 96px; height: 128px; font-size: 40px; border-radius: 14px; }
.ab-head { display: flex; gap: 14px; align-items: flex-start; padding: 18px 16px 6px; }
.ab-head h2 { font-size: 19px; line-height: 1.45; margin-bottom: 4px; }
.ab-head .author { font-size: 12.5px; color: var(--muted); margin-bottom: 4px; }
.ab-head .meta { font-size: 12.5px; color: var(--muted); }
.ab-back { margin: 4px 16px 8px; border: 1px solid var(--line); background: var(--card); color: var(--brand);
  border-radius: 12px; padding: 8px 16px; font-family: inherit; font-size: 13.5px; font-weight: 700; cursor: pointer; }
.afile { padding: 13px 14px; align-items: flex-start; }
.afile h3 { font-size: 14.5px; line-height: 1.55; }
.afile .fname { font-size: 12px; }
.afile .num { width: 34px; height: 34px; border-radius: 10px; font-size: 15px; flex: 0 0 auto; }
.ab-desc { font-size: 12.5px; color: var(--muted); margin-top: 4px; white-space: pre-wrap; overflow-wrap: anywhere; }

"""

sub(".admin-hero { background:", CSS + ".admin-hero { background:", 'css block')

sub("""  admin: null, isAdminView: false,
};""", """  admin: null, isAdminView: false,
  audio: { books: [], hasMore: false, off: 0, total: 0 },
  audioBook: null,
};""", 'state')

sub("""    <button class="${t === 'favs' ? 'on' : ''}" onclick="setTab('favs')"><span class="ic">☆</span>المفضلة</button>""",
    """    <button class="${t === 'audio' ? 'on' : ''}" onclick="setTab('audio')"><span class="ic">🎧</span>الصوتيات</button>
    <button class="${t === 'favs' ? 'on' : ''}" onclick="setTab('favs')"><span class="ic">☆</span>المفضلة</button>""",
    'nav button before favourites')

sub("""window.setTab = function(tab) {
  state.tab = tab;
  state.favOnly = (tab === 'favs');
  if (tab === 'favs') loadFavs();""",
    """window.setTab = function(tab) {
  state.tab = tab;
  state.favOnly = (tab === 'favs');
  if (tab === 'audio') { state.audioBook = null; loadAudio(0); }
  else if (tab === 'favs') loadFavs();""",
    'setTab audio branch')

LOGIC = """/* ================= audiobooks ================= */
// Books come from the source channel's own export: the channel's order, the
// channel's cover, and every file's description exactly as the source has it.
// Nothing is downloaded here: the download button asks the bot to copy the full
// file out of the channel, whatever its size.
async function loadAudio(off) {
  state.tab = 'audio';
  state.audio.off = off || 0;
  const app = document.getElementById('app');
  app.innerHTML = headerHtml('الكتب الصوتية', 'من قناة الكتب الصوتية') + `<div class="spin">جارٍ التحميل...</div>` + navHtml();
  const r = await api(`/api/audio?off=${state.audio.off}&limit=24`);
  state.audio.books = r.books || [];
  state.audio.hasMore = !!r.hasMore;
  if (r.total) state.audio.total = r.total;
  render();
}

window.openAudioBook = async function(id) {
  const app = document.getElementById('app');
  app.innerHTML = headerHtml('الكتب الصوتية', 'جارٍ التحميل...') + `<div class="spin">جارٍ التحميل...</div>` + navHtml();
  const r = await api('/api/audio/book?id=' + id);
  if (r.error || !r.book) { toast('تعذّر تحميل الكتاب'); return loadAudio(0); }
  state.audioBook = r;
  render();
};

window.closeAudioBook = function() { state.audioBook = null; render(); };

window.audioDownload = async function(id) {
  toast('هيوصلك الملف كامل في المحادثة مع البوت 📤');
  const r = await api('/api/audio/send', { method: 'POST', data: { file_id: id } });
  if (r && r.error) toast(r.message || 'تعذّر إرسال الملف، جرّب تاني.');
};

function coverHtml(b, cls) {
  const url = b && b.cover ? API + b.cover : '';
  const letter = esc(letterFor(b && b.title));
  const bg = colorFor(b && b.title);
  return `<div class="acover ${cls || ''}" style="background:${bg}">${letter}`
    + (url ? `<img src="${esc(url)}" alt="" loading="lazy" onerror="this.remove()">` : '')
    + `</div>`;
}

function audioBookCard(b) {
  const meta = [b.files ? `${b.files.toLocaleString('ar-EG')} ملف` : '', b.dur_text || '', b.size || '']
    .filter(Boolean).join(' · ');
  return `<div class="card audiobook" onclick="openAudioBook(${b.id})">
    ${coverHtml(b)}
    <div class="info">
      <h3>${esc(b.title)}</h3>
      ${b.author ? `<div class="fname">🎙 ${esc(b.author)}</div>` : ''}
      <div class="fsize">${esc(meta)}</div>
      <div class="tags"><span class="tag ext">صوتي</span>${b.size ? `<span class="tag size">${esc(b.size)}</span>` : ''}</div>
    </div>
  </div>`;
}

function renderAudioList() {
  const a = state.audio;
  const body = a.books.length
    ? `<div class="list">${a.books.map(audioBookCard).join('')}</div>`
      + (a.hasMore ? `<button class="more-btn" onclick="loadAudio(${a.off + 24})">عرض المزيد ⬇</button>` : '')
    : `<div class="empty"><span class="big">🎧</span>قسم الكتب الصوتية بيتجهّز دلوقتي.<br>جرّب تاني بعد شوية.</div>`;
  const sub = a.total ? `${a.total.toLocaleString('ar-EG')} كتاب صوتي — ملفات كاملة عند الطلب` : 'من قناة الكتب الصوتية';
  document.getElementById('app').innerHTML = headerHtml('الكتب الصوتية', sub) + body + navHtml();
}

function audioFileRow(f) {
  const main = (f.descr || f.title || f.file_name || 'ملف').trim();
  const sub = (f.descr && f.title && f.title !== f.descr) ? f.title : '';
  const meta = [f.performer ? '🎙 ' + f.performer : '', f.dur_text || '', f.size || ''].filter(Boolean).join(' · ');
  return `<div class="card afile">
    <div class="info">
      <h3>${esc(main)}</h3>
      ${sub ? `<div class="ab-desc">${esc(sub)}</div>` : ''}
      <div class="fname">${esc(meta)}</div>
      <button class="dl" onclick="audioDownload(${f.id})">⬇ تحميل</button>
    </div>
    <div class="letter num" style="background:${colorFor(f.title || main)}">${esc(String(f.ord + 1))}</div>
  </div>`;
}

function renderAudioBook() {
  const r = state.audioBook, b = r.book, files = r.files || [];
  const meta = [files.length ? `${files.length.toLocaleString('ar-EG')} ملف` : '', b.dur_text || '', b.size || '']
    .filter(Boolean).join(' · ');
  const head = `<div class="ab-head">${coverHtml(b, 'big')}
    <div><h2>${esc(b.title)}</h2>
      ${b.author ? `<div class="author">🎙 ${esc(b.author)}</div>` : ''}
      <div class="meta">${esc(meta)}</div>
    </div></div>
    <button class="ab-back" onclick="closeAudioBook()">→ رجوع للكتب الصوتية</button>`;
  const body = files.length
    ? `<div class="list">${files.map(audioFileRow).join('')}</div>`
    : `<div class="empty"><span class="big">🎧</span>لا ملفات لهذا الكتاب.</div>`;
  document.getElementById('app').innerHTML = headerHtml('الكتب الصوتية', b.author || 'كتاب صوتي') + head + body + navHtml();
}

"""

sub("function render() {\n  if (state.isAdminView) return;", LOGIC + "function render() {\n  if (state.isAdminView) return;", 'logic block')

sub("""  if (state.tab === 'settings') return renderSettings();
  if (state.tab === 'dl') return renderHistory();""",
    """  if (state.tab === 'settings') return renderSettings();
  if (state.tab === 'dl') return renderHistory();
  if (state.tab === 'audio') return state.audioBook ? renderAudioBook() : renderAudioList();""",
    'render audio branch')

s = re.sub(r'v2026122\d[a-z]', 'v20261226a', s)
io.open(P, 'w', encoding='utf-8').write(s)
print('applied to', P)
