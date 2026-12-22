/**
 * 台灣 368 領土戰｜完整後端伺服器 (v2.2.22 正式版 / v2.3.1-PLUS)
 * ... existing code ...
 */

require('dotenv').config();
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const WebSocket = require('ws');
const Stripe = require('stripe');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = Number(process.env.PORT || 3000);
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const stripe = STRIPE_SECRET_KEY ? Stripe(STRIPE_SECRET_KEY) : null;

// ------------------------------------------------------------
// 1. 內存資料庫（正式環境建議替換為 PostgreSQL + Redis）
// ------------------------------------------------------------
const PLANS = {
  ssr: { id: 'ssr', name: 'SSR 永久贊助包（2x 傷害＋SSR 稱號）', amountTwd: 150, grants: { paid2x: true } },
  plus: { id: 'plus', name: '全能指揮官禮包（2x＋SSR＋強化版）', amountTwd: 290, grants: { paid2x: true, plusMode: true, vipPass: true } },
  vip: { id: 'vip', name: '賽季 VIP Pass 通行證', amountTwd: 90, grants: { vipPass: true } },
  coffee: { id: 'coffee', name: '請作者喝杯咖啡（純贊助支持）', amountTwd: 50, grants: {} }
};

const VALID_CODES = {
  'CT-DEMO-2X': { paid2x: true, msg: '已啟用課金 2x 與 SSR 稱號' },
  'Taiwan-gift': { paid2x: true, msg: '已啟用課金 2x 與 SSR 稱號' },
  'SUBCT17': { paid2x: true, msg: '已啟用課金 2x 與 SSR 稱號' },
  'VIPIGET': { vipPass: true, msg: '已解鎖賽季 VIP Pass' },
  'TW_FIGHT_PLUS': { plusMode: true, msg: '已升級至 v2.3.1-PLUS 強化版（解鎖 100 種土產卡）' },
  'A12356789tw': { devMode: true, msg: '已解鎖開發人員模式與 SSR 稱號' }
};

const SEASON_DURATION_MS = 60 * 60 * 1000; // 1 小時一季
const DAILY_LOGIN_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 小時冷卻
const todayStr = () => new Date().toISOString().slice(0, 10);

const users = new Map();        // userId -> { id, factionId, paid2x, plusMode, vipPass, devMode, lastDailyLoginAt, lastSouvenirDrawDate, ... }
const orders = new Map();       // orderId -> { orderId, userId, planId, amountTwd, status, createdAt }
const tiles = new Map();        // `${serverId}:${tileId}` -> { id, serverId, owner, hp, maxHp }
const seenBatches = new Set();  // 冪等去重 batchId
let chatMessages = [];          // { id, author, text, createdAt, reporters: Set }

// 分流 1~9（每分流上限 40 人）
const MAX_PER_SERVER = 40;
const clients = new Map();      // ws -> { id, userId, serverId, lastSeen }

// ------------------------------------------------------------
// 2. Stripe Webhook（必須在 express.json() 之前解析 raw body）
// ------------------------------------------------------------
app.post('/api/pay/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  if (!stripe || !STRIPE_WEBHOOK_SECRET) {
    return res.status(400).json({ error: 'Stripe Webhook 尚未設定' });
  }
  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('[Webhook 簽章驗證失敗]', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === 'payment_intent.succeeded') {
    const pi = event.data.object;
    const orderId = pi.metadata?.orderId;
    const order = orders.get(orderId);
    if (order && order.status !== 'paid') {
      order.status = 'paid';
      order.paidAt = Date.now();
      const plan = PLANS[order.planId];
      const user = users.get(order.userId) || { id: order.userId };
      if (plan?.grants.paid2x) user.paid2x = true;
      if (plan?.grants.plusMode) user.plusMode = true;
      if (plan?.grants.vipPass) user.vipPass = true;
      users.set(order.userId, user);
      broadcast({ type: 'system', text: `💎 感謝玩家完成「${plan?.name}」贊助！` });
    }
  }
  res.json({ received: true });
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ------------------------------------------------------------
// 3. 工具函式
// ------------------------------------------------------------
function getServerCounts() {
  const counts = {};
  for (let i = 1; i <= 9; i++) counts[i] = 0;
  for (const info of clients.values()) {
    counts[info.serverId] = (counts[info.serverId] || 0) + 1;
  }
  return counts;
}

