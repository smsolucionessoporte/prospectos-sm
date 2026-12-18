'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {registrarProspectoChatwoot,archivarConsultaErronea,telefonoClave,fechaValida}=require('./ingreso-chatwoot');
function fixture(){
  const calls=[],prospects=[],links=new Map(),controls=new Map(),excluded=new Set();
  const db={release(){},async query(sql,args=[]){
    calls.push({sql,args});
    if(sql.startsWith('SELECT * FROM control_ventas'))return {rows:[controls.get(args[0])].filter(Boolean)};
    if(sql.startsWith('SELECT 1 FROM crm_chatwoot_exclusiones'))return {rows:excluded.has(args[0])?[{}]:[]};
    if(sql.includes('SELECT p.* FROM prospectos p'))return {rows:prospects.filter(p=>p.chatwoot_conversation_id===args[0]||links.get(args[0])===p.id)};
    if(sql.includes('SELECT p.* FROM crm_prospectos_comerciales'))return {rows:prospects.filter(p=>telefonoClave(p.telefono)===args[0]&&!p.eliminado_en)};
    if(sql.startsWith('SELECT * FROM prospectos WHERE id='))return {rows:prospects.filter(p=>p.id===args[0]&&!p.eliminado_en)};
    if(sql.includes('INSERT INTO control_ventas')){
      const prev=controls.get(args[0])||{};
      controls.set(args[0],{...prev,origen:prev.origen||args[1],vendedor_id:prev.vendedor_id||args[3]});return{rows:[]};
    }
    if(sql.includes('INSERT INTO prospectos(')){
      const p={id:prospects.length+1,contacto:args[0],telefono:args[1],rubro:args[2],creado_por:args[3],origen:args[4],chatwoot_conversation_id:args[5],nombre_provisional:args[7]};
      prospects.push(p);return{rows:[p]};
    }
    if(sql.includes('UPDATE prospectos SET contacto=')){
      const p=prospects.find(p=>p.id===args[0]);
      if(args[1]){p.contacto=args[1];p.nombre_provisional=args[7];}
      p.rubro=args[3]??p.rubro;p.creado_por=p.creado_por??args[4];return {rows:[]};
    }
    if(sql.includes('INSERT INTO prospectos_chatwoot_conversaciones'))links.set(args[0],args[1]);
    if(sql.includes('SELECT p.id,p.chatwoot_conversation_id FROM prospectos'))return {rows:prospects.filter(p=>!p.eliminado_en&&(p.chatwoot_conversation_id===args[0]||links.get(args[0])===p.id))};
    if(sql.includes('SELECT v.chatwoot_conversation_id FROM prospectos_chatwoot_conversaciones'))return {rows:[...links].filter(([id,p])=>p===args[0]&&id!==args[1]&&controls.get(id)?.clasificacion!=='consulta_erronea').map(([id])=>({chatwoot_conversation_id:id}))};
    if(sql.includes('UPDATE prospectos SET eliminado_en'))prospects.find(p=>p.id===args[0]).eliminado_en=true;
    if(sql.includes('UPDATE prospectos SET chatwoot_conversation_id=')){const p=prospects.find(p=>p.id===args[0]);if(p.chatwoot_conversation_id===args[1])p.chatwoot_conversation_id=args[2];}
    if(sql.includes('DELETE FROM prospectos_chatwoot_conversaciones'))links.delete(args[0]);
    return {rows:[]};
  }};
  return {db,pool:{async connect(){return db;}},calls,prospects,links,controls,excluded};
}
const initial={chatwoot_conversation_id:3606,nombre_contacto:'Andrea WhatsApp',telefono:'+5491112345678',origen:'meta',provisional:true,fecha_ingreso:1797091200};
test('ingreso sin vendedor, actualización por la misma conversación y nombre confirmado protegido',async()=>{
  const f=fixture();
  const a=await registrarProspectoChatwoot(f.pool,initial);
  assert.equal(f.prospects[0].creado_por,null);
  assert.equal(f.prospects[0].contacto,'Andrea WhatsApp');
  assert.equal(f.prospects[0].nombre_provisional,true);
  const b=await registrarProspectoChatwoot(f.pool,{...initial,rubro:'dietetica'});
  const c=await registrarProspectoChatwoot(f.pool,{...initial,provisional:false,nombre_contacto:'Andrea Vazquez',rubro:'dietetica',chatwoot_agent_id:19});
  await registrarProspectoChatwoot(f.pool,initial);
  assert.equal(a.id,b.id);assert.equal(a.id,c.id);assert.equal(f.prospects.length,1);
  assert.equal(f.prospects[0].creado_por,13);assert.equal(f.prospects[0].contacto,'Andrea Vazquez');
  assert.equal(f.prospects[0].rubro,'dietetica');
  assert.equal(f.calls.filter(x=>x.sql.includes('INSERT INTO historial_estados')).length,1);
});
test('histórico y otro chat del mismo teléfono no duplican ni sobreescriben nombre confirmado',async()=>{
  const f=fixture();
  const a=await registrarProspectoChatwoot(f.pool,{...initial,provisional:false,nombre_contacto:'Andrea Vazquez',rubro:'dietetica',chatwoot_agent_id:19});
  const b=await registrarProspectoChatwoot(f.pool,{...initial,chatwoot_conversation_id:3620,telefono:'+54 11 1234-5678',historico:true,rubro:'otro rubro'});
  assert.equal(a.id,b.id);assert.equal(f.links.get(3620),a.id);assert.equal(f.prospects.length,1);
  assert.equal(f.prospects[0].contacto,'Andrea Vazquez');assert.equal(f.prospects[0].rubro,'dietetica');
});
test('consulta errónea se archiva y el siguiente webhook no la recrea',async()=>{
  const f=fixture();await registrarProspectoChatwoot(f.pool,initial);
  f.controls.get(3606).clasificacion='consulta_erronea';
  await archivarConsultaErronea(f.db,3606);
  assert.equal(f.prospects[0].eliminado_en,true);
  assert.equal((await registrarProspectoChatwoot(f.pool,initial)).excluido,true);
  assert.equal(f.prospects.length,1);
});
test('no elimina el contacto válido si otra conversación es errónea',async()=>{
  const f=fixture();await registrarProspectoChatwoot(f.pool,initial);
  await registrarProspectoChatwoot(f.pool,{...initial,chatwoot_conversation_id:3620});
  f.controls.get(3606).clasificacion='consulta_erronea';await archivarConsultaErronea(f.db,3606);
  assert.equal(f.prospects[0].eliminado_en,undefined);assert.equal(f.prospects[0].chatwoot_conversation_id,3620);
  assert.equal(f.links.has(3606),false);
});
test('contacto sin teléfono permanece idempotente por ID; normaliza variantes y fechas',async()=>{
  const f=fixture();const a=await registrarProspectoChatwoot(f.pool,{...initial,telefono:null});
  const b=await registrarProspectoChatwoot(f.pool,{...initial,telefono:null});
  assert.equal(a.id,b.id);assert.equal(telefonoClave('+54 9 11 1234 5678'),telefonoClave('+54 11 1234 5678'));
  assert.equal(fechaValida(1700000000).getTime(),1700000000000);
});
test('el filtro no derivados es opt-in, persiste en paginación y usa el responsable vigente',()=>{
  const s=require('fs').readFileSync(require('path').join(__dirname,'../routes/panel.js'),'utf8');
  assert.match(s,/!vistaRestringida && req.query.no_derivados === "1"/);
  assert.match(s,/COALESCE\(cv.vendedor_id,p.demo_responsable,p.creado_por\) IS NULL/);
  assert.match(s,/if \(incluirNoDerivados\) qs.set\("no_derivados", "1"\)/);
});


test('exclusión de soporte archiva la ficha aislada y desvincula el responsable de agenda',async()=>{
  const f=fixture(); await registrarProspectoChatwoot(f.pool,initial);
  await archivarConsultaErronea(f.db,3606,"Consulta de soporte");
  assert.equal(f.prospects[0].eliminado_en,true);
  assert.ok(f.calls.some(c=>c.sql.includes('responsable_id=NULL')));
  assert.ok(f.calls.some(c=>c.sql.includes('campania_destinatarios')&&c.args[1]==='Consulta de soporte'));
});
