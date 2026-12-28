// Aymen Book Store — Node 18+, needs the 'pg' package
const http = require('http'), fs = require('fs'), crypto = require('crypto'), { Pool } = require('pg');
const {
  BOT_TOKEN, ADMIN_ID, DATABASE_URL, VERIFY_TOKEN = '',
  VERIFY_URL = 'https://verifiy-server.app.aletcloud.com/api/verify',
  PUBLIC_URL = process.env.RENDER_EXTERNAL_URL, PORT = 3000
} = process.env;
if (!BOT_TOKEN || !ADMIN_ID || !DATABASE_URL || !PUBLIC_URL) throw new Error('Set BOT_TOKEN, ADMIN_ID, DATABASE_URL');

// Only Telebirr and CBE payment accounts (from env: ACC_TELEBIRR, ACC_CBE)
const METHODS = [['telebirr', 'Telebirr'], ['cbe', 'CBE']]
  .map(([id, name]) => ({ id, name, account: process.env['ACC_' + id.toUpperCase()] }))
  .filter(m => m.account);

const SECRET = crypto.createHash('sha256').update(BOT_TOKEN).digest('hex');
let db = { books: [], orders: [], deposits: [], wallets: {}, likes: {}, next: 1 };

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
const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 15000,
  connectionTimeoutMillis: 10000
});
pool.on('error', e => console.error('PG pool error:', e.message));

async function load() {
  await pool.query('CREATE TABLE IF NOT EXISTS store (id int PRIMARY KEY, data jsonb NOT NULL)');
  const { rows } = await pool.query('SELECT data FROM store WHERE id = 1');
  if (rows[0]) {
    db = { books: [], orders: [], deposits: [], wallets: {}, likes: {}, next: 1, ...rows[0].data };
  }
}

let queue = Promise.resolve();
function save() {
  const runSave = async () => {
    const payload = JSON.stringify(db);
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await pool.query('INSERT INTO store (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = $1', [payload]);
        console.log('[DB SAVE OK] deposits:', (db.deposits || []).length, 'orders:', (db.orders || []).length);
        return;
      } catch (err) {
        console.error(`[DB SAVE ERR attempt ${attempt}]`, err.message);
        if (attempt === 2) throw err;
        await new Promise(r => setTimeout(r, 400));
      }
    }
  };
  const job = queue.then(runSave);
  queue = job.catch(e => console.error('save queue err:', e.message));
  return job;
}

// ---- Telegram login check ----
function getUser(initData = '') {
  try {
    const p = new URLSearchParams(initData), hash = p.get('hash');
    if (!hash) return null;
    p.delete('hash');
    const str = [...p].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    const key = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    if (crypto.createHmac('sha256', key).update(str).digest('hex') !== hash) return null;
    if (Date.now() / 1000 - Number(p.get('auth_date')) > 86400) return null;
    return JSON.parse(p.get('user'));
  } catch {
    return null;
  }
}

// ---- Parse FT, Telebirr Ref, CBE v2 link (case-sensitive!), or full SMS ----
function parseClientTx(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return null;
  const ft = s.match(/\b(FT[A-Z0-9]{8,15})\b/i);
  if (ft) return { key: ft[1].toUpperCase(), ref: ft[1].toUpperCase(), isSms: false };
  const v2 = s.match(/\b(v2-[A-Za-z0-9_-]{6,})/i);
  if (v2) {
    const code = 'v2-' + v2[1].replace(/^v2-/i, '');
    return { key: code, ref: code, isSms: false };
  }
  const rc = s.match(/receipt\/([A-Z0-9]{8,14})\b/i);
  if (rc) return { key: rc[1].toUpperCase(), ref: rc[1].toUpperCase(), isSms: false };
  if (/^[A-Za-z0-9]{6,30}$/.test(s)) return { key: s.toUpperCase(), ref: s.toUpperCase(), isSms: false };
  if (s.length > 25) {
    const tb = s.match(/(?:የግብይት|የሂሳብ\s*እንቅስቃሴ)\s*ቁጥርዎ\s*([A-Z0-9]{8,14})/i)
      || s.match(/transaction\s*(?:number|no|id)\s*(?:is)?[\s:]*([A-Z0-9]{8,14})\b/i);
    const key = tb ? tb[1].toUpperCase() : crypto.createHash('sha1').update(s).digest('hex').slice(0, 16).toUpperCase();
    return { key, sms: s, isSms: true };
  }
  return null;
}

