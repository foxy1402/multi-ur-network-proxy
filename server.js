const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const {execFile}=require('child_process');
const DATA=process.env.DATA_DIR||'/data',HOST_DATA=process.env.HOST_DATA_DIR||DATA;
const PASS=process.env.DASHBOARD_PASSWORD||'';if(!PASS||/^CHANGE_ME/.test(PASS)||PASS.length<12){console.error('DASHBOARD_PASSWORD must be set, >=12 chars, not CHANGE_ME');process.exit(1)}
const IMAGE=process.env.URNET_IMAGE||'urnet-client:local';
fs.mkdirSync(DATA,{recursive:true});
const STATE=path.join(DATA,'state.json');let state={accounts:[]};
try{state=JSON.parse(fs.readFileSync(STATE,'utf8'));if(!Array.isArray(state.accounts))throw 0;
 state.accounts=state.accounts.filter(a=>/^[a-z0-9-]{1,32}$/.test(a.id)&&Number.isInteger(a.port))}
catch(e){try{state=JSON.parse(fs.readFileSync(STATE+'.bak','utf8'));state.accounts=(state.accounts||[]).filter(a=>/^[a-z0-9-]{1,32}$/.test(a.id)&&Number.isInteger(a.port));console.error('state.json bad, restored .bak')}catch(_){if(fs.existsSync(STATE)){console.error('state.json corrupt and no backup - refusing to wipe fleet');process.exit(1)}}}
const save=()=>{const t=STATE+'.tmp';fs.writeFileSync(t,JSON.stringify(state,null,2),{mode:0o600});fs.renameSync(t,STATE);try{fs.chmodSync(STATE,0o600);fs.copyFileSync(STATE,STATE+'.bak')}catch(e){}};
const docker=a=>new Promise((res,rej)=>execFile('docker',a,{timeout:60000},(e,so,se)=>e?rej(new Error((se||so||e.message).trim())):res(so.trim())));
const jwtOf=a=>{try{return fs.readFileSync(path.join(DATA,'accounts',a.id,'jwt'),'utf8').trim()}catch(e){return null}};
async function api(a,p){const j=jwtOf(a);if(!j)return null;
  try{const r=await fetch('https://api.bringyour.com/'+p,{headers:{Authorization:'Bearer '+j},signal:AbortSignal.timeout(8000)});return await r.json().catch(()=>null)}catch(e){return null}}
const cache={};let countriesCache={t:0,v:null};
async function countries(){if(countriesCache.v&&Date.now()-countriesCache.t<3600000)return countriesCache.v;
 try{const r=await fetch('https://api.bringyour.com/network/provider-locations',{signal:AbortSignal.timeout(8000)});const j=await r.json();
 const v=(j.locations||[]).filter(l=>l.location_type==='country').map(l=>({name:l.country,code:l.country_code,providers:l.provider_count})).sort((a,b)=>b.providers-a.providers);
 if(v.length){countriesCache={t:Date.now(),v};return v}}catch(e){} return COUNTRIES.filter(Boolean).map(name=>({name,providers:null}))}
