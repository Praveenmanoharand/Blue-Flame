'use strict';
(()=>{
  const view=document.getElementById('view'),seen=new Map(),motion=matchMedia('(prefers-reduced-motion: reduce)');
  document.addEventListener('pointerdown',e=>{
    const b=e.target.closest('button');if(!b||b.disabled||motion.matches)return;
    const r=b.getBoundingClientRect(),s=Math.max(r.width,r.height),i=document.createElement('span');
    i.className='ripple';i.setAttribute('aria-hidden','true');
    i.style.cssText=`width:${s}px;height:${s}px;left:${e.clientX-r.left-s/2}px;top:${e.clientY-r.top-s/2}px`;
    b.append(i);setTimeout(()=>i.remove(),600);
  });
  function count(el){
    const text=el.textContent,key=el.parentElement.querySelector('.kpi-top')?.textContent,m=text.match(/^(\D*)(\d[\d,]*)(\D*)$/);
    if(seen.get(key)===text)return;seen.set(key,text);if(!m||motion.matches)return;
    const end=+m[2].replace(/,/g,''),start=performance.now();
    const step=t=>{if(!el.isConnected)return;const p=Math.min(1,(t-start)/800);el.textContent=p<1?m[1]+Math.round(end*(1-(1-p)**3)).toLocaleString('en-IN')+m[3]:text;if(p<1)requestAnimationFrame(step)};
    requestAnimationFrame(step);
  }
  function sortRows(th){
    const table=th.closest('table'),body=table?.tBodies[0];if(!body)return;
    const asc=th.getAttribute('aria-sort')!=='ascending',i=th.cellIndex;
    table.querySelectorAll('th').forEach(h=>h.removeAttribute('aria-sort'));th.setAttribute('aria-sort',asc?'ascending':'descending');
    const value=c=>c?.dataset.sortValue??c?.innerText??'';
    const compare=(a,b)=>{const x=value(a.cells[i]),y=value(b.cells[i]);return ((x!==''&&y!==''&&Number.isFinite(+x)&&Number.isFinite(+y))?+x-+y:x.localeCompare(y,undefined,{numeric:true}))*(asc?1:-1)};
    [...body.rows].sort(compare).forEach(r=>body.append(r));
  }
  function enhance(){
    view.querySelectorAll('.value').forEach(count);
    view.querySelectorAll('.chart-line').forEach(p=>p.setAttribute('pathLength','1'));
    // Only server-side, audited aggregate report exports are offered. Account and
    // audit tables are sortable but must not gain an unaudited bulk export.
    view.querySelectorAll('.table-wrap table thead th').forEach(th=>{
      const label=th.textContent.trim();if(th.dataset.sortReady||label==='Action')return;
      th.dataset.sortReady='1';const b=document.createElement('button');b.type='button';b.className='sort-btn';b.textContent=label;b.setAttribute('aria-label','Sort by '+label);b.onclick=()=>sortRows(th);th.replaceChildren(b);
    });
  }
  new MutationObserver(enhance).observe(view,{childList:true});enhance();
})();
// Keep refresh out of active requests, dialogs, navigation, filters and sorted tables.
setInterval(()=>{
  if(document.hidden||!sessionUntil||refreshing||busy||document.getElementById('action-dialog').open||document.getElementById('sidebar').classList.contains('open')||/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName))return;
  if(document.querySelector('#view th[aria-sort]')||[...document.querySelectorAll('#view textarea')].some(t=>t.value))return;
  const filters=document.getElementById('filters');
  if(filters){const f=new FormData(filters);if(f.get('q')!==usersQuery||f.get('plan')!==usersPlan||f.get('status')!==usersStatus)return;}
  showPage(page,{silent:true});
},60000);