// ---- Connected to YOUR Verify Server (GET /api/verify + auto-recovery via /api/check) ----
async function verify({ parsedTx, method, amount, user, txnId, recoverPrefix }) {
  const url = new URL(VERIFY_URL);
  if (parsedTx.isSms) url.searchParams.set('sms', parsedTx.sms);
  else url.searchParams.set('ref', parsedTx.ref);

  const label = user.username || [user.first_name, user.last_name].filter(Boolean).join(' ') || String(user.id);
  url.searchParams.set('amount', String(amount));
  url.searchParams.set('bank', method);
  url.searchParams.set('username', label);
  url.searchParams.set('claimed_by', label);
  if (txnId) url.searchParams.set('txn_id', txnId);
  url.searchParams.set('wait', '5');

  const r = await fetch(url.toString(), {
    method: 'GET',
    headers: { 'x-verify-token': VERIFY_TOKEN },
    signal: AbortSignal.timeout(18000)
  });
  const j = await r.json().catch(() => ({}));
  console.log('[VERIFY RESP]', method, parsedTx.key, 'HTTP', r.status, JSON.stringify(j));

  if (!r.ok) {
    return { ok: false, reason: r.status === 401 ? 'err' : 'notfound' };
  }
  if (j.status === 'Verified') {
    const paid = Number(j.amount ?? amount);
    if (paid + 0.01 >= amount) {
      return {
        ok: true,
        paid,
        refNo: String(j.ref_no || parsedTx.key).toUpperCase(),
        payer: j.from_to || ''
      };
    }
    return { ok: false, reason: 'notfound' };
  }

  if (j.status === 'AlreadyUsed') {
    try {
      const checkUrl = new URL(VERIFY_URL.replace(/\/api\/verify.*$/, '/api/check'));
      if (parsedTx.isSms) checkUrl.searchParams.set('sms', parsedTx.sms);
      else checkUrl.searchParams.set('ref', parsedTx.ref);
      checkUrl.searchParams.set('amount', String(amount));
      const cr = await fetch(checkUrl.toString(), {
        method: 'GET',
        headers: { 'x-verify-token': VERIFY_TOKEN },
        signal: AbortSignal.timeout(10000)
      });
      const cj = await cr.json().catch(() => ({}));
      console.log('[VERIFY RECOVER CHECK]', parsedTx.key, JSON.stringify(cj));
      if (
        cr.ok &&
        cj.status === 'Found' &&
        cj.usage === 'Used' &&
        typeof cj.claimed_txn_id === 'string' &&
        cj.claimed_txn_id.startsWith(recoverPrefix) &&
        Number(cj.amount) + 0.01 >= amount
      ) {
        return {
          ok: true,
          paid: Number(cj.amount),
          refNo: String(cj.ref_no || parsedTx.key).toUpperCase(),
          payer: cj.party || ''
        };
      }
    } catch (e) {
      console.error('recover check error:', e.message);
    }
    return { ok: false, reason: 'used' };
  }

  if (j.status === 'Invalid_Transaction_Type') return { ok: false, reason: 'invalid' };
  return { ok: false, reason: 'notfound' };
}

const isAdmin = u => String(u.id) === ADMIN_ID;
const sendBook = (chat_id, b) =>
  tg('sendDocument', { chat_id, document: b.fileId, caption: b.title, protect_content: true });