async function accountInfo(a){
  if(cache[a.id]&&Date.now()-cache[a.id].t<60000)return cache[a.id].v;
  let v=null;
  if(jwtOf(a)){const[bal,user,det]=await Promise.all([api(a,'subscription/balance'),api(a,'network/user'),api(a,'subscription/details')]);
    if(bal&&bal.balance_byte_count!==undefined){const t=bal.active_transfer_balances&&bal.active_transfer_balances[0];
      v={email:user&&user.network_user?user.network_user.user_auth:null,network:user&&user.network_user?user.network_user.network_name:null,
      plan:det&&det.subscriptions&&det.subscriptions.length?'Pro':'Free',
      totalBytes:bal.start_balance_byte_count,leftBytes:bal.balance_byte_count,usedBytes:Math.max(0,bal.start_balance_byte_count-bal.balance_byte_count-(bal.open_transfer_byte_count||0)),
      openBytes:bal.open_transfer_byte_count||0,periodEnd:t?t.end_time:null,guest:!!bal.guest}}}
  cache[a.id]={t:Date.now(),v};return v;
}
const startedAt={},fails={};
async function start(a){startedAt[a.id]=Date.now();fails[a.id]=0;const dir=path.join(DATA,'accounts',a.id);fs.mkdirSync(dir,{recursive:true});try{fs.chmodSync(dir,0o700)}catch(e){}
  if(!jwtOf(a))throw new Error('no JWT - auth first');
  await docker(['rm','-f','urnet-'+a.id]).catch(()=>{});
  const args=['run','-d','--name','urnet-'+a.id,'--restart','unless-stopped','--cap-drop','ALL','--cap-add','NET_ADMIN','--cap-add','DAC_OVERRIDE','--security-opt','no-new-privileges:true','--memory','512m','--cpus','1','--pids-limit','256','--log-opt','max-size=10m','--log-opt','max-file=3','--label','murp=1','--device','/dev/net/tun',
   '-p',a.port+':1080','-e','URNETWORK_HOME=/data','-e','URNETWORK_SOCKS_USER='+a.socksUser,'-e','URNETWORK_SOCKS_PASS='+a.socksPass,
   '-v',path.join(HOST_DATA,'accounts',a.id)+':/data',IMAGE,'vpn','--tun','urnet0','--socks=0.0.0.0:1080','--dns=1.1.1.1'];
  if(a.country)args.push('--location_query=country:'+a.country);
  await docker(args)}
const stop=a=>docker(['rm','-f','urnet-'+a.id]).catch(()=>{});
async function status(a){try{return await docker(['inspect','-f','{{.State.Status}}|{{.State.StartedAt}}','urnet-'+a.id])}catch(e){return 'absent|'}}
function testExit(a){return new Promise(res=>execFile('curl',['-s','-m','25','--socks5-hostname',a.socksUser+':'+a.socksPass+'@host.docker.internal:'+a.port,'https://ipinfo.io/json'],{timeout:30000},(e,so)=>{try{res(JSON.parse(so))}catch(_){res({error:'no exit response (provider window?)'})}}))}
const sessions=new Map(),loginFails=new Map();
const authed=req=>{const m=(req.headers.cookie||'').match(/(?:^|; )urnet_sess=([a-f0-9]{64})/);if(!m)return false;
 const exp=sessions.get(m[1]);if(!exp||exp<Date.now()){sessions.delete(m[1]);return false}return true};
