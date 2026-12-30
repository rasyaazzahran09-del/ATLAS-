// Self-contained web dashboard (inline CSS/JS, no external assets, no emoji).
// Served at GET / by `atlascode serve`. All data/actions go through the JSON API
// with relative URLs, so it works behind the Arena preview proxy as well.

export const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Atlascode Dashboard</title>
<style>
:root{--bg:#0b0e13;--panel:#12161f;--panel2:#171c28;--line:#232a3a;--text:#e6eaf2;--dim:#8b94a7;--accent:#7c6cff;--ok:#3fb97f;--warn:#e0a53c;--bad:#e05c5c}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--text)}
header{display:flex;align-items:center;gap:12px;padding:10px 14px;border-bottom:1px solid var(--line);position:sticky;top:0;background:var(--bg);z-index:5;flex-wrap:wrap}
.brand{font-weight:700;letter-spacing:.04em}.brand span{color:var(--accent)}
nav{display:flex;gap:6px;flex-wrap:wrap}nav button{background:none;border:1px solid transparent;color:var(--dim);padding:6px 10px;border-radius:8px;cursor:pointer;font-size:13px}
nav button.active{color:var(--text);border-color:var(--line);background:var(--panel2)}
main{padding:14px;max-width:1100px;margin:0 auto}
input,select,textarea{background:var(--panel);border:1px solid var(--line);color:var(--text);border-radius:8px;padding:8px 10px;font-size:14px}
button{background:var(--panel2);border:1px solid var(--line);color:var(--text);border-radius:8px;padding:7px 12px;cursor:pointer;font-size:13px}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
button.danger{border-color:#5a2b2b;color:#ffb4b4}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px;margin-bottom:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}
.stat .n{font-size:22px;font-weight:700}.stat .l{color:var(--dim);font-size:12px;text-transform:uppercase;letter-spacing:.06em}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{padding:7px 8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;word-break:break-all}
.dim{color:var(--dim)}.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}
.pill{display:inline-block;padding:1px 8px;border-radius:999px;border:1px solid var(--line);font-size:12px}
.pill.high,.pill.critical{border-color:#7a3b3b;color:#ffb4b4}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.log{background:#0a0d12;border:1px solid var(--line);border-radius:10px;padding:10px;height:320px;overflow:auto;white-space:pre-wrap;font-family:ui-monospace,Menlo,monospace;font-size:12px}
.hidden{display:none}
#chatlog{min-height:220px}
@media (max-width:640px){main{padding:10px}td,th{padding:6px 4px}}
</style>
</head>
<body>
<header>
  <div class="brand">ZEL<span>CODE</span></div>
  <nav id="tabs"></nav>
  <span style="flex:1"></span>
  <input id="token" type="password" placeholder="Server token (if set)" style="width:190px">
</header>
<main>
  <section id="page-overview">
    <div class="grid" id="stats"></div>
    <div class="card"><h3 style="margin-top:0">Upload files</h3>
      <div class="row"><input id="up-file" type="file" multiple><label class="dim"><input type="checkbox" id="up-extract" checked> extract .zip</label><button id="up-send" class="primary">Upload</button></div>
      <p class="dim">Files land in uploads/ in the agent workspace; .zip archives are extracted automatically (same as the /upload slash command in the REPL).</p>
      <div class="log hidden" id="up-result"></div>
    </div>
    <div class="card"><h3 style="margin-top:0">Live events</h3><div class="log" id="live"></div></div>
  </section>
  <section id="page-chat" class="hidden">
    <div class="card">
      <div class="row"><input id="chat-session" placeholder="Session ID (blank = new)" style="flex:1;min-width:160px">
      <select id="chat-agent"><option value="build">build</option><option value="plan">plan</option></select>
      <label class="dim"><input type="checkbox" id="chat-yolo"> yolo</label></div>
      <div class="log" id="chatlog" style="margin-top:10px"></div>
      <div class="row" style="margin-top:10px"><textarea id="chat-input" rows="2" placeholder="Ask the agent to inspect, plan or change code..." style="flex:1"></textarea><button id="chat-send" class="primary">Send</button></div>
    </div>
  </section>
  <section id="page-sessions" class="hidden"><div class="card"><div class="row"><input id="sess-q" placeholder="Search sessions"><button id="sess-search">Search</button><button id="sess-reload">Refresh</button></div><div id="sessions" style="margin-top:10px"></div></div></section>
  <section id="page-providers" class="hidden"><div class="card"><h3 style="margin-top:0">Providers</h3><div id="providers"></div></div>
  <div class="card"><h3 style="margin-top:0">Add / update provider</h3>
    <div class="row"><input id="p-id" placeholder="id (e.g. openai)"><input id="p-base" placeholder="Base URL" style="flex:1;min-width:180px">
    <select id="p-type"><option value="openai">openai-compat</option><option value="anthropic">anthropic</option><option value="gemini">gemini</option><option value="ollama">ollama</option></select>
    <input id="p-key" type="password" placeholder="API key"><input id="p-model" placeholder="Default model"><button id="p-save" class="primary">Save</button></div>
    <p class="dim">Keys are stored in ~/.atlascode/auth.json (0600) and never shown back in full.</p></div></section>
  <section id="page-approvals" class="hidden"><div class="card"><h3 style="margin-top:0">Approval gateway</h3><div id="approvals"></div></div></section>
  <section id="page-agents" class="hidden"><div class="card"><h3 style="margin-top:0">Agents</h3><div id="agents"></div></div>
  <div class="card"><h3 style="margin-top:0">Skills</h3><div id="skills"></div></div></section>
  <section id="page-system" class="hidden">
    <div class="card"><h3 style="margin-top:0">MCP servers</h3><div id="mcp"></div></div>
    <div class="card"><h3 style="margin-top:0">Tools</h3><div id="tools"></div></div>
    <div class="card"><h3 style="margin-top:0">Sandbox &amp; security</h3><div id="sandbox"></div></div>
    <div class="card"><h3 style="margin-top:0">Audit log</h3><div class="log" id="audit"></div></div>
  </section>
</main>
<script>
var PAGES=["overview","chat","sessions","providers","approvals","agents","system"];
var LABELS={overview:"Overview",chat:"Chat",sessions:"Sessions",providers:"Providers",approvals:"Approvals",agents:"Agents & Skills",system:"System"};
var tabs=document.getElementById("tabs");
PAGES.forEach(function(p){var b=document.createElement("button");b.textContent=LABELS[p];b.dataset.page=p;b.onclick=function(){show(p)};tabs.appendChild(b)});
function show(p){PAGES.forEach(function(x){document.getElementById("page-"+x).classList.toggle("hidden",x!==p)});var bs=tabs.children;for(var i=0;i<bs.length;i++)bs[i].classList.toggle("active",bs[i].dataset.page===p);if(p==="providers")loadProviders();if(p==="sessions")loadSessions();if(p==="approvals")loadApprovals();if(p==="agents")loadAgents();if(p==="system")loadSystem();if(p==="overview")loadOverview()}
function authHeaders(extra){var t=document.getElementById("token").value.trim();var h=extra||{};if(t)h["Authorization"]="Bearer "+t;return h}
function api(path,opts){opts=opts||{};opts.headers=authHeaders(opts.headers||{});return fetch(path,opts).then(function(r){return r.json().catch(function(){return{error:"non-JSON response "+r.status}}).then(function(j){if(!r.ok&&!j.error)j.error="HTTP "+r.status;return j})})}
function esc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")}
function stat(n,l){return '<div class="card stat"><div class="n">'+esc(n)+'</div><div class="l">'+esc(l)+'</div></div>'}
function loadOverview(){api("/api/status").then(function(s){document.getElementById("stats").innerHTML=stat(s.sessions||0,"Sessions")+stat(s.providers||0,"Providers")+stat(s.pendingApprovals||0,"Pending approvals")+stat(s.agent||"-","Agent")+stat((s.sandbox&&s.sandbox.backend)||"-","Sandbox")})}
function loadSessions(q){var url=q?"/api/sessions/search?q="+encodeURIComponent(q):"/api/sessions";api(url).then(function(list){var el=document.getElementById("sessions");if(!Array.isArray(list)||!list.length){el.innerHTML='<p class="dim">No sessions.</p>';return}el.innerHTML="<table><tr><th></th><th>Title</th><th>Model</th><th>Messages</th><th>Updated</th></tr>"+list.map(function(s){return "<tr><td class='mono'>"+esc(s.id)+"</td><td>"+esc(s.title||"(untitled)")+"</td><td>"+esc(s.model)+"</td><td>"+s.messages+"</td><td>"+new Date(s.updatedAt).toLocaleString()+"</td></tr>"}).join("")+"</table>"})}
document.getElementById("sess-reload").onclick=function(){loadSessions()};
document.getElementById("sess-search").onclick=function(){loadSessions(document.getElementById("sess-q").value)};
function loadProviders(){api("/api/providers").then(function(list){var el=document.getElementById("providers");if(!Array.isArray(list)){el.innerHTML='<p class="bad">'+esc(list.error||"failed")+'</p>';return}el.innerHTML="<table><tr><th>Provider</th><th>Type</th><th>Base URL</th><th>Key</th><th>Default model</th><th>Circuit</th><th></th></tr>"+list.map(function(p){return "<tr><td><b>"+esc(p.id)+"</b></td><td>"+esc(p.apiType)+"</td><td class='mono'>"+esc(p.baseUrl)+"</td><td>"+esc(p.apiKeyMasked)+"</td><td>"+esc(p.defaultModel||"-")+"</td><td>"+esc(p.circuit)+"</td><td><button data-test='"+esc(p.id)+"'>Test</button> <button data-def='"+esc(p.id)+"'>Default</button></td></tr>"}).join("")+"</table>";el.querySelectorAll("[data-test]").forEach(function(b){b.onclick=function(){b.textContent="Testing...";api("/api/providers/"+b.dataset.test+"/test",{method:"POST"}).then(function(r){b.textContent=r.ok?"OK "+r.latencyMs+"ms":"Failed";loadProviders()})}});el.querySelectorAll("[data-def]").forEach(function(b){b.onclick=function(){api("/api/providers/default",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({provider:b.dataset.def})}).then(loadProviders)}})})}
document.getElementById("p-save").onclick=function(){var body={id:document.getElementById("p-id").value.trim(),baseUrl:document.getElementById("p-base").value.trim(),apiType:document.getElementById("p-type").value,apiKey:document.getElementById("p-key").value.trim(),model:document.getElementById("p-model").value.trim()};api("/api/providers",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}).then(function(r){loadProviders();document.getElementById("p-key").value=""})};
function loadApprovals(){api("/api/approvals").then(function(list){var el=document.getElementById("approvals");if(!Array.isArray(list)||!list.length){el.innerHTML='<p class="dim">No pending approvals.</p>';return}el.innerHTML=list.map(function(a){return '<div class="card" style="margin:8px 0"><div class="row"><b>'+esc(a.tool)+'</b><span class="pill '+esc(a.risk)+'">'+esc(a.risk)+'</span><span class="pill">'+esc(a.category)+'</span><span class="dim">'+esc(new Date(a.requestedAt).toLocaleTimeString())+' agent='+esc(a.agent||"?")+'</span></div><div style="margin:6px 0">'+esc(a.description)+'</div><div class="mono dim">'+esc(a.command||a.target||"")+'</div><div class="dim">'+esc(a.reason||"")+'</div><div class="row" style="margin-top:8px"><button data-act="approve_once" data-id="'+a.id+'">Approve once</button><button data-act="approve_session" data-id="'+a.id+'">Approve session</button><button data-act="always_allow" data-id="'+a.id+'">Always allow</button><button class="danger" data-act="reject" data-id="'+a.id+'">Reject</button></div></div>'}).join("");el.querySelectorAll("[data-act]").forEach(function(b){b.onclick=function(){api("/api/approvals/"+b.dataset.id+"/respond",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({outcome:b.dataset.act})}).then(loadApprovals)}})})}
function loadAgents(){api("/api/agents").then(function(list){document.getElementById("agents").innerHTML=Array.isArray(list)?"<table>"+list.map(function(a){return "<tr><td><b>"+esc(a.name)+"</b> <span class='pill'>"+esc(a.mode)+"</span></td><td>"+esc(a.description)+"</td><td>"+esc(a.model||"")+"</td></tr>"}).join("")+"</table>":"<p class='bad'>failed</p>"}) ;api("/api/skills").then(function(list){document.getElementById("skills").innerHTML=Array.isArray(list)&&list.length?list.map(function(s){return "<div><b>"+esc(s.name)+"</b> <span class='dim'>["+esc(s.scope)+"]</span> "+esc(s.description)+"</div>"}).join(""):'<p class="dim">No skills found.</p>'})}
function loadSystem(){api("/api/mcp").then(function(m){document.getElementById("mcp").innerHTML=Array.isArray(m)&&m.length?m.map(function(c){return "<div><b>"+esc(c.name)+"</b> "+esc(c.status)+" — tools: "+esc((c.tools||[]).join(", ")||"(none)")+"</div>"}).join(""):'<p class="dim">No MCP servers.</p>'});
api("/api/tools").then(function(list){document.getElementById("tools").innerHTML=Array.isArray(list)?"<table>"+list.map(function(t){return "<tr><td class='mono'>"+esc(t.name)+"</td><td>"+esc(t.category)+"</td><td>"+esc(t.readOnly?"read-only":"mutating")+"</td></tr>"}).join("")+"</table>":""});
api("/api/sandbox").then(function(s){document.getElementById("sandbox").innerHTML="<p>Backend: <b>"+esc(s.backend)+"</b> full isolation: <b>"+(s.fullIsolation?"yes":"no")+"</b></p><p class='dim'>"+esc(s.detail||"")+"</p>"});
api("/api/audit?limit=80").then(function(list){document.getElementById("audit").textContent=Array.isArray(list)?list.map(function(a){return new Date(a.at).toLocaleTimeString()+" "+a.kind+" "+(a.tool||"")+" "+(a.outcome||"")+" "+(a.detail||"")}).join("\\n"):""})}
var live=document.getElementById("live");
try{var es=new EventSource("/api/events");es.onmessage=function(ev){try{var j=JSON.parse(ev.data);live.textContent+=JSON.stringify(j)+"\\n";live.scrollTop=live.scrollHeight}catch(e){}}}catch(e){}
document.getElementById("chat-send").onclick=function(){
var prompt=document.getElementById("chat-input").value.trim();if(!prompt)return;
var log=document.getElementById("chatlog");log.textContent+="\\n> "+prompt+"\\n";
var body={prompt:prompt,agent:document.getElementById("chat-agent").value,yolo:document.getElementById("chat-yolo").checked,stream:true};
var sid=document.getElementById("chat-session").value.trim();if(sid)body.session_id=sid;
fetch("/api/turn",{method:"POST",headers:authHeaders({"content-type":"application/json"}),body:JSON.stringify(body)}).then(function(r){
var reader=r.body.getReader();var dec=new TextDecoder();var buf="";
function pump(){return reader.read().then(function(res){if(res.done)return;buf+=dec.decode(res.value,{stream:true});var parts=buf.split("\\n\\n");buf=parts.pop();parts.forEach(function(part){var line=part.trim();if(!line.startsWith("data:"))return;var data=line.slice(5).trim();if(data==="[DONE]")return;try{var j=JSON.parse(data);if(j.type==="assistant_delta")log.textContent+=j.text;else if(j.type==="tool_start")log.textContent+="\\n[tool] "+j.description+"\\n";else if(j.type==="approval_requested")log.textContent+="\\n[approval pending in Approvals tab]\\n";else if(j.type==="provider_fallback")log.textContent+="\\n[provider fallback: "+j.info.fromProvider+" -> "+(j.info.toProvider||"?")+": "+j.info.reason+"]\\n";else if(j.type==="error")log.textContent+="\\n[error] "+j.message+"\\n";else if(j.type==="start"&&j.session_id){document.getElementById("chat-session").value=j.session_id}log.scrollTop=log.scrollHeight}catch(e){}});return pump()})}
return pump()})};
document.getElementById("up-send").onclick=function(){
var files=document.getElementById("up-file").files;if(!files.length)return;
var fd=new FormData();for(var i=0;i<files.length;i++)fd.append("file",files[i]);
var res=document.getElementById("up-result");res.classList.remove("hidden");res.textContent="Uploading...";
fetch("/api/upload"+(document.getElementById("up-extract").checked?"":"?extract=0"),{method:"POST",headers:authHeaders(),body:fd}).then(function(r){return r.json()}).then(function(j){
if(j.error){res.textContent="Error: "+j.error;return}
var out=(j.files||[]).map(function(f){var lines="saved "+f.saved+" ("+f.size+" bytes)";if(f.extracted&&f.extracted.length)lines+="\\n  extracted "+f.extracted.length+" file(s):\\n  "+f.extracted.slice(0,30).join("\\n  ");if(f.skipped&&f.skipped.length)lines+="\\n  skipped: "+f.skipped.join(", ");return lines}).join("\\n\\n");
res.textContent=out||"uploaded"}).catch(function(e){res.textContent="upload failed: "+String(e)})};
show("overview");loadOverview();setInterval(function(){loadApprovals()},4000);
</script>
</body>
</html>`;
