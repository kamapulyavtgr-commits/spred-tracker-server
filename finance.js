'use strict';
const crypto=require('node:crypto');
const people=['Камран','Кирилл','Федя','Рауль'];
const validDay=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;
const cents=n=>Math.round(Number(n)*100);
const rub=n=>n/100;
const safe=s=>String(s??'').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
async function init(pool){
 const c=await pool.connect();
 try{
 await c.query('BEGIN');
 await c.query("SELECT pg_advisory_xact_lock(hashtext('spred-finance-schema-v1'))");
 await c.query("CREATE TABLE IF NOT EXISTS work_expenses (id text PRIMARY KEY, day text NOT NULL, kind text NOT NULL CHECK(kind IN ('salary','other')), name text NOT NULL, amount_cents bigint NOT NULL CHECK(amount_cents>0), note text NOT NULL DEFAULT '', paid boolean NOT NULL DEFAULT false)");
 await c.query("CREATE TABLE IF NOT EXISTS work_payouts (day text NOT NULL, person integer NOT NULL CHECK(person BETWEEN 0 AND 3), amount_cents bigint NOT NULL CHECK(amount_cents>=0), PRIMARY KEY(day,person))");
 await c.query("CREATE TABLE IF NOT EXISTS work_days (day text PRIMARY KEY, closed_at timestamptz NOT NULL DEFAULT now())");
 await c.query("CREATE TABLE IF NOT EXISTS work_audit (id bigserial PRIMARY KEY, day text NOT NULL, at timestamptz NOT NULL DEFAULT now(), actor text NOT NULL, action text NOT NULL, details jsonb NOT NULL)");
 await c.query("CREATE TABLE IF NOT EXISTS work_finance_config (key text PRIMARY KEY, value text NOT NULL)");
 await c.query("INSERT INTO work_finance_config(key,value) VALUES('started_day',$1) ON CONFLICT(key) DO NOTHING",[new Date(Date.now()+10800000).toISOString().slice(0,10)]);
 for(const t of ['work_expenses','work_payouts','work_days','work_audit','work_finance_config']) await c.query('ALTER TABLE '+t+' ENABLE ROW LEVEL SECURITY');
 await c.query("CREATE INDEX IF NOT EXISTS work_expenses_day_idx ON work_expenses(day)");
 await c.query("CREATE INDEX IF NOT EXISTS work_audit_day_idx ON work_audit(day,id DESC)");
 await c.query("CREATE OR REPLACE FUNCTION spred_guard_work_day() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE d1 text; d2 text; d text; BEGIN IF TG_TABLE_NAME='deals' THEN IF TG_OP<>'INSERT' THEN IF COALESCE(OLD.scope,'team')='team' THEN d1:=OLD.date; END IF; END IF; IF TG_OP<>'DELETE' THEN IF COALESCE(NEW.scope,'team')='team' THEN d2:=NEW.date; END IF; END IF; ELSE IF TG_OP<>'INSERT' THEN d1:=OLD.day; END IF; IF TG_OP<>'DELETE' THEN d2:=NEW.day; END IF; IF TG_OP='UPDATE' THEN IF OLD.day=NEW.day AND OLD.id=NEW.id AND OLD.kind=NEW.kind AND OLD.name=NEW.name AND OLD.amount_cents=NEW.amount_cents AND OLD.note=NEW.note THEN RETURN NEW; END IF; END IF; END IF; FOR d IN SELECT DISTINCT v FROM unnest(ARRAY[d1,d2]) AS x(v) WHERE v IS NOT NULL ORDER BY v LOOP PERFORM pg_advisory_xact_lock(hashtext('spred-day:'||d)); IF EXISTS(SELECT 1 FROM work_days WHERE day=d) THEN RAISE EXCEPTION 'work day closed' USING ERRCODE='P0001'; END IF; END LOOP; IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW; END $$");
 await c.query("DROP TRIGGER IF EXISTS spred_guard_deals ON deals");
 await c.query("CREATE TRIGGER spred_guard_deals BEFORE INSERT OR UPDATE OR DELETE ON deals FOR EACH ROW EXECUTE FUNCTION spred_guard_work_day()");
 await c.query("DROP TRIGGER IF EXISTS spred_guard_expenses ON work_expenses");
 await c.query("CREATE TRIGGER spred_guard_expenses BEFORE INSERT OR UPDATE OR DELETE ON work_expenses FOR EACH ROW EXECUTE FUNCTION spred_guard_work_day()");
 await c.query("CREATE OR REPLACE FUNCTION spred_audit_deal() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE a jsonb; b jsonb; d text; BEGIN IF TG_OP<>'INSERT' THEN IF COALESCE(OLD.scope,'team')='team' THEN a:=to_jsonb(OLD); END IF; END IF; IF TG_OP<>'DELETE' THEN IF COALESCE(NEW.scope,'team')='team' THEN b:=to_jsonb(NEW); END IF; END IF; IF a IS NOT NULL OR b IS NOT NULL THEN d:=COALESCE(b->>'date',a->>'date'); INSERT INTO work_audit(day,actor,action,details) VALUES(d,COALESCE(NULLIF(current_setting('spred.actor',true),''),'Командный администратор (личность не подтверждена)'), 'deal_'||lower(TG_OP),jsonb_build_object('before',a,'after',b)); END IF; RETURN NULL; END $$");
 await c.query("DROP TRIGGER IF EXISTS spred_audit_deals ON deals");
 await c.query("CREATE TRIGGER spred_audit_deals AFTER INSERT OR UPDATE OR DELETE ON deals FOR EACH ROW EXECUTE FUNCTION spred_audit_deal()");
 await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}
async function tx(pool,day,actor,fn){
 const c=await pool.connect();
 try{await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(hashtext('spred-day:'||$1))",[day]);await c.query("SELECT set_config('spred.actor',$1,true)",[actor]);const r=await fn(c);await c.query('COMMIT');return r}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}
async function log(c,day,actor,action,details){await c.query('INSERT INTO work_audit(day,actor,action,details) VALUES($1,$2,$3,$4)',[day,actor,action,JSON.stringify(details)])}
async function data(db,from,to){
 const params=[from||'0000-01-01',to||'9999-12-31'];
 const expenses=(await db.query('SELECT * FROM work_expenses WHERE day BETWEEN $1 AND $2 ORDER BY day DESC,id',params)).rows.map(x=>({...x,amount_cents:Number(x.amount_cents)}));
 const payouts=(await db.query('SELECT * FROM work_payouts WHERE day BETWEEN $1 AND $2 ORDER BY day DESC,person',params)).rows.map(x=>({...x,amount_cents:Number(x.amount_cents)}));
 const closed=(await db.query('SELECT * FROM work_days WHERE day BETWEEN $1 AND $2 ORDER BY day DESC',params)).rows;
 const startedDay=(await db.query("SELECT value FROM work_finance_config WHERE key='started_day'")).rows[0]?.value;
 if(!validDay(startedDay))throw Error('Missing finance start date');
 return {expenses,payouts,closed,startedDay};
}
function totals(rows,expenses,compute){
 const c=rows.map(compute),gross=c.reduce((s,x)=>s+cents(x.totalToShare),0),kick=c.reduce((s,x)=>s+cents(x.kickback),0);
 const salary=expenses.filter(x=>x.kind==='salary').reduce((s,x)=>s+Number(x.amount_cents),0);
 const other=expenses.filter(x=>x.kind==='other').reduce((s,x)=>s+Number(x.amount_cents),0);
 const net=gross-salary-other,base=Math.floor(net/4),rem=net-base*4,shares=people.map((_,i)=>base+(i<rem?1:0));
 return {gross,kick,salary,other,net,shares,turnover:rows.reduce((s,x)=>s+Number(x.amount),0),count:rows.length};
}
async function daily(db,day,compute){
 const rows=(await db.query("SELECT * FROM deals WHERE COALESCE(scope,'team')='team' AND date=$1",[day])).rows;
 const d=await data(db,day,day);return {...d,...totals(rows,d.expenses,compute)};
}
function report(title,t,money){
 return '<b>'+safe(title)+'</b>\n\nСделок: '+t.count+'\nОборот: '+money(t.turnover)+'\nПрибыль от обмена: '+money(rub(t.gross-t.kick))+'\nКикбек: '+money(rub(t.kick))+'\nЗарплаты: '+money(rub(t.salary))+'\nПрочие расходы: '+money(rub(t.other))+'\n<b>Чистая прибыль: '+money(rub(t.net))+'</b>\nСредняя доля (25%): '+money(rub(t.net)/4);
}
async function periodSummary(db,title,rows,from,to,compute,money){const d=await data(db,from,to);return report(title,totals(rows,d.expenses,compute),money)}
async function hasExpenses(db,day){return (await db.query('SELECT 1 FROM work_expenses WHERE day=$1 LIMIT 1',[day])).rows.length>0}
async function close(pool,day,actor,compute,reopen=false){
 return tx(pool,day,actor,async c=>{
 const t=await daily(c,day,compute);
 if(reopen){if(!t.closed.length)throw fail('День уже открыт',409);await c.query('DELETE FROM work_days WHERE day=$1',[day]);await log(c,day,actor,'reopen',{});}
 else{if(t.closed.length)throw fail('День уже закрыт',409);await c.query('INSERT INTO work_days(day) VALUES($1)',[day]);await log(c,day,actor,'close',{net:t.net,shares:t.shares});}
 return t;
 });
}
function routes(app,pool,auth,compute,money,tgSend,reportChat){
 const wrap=fn=>async(req,res)=>{try{await fn(req,res)}catch(e){if(!e.status&&e.code!=='P0001')console.error('Finance:',e.message);res.status(e.status||(e.code==='P0001'?409:500)).json({error:e.status?e.message:e.code==='P0001'?'Рабочий день закрыт':'Ошибка базы данных'})}};
 const admin=req=>{if(req.role!=='admin')throw fail('Только администратор',403);return req.userId?'Telegram '+req.userId:'Администратор (личность не подтверждена)'};
 const dayOf=req=>{const d=req.body.day;if(!validDay(d))throw fail('Неверная дата');return d};
 app.get('/api/finance',auth,wrap(async(req,res)=>{const {from,to}=req.query;if((from&&!validDay(from))||(to&&!validDay(to))||(from&&to&&from>to))throw fail('Неверный период');res.json(await data(pool,from,to))}));
 app.get('/api/finance/audit',auth,wrap(async(req,res)=>{if(!validDay(req.query.day))throw fail('Неверная дата');const r=await pool.query('SELECT id,day,at,actor,action,details FROM work_audit WHERE day=$1 ORDER BY id DESC LIMIT 200',[req.query.day]);res.json(r.rows)}));
 app.post('/api/finance/expense',auth,wrap(async(req,res)=>{
 const actor=admin(req),day=dayOf(req),{kind,name,note='',amount}=req.body;
 if(!['salary','other'].includes(kind)||typeof name!=='string'||!name.trim()||name.length>100||typeof note!=='string'||note.length>300||typeof amount!=='number'||!Number.isFinite(amount)||amount<=0||amount>1e9||cents(amount)<1)throw fail('Проверьте параметры расхода');
 const id=typeof req.body.id==='string'&&/^[a-f0-9-]{36}$/i.test(req.body.id)?req.body.id:crypto.randomUUID();
 await tx(pool,day,actor,async c=>{const r=await c.query('INSERT INTO work_expenses(id,day,kind,name,amount_cents,note) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING RETURNING *',[id,day,kind,name.trim(),cents(amount),note.trim()]);if(r.rows.length)await log(c,day,actor,'expense_add',r.rows[0])});
 res.json({ok:true,id});
 }));
 app.put('/api/finance/expense/:id',auth,wrap(async(req,res)=>{
 const actor=admin(req),day=dayOf(req),{kind,name,note='',amount}=req.body;
 if(!['salary','other'].includes(kind)||typeof name!=='string'||!name.trim()||name.length>100||typeof note!=='string'||note.length>300||typeof amount!=='number'||!Number.isFinite(amount)||amount<=0||amount>1e9||cents(amount)<1)throw fail('Проверьте параметры расхода');
 await tx(pool,day,actor,async c=>{const before=(await c.query('SELECT * FROM work_expenses WHERE id=$1 AND day=$2 AND paid=false FOR UPDATE',[req.params.id,day])).rows[0];if(!before)throw fail('Расход не найден или уже оплачен',409);const after=(await c.query('UPDATE work_expenses SET kind=$3,name=$4,amount_cents=$5,note=$6 WHERE id=$1 AND day=$2 RETURNING *',[req.params.id,day,kind,name.trim(),cents(amount),note.trim()])).rows[0];await log(c,day,actor,'expense_update',{before,after})});res.json({ok:true});
 }));
 app.post('/api/finance/expense/:id/status',auth,wrap(async(req,res)=>{
 const actor=admin(req),day=dayOf(req);if(typeof req.body.paid!=='boolean')throw fail('Неверный статус');
 await tx(pool,day,actor,async c=>{const r=await c.query('UPDATE work_expenses SET paid=$3 WHERE id=$1 AND day=$2 RETURNING *',[req.params.id,day,req.body.paid]);if(!r.rows.length)throw fail('Расход не найден',404);await log(c,day,actor,'expense_status',r.rows[0])});res.json({ok:true});
 }));
 app.delete('/api/finance/expense/:id',auth,wrap(async(req,res)=>{
 const actor=admin(req),day=dayOf(req);await tx(pool,day,actor,async c=>{const r=await c.query('DELETE FROM work_expenses WHERE id=$1 AND day=$2 AND paid=false RETURNING *',[req.params.id,day]);if(!r.rows.length)throw fail('Расход не найден или уже оплачен',409);await log(c,day,actor,'expense_delete',r.rows[0])});res.json({ok:true});
 }));
 app.post('/api/finance/payout',auth,wrap(async(req,res)=>{
 const actor=admin(req),day=dayOf(req),{person,paid,expected}=req.body;
 if(!Number.isInteger(person)||person<0||person>3||typeof paid!=='boolean')throw fail('Неверные параметры');
 await tx(pool,day,actor,async c=>{const t=await daily(c,day,compute),amount=Math.max(0,t.shares[person]),previous=t.payouts.find(p=>p.person===person)?.amount_cents||0;if(paid&&(!Number.isInteger(expected)||expected!==amount||amount<=0))throw fail('Доля изменилась. Обновите страницу.',409);if(paid){await c.query('INSERT INTO work_payouts(day,person,amount_cents) VALUES($1,$2,$3) ON CONFLICT(day,person) DO UPDATE SET amount_cents=EXCLUDED.amount_cents',[day,person,amount])}else{await c.query('DELETE FROM work_payouts WHERE day=$1 AND person=$2',[day,person])}await log(c,day,actor,'payout_status',{person,paid,before:previous,after:paid?amount:0})});res.json({ok:true});
 }));
 app.post('/api/finance/close',auth,wrap(async(req,res)=>{const actor=admin(req),day=dayOf(req);if(req.body.confirm!==true)throw fail('Требуется подтверждение');const reopen=req.body.reopen===true,t=await close(pool,day,actor,compute,reopen);res.json({ok:true});if(!reopen&&reportChat)await tgSend(reportChat,report('Рабочий день закрыт: '+day,t,money))}));
}
async function command({pool,chatId,cmd,args,userId,ADMIN_USERS,computeDeal,money,tgSend,mskToday}){
 if(!['/salary','/expenses','/debts','/reverse','/close','/kickback'].includes(cmd))return false;
 if(cmd==='/reverse'){
 const n=Number(String(args[0]).replace(',','.')),p=args[1]===undefined?1.5:Number(String(args[1]).replace(',','.'));
 await tgSend(chatId,Number.isFinite(n)&&n>0&&Number.isFinite(p)&&p>=0&&p<100?'Исходная сумма: <b>'+money(n/(1-p/100))+'</b>':'Пример: /reverse 985000 1.5');return true;
 }
 try{
 if(cmd==='/debts'){
 const d=await data(pool),rows=(await pool.query("SELECT * FROM deals WHERE COALESCE(scope,'team')='team'")).rows;
 const days=[...new Set([...rows.map(x=>x.date),...d.expenses.map(x=>x.day),...d.payouts.map(x=>x.day)])];
 let due=0,over=0;const tracked=days.filter(day=>day>=d.startedDay||d.expenses.some(x=>x.day===day)||d.payouts.some(x=>x.day===day)||d.closed.some(x=>x.day===day));for(const day of tracked){const t=totals(rows.filter(x=>x.date===day),d.expenses.filter(x=>x.day===day),computeDeal);t.shares.forEach((s,i)=>{const diff=Math.max(0,s)-(d.payouts.find(p=>p.day===day&&p.person===i)?.amount_cents||0);due+=Math.max(0,diff);over+=Math.max(0,-diff)})}const expenses=d.expenses.filter(x=>!x.paid).reduce((s,x)=>s+x.amount_cents,0);await tgSend(chatId,'Доли к выдаче: '+money(rub(due))+'\nНеоплаченные расходы: '+money(rub(expenses))+'\nПереплата долей: '+money(rub(over))+'\nС '+d.startedDay+' и отдельно внесённые исторические дни.');return true;
 }
 const day=args[0]&&args[0]!=='confirm'?args[0]:mskToday();if(!validDay(day))throw fail('Дата в формате ГГГГ-ММ-ДД');
 if(cmd==='/close'){if(!ADMIN_USERS.includes(String(userId)))throw fail('Только администратор');if(args.at(-1)!=='confirm'){await tgSend(chatId,'Для закрытия: /close '+day+' confirm');return true}const t=await close(pool,day,'Telegram '+userId,computeDeal);const msg=report('Рабочий день закрыт: '+day,t,money);await tgSend(chatId,msg);return true}
 const t=await daily(pool,day,computeDeal);
 if(cmd==='/salary'){await tgSend(chatId,report('Зарплаты '+day,t,money)+'\n\n'+people.map((p,i)=>{const record=t.payouts.find(x=>x.person===i),tracked=day>=t.startedDay||t.expenses.length||t.payouts.length||t.closed.length;return p+': '+money(rub(t.shares[i]))+' · '+(record?'выдано '+money(rub(record.amount_cents)):tracked?'не выдано':'история выплат неизвестна')}).join('\n'))}
 else if(cmd==='/expenses')await tgSend(chatId,'<b>Расходы '+day+'</b>\n'+t.expenses.slice(0,25).map(x=>safe(x.name)+': '+money(rub(x.amount_cents))+(x.paid?' ✓':' · не оплачено')).join('\n')+'\nИтого: '+money(rub(t.salary+t.other))+(t.expenses.length>25?'\nПолный список в Mini App':''));
 else await tgSend(chatId,'Расчётный кикбек '+day+': '+money(rub(t.kick)));
 }catch(e){if(!e.status)console.error('Finance command:',e.message);await tgSend(chatId,e.status?e.message:'Ошибка финансового учёта')}
 return true;
}
module.exports={init,routes,command,periodSummary,hasExpenses,totals};
