(() => {
  const btn=document.getElementById('control-analizar-chats');
  if(!btn)return;
  const status=document.getElementById('control-analisis-status'), results=document.getElementById('control-analisis-results');
  const leer=async(url,opt)=>{const resp=await fetch(url,opt);if(!resp.ok){let msg='No se pudo completar el análisis.';try{msg=(await resp.json()).error||msg;}catch{}throw Error(msg);}return resp.json();};
  btn.addEventListener('click',async()=>{
    btn.disabled=true;results.replaceChildren();status.textContent='Preparando análisis de conversaciones…';
    try{
      const {id}=await leer('/control/explorar-mensajes'+location.search,{method:'POST',headers:{Accept:'application/json'}});
      for(;;){
        const r=await leer('/control/explorar-mensajes/'+encodeURIComponent(id),{headers:{Accept:'application/json'}});
        status.textContent=r.terminado?`Revisados ${r.completas} historiales completos de ${r.total} elegibles (${r.errores} errores, ${r.total-r.procesadas} sin revisar).`:`Revisando ${r.procesadas} de ${r.muestra} conversaciones seleccionadas…`;
        if(r.terminado){
          const frag=document.createDocumentFragment();
          if(r.completas)for(const s of r.señales.sort((a,b)=>b.ids.length-a.ids.length)){
            const block=document.createElement('details'), title=document.createElement('summary'), ids=document.createElement('p');
            title.textContent=s.nombre+': '+s.ids.length+' · '+(100*s.ids.length/r.completas).toLocaleString('es-AR',{maximumFractionDigits:1})+'% de revisadas';
            ids.textContent=s.ids.length?s.ids.map(id=>'#'+id).join(' · '):'Sin coincidencias detectadas.';
            block.className='funnel-detail';block.append(title,ids);frag.append(block);
          }
          results.replaceChildren(frag);break;
        }
        await new Promise(resolve=>setTimeout(resolve,2500));
      }
    }catch(e){status.textContent=e.message||'No se pudo iniciar el análisis.';}
    finally{btn.disabled=false;}
  });
})();