const owns = (uid, id) => db.orders.some(o => String(o.uid) === String(uid) && o.bookId === id);
const txInflight = new Map();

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

function computeAnalytics() {
  db.wallets ||= {};
  db.deposits ||= [];
  db.likes ||= {};

  const soldByBook = new Map();
  const revByBook = new Map();
  let totalRevenue = 0;
  for (const o of db.orders) {
    soldByBook.set(o.bookId, (soldByBook.get(o.bookId) || 0) + 1);
    const p = Number(o.price) || 0;
    totalRevenue += p;
    revByBook.set(o.bookId, (revByBook.get(o.bookId) || 0) + p);
  }

  const customerIds = new Set();
  for (const o of db.orders) if (o.uid != null) customerIds.add(String(o.uid));
  for (const d of db.deposits) if (d.uid != null) customerIds.add(String(d.uid));
  for (const uid of Object.keys(db.wallets)) customerIds.add(String(uid));
  for (const arr of Object.values(db.likes)) {
    if (Array.isArray(arr)) for (const uid of arr) customerIds.add(String(uid));
  }

  let totalLikes = 0;
  const visibleBooks = db.books.filter(b => !b.hidden);
  for (const b of visibleBooks) {
    const arr = db.likes[b.id];
    if (Array.isArray(arr)) totalLikes += arr.length;
  }

  const getLikes = id => (Array.isArray(db.likes[id]) ? db.likes[id].length : 0);
  const getSold = id => soldByBook.get(id) || 0;

  const topSelling = [...visibleBooks]
    .filter(b => getSold(b.id) > 0)
    .sort((a, b) => getSold(b.id) - getSold(a.id) || getLikes(b.id) - getLikes(a.id))
    .slice(0, 10)
    .map(b => b.id);

  const mostLiked = [...visibleBooks]
    .filter(b => getLikes(b.id) > 0)
    .sort((a, b) => getLikes(b.id) - getLikes(a.id) || getSold(b.id) - getSold(a.id))
    .slice(0, 10)
    .map(b => b.id);

  return {
    soldByBook, revByBook,
    totalSold: db.orders.length,
    totalRevenue,
    customers: customerIds.size,
    totalLikes,
    topSelling,
    mostLiked
  };
}

