'use strict';
document.getElementById('loginForm').addEventListener('submit',async event=>{
  event.preventDefault();const button=document.getElementById('loginButton'),notice=document.getElementById('loginNotice');
  button.disabled=true;notice.textContent='正在登录…';
  try {
    const response=await fetch('/api/auth/login',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:document.getElementById('username').value.trim(),password:document.getElementById('password').value})});
    const data=await response.json();if(!response.ok)throw Error(data.detail||'登录失败');
    document.getElementById('password').value='';
    const view=new URLSearchParams(location.search).get('view');
    location.replace(view==='stage'?'/stage':view==='stage-demo'?'/stage?demo=1':'/');
  } catch(error){notice.textContent=error.message;button.disabled=false;}
});
