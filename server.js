// Aymen Book Store — Node 18+, no npm packages
const http = require('http'), fs = require('fs'), crypto = require('crypto');
const {
  BOT_TOKEN, ADMIN_ID, DB_CHAT_ID, VERIFY_TOKEN = '',
  VERIFY_URL = 'https://verifiy-server.app.aletcloud.com/api/verify',
  PUBLIC_URL = process.env.RENDER_EXTERNAL_URL, PORT = 3000
} = process.env;
if (!BOT_TOKEN || !ADMIN_ID || !DB_CHAT_ID || !PUBLIC_URL) throw new Error('Set BOT_TOKEN, ADMIN_ID, DB_CHAT_ID, PUBLIC_URL');

// Payment accounts: only the ones you set in env are shown
const METHODS = [['telebirr','Telebirr'],['cbe','CBE'],['ebirr','E-Birr'],['cbebirr','CBE Birr'],['mpesa','M-Pesa']]
  .map(([id, name]) => ({ id, name, account: process.env['ACC_' + id.toUpperCase()] }))
  .filter(m => m.account);

const SECRET = crypto.createHash('sha256').update(BOT_TOKEN).digest('hex');
let db = { books: [], orders: [], msgId: null, next: 1 };

async function tg(method, body) {
  const form = body instanceof FormData;
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: form ? {} : { 'Content-Type': 'application/json' },
    body: form ? body : JSON.stringify(body)
  });
  const j = await r.json();
  if (!j.ok) throw new Error(method + ': ' + j.description);
  return j.result;
}

