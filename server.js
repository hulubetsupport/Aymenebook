// Aymen Book Store — Node 18+, needs the 'pg' package
const http = require('http'), fs = require('fs'), crypto = require('crypto'), { Pool } = require('pg');
const {
  BOT_TOKEN, ADMIN_ID, DATABASE_URL, VERIFY_TOKEN = '',
  VERIFY_URL = 'https://verifiy-server.app.aletcloud.com/api/verify',
  PUBLIC_URL = process.env.RENDER_EXTERNAL_URL, PORT = 3000
} = process.env;
if (!BOT_TOKEN || !ADMIN_ID || !DATABASE_URL || !PUBLIC_URL) throw new Error('Set BOT_TOKEN, ADMIN_ID, DATABASE_URL');

// Payment accounts: only the ones you set in env are shown
const METHODS = [['telebirr','Telebirr'],['cbe','CBE'],['ebirr','E-Birr'],['cbebirr','CBE Birr'],['mpesa','M-Pesa']]
  .map(([id, name]) => ({ id, name, account: process.env['ACC_' + id.toUpperCase()] }))
  .filter(m => m.account);

const SECRET = crypto.createHash('sha256').update(BOT_TOKEN).digest('hex');
let db = { books: [], orders: [], next: 1 };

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

// ---- database: PostgreSQL ----
const pool = new Pool({ connectionString: DATABASE_URL });
pool.on('error', e => console.error(e.message));
async function load() {
  await pool.query('CREATE TABLE IF NOT EXISTS store (id int PRIMARY KEY, data jsonb NOT NULL)');
  const { rows } = await pool.query('SELECT data FROM store WHERE id = 1');
  if (rows[0]) db = rows[0].data;
}
let queue = Promise.resolve();
function save() {
  const job = queue.then(() => pool.query(
    'INSERT INTO store (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = $1', [JSON.stringify(db)]));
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
  return ok && paid >= amount ? paid : 0;   // no amount in the reply = not accepted
}

const isAdmin = u => String(u.id) === ADMIN_ID;
const sendBook = (chat_id, b) =>
  tg('sendDocument', { chat_id, document: b.fileId, caption: b.title, protect_content: true });