const body=req=>new Promise(r=>{let d='',done=false;const fin=()=>{if(done)return;done=true;try{const v=JSON.parse(d||'{}');r(v&&typeof v==='object'?v:{})}catch(e){r({})}};req.on('data',c=>{d+=c;if(d.length>16384){d='';fin()}});req.on('end',fin);req.on('error',fin);req.on('close',fin)});
const send=(res,c,o)=>{res.writeHead(c,{'Content-Type':'application/json'});res.end(JSON.stringify(o))};
const COUNTRIES=['','United States','United Kingdom','Germany','Netherlands','France','Singapore','Japan','South Korea','Australia','Canada','Vietnam','Thailand','India','Brazil','Spain','Italy','Switzerland','Sweden','Poland','Romania','Hong Kong','Taiwan','Indonesia','Philippines','Malaysia'];
const CSS=`*{box-sizing:border-box}body{margin:0;font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0b0f14;color:#dbe4ee}
a{color:#5eb1ff}.layout{display:flex;min-height:100vh}.side{width:220px;background:#0e141c;border-right:1px solid #1c2733;padding:20px 14px;position:fixed;height:100%}
.logo{font-size:18px;font-weight:700;color:#fff}.logo span{color:#2ecc71}.nav{margin-top:28px}.nav div{padding:9px 12px;border-radius:8px;color:#93a5b8;margin:2px 0}.nav .on{background:#16222f;color:#fff}
.main{margin-left:220px;padding:26px 30px;width:100%;max-width:1280px}h1{font-size:22px;margin:0;color:#fff}.sub{color:#7d8fa3;font-size:13px;margin:4px 0 20px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;margin-bottom:20px}
.stat{background:#101922;border:1px solid #1c2733;border-radius:12px;padding:16px}.stat .k{color:#7d8fa3;font-size:12px;text-transform:uppercase;letter-spacing:.06em}.stat .v{font-size:26px;font-weight:700;color:#fff;margin-top:6px}
.panel{background:#101922;border:1px solid #1c2733;border-radius:12px;overflow:hidden;margin-bottom:18px}.panel h2{font-size:15px;margin:0;padding:16px 18px;border-bottom:1px solid #1c2733;color:#fff}
table{width:100%;border-collapse:collapse;font-size:13.5px}th{text-align:left;color:#7d8fa3;font-weight:600;padding:10px 14px;border-bottom:1px solid #1c2733}td{padding:12px 14px;border-bottom:1px solid #141e29;vertical-align:middle}
.badge{display:inline-block;padding:2px 9px;border-radius:20px;font-size:11.5px;font-weight:600}.run{background:#123324;color:#2ecc71}.off{background:#2a1a1a;color:#e0655f}.free{background:#16283d;color:#5eb1ff}.pro{background:#2d2410;color:#f0b429}
.bar{height:7px;background:#1c2733;border-radius:6px;overflow:hidden;min-width:130px}.bar i{display:block;height:100%;background:linear-gradient(90deg,#2ecc71,#5eb1ff)}
input,select{background:#0b1118;border:1px solid #263544;color:#dbe4ee;border-radius:8px;padding:8px 10px;font-size:13px}
button{background:#1b2a3a;border:1px solid #2a3f55;color:#dbe4ee;border-radius:8px;padding:7px 12px;cursor:pointer;font-size:12.5px;margin:2px}button:hover{background:#24384d}
button.pri{background:#14713c;border-color:#1a8a4a;color:#fff}button.danger{background:#3a1b1b;border-color:#5c2a2a;color:#f0938d}
code{color:#8fd6a8;font-size:12px;word-break:break-all}.muted{color:#7d8fa3;font-size:12px}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;padding:16px 18px}
.login{max-width:360px;margin:14vh auto;background:#101922;border:1px solid #1c2733;border-radius:14px;padding:30px}.login input{width:100%;margin:12px 0}.login button{width:100%;padding:11px}
@media(max-width:820px){.side{display:none}.main{margin:0;padding:18px}}`;
const LOGIN=`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>URnetwork Admin</title><style>${CSS}</style>
<div class=login><div class=logo>UR<span>network</span> Admin</div><p class=sub>Enter dashboard password</p>
<input id=p type=password placeholder=Password autofocus onkeydown="if(event.key==='Enter')go()"><button class=pri onclick=go()>Sign in</button><p id=e class=muted></p></div>
<script>async function go(){const r=await fetch('/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:p.value})});if(r.ok)location.reload();else e.textContent='Wrong password'}</script>`;
const PAGE=`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>URnetwork Admin</title><style>${CSS}</style>
<div class=layout><aside class=side><div class=logo>UR<span>network</span></div><div class=muted style="margin-top:4px">proxy fleet admin</div>
<div class=nav><div class=on>Accounts</div><div onclick="document.getElementById('add').scrollIntoView()">Add account</div><div onclick="logout()">Sign out</div></div></aside>
<main class=main><h1>Accounts</h1><p class=sub>Each account = one ur.io login pinned to a country, exposed as SOCKS5. Usage is the account's data balance period.</p>
<div class=cards id=stats></div>
<div class=panel><h2>Fleet</h2><div style="overflow-x:auto"><table><thead><tr><th>Account</th><th>Plan</th><th>Country</th><th>SOCKS5 endpoint</th><th>Data usage</th><th>Status</th><th>Actions</th></tr></thead><tbody id=rows></tbody></table></div></div>
<div class=panel id=add><h2>Add account</h2><div class=row><input id=n placeholder="name (acct-3)"><input id=p type=number placeholder=port><select id=c>${COUNTRIES.map(c=>`<option value="${c}">${c||'Best available'}</option>`).join('')}</select><button class=pri onclick=add()>Add account</button><span class=muted>Then paste its auth code in the row (ur.io → Copy Auth Code, valid ~1 min).</span></div></div>
</main></div>
<script>
const esc=x=>String(x==null?'':x).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt=b=>b==null?'—':(b/1073741824).toFixed(2)+' GiB';
async function api(m,u,b){const r=await fetch(u,{method:m,headers:{'Content-Type':'application/json'},body:b?JSON.stringify(b):undefined});if(r.status===401)location.reload();return r.json()}
async function load(){if(document.activeElement&&['INPUT','SELECT'].includes(document.activeElement.tagName))return;const s=await api('GET','/api/accounts');const A=s.accounts;
 const run=A.filter(a=>a.status==='running').length,used=A.reduce((x,a)=>x+(a.info?a.info.usedBytes:0),0),tot=A.reduce((x,a)=>x+(a.info?a.info.totalBytes:0),0);
 stats.innerHTML=[['Accounts',A.length],['Running',run+' / '+A.length],['Data used (period)',fmt(used)],['Data pool',fmt(tot)]].map(x=>'<div class=stat><div class=k>'+x[0]+'</div><div class=v>'+x[1]+'</div></div>').join('');
 rows.innerHTML=A.map(a=>{const i=a.info,pct=i&&i.totalBytes?Math.min(100,i.usedBytes/i.totalBytes*100):0;
 return '<tr><td><b style="color:#fff">'+esc(a.name)+'</b><div class=muted>'+(i?esc(i.email||'')+' · '+esc(i.network||''):(a.hasJwt?'authed':'not authed'))+'</div></td>'
 +'<td>'+(i?'<span class="badge '+(i.plan==='Pro'?'pro':'free')+'">'+i.plan+'</span>':'—')+'</td>'
 +'<td><select data-country data-id="'+a.id+'" onchange="pin(this.dataset.id)" id="c-'+a.id+'">${COUNTRIES.map(c=>`<option value="${c}">${c||'Best'}</option>`).join('')}</select></td>'
 +'<td><code>socks5h://'+esc(a.socksUser)+':'+esc(a.socksPass)+'@'+location.hostname+':'+a.port+'</code></td>'
 +'<td>'+(i?'<div class=bar><i style="width:'+pct+'%"></i></div><div class=muted>'+fmt(i.usedBytes)+' / '+fmt(i.totalBytes)+' · '+fmt(i.leftBytes)+' left'+(i.openBytes?' · '+fmt(i.openBytes)+' reserved (hold, not used)':'')+(i.periodEnd?' · resets '+new Date(i.periodEnd).toLocaleString():'')+'</div>':'—')+'</td>'
 +'<td><span class="badge '+(a.status==='running'?'run':'off')+'">'+a.status+'</span></td>'
 +'<td style="white-space:nowrap"><button onclick="act(\\''+a.id+'\\',\\'start\\')">Start</button><button onclick="act(\\''+a.id+'\\',\\'stop\\')">Stop</button>'
 +'<button onclick="pin(\\''+a.id+'\\')">Save country</button><button onclick="test(\\''+a.id+'\\',this)">Test IP</button><button class=danger onclick="del(\\''+a.id+'\\')">Delete</button>'
 +'<div><input id="code-'+a.id+'" placeholder="auth code" size=16><button onclick="auth(\\''+a.id+'\\')">Auth</button></div><div class=muted id="t-'+a.id+'"></div></td></tr>'}).join('');
 A.forEach(a=>{const el=document.getElementById('c-'+a.id);if(el)el.value=a.country||''})}
async function add(){const r=await api('POST','/api/accounts',{name:n.value,port:+p.value,country:c.value});if(r.error)alert(r.error);load()}
async function act(id,a){await api('POST','/api/accounts/'+id+'/'+a,{});setTimeout(load,1200)}
async function pin(id){await api('POST','/api/accounts/'+id+'/country',{country:document.getElementById('c-'+id).value});setTimeout(load,1200)}
async function auth(id){const r=await api('POST','/api/accounts/'+id+'/auth',{code:document.getElementById('code-'+id).value});alert(r.error||'Authed and started');load()}
async function test(id,btn){const el=document.getElementById('t-'+id);el.textContent='testing...';const r=await api('POST','/api/accounts/'+id+'/test',{});el.textContent=r.ip?r.ip+' · '+r.city+', '+r.country+' · '+r.org:r.error}
async function del(id){if(confirm('Delete account?')){await api('DELETE','/api/accounts/'+id);load()}}
async function logout(){await api('POST','/logout',{});location.reload()}
async function fillCountries(){try{const s=await api('GET','/api/countries');const opts='<option value="">Best available</option>'+s.countries.map(x=>'<option value="'+esc(x.name)+'">'+esc(x.name)+(x.providers?' ('+(Number(x.providers)||0)+')':'')+'</option>').join('');
 document.querySelectorAll('select[data-country]').forEach(el=>{const v=el.value;el.innerHTML=opts;el.value=v});
 const add=document.getElementById('c');if(add)add.innerHTML=opts}catch(e){}}
load().then(fillCountries);setInterval(()=>load().then(fillCountries),30000);
</script>`;

