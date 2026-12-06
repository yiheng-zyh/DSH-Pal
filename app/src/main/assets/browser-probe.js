;(function(){
  if(window.top!==window||window.__DSH_PROBE_PAGE__)return;
  // DOM 里到底有没有东西。只看两件事：有没有可见文字、有没有编辑器。
  // 不去猜「这是哪一屏」—— 猜错了就会在用户正常使用时把页面刷掉。
  function mountState(){
    var body=document.body;
    if(!body)return 'no-body';
    var editor=document.querySelector('textarea,[contenteditable="true"],[role="textbox"]');
    if(editor){var r=editor.getBoundingClientRect();if(r.width>0&&r.height>0)return 'content';}
    var text='';
    try{text=(body.innerText||'').replace(/\s+/g,'');}catch(_){text='';}
    // 极短也要算内容：登录页/错误页只有一两行字，那是「有东西但要用户处理」，
    // 不该被看门狗反复刷新（真正的问题会在 auth-lost 或错误文案里体现）。
    return text.length>0?'content':'empty';
  }
  window.__DSH_PROBE_PAGE__=async function(origin,id){
    var start=Date.now(),controller=new AbortController(),timer;
    function report(status,error){try{DshNative.onBridgeMessage(JSON.stringify({kind:'page-probe-result',payload:{id:id,status:status,error:error,elapsedMs:Date.now()-start,mount:mountState()}}));}catch(_){}}
    if(location.origin!==origin){report(null,'context-changed');return;}
    timer=setTimeout(function(){controller.abort();},12000);
    try{
      // Same Chromium transport/cookie jar as the page. No grant URL or body read.
      var response=await fetch(origin+'/',{method:'HEAD',credentials:'same-origin',cache:'no-store',signal:controller.signal});
      report(response.status||null,response.status?null:'opaque-response');
    }catch(error){report(null,error.name==='AbortError'?'timeout':'browser-network-error');}
    finally{clearTimeout(timer);}
  };
})();