function broadcast(payload, targetServerId = null) {
  const msg = JSON.stringify(payload);
  for (const [ws, info] of clients.entries()) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    if (targetServerId && info.serverId !== targetServerId) continue;
    ws.send(msg);
  }
}

function broadcastPresence() {
  const counts = getServerCounts();
  const totalOnline = clients.size;
  broadcast({ type: 'presence', totalOnline, servers: counts });
}

// ------------------------------------------------------------
// 4. REST API：健康檢查、分流與賽季
// ------------------------------------------------------------
app.get('/api/health', (req, res) => {
  const now = Date.now();
  res.json({
    ok: true,
    version: 'v2.2.23',
    plusVersion: 'v2.3.1-PLUS',
    edition: 'release',
    online: clients.size,
    seasonId: Math.floor(now / SEASON_DURATION_MS),
    seasonEndsInMs: SEASON_DURATION_MS - (now % SEASON_DURATION_MS),
    stripeConfigured: Boolean(stripe)
  });
});

app.get('/api/shop/plans', (req, res) => {
  res.json({ ok: true, currency: 'TWD', plans: Object.values(PLANS) });
});

app.post('/api/pay/verify', (req, res) => {
  const { orderId } = req.body || {};
  const order = orders.get(String(orderId || ''));
  if (!order) return res.status(404).json({ ok: false, error: '找不到該筆訂單' });
  res.json({ ok: true, orderId: order.orderId, status: order.status, planId: order.planId });
});

app.get('/api/servers', (req, res) => {
  const counts = getServerCounts();
  const list = Array.from({ length: 9 }, (_, i) => {
    const id = i + 1;
    const online = counts[id] || 0;
    return {
      id,
      name: `S${id}`,
      online,
      max: MAX_PER_SERVER,
      status: online >= MAX_PER_SERVER ? 'full' : (online >= 25 ? 'busy' : 'smooth')
    };
  });
  res.json({ totalOnline: clients.size, servers: list });
});

