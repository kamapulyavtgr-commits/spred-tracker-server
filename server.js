const express = require('express');
const crypto = require('node:crypto');
const cors = require('cors');
const { Pool } = require('pg');
const finance = require('./finance');

const app = express();
const PORT = process.env.PORT || 3000;

// Коды доступа и строка подключения к БД задаются ТОЛЬКО через переменные
// окружения на сервере (Render), никогда не хранятся в коде/репозитории.
const ADMIN_CODE = process.env.ADMIN_CODE;     // полный доступ — у владельца
const VIEW_CODE = process.env.VIEW_CODE;       // только просмотр — у команды
const DATABASE_URL = process.env.DATABASE_URL; // строка подключения Supabase

// --- Телеграм-бот (команды в чате команды) ---
const BOT_TOKEN      = process.env.BOT_TOKEN;      // токен от @BotFather
const TG_SECRET      = process.env.TG_SECRET;      // произвольная строка, защищает вебхук
// id чатов, которым бот отвечает, через запятую. Пока пусто — отвечает только на /chatid.
const ALLOWED_CHATS  = (process.env.ALLOWED_CHATS || '')
  .split(',').map(x => x.trim()).filter(Boolean);
// Telegram id тех, кому можно добавлять сделки. Проверка идёт по человеку,
// а не по чату: в общей группе /add сработает только у перечисленных здесь.
const ADMIN_USERS    = (process.env.ADMIN_USERS || '')
  .split(',').map(x => x.trim()).filter(Boolean);
// Куда слать автоотчёт и уведомления о новых сделках (обычно id общей группы)
const REPORT_CHAT    = (process.env.REPORT_CHAT || '').trim();
// NOTIFY_NEW_DEAL=off выключает уведомления о каждой новой сделке
const NOTIFY_NEW_DEAL = (process.env.NOTIFY_NEW_DEAL || '').toLowerCase() !== 'off';

if (!ADMIN_CODE || !VIEW_CODE) {
  console.warn('ВНИМАНИЕ: задайте переменные окружения ADMIN_CODE и VIEW_CODE в настройках сервиса на Render.');
}
if (!DATABASE_URL) {
  console.error('ОШИБКА: не задана переменная окружения DATABASE_URL. Сервер не сможет сохранять данные.');
}

app.use(cors());
app.use(express.json());

