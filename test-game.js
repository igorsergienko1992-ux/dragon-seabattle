require('dotenv').config();
const crypto = require('crypto');
const http = require('http');

const token = process.env.TELEGRAM_BOT_TOKEN;
const port = 3101;

function initData(id, name) {
  const params = new URLSearchParams({
    auth_date: String(Math.floor(Date.now()/1000)),
    query_id: 'AAEAAAE',
    user: JSON.stringify({id, first_name:name})
  });
  const data = [...params.entries()].sort(([a],[b])=>a.localeCompare(b))
    .map(([k,v])=>`${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256','WebAppData').update(token).digest();
  params.set('hash',crypto.createHmac('sha256',secret).update(data).digest('hex'));
  return params.toString();
}

function req(path, method, auth, body) {
  return new Promise((resolve,reject)=>{
    const data = body ? JSON.stringify(body) : '';
    const r = http.request({
      hostname:'127.0.0.1',port,path,method,
      headers:{
        'X-Telegram-Init-Data':auth,
        'Content-Type':'application/json',
        'Content-Length':Buffer.byteLength(data)
      }
    },res=>{
      let out='';
      res.on('data',c=>out+=c);
      res.on('end',()=>{
        try { resolve({status:res.statusCode,data:JSON.parse(out)}); }
        catch { resolve({status:res.statusCode,data:out}); }
      });
    });
    r.on('error',reject);
    r.end(data);
  });
}

function cell(board,value) {
  for(let y=0;y<10;y++)
    for(let x=0;x<10;x++)
      if(board[y][x]===value) return {x,y};
  throw Error('Не найдена клетка: '+value);
}

function check(ok,message) {
  if(!ok) throw Error(message);
  console.log('OK:',message);
}

(async()=>{
  if(!token) throw Error('Нет токена в .env');

  const A=initData(910000001,'TestA');
  const B=initData(910000002,'TestB');

  let r=await req('/api/me','GET',A);
  check(r.status===200,'Telegram авторизация');

  r=await req('/api/create','POST',A,{});
  check(r.status===200 && r.data.id,'Создание партии');
  const id=r.data.id;
  console.log('Код партии:',id);

  r=await req('/api/join','POST',B,{id});
  check(r.status===200,'Подключение второго игрока');

  let a=(await req(`/api/state/${id}`,'GET',A)).data;
  let b=(await req(`/api/state/${id}`,'GET',B)).data;
  check(a.status==='playing' && a.yourTurn && !b.yourTurn,'Начальное распределение ходов');

  let p=cell(b.ownBoard,'ship');
  r=await req('/api/shot','POST',A,{id,...p});
  check(r.status===200 && ['Попадание','Корабль потоплен'].includes(r.data.result),'Попадание');
  a=(await req(`/api/state/${id}`,'GET',A)).data;
  check(a.yourTurn,'После попадания ход остаётся у игрока');

  p=cell(b.ownBoard,'empty');
  r=await req('/api/shot','POST',A,{id,...p});
  check(r.status===200 && r.data.result==='Мимо','Промах');
  a=(await req(`/api/state/${id}`,'GET',A)).data;
  b=(await req(`/api/state/${id}`,'GET',B)).data;
  check(!a.yourTurn && b.yourTurn,'После промаха ход переходит сопернику');

  p=cell(a.ownBoard,'ship');
  r=await req('/api/shot','POST',B,{id,...p});
  check(r.status===200 && ['Попадание','Корабль потоплен'].includes(r.data.result),'Ответное попадание');
  b=(await req(`/api/state/${id}`,'GET',B)).data;
  check(b.yourTurn,'После ответного попадания ход сохраняется');

  p=cell(a.ownBoard,'empty');
  r=await req('/api/shot','POST',B,{id,...p});
  check(r.status===200 && r.data.result==='Мимо','Ответный промах');
  a=(await req(`/api/state/${id}`,'GET',A)).data;
  b=(await req(`/api/state/${id}`,'GET',B)).data;
  check(a.yourTurn && !b.yourTurn,'Ход вернулся первому игроку');

  r=await req('/api/shot','POST',B,{id,x:0,y:0});
  check(r.status===409,'Запрет выстрела вне очереди');

  console.log('\nВСЕ ТЕСТЫ ПРОЙДЕНЫ. ID:',id);
})().catch(e=>{
  console.error('\nТЕСТ НЕ ПРОЙДЕН:',e.message);
  process.exitCode=1;
});