// ---- database = one pinned JSON file in your private channel ----
async function load() {
  const chat = await tg('getChat', { chat_id: DB_CHAT_ID });
  const doc = chat.pinned_message?.document;
  if (!doc) return;
  if (doc.file_name !== 'db.json') throw new Error('Pinned file is not db.json');
  const f = await tg('getFile', { file_id: doc.file_id });
  db = await (await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${f.file_path}`)).json();
  db.msgId = chat.pinned_message.message_id;
}
let queue = Promise.resolve();
function save() {
  const job = queue.then(async () => {
    const fd = new FormData();
    fd.append('chat_id', DB_CHAT_ID);
    const file = new Blob([JSON.stringify(db)], { type: 'application/json' });
    if (db.msgId) {
      fd.append('message_id', db.msgId);
      fd.append('media', JSON.stringify({ type: 'document', media: 'attach://f' }));
      fd.append('f', file, 'db.json');
      await tg('editMessageMedia', fd);
    } else {
      fd.append('document', file, 'db.json');
      const m = await tg('sendDocument', fd);
      db.msgId = m.message_id;
      await tg('pinChatMessage', { chat_id: DB_CHAT_ID, message_id: m.message_id });
    }
  });
  queue = job.catch(e => console.error(e.message));
  return job;
}

// ---- Telegram login check ----
function getUser(initData = '') {
  const p = new URLSearchParams(initData), hash = p.get('hash');
  p.delete('hash');
  const str = [...p].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  if (crypto.createHmac('sha256', key).update(str).digest('hex') !== hash) return null;
  if (Date.now() / 1000 - p.get('auth_date') > 86400) return null;
  return JSON.parse(p.get('user'));
}

// ---- YOUR VERIFY SERVER: change field names here if yours differ ----
async function verify({ txid, method, amount, user }) {
  const r = await fetch(VERIFY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + VERIFY_TOKEN },
    body: JSON.stringify({ transaction_id: txid, provider: method, amount,
      username: user.username || String(user.id), claimed_by: String(user.id) }),
    signal: AbortSignal.timeout(15000)
  });
  const j = await r.json();
  const ok = r.ok && (j.success === true || j.verified === true);
  const paid = Number(j.amount ?? j.data?.amount);
  return ok && paid >= amount;   // no amount in the reply = not accepted
}

const isAdmin = u => String(u.id) === ADMIN_ID;
const sendBook = (chat_id, b) =>
  tg('sendDocument', { chat_id, document: b.fileId, caption: b.title, protect_content: true });
const owns = (uid, id) => db.orders.some(o => o.uid === uid && o.bookId === id);
const busy = new Set();

async function api(path, data, user) {
  const book = db.books.find(b => b.id === data.bookId && !b.hidden);
  if (path === '/api/books') return {
    methods: METHODS,
    admin: isAdmin(user),
    sales: isAdmin(user) ? { count: db.orders.length, total: db.orders.reduce((n, o) => n + o.price, 0) } : null,
    books: db.books.filter(b => !b.hidden || owns(user.id, b.id))
      .map(({ fileId, ...b }) => ({ ...b, owned: owns(user.id, b.id) }))
  };
  if (path.startsWith('/api/admin/')) {
    if (!isAdmin(user)) return { error: 'auth' };
    if (path === '/api/admin/add') {
      await tg('sendMessage', { chat_id: user.id, text: '📎 PDF ይላኩ። Caption ላይ ዋጋውን ብቻ ጻፉ (ለምሳሌ 150)። የመጽሐፉ ስም ከ file ስም ይወሰዳል።' });
      return { ok: true };
    }
    const b = db.books.find(x => x.id === data.bookId);
    if (!b) return { error: 'invalid' };
    if (path === '/api/admin/delete') b.hidden = true;
    else if (path === '/api/admin/edit') {
      const title = String(data.title || '').trim(), price = Number(data.price);
      if (!title || data.price === '' || !(price >= 0) || !['am','en'].includes(data.lang)) return { error: 'invalid' };
      Object.assign(b, { title, price, lang: data.lang, author: String(data.author || '').trim() });
    } else return { error: 'invalid' };
    await save();
    return { ok: true };
  }
  if (path === '/api/get') {
    const b = db.books.find(x => x.id === data.bookId);
    if (!b || !(owns(user.id, b.id) || (!b.hidden && b.price === 0))) return { error: 'notowned' };
    await sendBook(user.id, b);
    return { ok: true };
  }
  if (path === '/api/buy') {
    const txid = String(data.txid || '').trim().toUpperCase();
    if (!book || !METHODS.some(m => m.id === data.method) || !/^[A-Z0-9]{6,30}$/.test(txid)) return { error: 'invalid' };
    if (db.orders.some(o => o.txid === txid) || busy.has(txid)) return { error: 'used' };
    busy.add(txid);
    try {
      if (!await verify({ txid, method: data.method, amount: book.price, user })) return { error: 'notfound' };
      db.orders.push({ uid: user.id, user: user.username || '', bookId: book.id, txid, method: data.method, price: book.price, at: Date.now() });
      await save().catch(() => tg('sendMessage', { chat_id: ADMIN_ID, text: `⚠️ Order not saved: ${user.id} book ${book.id} ${txid}` }));
      await sendBook(user.id, book).catch(e => console.error(e.message)); // buyer can resend from My books
      return { ok: true };
    } finally { busy.delete(txid); }
  }
  return { error: 'invalid' };
}

// ---- bot: admin adds books by sending a PDF ----
async function onMessage(m) {
  const reply = text => tg('sendMessage', { chat_id: m.chat.id, text });
  if (String(m.from.id) === ADMIN_ID) {
    if (m.document) {
      const name = m.document.file_name || '';
      if (!/\.pdf$/i.test(name)) return reply('PDF ብቻ ይላኩ');
      const price = (m.caption || '').trim().match(/^(\d+(\.\d+)?)\s*(ብር|etb|birr)?$/i);
      if (!price) return reply('Caption ላይ ዋጋውን ብቻ ጻፉ፣ ለምሳሌ 150 (ነፃ ከሆነ 0) እና PDF እንደገና ይላኩ');
      const title = name.replace(/\.pdf$/i, '').replace(/_+/g, ' ').trim();
      const b = { id: db.next++, title, author: '', price: Number(price[1]),
        lang: /[\u1200-\u139F]/.test(title) ? 'am' : 'en', fileId: m.document.file_id };
      db.books.push(b); await save();
      return reply(`✅ ተጨምሯል፦ ${title} — ${b.price} ETB`);
    }
  }
  if (m.text?.startsWith('/start'))
    return tg('sendMessage', { chat_id: m.chat.id, text: 'እንኳን ደህና መጡ! Welcome to Aymen Book Store 📚',
      reply_markup: { inline_keyboard: [[{ text: '📖 Open store / መደብሩን ክፈት', web_app: { url: PUBLIC_URL } }]] } });
}

function handler(req, res) {
  const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
  if (req.method === 'GET') return send(200, fs.readFileSync(__dirname + (/^\/admin(\.html)?(\?|$)/.test(req.url) ? '/admin.html' : '/index.html')), 'text/html; charset=utf-8');
  let raw = '';
  req.on('data', c => { raw += c; if (raw.length > 1e6) req.destroy(); });
  req.on('end', async () => {
    try {
      const data = JSON.parse(raw || '{}');
      if (req.url === '/webhook') {
        if (req.headers['x-telegram-bot-api-secret-token'] !== SECRET) return send(403, '{}');
        if (data.message?.chat.type === 'private') await onMessage(data.message);
        return send(200, '{}');
      }
      if (req.url === '/api/transactions') {
        const h = s => crypto.createHash('sha256').update(s).digest();
        const k = process.env.ADMIN_KEY;
        if (!k || !crypto.timingSafeEqual(h(encodeURIComponent(k)), h(String(req.headers['x-admin-key'] || '')))) return send(401, '{}');
        const orders = db.orders.map(o => ({ ...o, title: db.books.find(b => b.id === o.bookId)?.title || '?' })).reverse();
        return send(200, JSON.stringify({ orders }));
      }
      const user = getUser(req.headers['x-init-data']);
      if (!user) return send(401, '{"error":"auth"}');
      send(200, JSON.stringify(await api(req.url, data, user)));
    } catch (e) { console.error(e.message); send(req.url === '/webhook' ? 200 : 500, '{"error":"server"}'); }
  });
}

load().then(async () => {
  http.createServer(handler).listen(PORT);
  await tg('setWebhook', { url: PUBLIC_URL + '/webhook', secret_token: SECRET });
  console.log('Store running');
}).catch(e => { console.error(e.message); process.exit(1); });