// watchdog: restart account container if exit dead 3 checks in a row (2 min interval)
let wdRunning=false;
setInterval(async()=>{if(wdRunning)return;wdRunning=true;try{for(const a of state.accounts){if(!state.accounts.includes(a)||!jwtOf(a))continue;
  const st=(await status(a)).split('|')[0];if(st!=='running')continue;
  if(startedAt[a.id]&&Date.now()-startedAt[a.id]<180000)continue;
  const r=await testExit(a);
  if(r&&r.ip){fails[a.id]=0;a.lastExit=r.ip+' '+r.city+', '+r.country;a.lastOk=Date.now();save()}
  else{fails[a.id]=(fails[a.id]||0)+1;console.log('watchdog',a.name,'fail',fails[a.id]);
    if(fails[a.id]>=3&&state.accounts.includes(a)){console.log('watchdog restarting',a.name);fails[a.id]=0;try{await start(a)}catch(e){console.log(e.message)}}}}
}catch(e){console.error(e)}finally{wdRunning=false}},120000);
process.on('unhandledRejection',e=>console.error('unhandled',e));
http.createServer(async(req,res)=>{try{res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');
  const u=new URL(req.url,'http://x');
  if(u.pathname==='/health')return send(res,200,{ok:true});
  if(u.pathname==='/login'&&req.method==='POST'){const b=await body(req);const ip=req.socket.remoteAddress;
    const f=loginFails.get(ip);if(f&&f.n>=10&&Date.now()-f.t<900000)return send(res,429,{error:'too many attempts'});
    const ok=crypto.timingSafeEqual(crypto.createHash('sha256').update(String(b.password||'')).digest(),crypto.createHash('sha256').update(PASS).digest());
    if(ok){loginFails.delete(ip);const tok=crypto.randomBytes(32).toString('hex');sessions.set(tok,Date.now()+2592000000);
      res.writeHead(200,{'Set-Cookie':'urnet_sess='+tok+'; HttpOnly; Path=/; Max-Age=2592000; SameSite=Strict','Content-Type':'application/json'});return res.end('{"ok":true}')}
    loginFails.set(ip,{n:(f?f.n:0)+1,t:Date.now()});return send(res,401,{error:'wrong password'})}
  if(!authed(req)){if(u.pathname.startsWith('/api/'))return send(res,401,{error:'login'});
    res.writeHead(200,{'Content-Type':'text/html','Cache-Control':'no-store'});return res.end(LOGIN)}
  if(u.pathname==='/logout'&&req.method==='POST'){const lm=(req.headers.cookie||'').match(/urnet_sess=([a-f0-9]{64})/);if(lm)sessions.delete(lm[1]);res.writeHead(200,{'Set-Cookie':'urnet_sess=; HttpOnly; Path=/; Max-Age=0','Content-Type':'application/json'});return res.end('{"ok":true}')}
  if(u.pathname==='/'){res.writeHead(200,{'Content-Type':'text/html','Cache-Control':'no-store'});return res.end(PAGE)}
  if(u.pathname==='/api/countries')return send(res,200,{countries:await countries()});
  if(u.pathname==='/api/accounts'&&req.method==='GET'){const out=[];
    for(const a of state.accounts){const[st,info]=await Promise.all([status(a),accountInfo(a)]);
      out.push({...a,status:st.split('|')[0],startedAt:st.split('|')[1]||null,hasJwt:!!jwtOf(a),info})}
    return send(res,200,{accounts:out})}
  if(u.pathname==='/api/accounts'&&req.method==='POST'){const b=await body(req);
    if(!Number.isInteger(b.port)||b.port<1024||b.port>65535||b.port==+(process.env.PORT||24629)||state.accounts.some(a=>a.port===b.port))return send(res,400,{error:'port invalid/taken'});
    if(b.country){const cs=await countries();if(!cs.some(x=>x.name===b.country))return send(res,400,{error:'unknown country'})}
    const a={id:crypto.randomBytes(8).toString('hex'),name:String(b.name||'account').slice(0,40),port:b.port,country:b.country||'',socksUser:'foxy',socksPass:Array.from(crypto.randomBytes(16),b=>'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'[b%56]).join('')};
    state.accounts.push(a);save();return send(res,200,a)}
  const m=u.pathname.match(/^\/api\/accounts\/([\w-]+)\/(\w+)$/);
  if(m){if(req.method!=='POST')return send(res,405,{error:'POST only'});const a=state.accounts.find(x=>x.id===m[1]);if(!a)return send(res,404,{error:'not found'});
    try{
      if(m[2]==='start'){await start(a);return send(res,200,{ok:true})}
      if(m[2]==='stop'){await stop(a);return send(res,200,{ok:true})}
      if(m[2]==='test')return send(res,200,await testExit(a));
      if(m[2]==='country'){const b=await body(req);const cs=await countries();if(b.country&&!cs.some(x=>x.name===b.country))return send(res,400,{error:'unknown country'});a.country=b.country||'';save();await start(a);return send(res,200,{ok:true})}
      if(m[2]==='auth'){const b=await body(req);
        const r=await fetch('https://api.bringyour.com/auth/code-login',{signal:AbortSignal.timeout(10000),method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({auth_code:(b.code||'').trim()})});
        const j=await r.json();if(!j.by_jwt)return send(res,400,{error:'auth code rejected/expired'});
        const dir=path.join(DATA,'accounts',a.id);fs.mkdirSync(dir,{recursive:true});
        try{fs.chmodSync(dir,0o700)}catch(e){}fs.writeFileSync(path.join(dir,'jwt'),j.by_jwt,{mode:0o600});try{fs.chmodSync(path.join(dir,'jwt'),0o600)}catch(e){}delete cache[a.id];
        await start(a);return send(res,200,{ok:true})}
    }catch(e){return send(res,500,{error:e.message})}}
  const d=u.pathname.match(/^\/api\/accounts\/([\w-]+)$/);
  if(d&&req.method==='DELETE'){const a=state.accounts.find(x=>x.id===d[1]);
    if(a){await stop(a);state.accounts=state.accounts.filter(x=>x.id!==a.id);save();try{fs.rmSync(path.join(DATA,'accounts',a.id),{recursive:true,force:true})}catch(e){}delete cache[a.id];delete fails[a.id]}return send(res,200,{ok:true})}
  send(res,404,{error:'not found'});
}catch(e){console.error(e);try{send(res,500,{error:'internal'})}catch(_){}}}).listen(process.env.PORT||24629,()=>console.log('dashboard on',process.env.PORT||24629));
