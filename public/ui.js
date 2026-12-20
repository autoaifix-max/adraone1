'use strict';
/* Shared UI helpers: success toasts (no blocking alert), lazy Leaflet,
 * and localStorage persistence for carts/forms. Errors still use alert or
 * inline error areas so they are never hidden. */
window.toast=function(msg){
  let box=document.getElementById('toastBox');
  if(!box){ box=document.createElement('div'); box.id='toastBox'; box.setAttribute('aria-live','polite');
    document.body.appendChild(box); }
  const t=document.createElement('div'); t.className='toast'; t.textContent=msg;
  box.appendChild(t);
  setTimeout(()=>t.classList.add('show'),10);
  setTimeout(()=>{ t.classList.remove('show'); setTimeout(()=>t.remove(),300); },3200);
};
let leafletPromise=null;
/** Load Leaflet CSS+JS only when a map is actually opened (was ~162KB on
 * every page, 86% of the store page weight). */
window.ensureLeaflet=function(){
  if(window.L) return Promise.resolve(window.L);
  if(!leafletPromise) leafletPromise=new Promise((resolve,reject)=>{
    const css=document.createElement('link'); css.rel='stylesheet';
    css.href='vendor/leaflet/leaflet.css'; document.head.appendChild(css);
    const js=document.createElement('script'); js.src='vendor/leaflet/leaflet.js';
    js.onload=()=>resolve(window.L);
    js.onerror=()=>{ leafletPromise=null; reject(new Error('تعذر تحميل الخريطة؛ القائمة بديل متاح')); };
    document.head.appendChild(js);
  });
  return leafletPromise;
};
window.persist={
  get(key,fallback){ try{ const v=localStorage.getItem(key);
    return v===null?fallback:JSON.parse(v); }catch(e){ return fallback; } },
  set(key,value){ try{ localStorage.setItem(key,JSON.stringify(value)); }catch(e){} },
  clear(key){ try{ localStorage.removeItem(key); }catch(e){} },
};