// ------------------------------------------------------------
// 5. REST API：真實信用卡／Visa 結帳 (Stripe PaymentIntent)
// ------------------------------------------------------------
app.post('/api/pay/create-intent', async (req, res) => {
  try {
    const { planId, userId, email } = req.body || {};
    const plan = PLANS[planId];
    if (!plan) return res.status(400).json({ error: '無效的贊助方案' });
    if (!userId) return res.status(400).json({ error: '缺少 userId' });

    const orderId = `TW368-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const order = {
      orderId,
      userId,
      email: String(email || ''),
      planId,
      amountTwd: plan.amountTwd,
      status: 'pending',
      createdAt: Date.now()
    };
    orders.set(orderId, order);

    // 若尚未設定 Stripe 金鑰，回傳安全提示與模擬訂單編號
    if (!stripe) {
      return res.json({
        mode: 'demo',
        orderId,
        amountTwd: plan.amountTwd,
        message: '後端尚未設定 STRIPE_SECRET_KEY，目前以測試訂單模式回應。'
      });
    }

    const pi = await stripe.paymentIntents.create({
      amount: plan.amountTwd * 100, // TWD 最小單位
      currency: 'twd',
      receipt_email: email || undefined,
      automatic_payment_methods: { enabled: true },
      metadata: { orderId, userId, planId }
    });

    res.json({
      mode: 'live',
      orderId,
      clientSecret: pi.client_secret,
      amountTwd: plan.amountTwd
    });
  } catch (err) {
    console.error('[create-intent]', err);
    res.status(500).json({ error: '建立付款失敗，請稍後再試' });
  }
});

// ------------------------------------------------------------
// 6. REST API：兌換碼、戰鬥同步、外掛偵測與雲端存檔
// ------------------------------------------------------------
app.post('/api/redeem', (req, res) => {
  const { userId, code } = req.body || {};
  const rule = VALID_CODES[String(code || '').trim()];
  if (!rule) return res.status(400).json({ ok: false, error: '無效的兌換代碼' });

  const user = users.get(userId) || { id: userId };
  if (rule.paid2x) user.paid2x = true;
  if (rule.plusMode) user.plusMode = true;
  if (rule.vipPass) user.vipPass = true;
  if (rule.devMode) user.devMode = true;
  users.set(userId, user);

  res.json({
    ok: true,
    msg: rule.msg,
    grants: {
      paid2x: !!user.paid2x,
      plusMode: !!user.plusMode,
      vipPass: !!user.vipPass,
      devMode: !!user.devMode
    }
  });
});

// 每日登入驗證（伺服器時間 24HR 冷卻）
app.post('/api/daily/login', (req, res) => {
  const { userId } = req.body || {};
  if (!userId) return res.status(400).json({ ok: false, error: '缺少 userId' });
  const user = users.get(userId) || { id: userId };
  const now = Date.now();
  const leftMs = DAILY_LOGIN_COOLDOWN_MS - (now - (user.lastDailyLoginAt || 0));
  if (leftMs > 0) {
    return res.status(429).json({ ok: false, error: '冷卻中', nextAvailableInMs: leftMs });
  }
  user.lastDailyLoginAt = now;
  users.set(userId, user);
  res.json({ ok: true, durationMs: 15 * 60 * 1000, claimedAt: now });
});

// 強化版土產卡抽卡驗證（100 種｜每日限抽 1 次）
app.post('/api/souvenir/draw', (req, res) => {
  const { userId } = req.body || {};
  if (!userId) return res.status(400).json({ ok: false, error: '缺少 userId' });
  const user = users.get(userId) || { id: userId };
  if (!user.plusMode) {
    return res.status(403).json({ ok: false, error: '土產卡限定 v2.3.1-PLUS 強化版使用' });
  }
  const td = todayStr();
  if (user.lastSouvenirDrawDate === td) {
    return res.status(429).json({ ok: false, error: '今日已抽過，明天 00:00 重置' });
  }
  user.lastSouvenirDrawDate = td;
  users.set(userId, user);
  const cardIndex = Math.floor(Math.random() * 100) + 1;
  const cardId = `s${String(cardIndex).padStart(2, '0')}`;
  res.json({ ok: true, cardId, date: td });
});

app.post('/api/battle/hit', (req, res) => {
  const { userId, tileId, batchId, factionId, action, amount, serverId, roomId, isLandmark } = req.body || {};
  if (!userId || !tileId || !batchId) return res.status(400).json({ error: '參數不完整' });
  if (seenBatches.has(batchId)) return res.json({ ok: true, duplicate: true });
  seenBatches.add(batchId);
  if (seenBatches.size > 50000) seenBatches.clear();

  const sid = Math.max(1, Math.min(9, Number(serverId || 1)));
  const safeRoom = String(roomId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20);
  const tileKey = `${sid}:${safeRoom}:${tileId}`;
  const maxHp = isLandmark ? 350 : 100;
  // 限制單次請求最大合法數值，防止前端竄改封包；地標強制減傷 50%
  let safeAmt = Math.max(0.4, Math.min(25, Number(amount || 1)));
  if (isLandmark && action !== 'heal') {
    safeAmt = Math.max(0.4, Math.round((safeAmt * 0.5) * 10) / 10);
  }
  let tile = tiles.get(tileKey);
  if (!tile) {
    tile = { id: tileId, serverId: sid, roomId: safeRoom, owner: factionId || 'tc', hp: maxHp, maxHp, isLandmark: !!isLandmark };
    tiles.set(tileKey, tile);
  }

  let captured = false;
  if (action === 'heal') {
    tile.hp = Math.min(tile.maxHp, Math.round((tile.hp + safeAmt) * 10) / 10);
  } else {
    tile.hp = Math.max(0, Math.round((tile.hp - safeAmt) * 10) / 10);
    if (tile.hp <= 0) {
      tile.owner = factionId;
      tile.hp = tile.isLandmark ? 180 : 60;
      captured = true;
    }
  }

  broadcast({ type: 'tile_update', tile, captured, by: factionId, roomId: safeRoom }, sid);
  res.json({ ok: true, tile, captured });
});

app.post('/api/cloud/sync', (req, res) => {
  const { userId, saveData } = req.body || {};
  if (!userId) return res.status(400).json({ error: '缺少 userId' });
  const prev = users.get(userId) || { id: userId };
  const merged = { ...prev, saveData: saveData || prev.saveData, lastSync: new Date().toISOString() };
  users.set(userId, merged);
  res.json({ ok: true, lastSync: merged.lastSync });
});

// ------------------------------------------------------------
// 7. REST API：戰地喊話室（10 分鐘自動清除 + 檢舉滿 3 次隱藏）
// ------------------------------------------------------------
app.get('/api/chat', (req, res) => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  chatMessages = chatMessages.filter(m => m.createdAt >= cutoff);
  res.json(chatMessages.map(m => ({
    id: m.id,
    author: m.author,
    text: m.reporters.size >= 3 ? '此訊息已被檢舉隱藏' : m.text,
    hidden: m.reporters.size >= 3,
    reports: m.reporters.size,
    createdAt: m.createdAt
  })));
});

app.post('/api/chat', (req, res) => {
  const { author, text } = req.body || {};
  const cleanText = String(text || '').trim().slice(0, 80);
  if (!cleanText) return res.status(400).json({ error: '訊息不可為空' });
  const msg = {
    id: crypto.randomBytes(6).toString('hex'),
    author: String(author || '玩家').slice(0, 20),
    text: cleanText,
    createdAt: Date.now(),
    reporters: new Set()
  };
  chatMessages.push(msg);
  broadcast({ type: 'chat_new', id: msg.id, author: msg.author, text: msg.text, createdAt: msg.createdAt });
  res.json({ ok: true, id: msg.id });
});

app.post('/api/chat/:id/report', (req, res) => {
  const { userId } = req.body || {};
  const msg = chatMessages.find(m => m.id === req.params.id);
  if (!msg) return res.status(404).json({ error: '找不到訊息' });
  msg.reporters.add(String(userId || req.ip));
  res.json({ ok: true, reports: msg.reporters.size, hidden: msg.reporters.size >= 3 });
});

// ------------------------------------------------------------
// 8. WebSocket 即時連線（分流 1~9、在線人數、心跳）
// ------------------------------------------------------------
wss.on('connection', (ws) => {
  const cid = crypto.randomBytes(6).toString('hex');
  clients.set(ws, { id: cid, userId: null, serverId: 1, lastSeen: Date.now() });
  broadcastPresence();

  ws.on('message', (raw) => {
    try {
      const data = JSON.parse(raw.toString());
      const info = clients.get(ws);
      if (!info) return;
      info.lastSeen = Date.now();

      if (data.type === 'join') {
        const target = Math.max(1, Math.min(9, Number(data.serverId || 1)));
        const counts = getServerCounts();
        if (info.serverId !== target && (counts[target] || 0) >= MAX_PER_SERVER) {
          ws.send(JSON.stringify({ type: 'error', msg: `分流 S${target} 已滿（40/40）` }));
          return;
        }
        info.userId = data.userId || cid;
        info.serverId = target;
        broadcastPresence();
      } else if (data.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', t: Date.now() }));
      }
    } catch (_) {}
  });

  ws.on('close', () => {
    clients.delete(ws);
    broadcastPresence();
  });
});

// 定期清理逾時連線（超過 60 秒無心跳）
setInterval(() => {
  const cutoff = Date.now() - 60 * 1000;
  let removed = false;
  for (const [ws, info] of clients.entries()) {
    if (info.lastSeen < cutoff) {
      try { ws.terminate(); } catch (_) {}
      clients.delete(ws);
      removed = true;
    }
  }
  if (removed) broadcastPresence();
}, 20000);

// ------------------------------------------------------------
// 9. 啟動伺服器
// ------------------------------------------------------------
server.listen(PORT, () => {
  console.log(`🚀 台灣 368 領土戰後端已啟動 (v2.2.23 / v2.3.1-PLUS)：http://localhost:${PORT}`);
  console.log(`   WebSocket：ws://localhost:${PORT}`);
  console.log(`   Stripe 金流：${stripe ? '已啟用' : '測試模式（未設定 STRIPE_SECRET_KEY）'}`);
});