const owns = (uid, id) => db.orders.some(o => o.uid === uid && o.bookId === id);
const busy = new Set();
// auto price (ETB) by type: edit here
const PRICES = { textbook: 100, module: 70, worksheet: 40, exercise: 40, exam: 40, other: 60 };
function classify(title) {
  const t = title.replace(/_/g, ' ');
  const g = t.match(/(?:grade|g)[\s#.-]*(1[0-2]|[1-9])(\s*-\s*(1[0-2]|9))?(?!\d)/i);
  const type = [['exam', /exam|test|quiz/i], ['exercise', /exercise/i], ['worksheet', /work\s*shee|sheet/i],
    ['module', /module/i], ['textbook', /stb|student|text\s*book|book/i], ['worksheet', /unit/i]]
    .find(([, re]) => re.test(t))?.[0] || 'other';
  return { type, grade: g ? g[1] + (g[3] ? '-' + g[3] : '') : '' };
}
const ADD_HELP = '📎 ዋጋ (ለምሳሌ 100)፣ cover ፎቶ እና PDF በአንድ ላይ forward ያድርጉ። አንድ ጊዜ አንድ መጽሐፍ።\nየጎደለውን ለማየት /status';

async function api(path, data, user) {
  db.wallets ||= {}; db.deposits ||= [];
  const book = db.books.find(b => b.id === data.bookId && !b.hidden);
  if (path === '/api/books') return {
    methods: METHODS,
    balance: db.wallets[user.id] || 0,
    admin: isAdmin(user),
    sales: isAdmin(user) ? { count: db.orders.length, total: db.orders.reduce((n, o) => n + o.price, 0) } : null,
    books: db.books.filter(b => !b.hidden || owns(user.id, b.id))
      .map(({ fileId, cover, ...b }) => ({ ...b, ...classify(b.title), cover: cover ? cover.slice(-12) : '', owned: owns(user.id, b.id) }))
  };
  if (path.startsWith('/api/admin/')) {
    if (!isAdmin(user)) return { error: 'auth' };
    if (path === '/api/admin/add') {
      db.draft = {}; await save();
      await tg('sendMessage', { chat_id: user.id, text: ADD_HELP });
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
  const uid = user.id, txid = String(data.txid || '').trim().toUpperCase();
  const validTx = METHODS.some(m => m.id === data.method) && /^[A-Z0-9]{6,30}$/.test(txid);
  const used = () => busy.has(txid) || [...db.orders, ...db.deposits].some(o => o.txid === txid);
  const order = method => ({ uid, user: user.username || '', bookId: book.id, txid: method === 'wallet' ? '' : txid,
    method, price: book.price, at: Date.now() });
  if (path === '/api/fund') {
    const amount = Number(data.amount);
    if (!validTx || !(amount >= 10)) return { error: 'invalid' };
    if (used()) return { error: 'used' };
    busy.add(txid);
    try {
      const paid = await verify({ txid, method: data.method, amount, user });
      if (!paid) return { error: 'notfound' };
      const dep = { uid, user: user.username || '', txid, method: data.method, price: paid, at: Date.now() };
      db.deposits.push(dep); db.wallets[uid] = (db.wallets[uid] || 0) + paid;
      try { await save(); }
      catch (e) { db.deposits.splice(db.deposits.indexOf(dep), 1); db.wallets[uid] -= paid; throw e; }
      return { ok: true };
    } finally { busy.delete(txid); }
  }
  if (path === '/api/buy') {
    if (!book) return { error: 'invalid' };
    if (!owns(uid, book.id)) {
      if (data.method === 'wallet') {
        if ((db.wallets[uid] || 0) < book.price) return { error: 'low' };
        const o = order('wallet');
        db.wallets[uid] -= book.price; db.orders.push(o);
        try { await save(); }
        catch (e) { db.orders.splice(db.orders.indexOf(o), 1); db.wallets[uid] += book.price; throw e; }
      } else {
        if (!validTx) return { error: 'invalid' };
        if (used()) return { error: 'used' };
        busy.add(txid);
        try {
          if (!await verify({ txid, method: data.method, amount: book.price, user })) return { error: 'notfound' };
          db.orders.push(order(data.method));
          await save().catch(() => tg('sendMessage', { chat_id: ADMIN_ID, text: `⚠️ Order not saved: ${uid} book ${book.id} ${txid}` }));
        } finally { busy.delete(txid); }
      }
    }
    await sendBook(uid, book).catch(e => console.error(e.message));
    return { ok: true };
  }
  return { error: 'invalid' };
}

// ---- bot: admin adds books by sending a PDF ----
async function onMessage(m) {
  const reply = text => tg('sendMessage', { chat_id: m.chat.id, text });
  if (String(m.from.id) === ADMIN_ID) {
    const doc = m.document;
    if (m.text === '/bulk') { db.bulk = { added: 0, skipped: 0 }; await save();
      return reply('📚 Bulk ተከፍቷል። PDF ዎችን forward ያድርጉ። ሲጨርሱ /done ይላኩ።'); }
    if (m.text === '/done' && db.bulk) {
      const { added, skipped } = db.bulk; delete db.bulk; await save();
      return reply(`✅ ${added} ተጨምረዋል፣ ${skipped} ተደጋጋሚ/PDF ያልሆኑ ተዘለዋል`);
    }
    if (db.bulk && doc) {
      if (!/\.pdf$/i.test(doc.file_name || '') || db.books.some(b => !b.hidden && b.uniq === doc.file_unique_id)) db.bulk.skipped++;
      else {
        const title = doc.file_name.replace(/\.pdf$/i, '').replace(/_+/g, ' ').trim();
        db.books.push({ id: db.next++, title, author: '', price: PRICES[classify(title).type], fileId: doc.file_id,
          uniq: doc.file_unique_id, lang: /[\u1200-\u139F]/.test(title) ? 'am' : 'en' });
        db.bulk.added++;
      }
      return save();
    }
    if (m.text === '/add') { db.draft = {}; await save(); return reply(ADD_HELP); }
    const image = m.photo?.at(-1) || (doc?.mime_type?.startsWith('image/') ? doc : null);
    // change the cover of an old book: reply with a photo to its "Added #..." message
    const oldId = m.reply_to_message?.text?.match(/#(\d+)/)?.[1];
    if (image && oldId) {
      const b = db.books.find(x => x.id === +oldId);
      if (!b) return reply('መጽሐፉ አልተገኘም');
      b.cover = image.file_id; await save();
      return reply(`🖼 Cover ተቀይሯል፦ #${b.id} ${b.title}`);
    }
    const price = (m.text || m.caption || '').trim().match(/^(\d+(\.\d+)?)\s*(ብር|etb|birr)?$/i)?.[1];
    const isPdf = /\.pdf$/i.test(doc?.file_name || '');
    if (image || isPdf || price !== undefined) {
      const d = db.draft ||= {};
      if (price !== undefined) d.price = Number(price);
      if (image) d.cover = image.file_id;
      if (isPdf) {
        d.fileId = doc.file_id;
        d.title = doc.file_name.replace(/\.pdf$/i, '').replace(/_+/g, ' ').trim();
      }
      if (d.price === undefined || !d.cover || !d.fileId) return save(); // wait for the rest
      db.draft = {};
      const book = { id: db.next++, title: d.title, author: '', price: d.price, cover: d.cover, fileId: d.fileId,
        lang: /[\u1200-\u139F]/.test(d.title) ? 'am' : 'en' };
      db.books.push(book); await save();
      return reply(`✅ Added #${book.id} ${book.title}: ${book.price} ETB`);
    }
    if (m.text === '/status') {
      const d = db.draft || {};
      return reply(`ዋጋ ${d.price !== undefined ? '✅' : '❌'}  Cover ${d.cover ? '✅' : '❌'}  PDF ${d.fileId ? '✅' : '❌'}`);
    }
  }
  if (m.text?.startsWith('/start'))
    return tg('sendMessage', { chat_id: m.chat.id, text: 'እንኳን ደህና መጡ! Welcome to Aymen Book Store 📚',
      reply_markup: { inline_keyboard: [[{ text: '📖 Open store / መደብሩን ክፈት', web_app: { url: PUBLIC_URL } }]] } });
}

function handler(req, res) {
  const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
  const pic = req.method === 'GET' && req.url.match(/^\/cover\/(\d+)/);
  if (pic) return void (async () => {
    try {
      const b = db.books.find(x => x.id === +pic[1]);
      if (!b?.cover) return send(404, '');
      const file = await tg('getFile', { file_id: b.cover });
      const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`);
      if (!r.ok) return send(404, '');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) { console.error(e.message); send(404, ''); }
  })();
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
        const orders = db.orders.map(o => ({ ...o, title: db.books.find(b => b.id === o.bookId)?.title || '?' })).concat((db.deposits || []).map(d => ({ ...d, title: '💰 Add fund' }))).sort((a, b) => b.at - a.at);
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
