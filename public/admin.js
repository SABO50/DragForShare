const $ = id => document.getElementById(id);
const loginCard = $('loginCard'), dashboard = $('dashboard');
async function api(url, options={}) {
  const response = await fetch(url, { credentials:'same-origin', headers:{'Content-Type':'application/json', ...(options.headers||{})}, ...options });
  const data = await response.json().catch(()=>({}));
  if (!response.ok) throw new Error(data.error || 'Request failed');
  return data;
}
function size(bytes){ if(bytes<1024)return `${bytes} B`; if(bytes<1048576)return `${(bytes/1024).toFixed(1)} KB`; return `${(bytes/1048576).toFixed(1)} MB`; }
function date(value){ return new Date(value).toLocaleString(); }
async function load(){
  const d = await api('/api/admin/overview');
  $('networks').textContent=d.networks; $('devices').textContent=d.connectedDevices; $('files').textContent=d.files; $('messages').textContent=d.messages; $('storage').textContent=size(d.storageBytes);
  $('fileRows').replaceChildren();
  for(const f of d.recentFiles){const tr=document.createElement('tr'); for(const value of [f.originalName,size(f.size),f.network,date(f.createdAt)]){const td=document.createElement('td');td.textContent=value;tr.append(td);} const td=document.createElement('td');const btn=document.createElement('button');btn.textContent='Delete';btn.onclick=async()=>{if(confirm(`Delete ${f.originalName}?`)){await api(`/api/admin/files/${encodeURIComponent(f.id)}`,{method:'DELETE'});load();}};td.append(btn);tr.append(td);$('fileRows').append(tr);}
  $('messageRows').replaceChildren();
  for(const m of d.recentMessages){const tr=document.createElement('tr');for(const value of [m.text,m.network,date(m.createdAt)]){const td=document.createElement('td');td.textContent=value;tr.append(td);}const td=document.createElement('td');const btn=document.createElement('button');btn.textContent='Delete';btn.onclick=async()=>{if(confirm('Delete this message?')){await api(`/api/admin/messages/${encodeURIComponent(m.id)}`,{method:'DELETE'});load();}};td.append(btn);tr.append(td);$('messageRows').append(tr);}
  loginCard.classList.add('admin-hidden');dashboard.classList.remove('admin-hidden');
}
$('loginForm').addEventListener('submit',async e=>{e.preventDefault();$('loginError').textContent='';try{await api('/api/admin/login',{method:'POST',body:JSON.stringify({password:$('password').value})});$('password').value='';await load();}catch(err){$('loginError').textContent=err.message;}});
$('refresh').onclick=()=>load().catch(err=>alert(err.message));
$('logout').onclick=async()=>{try{await api('/api/admin/logout',{method:'POST'});}finally{dashboard.classList.add('admin-hidden');loginCard.classList.remove('admin-hidden');}};
load().catch(()=>{});
