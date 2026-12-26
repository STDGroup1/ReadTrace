(() => {
  'use strict';
  function fieldLabels(sheet) {
    const fields = [['authEmail', '邮箱'], ['authPwd', '密码'], ['authInvite', '邀请码'], ['authRc', '恢复码']];
    for (const [id, title] of fields) {
      const input = sheet.querySelector(`#${id}`);
      if (!input || !input.parentElement.classList.contains('auth-field')) continue;
      if (input.parentElement.querySelector('label')) continue;
      const label = document.createElement('label'); label.className='lm-field-label'; label.textContent=title;
      label.htmlFor = id;
      input.before(label);
    }
  }

  function start(){
    const gate=document.getElementById('obd'), sheet=document.getElementById('authSheet');
    const title=document.getElementById('authTitle'),mark=gate.querySelector('.obd-brand');
    if(!title||!mark||sheet.dataset.lmReady)return;
    sheet.dataset.lmReady='true';fieldLabels(sheet);
    const copy=mark.cloneNode(false);copy.className='gate-mark';title.before(copy);
    for(const [key,button] of [['ob','obGo'],['auth','authSubmit']]){
      const pwd=document.getElementById(key+'Pwd');
      for(const field of document.querySelectorAll(key==='ob'?'#obd [data-step=login] input':'#authSheet input'))field.addEventListener('keydown',e=>{
        if(e.key!=='Enter'||e.isComposing||e.defaultPrevented)return;
        const btn=document.getElementById(button);if(btn.disabled)return;
        const fields=Array.from(field.closest(key==='ob'?'.obd-col':'.auth-panel').querySelectorAll('input')).filter(x=>x.getClientRects().length);
        const next=fields[fields.indexOf(field)+1];e.preventDefault();if(next)next.focus();else btn.click();
      });
    }
    function sync(){for(const section of gate.querySelectorAll('.obd-step'))section.inert=!gate.classList.contains('is-open')||!section.classList.contains('is-on');}
    new MutationObserver(sync).observe(gate,{subtree:true,attributes:true,attributeFilter:['class']});sync();
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();
})();