// ---- Подключение к PostgreSQL (Supabase) ----
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// Создаём таблицу при первом запуске, если её ещё нет
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS deals (
      id           TEXT PRIMARY KEY,
      date         TEXT NOT NULL,
      amount       DOUBLE PRECISION NOT NULL,
      rate_in      DOUBLE PRECISION NOT NULL,
      rate_out     DOUBLE PRECISION NOT NULL,
      kickback_pct DOUBLE PRECISION DEFAULT 0,
      created_by   TEXT DEFAULT '',
      scope        TEXT DEFAULT 'team',
      owner_id     TEXT,
      created_at   BIGINT NOT NULL
    )
  `);
  await pool.query(`ALTER TABLE deals ADD COLUMN IF NOT EXISTS method SMALLINT NOT NULL DEFAULT 1`);
  await pool.query(`ALTER TABLE deals ADD COLUMN IF NOT EXISTS formula_version SMALLINT NOT NULL DEFAULT 1`);
  await finance.init(pool);
  console.log('Таблицы готовы.');
}

// Преобразование строки БД в формат, который ждёт фронтенд
function rowToDeal(r) {
  return {
    id: r.id,
    date: r.date,
    amount: Number(r.amount),
    rateIn: Number(r.rate_in),
    rateOut: Number(r.rate_out),
    kickbackPct: Number(r.kickback_pct),
    createdBy: r.created_by,
    scope: r.scope,
    ownerId: r.owner_id,
    method: Number(r.method || 1),
    formulaVersion: Number(r.formula_version || 1),
    createdAt: Number(r.created_at)
  };
}

// ---- Проверка кода доступа и определение роли ----
function getRole(code) {
  if (ADMIN_CODE && code === ADMIN_CODE) return 'admin';
  if (VIEW_CODE && code === VIEW_CODE) return 'viewer';
  return null;
}

function checkAccess(req, res, next) {
  const code = req.headers['x-access-code'];
  const role = getRole(code);
  if (!role) {
    return res.status(401).json({ error: 'Неверный код доступа' });
  }
  req.role = role;
  req.userId = verifiedTelegramUser(req.get('x-telegram-init-data'));
  next();
}

// Verify Telegram WebApp identity before permitting access to personal records.
function verifiedTelegramUser(raw) {
  if (!raw || !BOT_TOKEN) return null;
  try {
    const p = new URLSearchParams(raw);
    const hash = p.get('hash');
    if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return null;
    p.delete('hash');
    const entries = [...p.entries()].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
    const check = entries.map(([k,v]) => k+'='+v).join('\n');
    const key = crypto.createHmac('sha256','WebAppData').update(BOT_TOKEN).digest();
    const expected = crypto.createHmac('sha256',key).update(check).digest();
    if (!crypto.timingSafeEqual(expected,Buffer.from(hash,'hex'))) return null;
    const age = Math.floor(Date.now()/1000)-Number(p.get('auth_date'));
    if (!Number.isFinite(age) || age < -60 || age > 86400) return null;
    const user = JSON.parse(p.get('user') || '{}');
    return Number.isSafeInteger(user.id) ? String(user.id) : null;
  } catch { return null; }
}

async function actorQuery(actor,sql,params){const c=await pool.connect();try{await c.query('BEGIN');await c.query("SELECT set_config('spred.actor',$1,true)",[actor]);const r=await c.query(sql,params);await c.query('COMMIT');return r}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}}
const requestActor=req=>req.userId?'Telegram '+req.userId:'Администратор (личность не подтверждена)';
function validDealInput(date, amount, rateIn, rateOut, kick) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const day = new Date(date+'T00:00:00Z');
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0,10) === date &&
    [amount,rateIn,rateOut].every(v => typeof v === 'number' && Number.isFinite(v) && v > 0) &&
    typeof kick === 'number' && Number.isFinite(kick) && kick >= 0 && kick <= 100 && Number.isFinite(amount/rateIn*rateOut) && Number.isFinite(amount/rateOut*rateIn);
}

// ---- Роуты ----

app.get('/api/health', (req, res) => {
  res.json({ ok: true });
});

// Keep-alive: внешний пинг раз в несколько минут держит бодрыми
// и Render (не засыпает после 15 минут), и Supabase (не уходит
// на паузу после 7 дней простоя — для этого нужен запрос именно к БД).
// Кода доступа не требует: наружу ничего не отдаёт.
app.get('/api/ping', async (req, res) => {
  try {
    await pool.query('SELECT 1 FROM deals LIMIT 1');
    res.json({ ok: true, at: new Date().toISOString() });
  } catch (e) {
    console.error('Ping: база недоступна:', e.message);
    res.status(503).json({ ok: false, error: 'db unavailable' });
  }
});

// Проверка кода при входе — возвращает роль, без выдачи данных
app.get('/api/auth', checkAccess, (req, res) => {
  res.json({ role: req.role, personalAvailable: !!req.userId, methods: [1, 2], cardsFormulaVersion: 2, finance: true });
});

app.get('/api/deals', checkAccess, async (req, res) => {
  const scope = req.query.scope === 'personal' ? 'personal' : 'team';

  if (scope === 'personal' && !req.userId) {
    return res.status(400).json({ error: 'Личный режим доступен только через Telegram' });
  }

  try {
    let result;
    if (scope === 'personal') {
      result = await pool.query(
        `SELECT * FROM deals
         WHERE scope = 'personal' AND owner_id = $1
         ORDER BY date DESC, created_at DESC`,
        [req.userId]
      );
    } else {
      result = await pool.query(
        `SELECT * FROM deals
         WHERE scope = 'team' OR scope IS NULL
         ORDER BY date DESC, created_at DESC`
      );
    }
    res.json(result.rows.map(rowToDeal));
  } catch (e) {
    console.error('Ошибка чтения сделок:', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

app.post('/api/deals', checkAccess, async (req, res) => {
  const { id, date, amount, rateIn, rateOut, kickbackPct, createdBy, scope } = req.body;
  if (!id || !date || !amount || !rateIn || !rateOut) {
    return res.status(400).json({ error: 'Не хватает полей' });
  }

  const method = req.body.method === undefined ? 1 : Number(req.body.method);
  if (![1, 2].includes(method)) return res.status(400).json({ error: 'Неверный метод сделки' });
  if(method===2 && Number(req.body.formulaVersion)!==2) return res.status(409).json({error:'Обновите Mini App для новой формулы «Карты»'});
  const version = method === 2 ? 2 : 1;
  const effectiveKick = method === 2 ? 0.4 : (kickbackPct || 0);
  if (!validDealInput(date, amount, rateIn, rateOut, effectiveKick)) return res.status(400).json({ error: 'Неверные параметры сделки' });
  const dealScope = scope === 'personal' ? 'personal' : 'team';

  if (dealScope === 'team' && req.role !== 'admin') {
    return res.status(403).json({ error: 'Только владелец может добавлять командные сделки' });
  }
  if (dealScope === 'personal' && !req.userId) {
    return res.status(400).json({ error: 'Личный режим доступен только через Telegram' });
  }

  try {
    await actorQuery(requestActor(req),
      `INSERT INTO deals
        (id, date, amount, rate_in, rate_out, kickback_pct, created_by, scope, owner_id, created_at, method, formula_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        id, date, amount, rateIn, rateOut,
        effectiveKick,
        createdBy || '',
        dealScope,
        dealScope === 'personal' ? req.userId : null,
        Date.now(), method, version
      ]
    );
    res.json({ ok: true });

    // сообщаем команде о новой сделке (ответ уже отправлен, мини-апп не ждёт)
    if (dealScope === 'team') {
      notifyNewDeal(
        { date, amount: Number(amount), rate_in: Number(rateIn), rate_out: Number(rateOut), kickback_pct: effectiveKick, method, formula_version: version },
        createdBy || null
      ).catch(e => console.error('Уведомление о сделке:', e.message));
    }
  } catch (e) {
    if(e.code==='P0001') return res.status(409).json({error:'Рабочий день закрыт'});
    console.error('Ошибка сохранения сделки:', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

app.put('/api/deals/:id', checkAccess, async (req, res) => {
  const {date, amount, rateIn, rateOut, kickbackPct} = req.body;
  const method = Number(req.body.method || 1);
  const kick = method === 2 ? 0.4 : (kickbackPct || 0);
  if (![1,2].includes(method) || !validDealInput(date,amount,rateIn,rateOut,kick))
    return res.status(400).json({error:'Неверные параметры сделки'});
  if(method===2 && ![1,2].includes(Number(req.body.formulaVersion))) return res.status(409).json({error:'Обновите Mini App'});
  try {
    const result = await actorQuery(requestActor(req),
      `UPDATE deals SET date=$2, amount=$3, rate_in=$4, rate_out=$5, kickback_pct=$6, method=$7, formula_version=CASE WHEN $7=1 THEN 1 WHEN method=2 THEN formula_version ELSE $10 END
       WHERE id=$1 AND (((scope='team' OR scope IS NULL) AND $8='admin')
       OR (scope='personal' AND owner_id=$9)) AND ($7=1 OR (method=2 AND formula_version=$10) OR (method=1 AND $10=2)) RETURNING *`,
      [req.params.id,date,amount,rateIn,rateOut,kick,method,req.role,req.userId,Number(req.body.formulaVersion)===2?2:1]);
    if (!result.rows.length) return res.status(404).json({error:'Сделка не найдена или недоступна'});
    res.json(rowToDeal(result.rows[0]));
  } catch(e) {
    if(e.code==='P0001') return res.status(409).json({error:'Рабочий день закрыт'});
    console.error('Ошибка изменения сделки:',e);
    res.status(500).json({error:'Ошибка базы данных'});
  }
});

app.delete('/api/deals/:id', checkAccess, async (req, res) => {
  try {
    const found = await pool.query('SELECT * FROM deals WHERE id = $1', [req.params.id]);
    if (found.rows.length === 0) {
      return res.status(404).json({ error: 'Сделка не найдена' });
    }
    const deal = found.rows[0];
    const dealScope = deal.scope || 'team';

    if (dealScope === 'team' && req.role !== 'admin') {
      return res.status(403).json({ error: 'Только владелец может удалять командные сделки' });
    }
    if (dealScope === 'personal' && (!req.userId || deal.owner_id !== req.userId)) {
      return res.status(403).json({ error: 'Это не ваша личная сделка' });
    }

    await actorQuery(requestActor(req), 'DELETE FROM deals WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    if(e.code==='P0001') return res.status(409).json({error:'Рабочий день закрыт'});
    console.error('Ошибка удаления сделки:', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});


// ======================= ТЕЛЕГРАМ-БОТ =======================

const money = n => new Intl.NumberFormat('ru-RU', {
  minimumFractionDigits: 2, maximumFractionDigits: 2
}).format(Math.round(n * 100) / 100) + ' \u20BD';

const pctFmt = n => new Intl.NumberFormat('ru-RU', {
  minimumFractionDigits: 2, maximumFractionDigits: 2
}).format(n * 100) + '%';

// Та же формула, что и в мини-аппе: кикбек Рауля возвращается в общий котёл,
// итог делится на четверых поровну.
function computeDeal(d) {
  const method = Number(d.method || 1);
  const fee = method === 2 ? d.amount * 0.015 : 0;
  const netAmount = d.amount - fee;
  const formulaVersion = Number(d.formula_version || 1);
  const cardsNew = method === 2 && formulaVersion === 2;
  const usdt = cardsNew ? d.amount / d.rate_out : netAmount / d.rate_in;
  const purchaseCost = cardsNew ? usdt * d.rate_in : netAmount;
  const amountOut = cardsNew ? d.amount : usdt * d.rate_out;
  const profit = cardsNew ? netAmount - purchaseCost : amountOut - d.amount;
  const kickback = purchaseCost * ((method === 2 ? 0.4 : (d.kickback_pct || 0)) / 100);
  const totalToShare = profit + kickback;
  return {
    method, formulaVersion, cardsNew, fee, netAmount, usdt, purchaseCost, amountOut, profit, kickback, totalToShare,
    totalPct: totalToShare / d.amount,
    perPerson: totalToShare / 4
  };
}

// Даты в часовом поясе Москвы — чтобы «сегодня» совпадало с тем, что видит команда
function mskToday() {
  return new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
}
function mskDaysAgo(n) {
  return new Date(Date.now() + 3 * 3600 * 1000 - n * 86400000).toISOString().slice(0, 10);
}

async function dealsBetween(from, to) {
  const r = await pool.query(
    "SELECT * FROM deals WHERE (scope = 'team' OR scope IS NULL) AND date >= $1 AND date <= $2 ORDER BY date, created_at",
    [from, to]
  );
  return r.rows;
}

// Сводка за период одним сообщением
function summary(title, rows) {
  if (rows.length === 0) return `<b>${title}</b>\n\nСделок нет.`;

  const c = rows.map(computeDeal);
  const total   = c.reduce((s, x) => s + x.totalToShare, 0);
  const buyRub  = rows.reduce((s, d) => s + Number(d.amount), 0);
  const avgPct = buyRub ? total / buyRub : 0;
  const usdtVol = c.reduce((s, x) => s + x.usdt, 0);
  const share   = total / 4;

  return `<b>${title}</b>\n\n` +
    `Профит: <b>${money(total)}</b>  (${pctFmt(avgPct)})\n` +
    `На человека: <b>${money(share)}</b>\n` +
    `Сделок: ${rows.length}\n` +
    `Оборот: ${money(buyRub)} · ${usdtVol.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} USDT`;
}

// Курс USDT/RUB с биржи Rapira (публичный API, без ключей)
async function fetchRate() {
  const res = await fetch('https://api.rapira.net/open/market/rates', { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('rapira ' + res.status);
  const json = await res.json();
  const item = (json.data || []).find(x => x.symbol === 'USDT/RUB');
  if (!item) throw new Error('пара USDT/RUB не найдена');
  return item;
}

async function tgSend(chatId, text) {
  if (!BOT_TOKEN) return;
  try {
    const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId, text,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      }), signal: AbortSignal.timeout(10000)
    });
    if(!response.ok) { console.error('Telegram sendMessage: HTTP',response.status); return false; }
    return true;
  } catch (e) {
    console.error('Telegram sendMessage: ошибка соединения');
    return false;
  }
}

const HELP =
  '<b>Команды трекера</b>\n\n' +
  '/today — профит за сегодня\n' +
  '/report [дата] — полный отчёт: доходы, расходы, сделки\n' +
  '/week — за последние 7 дней\n' +
  '/month — за текущий месяц\n' +
  '/last — последняя сделка\n' +
  '/rate — курс USDT/RUB на бирже\n\n' +
  '<b>Расчёт</b>\n' +
  '/calc сумма курс_входа курс_выхода — прикинуть профит без сохранения\n' +
  '<i>например: /calc 7800000 81.2 82.3</i>\n' +
  '/add сумма курс_входа курс_выхода — записать сделку <i>(только владелец)</i>\n\n' +
  '/calc2 сумма курс_входа курс_выхода — расчёт методом «Карты» (комиссия 1,5%, кикбек 0,4% от закупки)\n' +
  '/add2 сумма курс_входа курс_выхода — записать сделку методом «Карты» (только владелец)\n\n' +
  '/salary [дата] — доли и выплаты\n/kickback [дата] — расчётный кикбек\n/expenses [дата] — расходы\n/debts — невыплаченные суммы\n/reverse сумма [процент] — обратная комиссия\n/close [дата] confirm — закрытие дня (владелец)\n/chatid — id этого чата';

// «81,2» и «7 800 000» тоже понимаем
function parseNum(str) {
  const n = parseFloat(String(str).replace(/\s|_/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
}

// Разбор аргументов /calc и /add: сумма, курс входа, курс выхода, [кикбек %]
function parseDealArgs(args) {
  const amount  = parseNum(args[0]);
  const rateIn  = parseNum(args[1]);
  const rateOut = parseNum(args[2]);
  const kick    = args[3] !== undefined ? parseNum(args[3]) : 0.4;

  if (!amount || !rateIn || !rateOut) return { error: 'Нужны три числа: сумма, курс входа, курс выхода.' };
  if (amount <= 0 || rateIn <= 0 || rateOut <= 0) return { error: 'Числа должны быть больше нуля.' };
  if (!Number.isFinite(kick) || kick < 0) return { error: 'Кикбек указан неверно.' };
  if(kick>100 || !Number.isFinite(amount/rateIn*rateOut) || !Number.isFinite(amount/rateOut*rateIn)) return {error:'Проверьте диапазон чисел.'};
  return { amount, rateIn, rateOut, kick };
}

function dealBreakdown(d) {
  const c = computeDeal(d);
  if (c.cardsNew) return `<b>Метод «Карты»</b>\nСумма клиента: ${money(d.amount)}\nКомиссия (1,5%): ${money(c.fee)}\nДоступно: ${money(c.netAmount)}\nКлиенту: ${c.usdt.toLocaleString('ru-RU',{maximumFractionDigits:4})} USDT по ${d.rate_out}\nЗакупка по ${d.rate_in}: ${money(c.purchaseCost)}\nПрибыль от обмена: ${money(c.profit)}\nКикбек (0,4% от закупки): ${money(c.kickback)}\n<b>Итого: ${money(c.totalToShare)}</b> (${pctFmt(c.totalPct)})\nНа человека до расходов: ${money(c.perPerson)}`;
  return (c.method === 2 ? `<b>Метод «Карты» · формула 3.0</b>\nВход: ${money(d.amount)}\nКомиссия (1,5%): ${money(c.fee)}\nПосле комиссии: ${money(c.netAmount)} по ${d.rate_in.toFixed(2)}\n` : `Вход: ${money(d.amount)} по ${d.rate_in.toFixed(2)}\n`) +
         `Куплено: ${c.usdt.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} USDT\n` +
         `Выход: по ${d.rate_out.toFixed(2)} \u2192 ${money(c.amountOut)}\n\n` +
         `${c.method === 2 ? 'Прибыль после комиссии' : 'Спред'}: ${money(c.profit)}\n` +
         `Кикбек (${c.method === 2 ? 0.4 : d.kickback_pct}%): ${money(c.kickback)}\n` +
         `<b>Итого: ${money(c.totalToShare)}</b> (${pctFmt(c.totalPct)})\n` +
         `На человека: <b>${money(c.perPerson)}</b>`;
}

// Сообщение в общий чат о только что добавленной сделке
async function notifyNewDeal(d, author) {
  if (!NOTIFY_NEW_DEAL || !REPORT_CHAT) return;
  await tgSend(REPORT_CHAT,
    `\u2795 <b>Новая сделка</b>${author ? ' · ' + String(author).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])) : ''}\n` +
    `${d.date.split('-').reverse().join('.')}\n\n` + dealBreakdown(d));
}

async function handleCommand(chatId, cmd, args, userId) {
  const handled = await finance.command({pool,chatId,cmd,args,userId,ADMIN_USERS,computeDeal,money,tgSend,mskToday});
  if(handled) return;
  switch (cmd) {
    case '/start':
    case '/help':
      return tgSend(chatId, HELP);

    case '/report': {
      const day = args[0] || mskToday();
      const parsed = new Date(day + 'T00:00:00Z');
      if (args.length > 1 || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0,10) !== day) {
        return tgSend(chatId, 'Формат: /report или /report 2026-12-08');
      }
      const rows = await dealsBetween(day, day);
      const expenses = (await pool.query('SELECT kind,name,amount_cents,paid FROM work_expenses WHERE day=$1 ORDER BY kind,id',[day])).rows;
      const t = finance.totals(rows, expenses, computeDeal);
      const rub = n => money(n/100);
      const esc = s => String(s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
      const dateLabel = day.split('-').reverse().join('.');
      const lines = [
        '<b>📊 Отчёт за '+dateLabel+'</b>',
        'Сделок: '+t.count+' · Оборот: '+money(t.turnover),
        '',
        '<b>Доходы</b>',
        'Прибыль от обмена: '+rub(t.gross-t.kick),
        'Расчётный кикбек: '+rub(t.kick),
        'Всего доходов: '+rub(t.gross),
        '',
        '<b>Расходы</b>',
        'Зарплаты: '+rub(t.salary),
        'Прочие: '+rub(t.other),
        'Всего расходов: '+rub(t.salary+t.other),
        '',
        '<b>Чистая прибыль: '+rub(t.net)+'</b>',
        'Доля (25%, в среднем): '+money(t.net/400),
        '',
        '<b>Сделки за день</b>'
      ];
      if (!rows.length) lines.push('Сделок нет.');
      rows.forEach((d,i)=>{
        const c=computeDeal(d);
        const method=c.method===2?(c.cardsNew?'Карты':'Карты (3.0)'):'Граница';
        lines.push((i+1)+'. '+method+' · '+money(Number(d.amount))+'\n   '+Number(d.rate_in).toFixed(2)+' → '+Number(d.rate_out).toFixed(2)+' · Доход: '+rub(Math.round(c.totalToShare*100)));
      });
      lines.push('', '<b>Расшифровка расходов</b>');
      if (!expenses.length) lines.push('Расходы не внесены.');
      expenses.forEach((e,i)=>lines.push((i+1)+'. '+(e.kind==='salary'?'Зарплата':'Прочее')+' · '+esc(e.name)+' — '+rub(Number(e.amount_cents))+' · '+(e.paid?'оплачено':'не оплачено')));
      const chunks=[]; let chunk='';
      for (const line of lines) {
        if (chunk.length+line.length+1>3400) { chunks.push(chunk); chunk='<b>Отчёт за '+dateLabel+' · продолжение</b>\n\n'; }
        chunk += (chunk ? '\n' : '')+line;
      }
      if(chunk)chunks.push(chunk);
      for(const part of chunks) { if(!(await tgSend(chatId,part))) break; }
      return;
    }

    case '/today': {
      const d = mskToday();
      const rows = await dealsBetween(d, d);
      return tgSend(chatId, await finance.periodSummary(pool, 'Сегодня, ' + d.split('-').reverse().join('.'), rows, d, d, computeDeal, money));
    }

    case '/week': {
      const from = mskDaysAgo(6), to = mskToday();
      const rows = await dealsBetween(from, to);
      const label = from.split('-').reverse().join('.') + ' — ' + to.split('-').reverse().join('.');
      return tgSend(chatId, await finance.periodSummary(pool, 'Последние 7 дней (' + label + ')', rows, from, to, computeDeal, money));
    }

    case '/month': {
      const to = mskToday(), from = to.slice(0, 7) + '-01';
      const rows = await dealsBetween(from, to);
      return tgSend(chatId, await finance.periodSummary(pool, 'Текущий месяц', rows, from, to, computeDeal, money));
    }

    case '/last': {
      const r = await pool.query("SELECT * FROM deals WHERE scope = 'team' OR scope IS NULL ORDER BY date DESC, created_at DESC LIMIT 1");
      if (!r.rows.length) return tgSend(chatId, 'Сделок пока нет.');
      const d = r.rows[0], c = computeDeal(d);
      return tgSend(chatId,
        `<b>Последняя сделка</b>\n\n` +
        `Дата: ${d.date.split('-').reverse().join('.')}\n` +
        `Вход: ${money(Number(d.amount))} по ${Number(d.rate_in).toFixed(2)}\n` +
        `Выход: по ${Number(d.rate_out).toFixed(2)}\n` +
        `Профит: <b>${money(c.totalToShare)}</b> (${pctFmt(c.totalPct)})\n` +
        `На человека до расходов: ${money(c.perPerson)}`);
    }

    case '/rate': {
      try {
        const it = await fetchRate();
        return tgSend(chatId,
          `<b>USDT/RUB · Rapira</b>\n\n` +
          `Текущий: <b>${Number(it.close).toFixed(2)} \u20BD</b>\n` +
          `Покупка: ${Number(it.bidPrice).toFixed(2)} · Продажа: ${Number(it.askPrice).toFixed(2)}\n` +
          `За сутки: ${Number(it.chg) >= 0 ? '+' : ''}${(Number(it.chg) * 100).toFixed(2)}%\n\n` +
          `<i>Биржевой курс, не курс вашей площадки.</i>`);
      } catch (e) {
        return tgSend(chatId, 'Не удалось получить курс: ' + e.message);
      }
    }

    case '/calc':
    case '/calc2': {
      const method = cmd === '/calc2' ? 2 : 1;
      if (method === 2 && args.length !== 3) return tgSend(chatId, 'Пример: /calc2 7800000 81.2 82.3');
      const a = parseDealArgs(args);
      if (a.error) {
        return tgSend(chatId, a.error + '\n\nПример: <code>/calc 7800000 81.2 82.3</code>');
      }
      const d = { amount: a.amount, rate_in: a.rateIn, rate_out: a.rateOut, kickback_pct: method === 2 ? 0.4 : a.kick, method, formula_version: method===2?2:1 };
      return tgSend(chatId, '<b>Расчёт</b> <i>(не сохранён)</i>\n\n' + dealBreakdown(d));
    }

    case '/add':
    case '/add2': {
      const method = cmd === '/add2' ? 2 : 1;
      if (!ADMIN_USERS.includes(String(userId))) {
        return tgSend(chatId, 'Добавлять сделки может только владелец трекера.');
      }
      if (method === 2 && args.length !== 3) return tgSend(chatId, 'Пример: /add2 7800000 81.2 82.3');
      const a = parseDealArgs(args);
      if (a.error) {
        return tgSend(chatId, a.error + '\n\nПример: <code>/add 7800000 81.2 82.3</code>');
      }

      const date = mskToday();
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      try { await actorQuery('Telegram '+userId,
        `INSERT INTO deals (id, date, amount, rate_in, rate_out, kickback_pct, created_by, scope, owner_id, created_at, method, formula_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'team', NULL, $8, $9, $10)`,
        [id, date, a.amount, a.rateIn, a.rateOut, method === 2 ? 0.4 : a.kick, 'telegram', Date.now(), method, method===2?2:1]
      ); } catch(e) { if(e.code==='P0001') return tgSend(chatId,'Рабочий день закрыт.'); throw e; }

      const d = { date, amount: a.amount, rate_in: a.rateIn, rate_out: a.rateOut, kickback_pct: method === 2 ? 0.4 : a.kick, method, formula_version: method===2?2:1 };
      await tgSend(chatId, '\u2705 <b>Сделка добавлена</b>\n\n' + dealBreakdown(d));
      // в общий чат — только если команду писали не в нём самом
      if (REPORT_CHAT && REPORT_CHAT !== chatId) await notifyNewDeal(d, null);
      return;
    }

    default:
      return tgSend(chatId, 'Не знаю такую команду. /help — список.');
  }
}

// Вебхук Telegram. Секрет приходит заголовком, который Telegram ставит сам.
app.post('/api/tg', async (req, res) => {
  if (!TG_SECRET || req.get('X-Telegram-Bot-Api-Secret-Token') !== TG_SECRET) {
    return res.sendStatus(401);
  }
  res.json({ ok: true });            // отвечаем сразу, обрабатываем после

  try {
    const msg = req.body.message || req.body.channel_post;
    if (!msg || !msg.text) return;

    const chatId = String(msg.chat.id);
    // в группе команда может прийти как /today@MyBot — отрезаем имя бота
    const parts = msg.text.trim().split(/\s+/);
    const cmd = parts[0].split('@')[0].toLowerCase();
    const args = parts.slice(1);
    const userId = msg.from ? msg.from.id : null;
    if (!cmd.startsWith('/')) return;

    // /chatid работает везде — чтобы узнать id и внести его в ALLOWED_CHATS
    if (cmd === '/chatid') {
      return tgSend(chatId, `id этого чата: <code>${chatId}</code>`);
    }

    if (ALLOWED_CHATS.length && !ALLOWED_CHATS.includes(chatId)) {
      return tgSend(chatId, 'Этот чат не в списке разрешённых.');
    }
    if (!ALLOWED_CHATS.length) {
      return tgSend(chatId, 'Бот ещё не настроен: задайте ALLOWED_CHATS на сервере. /chatid покажет id.');
    }

    await handleCommand(chatId, cmd, args, userId);
  } catch (e) {
    console.error('Ошибка обработки апдейта:', e);
  }
});

// Итоги дня. Вызывается извне по расписанию (cron-job.org) в конце дня.
// Защищён тем же секретом, что и вебхук. Если сделок не было — молчит,
// чтобы не засорять чат ежедневным «сделок нет».
app.get('/api/report/daily', async (req, res) => {
  if (!TG_SECRET || req.query.key !== TG_SECRET) return res.sendStatus(401);
  if (!REPORT_CHAT) return res.json({ ok: false, error: 'REPORT_CHAT не задан' });

  try {
    const day = mskToday();
    const rows = await dealsBetween(day, day);
    const report = await finance.periodSummary(pool, day, rows, day, day, computeDeal, money);
    if (!rows.length && !(await finance.hasExpenses(pool,day))) return res.json({ok:true,skipped:'нет операций'});

    await tgSend(REPORT_CHAT,
      '\uD83C\uDF19 <b>Итоги дня</b>\n\n' +
      report);

    res.json({ ok: true, deals: rows.length });
  } catch (e) {
    console.error('Автоотчёт:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

finance.routes(app,pool,checkAccess,computeDeal,money,tgSend,REPORT_CHAT);

// ---- Запуск ----
initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Сервер запущен на порту ${PORT}`);
    });
  })
  .catch((e) => {
    console.error('Не удалось инициализировать базу данных:', e);
    process.exit(1);
  });