async function api(path, data, user) {
  db.wallets ||= {}; db.deposits ||= []; db.likes ||= {};
  const uid = user.id;
  const uidKey = String(uid);
  const getBal = () => Number(db.wallets[uidKey] ?? db.wallets[uid] ?? 0);
  const setBal = (val) => {
    delete db.wallets[uid];
    db.wallets[uidKey] = Number(val);
  };

  const book = db.books.find(b => b.id === data.bookId && !b.hidden);

  if (path === '/api/books') {
    const analytics = computeAnalytics();
    return {
      methods: METHODS,
      balance: getBal(),
      admin: isAdmin(user),
      sales: isAdmin(user) ? { count: analytics.totalSold, total: analytics.totalRevenue } : null,
      stats: {
        totalSold: analytics.totalSold,
        customers: analytics.customers,
        totalLikes: analytics.totalLikes,
        topSelling: analytics.topSelling,
        mostLiked: analytics.mostLiked,
        ...(isAdmin(user) ? { totalRevenue: analytics.totalRevenue } : {})
      },
      books: db.books
        .filter(b => !b.hidden || owns(uid, b.id))
        .map(({ fileId, cover, ...b }) => {
          const likedList = Array.isArray(db.likes[b.id]) ? db.likes[b.id] : [];
          return {
            ...b,
            ...classify(b.title),
            cover: cover ? cover.slice(-12) : '',
            owned: owns(uid, b.id),
            soldCount: analytics.soldByBook.get(b.id) || 0,
            likesCount: likedList.length,
            liked: likedList.some(x => String(x) === uidKey)
          };
        })
    };
  }

  if (path === '/api/like') {
    const b = db.books.find(x => x.id === data.bookId && (!x.hidden || owns(uid, x.id)));
    if (!b) return { error: 'invalid' };
    const list = Array.isArray(db.likes[b.id]) ? db.likes[b.id] : [];
    const idx = list.findIndex(x => String(x) === uidKey);
    let liked = false;
    if (idx >= 0) { list.splice(idx, 1); liked = false; }
    else { list.push(uid); liked = true; }
    db.likes[b.id] = list;
    await save();
    return { ok: true, liked, likesCount: list.length };
  }

  if (path.startsWith('/api/admin/')) {
    if (!isAdmin(user)) return { error: 'auth' };
    if (path === '/api/admin/stats') {
      const a = computeAnalytics();
      return {
        ok: true,
        totalSold: a.totalSold,
        totalRevenue: a.totalRevenue,
        customers: a.customers,
        totalLikes: a.totalLikes,
        depositsCount: db.deposits.length,
        depositsTotal: db.deposits.reduce((n, d) => n + (Number(d.price) || 0), 0),
        topSelling: db.books
          .filter(b => !b.hidden && (a.soldByBook.get(b.id) || 0) > 0)
          .map(b => ({ id: b.id, title: b.title, soldCount: a.soldByBook.get(b.id) || 0, revenue: a.revByBook.get(b.id) || 0, likesCount: (db.likes[b.id] || []).length }))
          .sort((x, y) => y.soldCount - x.soldCount).slice(0, 15),
        mostLiked: db.books
          .filter(b => !b.hidden && (db.likes[b.id] || []).length > 0)
          .map(b => ({ id: b.id, title: b.title, likesCount: (db.likes[b.id] || []).length, soldCount: a.soldByBook.get(b.id) || 0 }))
          .sort((x, y) => y.likesCount - x.likesCount).slice(0, 15)
      };
    }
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
      if (!title || data.price === '' || !(price >= 0) || !['am', 'en'].includes(data.lang)) return { error: 'invalid' };
      Object.assign(b, { title, price, lang: data.lang, author: String(data.author || '').trim() });
    } else return { error: 'invalid' };
    await save();
    return { ok: true };
  }

  if (path === '/api/get') {
    const b = db.books.find(x => x.id === data.bookId);
    if (!b || !(owns(uid, b.id) || (!b.hidden && b.price === 0))) return { error: 'notowned' };
    await sendBook(uid, b);
    return { ok: true };
  }

  const parsedTx = parseClientTx(data.txid);
  const validMethod = METHODS.some(m => m.id === data.method);
  const isSeedUid = (id) => Number(id) >= 9000000000;
  const isTxUsedByRealUser = (txKey) => [...db.orders, ...db.deposits]
    .some(o => !isSeedUid(o.uid) && o.txid && String(o.txid).toUpperCase() === String(txKey).toUpperCase());
  const stripSeedDeposit = (txKey) => {
    const upper = String(txKey).toUpperCase();
    db.deposits = db.deposits.filter(d => !(isSeedUid(d.uid) && d.txid && String(d.txid).toUpperCase() === upper));
  };

  const order = (method, refNo) => ({
    uid, user: user.username || '', bookId: book.id,
    txid: method === 'wallet' ? '' : refNo,
    method, price: book.price, at: Date.now()
  });

  if (path === '/api/fund') {
    const amount = Number(data.amount);
    console.log('[FUND REQ]', uidKey, data.method, amount, data.txid);
    if (!validMethod || !parsedTx || !(amount >= 10)) return { error: 'invalid' };
    if (isTxUsedByRealUser(parsedTx.key)) return { error: 'used' };

    const lockKey = `fund:${uidKey}:${parsedTx.key}`;
    if (txInflight.has(lockKey)) return txInflight.get(lockKey);

    const job = (async () => {
      const prefix = `DEP-${uid}-`;
      const res = await verify({
        parsedTx, method: data.method, amount, user,
        txnId: `${prefix}${Date.now().toString(36).toUpperCase()}`,
        recoverPrefix: prefix
      });
      if (!res.ok) return { error: res.reason };

      stripSeedDeposit(res.refNo);
      if (isTxUsedByRealUser(res.refNo)) return { error: 'used' };

      const prevBal = getBal();
      const added = Number(res.paid);
      const dep = { uid, user: user.username || '', txid: res.refNo, method: data.method, price: added, at: Date.now() };
      db.deposits.push(dep);
      setBal(prevBal + added);
      console.log('[FUND BAL UPDATED]', uidKey, res.refNo, prevBal, '+', added, '=', getBal());

      await save().catch(e => {
        console.error('fund save failed:', e.message);
        tg('sendMessage', { chat_id: ADMIN_ID, text: `⚠️ Fund DB save failed: ${uid} +${added} ETB (${res.refNo})` }).catch(() => {});
      });
      return { ok: true, added, balance: getBal() };
    })();

    txInflight.set(lockKey, job);
    try { return await job; }
    finally { txInflight.delete(lockKey); }
  }

  if (path === '/api/buy') {
    if (!book) return { error: 'invalid' };
    if (!owns(uid, book.id)) {
      if (data.method === 'wallet') {
        if (getBal() < Number(book.price)) return { error: 'low' };
        const o = order('wallet', '');
        setBal(getBal() - Number(book.price));
        db.orders.push(o);
        await save().catch(e => {
          console.error('wallet buy save failed:', e.message);
          tg('sendMessage', { chat_id: ADMIN_ID, text: `⚠️ Wallet order save failed: ${uid} book ${book.id}` }).catch(() => {});
        });
      } else {
        if (!validMethod || !parsedTx) return { error: 'invalid' };
        if (isTxUsedByRealUser(parsedTx.key)) return { error: 'used' };

        const lockKey = `buy:${uidKey}:${parsedTx.key}`;
        if (txInflight.has(lockKey)) return txInflight.get(lockKey);

        const job = (async () => {
          const prefix = `BOOK-${book.id}-${uid}-`;
          const res = await verify({
            parsedTx, method: data.method, amount: book.price, user,
            txnId: `${prefix}${Date.now().toString(36).toUpperCase()}`,
            recoverPrefix: prefix
          });
          if (!res.ok) return { error: res.reason };
          stripSeedDeposit(res.refNo);
          if (isTxUsedByRealUser(res.refNo)) return { error: 'used' };

          db.orders.push(order(data.method, res.refNo));
          await save().catch(() => tg('sendMessage', { chat_id: ADMIN_ID, text: `⚠️ Order not saved: ${uid} book ${book.id} ${res.refNo}` }).catch(() => {}));
          await sendBook(uid, book).catch(e => console.error(e.message));
          return { ok: true, balance: getBal() };
        })();

        txInflight.set(lockKey, job);
        try { return await job; }
        finally { txInflight.delete(lockKey); }
      }
    }
    await sendBook(uid, book).catch(e => console.error(e.message));
    return { ok: true, balance: getBal() };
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
          uniq: doc.file_unique_id, lang: /[\u1200-\u139F]/.test(title) ? 'am' : 'en', createdAt: Date.now() });
        db.bulk.added++;
      }
      return save();
    }
    if (m.text === '/add') { db.draft = {}; await save(); return reply(ADD_HELP); }
    const image = m.photo?.at(-1) || (doc?.mime_type?.startsWith('image/') ? doc : null);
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
      if (d.price === undefined || !d.cover || !d.fileId) return save();
      db.draft = {};
      const book = { id: db.next++, title: d.title, author: '', price: d.price, cover: d.cover, fileId: d.fileId,
        lang: /[\u1200-\u139F]/.test(d.title) ? 'am' : 'en', createdAt: Date.now() };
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
  const cleanUrl = req.url.split('?')[0];

  // Lightweight keep-alive & health endpoint (no DB/disk hit)
  if (req.method === 'GET' && (cleanUrl === '/ping' || cleanUrl === '/health')) {
    return send(200, JSON.stringify({ ok: true, status: 'awake', uptime: Math.round(process.uptime()) }));
  }

  const pic = req.method === 'GET' && cleanUrl.match(/^\/cover\/(\d+)/);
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
  if (req.method === 'GET') return send(200, fs.readFileSync(__dirname + (/^\/admin(\.html)?$/.test(cleanUrl) ? '/admin.html' : '/index.html')), 'text/html; charset=utf-8');
  let raw = '';
  req.on('data', c => { raw += c; if (raw.length > 1e6) req.destroy(); });
  req.on('end', async () => {
    try {
      const data = JSON.parse(raw || '{}');
      if (cleanUrl === '/webhook') {
        if (req.headers['x-telegram-bot-api-secret-token'] !== SECRET) return send(403, '{}');
        if (data.message?.chat.type === 'private') await onMessage(data.message);
        return send(200, '{}');
      }
      if (cleanUrl === '/api/transactions') {
        const h = s => crypto.createHash('sha256').update(s).digest();
        const k = process.env.ADMIN_KEY;
        if (!k || !crypto.timingSafeEqual(h(encodeURIComponent(k)), h(String(req.headers['x-admin-key'] || '')))) return send(401, '{}');
        const analytics = computeAnalytics();
        const orders = db.orders
          .map(o => ({ ...o, title: db.books.find(b => b.id === o.bookId)?.title || '?' }))
          .concat((db.deposits || []).map(d => ({ ...d, title: '💰 Add fund' })))
          .sort((a, b) => b.at - a.at);
        return send(200, JSON.stringify({
          orders,
          stats: {
            totalSold: analytics.totalSold,
            totalRevenue: analytics.totalRevenue,
            customers: analytics.customers,
            totalLikes: analytics.totalLikes
          }
        }));
      }
      const user = getUser(req.headers['x-init-data']);
      if (!user) return send(401, '{"error":"auth"}');
      send(200, JSON.stringify(await api(cleanUrl, data, user)));
    } catch (e) { console.error('handler error:', e.message); send(cleanUrl === '/webhook' ? 200 : 500, '{"error":"server"}'); }
  });
}

