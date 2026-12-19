'use strict';
// Lectura de Chatwoot bajo demanda: análisis de señales, sin modificar ni enviar mensajes.
const {randomUUID}=require('node:crypto');
const jobs=new Map();
const LIMITE=300, PAGINAS=20, MAX_MS=8*60*1000;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const ETIQUETAS={
  bienvenida:'No contestó después de una bienvenida automática',
  silencio_humano:'Sin respuesta después del último mensaje humano (24 h o más)',
  precio:'Objeción económica expresada',
  otro_sistema:'Menciona haber elegido otro sistema',
  tiempo:'Indica falta de tiempo o postergación',
  rubro_repetido:'El bot preguntó por el rubro más de una vez',
  nombre_repetido:'El bot preguntó por el nombre más de una vez',
  audio:'Envió audio sin transcripción disponible',
};
const normalizar=s=>String(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
function analizarMensajes(raw, ahora=Date.now()) {
  const m=raw.filter(x=>!x.private&&[0,1,'incoming','outgoing'].includes(x.message_type)).sort((a,b)=>Number(a.created_at)-Number(b.created_at)||Number(a.id)-Number(b.id));
  const entrada=x=>[0,'incoming'].includes(x.message_type);
  const automat=x=>/agent_?bot|bot|automation system|automatizacion/.test(normalizar([x.sender?.type,x.sender_type,x.sender?.name].join(' ')))||
    (Number(process.env.CHATWOOT_BOT_AGENT_ID||0)>0&&Number(x.sender?.id)===Number(process.env.CHATWOOT_BOT_AGENT_ID));
  const texto=x=>normalizar(x.content||x.content_attributes?.transcribed_text);
  const entr=m.filter(entrada), bot=m.filter(x=>!entrada(x)&&automat(x)), last=m.at(-1);
  const señales=[];
  if(entr.length===1&&bot.some(x=>Number(x.id)>Number(entr[0].id)&&/rubro|negocio|sm soluciones|gestion/.test(texto(x)))) señales.push('bienvenida');
  if(last&&!entrada(last)&&!automat(last)&&last.sender&&/^(user|agent)$/i.test(String(last.sender.type||last.sender_type||''))&&entr.length&&ahora-Number(last.created_at)*1000>=86400000) señales.push('silencio_humano');
  if(entr.some(x=>/muy caro|demasiado caro|se me va de presupuesto|no (me alcanza|puedo pagar|tengo presupuesto)|fuera de (mi |nuestro )?presupuesto|no llego con (el |la )?(precio|plata|presupuesto)/.test(texto(x)))) señales.push('precio');
  if(entr.some(x=>/(ya (contrate|compre|elegi|instale|opte por)|nos decidimos por) (otro|otra|un sistema|una solucion)/.test(texto(x)))) señales.push('otro_sistema');
  if(entr.some(x=>/no tengo tiempo|no dispongo de tiempo|lo dejo para mas adelante|lo dejamos para mas adelante|por ahora no|mas adelante (te|les) (escribo|aviso|contacto)/.test(texto(x)))) señales.push('tiempo');
  if(bot.filter(x=>/de que rubro|cual es el rubro|que tipo de negocio/.test(texto(x))).length>1) señales.push('rubro_repetido');
  if(bot.filter(x=>/cual es tu nombre|me (indicas|decis) tu nombre|como te llamas|tu nombre\?/.test(texto(x))).length>1) señales.push('nombre_repetido');
  if(entr.some(x=>!x.content_attributes?.transcribed_text&&x.attachments?.some(a=>/audio/i.test(String(a.file_type||a.content_type))))) señales.push('audio');
  return señales;
}
async function mensajes(id,base,account,token,deadline) {
  const seen=new Map();let before=null;
  for(let page=0;page<PAGINAS;page++){
    if(Date.now()>deadline) throw Error('limite');
    const url=new URL(base+'/api/v1/accounts/'+account+'/conversations/'+id+'/messages');
    if(before!==null)url.searchParams.set('before',String(before));
    let resp;
    for(let i=0;i<2;i++){
      await sleep(180);
      resp=await fetch(url,{headers:{api_access_token:token,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(12000)});
      if(resp.status!==429) break;
      await sleep(1500);
    }
    if(!resp.ok){const e=Error('http');e.status=resp.status;throw e;}
    const json=await resp.json(), list=Array.isArray(json)?json:json?.payload??json?.data?.payload;
    if(!Array.isArray(list))throw Error('payload');
    if(!list.length)return [...seen.values()];
    const ids=list.map(m=>Number(m.id));
    if(ids.some(id=>!Number.isSafeInteger(id)||id<=0))throw Error('id');
    const min=Math.min(...ids);
    if(before!==null&&min>=before)throw Error('paginas');
    list.forEach(m=>seen.set(Number(m.id),m));before=min;
  }
  throw Error('historial_largo');
}
function iniciar(rows,usuarioId){
  const base=String(process.env.CHATWOOT_URL||process.env.CHATWOOT_BASE_URL||'').trim().replace(/\/+$/,'');
  const token=String(process.env.CHATWOOT_API_TOKEN||'').trim(), account=Number(process.env.CHATWOOT_ACCOUNT_ID||1);
  if(!/^https?:\/\//i.test(base)||!token||!Number.isSafeInteger(account)||account<1)throw Error('Chatwoot no está configurado.');
  for(const [id,j] of jobs)if(j.finalizado&&Date.now()-j.finalizado>3600000)jobs.delete(id);
  if([...jobs.values()].some(j=>!j.finalizado))throw Error('Ya hay un análisis en curso. Esperá que termine.');
  if(jobs.size>=10)jobs.delete(jobs.keys().next().value);
  const ids=[...new Set(rows.map(r=>Number(r.chatwoot_conversation_id)).filter(x=>Number.isSafeInteger(x)&&x>0))];
  const muestra=ids.slice(0,LIMITE), id=randomUUID();
  const job={usuarioId:String(usuarioId),total:ids.length,muestra:muestra.length,procesadas:0,completas:0,errores:0,finalizado:null,signals:Object.fromEntries(Object.keys(ETIQUETAS).map(k=>[k,[]]))};
  jobs.set(id,job);
  (async()=>{
    const deadline=Date.now()+MAX_MS;
    try {
      for(const chat of muestra){
        if(Date.now()>deadline)break;
        try{
          const listado=await mensajes(chat,base,account,token,deadline);
          for(const k of analizarMensajes(listado))job.signals[k].push(chat);
          job.completas++;
        }catch(e){job.errores++;if([401,403].includes(e.status)){job.procesadas++;break;}}
        job.procesadas++;
      }
    }finally{job.finalizado=Date.now();}
  })().catch(()=>{job.finalizado=Date.now();});
  return id;
}
function estado(id,usuarioId){
  const j=jobs.get(id);
  if(!j||j.usuarioId!==String(usuarioId))return null;
  return {total:j.total,muestra:j.muestra,procesadas:j.procesadas,completas:j.completas,errores:j.errores,terminado:!!j.finalizado,
    señales:Object.entries(j.signals).map(([k,ids])=>({nombre:ETIQUETAS[k],ids}))};
}
module.exports={analizarMensajes,iniciar,estado};