// ---- Keep-Alive Pinger (keeps Store & Verify Server awake every 9 minutes) ----
function startKeepAlive() {
  const selfPingUrl = PUBLIC_URL.replace(/\/+$/, '') + '/ping';
  let verifyPingUrl = null;
  try { verifyPingUrl = new URL(VERIFY_URL).origin + '/'; } catch (_) {}

  const pingAll = async () => {
    try {
      const r1 = await fetch(selfPingUrl, { signal: AbortSignal.timeout(10000) });
      console.log('[KEEP-ALIVE] store:', r1.status);
    } catch (e) {
      console.warn('[KEEP-ALIVE] store ping warn:', e.message);
    }
    if (verifyPingUrl) {
      try {
        const r2 = await fetch(verifyPingUrl, { signal: AbortSignal.timeout(10000) });
        console.log('[KEEP-ALIVE] verify:', r2.status);
      } catch (e) {
        console.warn('[KEEP-ALIVE] verify ping warn:', e.message);
      }
    }
  };

  setTimeout(pingAll, 30000);
  setInterval(pingAll, 9 * 60 * 1000); // every 9 minutes
}

load().then(async () => {
  const server = http.createServer(handler);
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.listen(PORT);
  await tg('setWebhook', { url: PUBLIC_URL + '/webhook', secret_token: SECRET });
  startKeepAlive();
  console.log('Store running with Keep-Alive');
}).catch(e => { console.error(e.message); process.exit(1); });
