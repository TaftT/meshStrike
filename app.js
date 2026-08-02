const {
  createApp
}=Vue;

// Meshtastic SDK modules are loaded only when a real node connects.
let MeshDevice=null, TransportWebBluetooth=null;

// Load the Bluetooth transport lazily so demo mode can run without it.
async function loadMeshtasticModules() {
  if(MeshDevice && TransportWebBluetooth) return;
  const [core, transport] = await Promise.all([ import("https://esm.sh/jsr/@meshtastic/core@2.6.6"), import("https://esm.sh/jsr/@meshtastic/transport-web-bluetooth@0.1.2") ]);
  MeshDevice = core.MeshDevice;
  TransportWebBluetooth = transport.TransportWebBluetooth;
} 
// Welcome-modal persistence helpers.
function getCookie(name) {
  const prefix=name+'=';
  const row=document.cookie.split('; ').find(item=>item.startsWith(prefix));
  return row ? decodeURIComponent(row.slice(prefix.length)) : null;
} function setCookie(name, value, days) {
  const expires = new Date(Date.now() + days*864e5).toUTCString();
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${name}=${encodeURIComponent(value)}; Expires=${expires}; Max-Age=${days*86400}; Path=/; SameSite=Lax${secure}`;
} function welcomeDismissed() {
  if(getCookie('meshstrike-welcome-dismissed')==='true') return true;
  try {
    const saved=JSON.parse(localStorage.getItem('meshstrike-welcome-dismissed')||'null');
    if(saved?.value===true && Number(saved.expiresAt)>Date.now()) return true;
    if(saved) localStorage.removeItem('meshstrike-welcome-dismissed');
  }catch {
  } return false;
} function saveWelcomeDismissal(days=90) {
  setCookie('meshstrike-welcome-dismissed', 'true', days);
  try {
    localStorage.setItem('meshstrike-welcome-dismissed', JSON.stringify( {
      value:true, expiresAt:Date.now()+days*864e5
    }))
  }catch {
  }
} 
// Compact MeshStrike packet protocol and general utilities.
const APP='MS1', MAX_CHARS=200, BOARD=64;
const now=()=>Date.now();
const uid=(n=6)=>Math.random().toString(36).slice(2, 2+n).toUpperCase();
const u32=n=>Number(n)>>>0;
const parseNodeNum=v=> {
  if(v==null)return null;
  if(typeof v==='number'&&Number.isFinite(v))return u32(v);
  if(typeof v==='string') {
    const raw=v.trim();
    if(!raw)return null;
    if(raw.startsWith('!')) {
      const hex=parseInt(raw.slice(1), 16);
      if(Number.isFinite(hex))return u32(hex)
    }
    const n=Number(raw);
    if(Number.isFinite(n))return u32(n)
  }
  return null
};
const fmtTime=t=>t?new Date(t).toLocaleString():'Unknown';
const formatPercent=v=>v==null||v===''?'Unknown':Number.isFinite(Number(v))?`${Math.round(Number(v))}%`:'Unknown';
const cellCode=i=>Number(i).toString(36);
const parseCell=s=>parseInt(s, 36);
const encodeCells=a=>a.map(cellCode).join('.');
const decodeCells=s=>s?String(s).split('.').map(parseCell).filter(n=>n>=0&&n<64):[];
const neighbors=i=> {
  const r=Math.floor(i/8), c=i%8, a=[];
  for(let dr=-1;
  dr<=1;
  dr++)for(let dc=-1;
  dc<=1;
  dc++) {
    if(!dr&&!dc)continue;
    const rr=r+dr, cc=c+dc;
    if(rr>=0&&rr<8&&cc>=0&&cc<8)a.push(rr*8+cc)
  }return a
};
const contiguous=cells=> {
  if(!cells.length)return false;
  const set=new Set(cells), seen=new Set([cells[0]]), q=[cells[0]];
  while(q.length) {
    const x=q.shift();
    for(const n of neighbors(x))if(set.has(n)&&!seen.has(n)) {
      seen.add(n);
      q.push(n)
    }
  }return seen.size===set.size
};

// Encode and decode machine-readable messages sent over Meshtastic.
const Protocol= {
  encode(e) {
    const p=[APP, e.game, e.seq.toString(36), e.type];
    if(e.payload!==undefined&&e.payload!=='')p.push(String(e.payload));
    const text=p.join('|');
    if(text.length>MAX_CHARS)throw new Error(`Packet is ${text.length}/${MAX_CHARS} characters`);
    return text
  }, decode(text) {
    if(typeof text!=='string')return null;
    const start=text.indexOf(APP+'|');
    if(start<0)return null;
    const machine=text.slice(start).trim().split(/\r?\n/)[0];
    const [app, game, seq, type, ...rest]=machine.split('|');
    const n=parseInt(seq, 36);
    if(!game||!Number.isFinite(n)||!type)return null;
    return {
      app, game, seq:n, type, payload:rest.join('|'), raw:text, machine
    }
  }
};

// Battle state helpers.
function blankBattle(o= {
}) {
  return {
    id:o.id||uid(), ownerKey:o.ownerKey||null, opponentNum:u32(o.opponentNum||0), opponentName:o.opponentName||'Unknown node', role:o.role||'P1', shapeSize:o.shapeSize||0, localShape:[], locked:false, status:o.status||'draft', events:[], pendingTargets:[], createdAt:now(), updatedAt:now(), winner:null, lastError:'', messageStatus:'', remoteLastSeen:0, recoveryTimer:null
  }
} function isControlType(type) {
  return type==='RS'||type==='RI'
} function eventBySeq(b, seq, includeControl=false) {
  const source=includeControl?b.events:b.events.filter(e=>!isControlType(e.type));
  return source.find(e=>e.seq===seq)
} function ordered(b, includeControl=false) {
  const source=includeControl?b.events:b.events.filter(e=>!isControlType(e.type));
  return [...source].sort((a, c)=>a.seq-c.seq)
} function nextSeq(b) {
  const es=ordered(b);
  let n=0;
  for(const e of es) {
    if(e.seq===n)n++;
    else if(e.seq>n)break
  }return n
} function nextControlSeq(b) {
  const CONTROL_SEQ_BASE=0x100000;
  const controls=ordered(b, true)
    .filter(e=>isControlType(e.type)||e.type==='D')
    .map(e=>Number(e.seq))
    .filter(n=>Number.isFinite(n)&&n>=CONTROL_SEQ_BASE);
  if(!controls.length)return CONTROL_SEQ_BASE;
  return Math.max(...controls)+1
} function attacks(b) {
  return ordered(b).filter(e=>e.type==='T')
} function outcomes(b) {
  return ordered(b).filter(e=>e.type==='O')
} function attackerFor(b, attack) {
  const list=attacks(b);
  const index=list.findIndex(e=>e.seq===attack.seq);
  return index%2===0?'P2':'P1'
} function stateOf(b) {
  const es=ordered(b), invite=es.find(e=>e.type==='I'), declined=es.some(e=>e.type==='D'), attackList=attacks(b);
  const accepted=attackList.length>0;
  const size=Number(invite?.payload)||b.shapeSize||0;
  let p1Hits=0, p2Hits=0;
  const outMap=new Map();
  for(const e of es)if(e.type==='O') {
    const [attackSeqRaw, maskRaw]=e.payload.split('.');
    const attackSeq=parseInt(attackSeqRaw, 36), mask=parseInt(maskRaw, 36)||0;
    const attack=eventBySeq(b, attackSeq);
    if(!attack)continue;
    const hits=[0, 1, 2].filter(i=>mask&(1<<i)).length;
    outMap.set(attackSeq, {
      mask, hits
    });
    const attacker=attackerFor(b, attack);
    if(attacker==='P1')p2Hits+=hits;
    else p1Hits+=hits
  } const expected=nextSeq(b);
  let phase='waiting';
  let actor=null;
  const lastAttack=attackList[attackList.length-1];
  const lastAttackNeedsOutcome=lastAttack&&!outMap.has(lastAttack.seq);
  if(declined)phase='declined';
  else if(size&&p1Hits>=size) {
    phase='finished';
    actor='P1'
  }else if(size&&p2Hits>=size) {
    phase='finished';
    actor='P2'
  }else if(!invite)phase='draft';
  else if(!accepted) {
    phase='invited';
    actor='P2'
  }else if(lastAttackNeedsOutcome) {
    phase='outcome';
    actor=attackerFor(b, lastAttack)==='P1'?'P2':'P1'
  }else {
    phase='attack';
    actor=attackList.length%2===0?'P2':'P1'
  } return {
    size, accepted, declined, p1Hits, p2Hits, expected, phase, actor, outMap, winner:phase==='finished'?(p1Hits>=size?'P2':'P1'):null
  };
} 
// Main Vue application.
createApp( {
  template:`<div class="app">
    <header class="header"><button v-if="page==='arena'" class="icon-btn" @click="leaveArena">←</button><div class="logo">MS</div><div><div class="title">MeshStrike</div><div class="subtitle">CYBERPUNK MESH COMBAT</div></div><div class="spacer"></div><button class="icon-btn" @click="downloadState" title="Download data">⇩</button></header>
    <main class="main">
     <div v-if="page!=='arena'" class="desktop-dashboard">
     <section :class="{'mobile-page-hidden':page!=='node'}">
      <div class="hero"><div class="eyebrow">Operator console</div><h1>My Node</h1></div>
        <div class="card"><h2>{{connected?'Connected Node':'No Node Connected'}}</h2><div v-if="connected"><div class="node-name">{{myNodeDetails.longName||myNodeName}}</div><div class="node-meta">{{myNodeDetails.shortName||'—'}} · {{nodeId(myNodeNum)}} · {{myNodeNum??'Unknown number'}}</div><div class="detail-grid" style="margin-top:14px"><div class="detail-item"><span>Connection</span><strong>{{connectionStage}}</strong></div><div class="detail-item"><span>Nodes loaded</span><strong>{{nodes.length}}</strong></div><div class="detail-item"><span>Hardware</span><strong>{{myNodeDetails.hardware||'Unknown'}}</strong></div><div class="detail-item"><span>Role</span><strong>{{myNodeDetails.role||'Unknown'}}</strong></div><div class="detail-item"><span>Battery</span><strong>{{formatBattery(myNodeDetails)}}</strong></div><div class="detail-item"><span>Channel</span><strong>{{myNodeDetails.channel??'Unknown'}}</strong></div><div class="detail-item"><span>Air util</span><strong>{{myNodeDetails.airUtil==null&&myNodeDetails.channelUtil==null?'Unknown':Math.round(Number(myNodeDetails.airUtil??myNodeDetails.channelUtil)) + '%'}}</strong></div><div class="detail-item"><span>Last heard</span><strong>{{myNodeDetails.lastSeen?relative(myNodeDetails.lastSeen):'Now'}}</strong></div></div></div><p v-else class="muted">Connect a Meshtastic node with Web Bluetooth, or enter demo mode.</p><div class="arena-actions" style="justify-content:flex-start;margin-top:14px"><button v-if="!connected" class="btn primary" @click="connect" :disabled="connecting">{{connecting ? connectionStage + ' · ' + realNodesReceived + ' nodes' : 'Connect Node'}}</button><button v-if="!connected" class="btn pink" @click="startDemo" :disabled="connecting">Demo Mode</button><button v-if="connected" class="btn danger" @click="disconnect">Disconnect · {{nodes.length}} nodes</button></div></div>
      <div class="grid cols-4" style="margin-top:14px"><div class="metric"><span>Victories</span><strong>{{profile.wins}}</strong></div><div class="metric"><span>Losses</span><strong>{{profile.losses}}</strong></div><div class="metric"><span>Messages sent</span><strong>{{messagesSentSinceConnect}}</strong></div><div class="metric"><span>Messages received</span><strong>{{messagesReceivedSinceConnect}}</strong></div></div>
      <div class="card activity-card" style="margin-top:14px"><h2>Activity</h2><div class="activity-list"><div v-if="!activity.length" class="empty">No activity yet.</div><div v-for="a in activity" :key="a.id" class="activity-row"><div class="node-avatar">{{a.kind}}</div><div class="node-main"><div>{{a.text}}</div><div class="node-meta">{{fmt(a.at)}}</div></div></div></div></div>
      <details class="card" style="margin-top:14px"><summary>Developer diagnostics</summary><div class="arena-actions" style="justify-content:flex-start;margin:12px 0"><button class="btn" @click="logs=[]">Clear</button><button class="btn" @click="copyLogs">Copy</button></div><div class="logs"><div v-for="l in logs" :key="l.id" class="log-line">[{{new Date(l.at).toLocaleTimeString()}}] {{l.text}}<span v-if="l.data"> {{safeJson(l.data)}}</span></div></div><h3 style="margin-top:14px">Raw state</h3><div class="logs">{{safeJson({connected,myNodeNum,messagesSentSinceConnect,messagesReceivedSinceConnect,nodes,battles})}}</div></details>
      <div class="footer">
    <a href="https://topedgedev.com" target="_blank" rel="noopener noreferrer" class="footer-link">
      <img src="https://topedgedev.com/topedgedevlogolight.png" alt="TopEdge Dev Logo" class="footer-logo" />
      <span>Built by TopEdge Dev V1.1.8</span>
    </a>
  </div>
     </section>

     <section :class="{'mobile-page-hidden':page!=='nodes'}">
      <template v-if="connected">
       <div class="hero"><div class="eyebrow">Mesh contacts</div><h1>Nodes</h1></div>
       <div class="grid cols-4"><div v-for="m in nodeMetrics" :key="m.key" class="metric" :class="{active:nodeFilter===m.key}" @click="nodeFilter=m.key"><span>{{m.label}}</span><strong>{{m.value}}</strong></div></div>
        <div class="card" style="margin-top:14px"><input class="search" v-model="search" placeholder="Search short name, long name, node ID…"><div v-if="!pagedNodes.length" class="empty">No matching nodes.</div><div v-for="n in pagedNodes" :key="n.num" class="node-row clickable" @click="viewNode(n)"><div class="node-avatar">{{initials(n.shortName||n.name)}}</div><div class="node-main"><div class="node-name">{{n.name}} <span v-if="n.shortName" class="muted">· {{n.shortName}}</span></div><div class="node-meta">{{nodeId(n.num)}} · Seen {{relative(n.lastSeen)}} · Ch {{n.channel??'Unknown'}} · Air {{n.airUtil==null&&n.channelUtil==null?'Unknown':Math.round(Number(n.airUtil??n.channelUtil)) + '%'}}</div><span v-if="battleBadge(n)" class="badge" :class="battleBadge(n).class">{{battleBadge(n).text}}</span></div><button class="btn favorite-btn" :class="{active:isFavorite(n)}" @click.stop="toggleFavorite(n)" :title="isFavorite(n)?'Remove favorite':'Add favorite'">{{isFavorite(n)?'★':'☆'}}</button><button class="btn primary" @click.stop="inviteNode(n)">Invite</button></div><div class="pager"><button class="btn" @click="nodePage--" :disabled="nodePage<=1">←</button><span>{{nodePage}} / {{nodePages}}</span><button class="btn" @click="nodePage++" :disabled="nodePage>=nodePages">→</button></div></div>
      </template>
      <template v-else><div class="hero"><div class="eyebrow">Training simulation</div><h1>How to Play</h1></div><div class="demo-banner">Connect a node for real mesh play. The interactive demo uses simulated packets.</div><div class="grid cols-2"><div class="card rules"><h2>Rules</h2><ol><li>Invite a node and build one connected shape of 2–24 squares.</li><li>Your opponent builds a shape with the same number of squares.</li><li>Each attack targets exactly three squares.</li><li>The defender returns only hit or miss outcomes.</li><li>Destroy every square to win.</li></ol><button class="btn pink" @click="startDemo">Launch Interactive Demo</button></div><div class="card"><h2>Protocol Preview</h2><p class="muted">Compact event packets stay well below 200 characters.</p><div class="protocol">MS1|A7Q2XZ|0|I|12<br>MS1|A7Q2XZ|1|A<br>MS1|A7Q2XZ|2|T|3.a.1r<br>MS1|A7Q2XZ|3|O|2.5</div></div></div></template>
     </section>

    <section :class="{'mobile-page-hidden':page!=='battles'}">
     <div class="hero"><div class="eyebrow">Combat registry</div><h1>Battles</h1></div><div class="card"><div v-if="!canDoNodeActions" class="empty">Connect a node or start Demo Mode to access battles.</div><div v-else-if="!sortedBattles.length" class="empty">No battles yet.</div><div v-for="b in sortedBattles" :key="b.id" class="battle-row" :class="{locked:!canDoNodeActions}" @click="canDoNodeActions&&openBattle(b.id)" style="cursor:pointer"><div class="node-avatar">{{b.role}}</div><div class="node-main"><div class="node-name">{{b.opponentName}}</div><div class="node-meta">{{b.id}} · {{battleSummary(b)}}</div><span class="badge" :class="battleClass(b)">{{battleStatus(b)}}</span></div><button class="btn" :disabled="!canDoNodeActions">Open</button></div></div>
     </section>
     </div>

     <section v-if="page==='arena' && activeBattle" class="arena">
      <div class="arena-head"><div><div class="eyebrow">Battle {{activeBattle.id}}</div><div class="battle-title-row"><h1 style="margin:2px 0">{{activeBattle.opponentName}}</h1><button v-if="activeBattle.status!=='draft'" class="btn btn-subtle" @click="resyncBattle" :disabled="resyncCooldownSeconds>0">{{resyncCooldownSeconds>0 ? 'Resync in ' + resyncCooldownSeconds + 's' : 'Resync'}}</button></div><div class="muted">You are {{activeBattle.role}} · Shape size {{battleState.size||activeBattle.localShape.length||'—'}}</div></div><div class="spacer"></div><span class="badge" :class="battleClass(activeBattle)">{{battleStatus(activeBattle)}}</span><details class="danger-menu"><summary class="icon-btn" title="Battle options">⋮</summary><div class="danger-panel"><strong>Battle options</strong><p class="muted" style="font-size:12px">Ending a battle notifies the opponent and permanently deletes your local copy.</p><button class="btn danger" style="width:100%" @click="endDeleteBattle(activeBattle)">End & Delete Battle</button></div></details></div>
      <div v-if="arenaNotice" class="notice" :class="arenaNotice.kind">{{arenaNotice.text}}</div>
      <div class="board-wrap"><div class="board-title"><strong>Opponent Grid</strong><span>{{enemyHits}} / {{battleState.size||0}} hits</span></div><div class="board"><button v-for="i in 64" :key="'e'+i" class="cell" :class="enemyCellClass(i-1)" @click="toggleTarget(i-1)"></button></div></div>
      <div class="board-wrap"><div class="board-title"><strong>Your Grid</strong><span v-if="!activeBattle.locked">Shape {{activeBattle.localShape.length}} / {{activeBattle.role==='P2' ? battleState.size : 24}}</span><span v-else>{{myHits}} / {{battleState.size||activeBattle.localShape.length||0}} hits</span></div><div class="board"><button v-for="i in 64" :key="'m'+i" class="cell" :class="myCellClass(i-1)" @click="toggleShape(i-1)"></button></div></div>
      <div class="arena-actions sticky-battle-actions">
        <button v-if="canLock" class="btn primary" @click="lockShape">Lock Shape ({{activeBattle.localShape.length}})</button>
        <button v-if="canAttack" class="btn pink" @click="sendAttack" :disabled="activeBattle.pendingTargets.length!==3">{{openingAttack ? 'Accept & Attack' : 'Attack'}} {{activeBattle.pendingTargets.length}}/3</button>
      </div>
      <details class="card" style="margin-top:14px"><summary>Battle event log</summary><div v-for="e in orderedEvents" :key="e.seq" class="activity-row"><div class="node-avatar">{{e.type}}</div><div class="node-main"><div>#{{e.seq}} {{eventName(e.type)}}</div><div class="protocol">{{Protocol.encode(e)}}</div></div></div></details>
     </section>
    </main>
    <div v-if="selectedNode" class="modal" @click.self="selectedNode=null"><div class="modal-card"><div style="display:flex;align-items:flex-start;gap:12px"><div class="node-avatar">{{initials(selectedNode.shortName||selectedNode.name)}}</div><div class="node-main"><div class="eyebrow">Mesh node</div><h2 style="margin:2px 0">{{selectedNode.longName||selectedNode.name}}</h2><div class="muted">{{selectedNode.shortName||'No short name'}} · {{selectedNode.id||nodeId(selectedNode.num)}}</div></div><button class="icon-btn" @click="selectedNode=null">×</button></div><div class="detail-grid" style="margin-top:16px"><div class="detail-item"><span>Node number</span><strong>{{selectedNode.num}}</strong></div><div class="detail-item"><span>Last seen</span><strong>{{relative(selectedNode.lastSeen)}}</strong></div><div class="detail-item"><span>SNR</span><strong>{{selectedNode.snr??'Unknown'}}</strong></div><div class="detail-item"><span>RSSI</span><strong>{{selectedNode.rssi??'Unknown'}}</strong></div><div class="detail-item"><span>Battery</span><strong>{{formatBattery(selectedNode)}}</strong></div><div class="detail-item"><span>Voltage</span><strong>{{selectedNode.voltage?selectedNode.voltage+' V':'Unknown'}}</strong></div><div class="detail-item"><span>Hardware</span><strong>{{selectedNode.hardware||'Unknown'}}</strong></div><div class="detail-item"><span>Role</span><strong>{{selectedNode.role||'Unknown'}}</strong></div><div class="detail-item"><span>Hops away</span><strong>{{selectedNode.hops??'Unknown'}}</strong></div><div class="detail-item"><span>Channel</span><strong>{{selectedNode.channel??'Unknown'}}</strong></div><div class="detail-item"><span>Latitude</span><strong>{{selectedNode.latitude??'Unknown'}}</strong></div><div class="detail-item"><span>Longitude</span><strong>{{selectedNode.longitude??'Unknown'}}</strong></div></div><div class="arena-actions" style="margin-top:16px"><button class="btn favorite-btn" :class="{active:isFavorite(selectedNode)}" @click="toggleFavorite(selectedNode)">{{isFavorite(selectedNode)?'★ Favorite':'☆ Favorite'}}</button><button class="btn primary" @click="inviteSelectedNode">Invite to Battle</button></div></div></div>
      <div v-if="selectedNode" class="modal" @click.self="selectedNode=null"><div class="modal-card"><div style="display:flex;align-items:flex-start;gap:12px"><div class="node-avatar">{{initials(selectedNode.shortName||selectedNode.name)}}</div><div class="node-main"><div class="eyebrow">Mesh node</div><h2 style="margin:2px 0">{{selectedNode.longName||selectedNode.name}}</h2><div class="muted">{{selectedNode.shortName||'No short name'}} · {{selectedNode.id||nodeId(selectedNode.num)}}</div></div><button class="icon-btn" @click="selectedNode=null">×</button></div><div class="detail-grid" style="margin-top:16px"><div class="detail-item"><span>Node number</span><strong>{{selectedNode.num}}</strong></div><div class="detail-item"><span>Last seen</span><strong>{{relative(selectedNode.lastSeen)}}</strong></div><div class="detail-item"><span>SNR</span><strong>{{selectedNode.snr??'Unknown'}}</strong></div><div class="detail-item"><span>RSSI</span><strong>{{selectedNode.rssi??'Unknown'}}</strong></div><div class="detail-item"><span>Battery</span><strong>{{formatBattery(selectedNode)}}</strong></div><div class="detail-item"><span>Voltage</span><strong>{{selectedNode.voltage?selectedNode.voltage+' V':'Unknown'}}</strong></div><div class="detail-item"><span>Hardware</span><strong>{{selectedNode.hardware||'Unknown'}}</strong></div><div class="detail-item"><span>Role</span><strong>{{selectedNode.role||'Unknown'}}</strong></div><div class="detail-item"><span>Hops away</span><strong>{{selectedNode.hops??'Unknown'}}</strong></div><div class="detail-item"><span>Channel</span><strong>{{selectedNode.channel??'Unknown'}}</strong></div><div class="detail-item"><span>Air util</span><strong>{{selectedNode.airUtil==null&&selectedNode.channelUtil==null?'Unknown':Math.round(Number(selectedNode.airUtil??selectedNode.channelUtil)) + '%'}}</strong></div><div class="detail-item"><span>Latitude</span><strong>{{selectedNode.latitude??'Unknown'}}</strong></div><div class="detail-item"><span>Longitude</span><strong>{{selectedNode.longitude??'Unknown'}}</strong></div></div><div class="arena-actions" style="margin-top:16px"><button class="btn favorite-btn" :class="{active:isFavorite(selectedNode)}" @click="toggleFavorite(selectedNode)">{{isFavorite(selectedNode)?'★ Favorite':'☆ Favorite'}}</button><button class="btn primary" @click="inviteSelectedNode">Invite to Battle</button></div></div></div>
    <nav v-if="page!=='arena'" class="bottom-nav"><button class="nav-btn" :class="{active:page==='node'}" @click="goToPage('node')">⌁<span>My Node</span></button><button class="nav-btn" :class="{active:page==='nodes'}" @click="goToPage('nodes')">⌾<span>Nodes</span></button><button class="nav-btn" :class="{active:page==='battles'}" @click="goToPage('battles')">⚔<span>Battles</span></button></nav>
    <div v-if="showWelcomeModal" class="modal" @click.self="closeWelcome">
    <div class="modal-card welcome-card">
      <div class="welcome-brand">
        <p class="welcome-kicker">A TopEdge Dev Product</p>
        <h2>Welcome to MeshStrike</h2>
      </div>

      <h3>Battle across the mesh</h3>
      <p>MeshStrike turns Meshtastic communication into a Battleship-style strategy game played directly between connected nodes.</p>

      <h3>Built by TopEdgeDev</h3>
      <p> If you have a passion project they would like to start, reach out to us on our website <a href="https://topedgedev.com" target="_blank" rel="noopener noreferrer" class=""><strong>TopEdgeDev.com</strong></a>.</p>
        <a href="https://topedgedev.com" target="_blank" rel="noopener noreferrer" class="">
        <div class="welcome-logo-row">
          <img src="https://topedgedev.com/topedgedevlogolight.png" alt="TopEdgeDev" class="welcome-logo" />
        </div>
      </a>

      <h3>Meshtastic Devices</h3>
      <p>Meshtastic nodes like Heltec are small, inexpensive radio boards that use LoRa technology to let you send text messages off-grid without cell service or Wi-Fi.  </p>
      <img src="images/heltec.jpg" alt="Heltec device" class="heltec-image" />

      <h3>Connect or simulate</h3>
      <p>Connect a compatible Meshtastic node for live mesh play, or launch <strong>Demo Mode</strong> to try the complete battle flow with simulated packets.</p>

      <div class="card rules"><h2>Rules</h2><ol><li>Invite a node and build one connected shape of 2–24 squares.</li><li>Your opponent builds a shape with the same number of squares.</li><li>Each attack targets exactly three squares.</li><li>The defender returns only hit or miss outcomes.</li><li>Destroy every square to win.</li></ol></div>

      <label class="welcome-dismiss">
        <input type="checkbox" v-model="dismissWelcomeLongTerm" />
        <span>Do not show this introduction again on this device for 90 days.</span>
      </label>

      <div class="arena-actions" style="justify-content:flex-end;margin-top:18px">
        <button class="btn" @click="startDemoFromWelcome">Try Demo</button>
        <button class="btn primary" @click="closeWelcome">Enter MeshStrike</button>
      </div>
    </div>
  </div>
    <div class="toast-stack">
      <div v-if="incomingInvite" class="toast-card invite" @click.stop>
        <div class="toast-icon">⚔</div><div class="toast-body"><div class="toast-title">Battle invite from {{incomingInvite.opponentName}}</div><div class="toast-message">Build {{stateOf(incomingInvite).size}} connected squares, then launch the opening attack.</div><div class="toast-actions"><button class="btn primary" @click="openIncoming">Set Up</button><button class="btn" @click="dismissIncoming">Dismiss</button></div></div>
      </div>
      <div v-for="t in toasts" :key="t.id" class="toast-card" :class="t.kind" @click="handleToast(t)">
        <div class="toast-icon">{{t.icon}}</div><div class="toast-body"><div class="toast-title">{{t.title}}</div><div v-if="t.message" class="toast-message">{{t.message}}</div></div><button class="toast-close" @click.stop="removeToast(t.id)">×</button>
      </div>
    </div>
    <div v-if="confirmDialog" class="modal" @click.self="closeConfirm"><div class="confirm-card"><div class="eyebrow">Confirm action</div><h2 style="margin:5px 0 8px">{{confirmDialog.title}}</h2><p class="muted">{{confirmDialog.message}}</p><div class="arena-actions" style="justify-content:flex-end;margin-top:18px"><button class="btn" @click="closeConfirm">Cancel</button><button class="btn danger" @click="runConfirm">{{confirmDialog.confirmText||'Confirm'}}</button></div></div></div>
      <div v-if="confirmDialog" class="modal" @click.self="closeConfirm"><div class="confirm-card"><div class="eyebrow">Confirm action</div><h2 style="margin:5px 0 8px">{{confirmDialog.title}}</h2><p class="muted">{{confirmDialog.message}}</p><div class="arena-actions" style="justify-content:flex-end;margin-top:18px"><button class="btn" @click="closeConfirm">Cancel</button><button class="btn danger" @click="runConfirm">{{confirmDialog.confirmText||'Confirm'}}</button></div></div></div>
   </div>`, data() {
    return {
        showWelcomeModal:false, dismissWelcomeLongTerm:false, page:'node', connected:false, demo:false, connecting:false, connectionStage:'Disconnected', realNodesReceived:0, meshDevice:null, subscriptions:[], nodeDbTimer:null, nodeDbLoading:false, nodeDbAttempts:0, connectionToken:0, messagesSentSinceConnect:0, messagesReceivedSinceConnect:0, myNodeNum:null, myNodeName:'MeshStrike Operator', nodes:[], battles:[], selectedBattleId:null, search:'', nodeFilter:'all', nodePage:1, pageSize:10, selectedNode:null, profile: {
          wins:0, losses:0
      }, favorites:[], activity:[], logs:[], seenPackets:new Set(), sendQueue:[], sending:false, toasts:[], confirmDialog:null, resyncCooldownSeconds:0, resyncCooldownTimer:null, Protocol
    }
  }, computed: {
    myNodeDetails() {
      return this.nodes.find(n=>u32(n.num)===u32(this.myNodeNum))|| {
      }
    }, currentBattleOwnerKey() {
      if(this.demo)return`demo:${u32(this.myNodeNum||0)}`;
      if(this.connected&&this.myNodeNum!=null)return`node:${u32(this.myNodeNum)}`;
      if(this.connected)return`session:${this.connectionToken}`;
      return null
    }, scopedBattles() {
      const key=this.currentBattleOwnerKey;
      if(!key)return[];
      return this.battles.filter(b=>b.ownerKey===key)
    }, activeBattle() {
      return this.scopedBattles.find(b=>b.id===this.selectedBattleId)||null
    }, battleState() {
      return this.activeBattle?stateOf(this.activeBattle): {
      }
    }, orderedEvents() {
      return this.activeBattle?ordered(this.activeBattle, true):[]
    }, incomingInvite() {
      return this.scopedBattles.find(b=>b.role==='P2'&&stateOf(b).phase==='invited'&&b.status==='invited'&&!b.locked)||null
    }, hasUsableConnection() {
      return this.demo||(this.connected&&!!this.meshDevice)
    }, canDoNodeActions() {
      return this.currentBattleOwnerKey!=null
    }, filteredNodes() {
      let a=this.nodes.filter(n=>u32(n.num)!==u32(this.myNodeNum));
      const q=this.search.trim().toLowerCase();
      if(q)a=a.filter(n=>`${n.name||''} ${n.shortName||''} ${n.longName||''} ${n.id||''} ${n.num}`.toLowerCase().includes(q));
      if(this.nodeFilter!=='all')a=a.filter(n=> {
        if(this.nodeFilter==='favorites')return this.isFavorite(n);
        const bs=this.scopedBattles.filter(b=>u32(b.opponentNum)===u32(n.num));
        if(this.nodeFilter==='invites')return bs.some(b=>stateOf(b).phase==='invited');
        if(this.nodeFilter==='active')return bs.some(b=>['attack', 'outcome', 'waiting'].includes(stateOf(b).phase));
        if(this.nodeFilter==='turn')return bs.some(b=>stateOf(b).phase==='attack'&&stateOf(b).actor===b.role);
        return true
      });
      return a.sort((x, y)=>Number(this.isFavorite(y))-Number(this.isFavorite(x))||((y.lastSeen||0)-(x.lastSeen||0)))
    }, nodePages() {
      return Math.max(1, Math.ceil(this.filteredNodes.length/this.pageSize))
    }, pagedNodes() {
      const p=Math.min(this.nodePage, this.nodePages);
      return this.filteredNodes.slice((p-1)*this.pageSize, p*this.pageSize)
    }, nodeMetrics() {
      return[ {
        key:'all', label:'Nodes Seen', value:this.nodes.length
      }, {
        key:'favorites', label:'Favorites', value:this.favorites.length
      }, {
        key:'invites', label:'Invites', value:this.scopedBattles.filter(b=>stateOf(b).phase==='invited').length
      }, {
        key:'active', label:'Active Battles', value:this.scopedBattles.filter(b=>['attack', 'outcome', 'waiting'].includes(stateOf(b).phase)).length
      }, {
        key:'turn', label:'Your Turn', value:this.scopedBattles.filter(b=>stateOf(b).phase==='attack'&&stateOf(b).actor===b.role).length
      }]
    }, sortedBattles() {
      return[...this.scopedBattles].sort((a, b)=>b.updatedAt-a.updatedAt)
    }, canLock() {
      if(!this.activeBattle||this.activeBattle.locked)return false;
      const s=this.battleState;
      if(this.activeBattle.role==='P1')return s.phase==='draft';
      return s.phase==='invited'
    }, openingAttack() {
      return !!(this.activeBattle?.role==='P2'&&this.activeBattle.locked&&this.battleState.phase==='invited')
    }, canAttack() {
      if(!this.activeBattle?.locked)return false;
      if(this.openingAttack)return true;
      return this.battleState.phase==='attack'&&this.battleState.actor===this.activeBattle.role
    }, enemyHits() {
      if(!this.activeBattle)return 0;
      return this.activeBattle.role==='P1'?this.battleState.p2Hits:this.battleState.p1Hits
    }, myHits() {
      if(!this.activeBattle)return 0;
      return this.activeBattle.role==='P1'?this.battleState.p1Hits:this.battleState.p2Hits
    }, arenaNotice() {
      const b=this.activeBattle;
      if(!b)return null;
      const s=this.battleState;
      if(s.phase==='draft')return {
        text:'Build one connected shape using 2–24 squares, then lock it to send the invitation.', kind:''
      };
      if(s.phase==='invited'&&b.role==='P1')return {
        text:'Invitation sent. Waiting for the opponent.', kind:'warn'
      };
      if(s.phase==='invited'&&b.role==='P2'&&!b.locked)return {
        text:`Build a connected ${s.size}-square shape and lock it.`, kind:''
      };
      if(s.phase==='invited'&&b.role==='P2')return {
        text:'Select exactly three opponent squares. Sending this attack accepts the battle.', kind:'warn'
      };
      if(s.phase==='attack')return {
        text:s.actor===b.role?'Your turn: select exactly three opponent squares.':`Waiting for ${b.opponentName} to attack.`, kind:s.actor===b.role?'':'warn'
      };
      if(s.phase==='outcome')return {
        text:s.actor===b.role?'Resolving the opponent attack…':'Waiting for attack outcome.', kind:'warn'
      };
      if(s.phase==='finished')return {
        text:s.winner===b.role?'Victory secured.':'Your grid was destroyed.', kind:s.winner===b.role?'':'danger'
      };
      if(s.phase==='declined')return {
        text:'Battle declined.', kind:'danger'
      };
      return {
        text:'Synchronizing battle events…', kind:'warn'
      }
    },
  }, watch: {
    battles: {
      handler() {
        this.save()
      }, deep:true
    }, profile: {
      handler() {
        this.save()
      }, deep:true
    }, favorites: {
      handler() {
        this.save()
      }, deep:true
    }, currentBattleOwnerKey(nextKey, previousKey) {
      if(previousKey&&nextKey&&previousKey!==nextKey&&previousKey.startsWith('session:')&&nextKey.startsWith('node:')) {
        this.battles.forEach(b=> {
          if(b.ownerKey===previousKey)b.ownerKey=nextKey
        })
      }
      if(nextKey)return;
      this.selectedBattleId=null;
      if(this.page==='arena')this.page='node';
    }, nodeFilter() {
      this.nodePage=1
    }, search() {
      this.nodePage=1
    }
  }, mounted() {
    this.load();
    this.showWelcomeModal = !welcomeDismissed();
    this.log('MeshStrike initialized');
  }, beforeUnmount() {
    this.clearResyncCooldownTick();
  }, methods: {
    stateOf, fmt:fmtTime, formatPercent, viewNode(n) {
      this.selectedNode=n
    }, showDisconnectedError(action='complete this action') {
      this.showToast('Disconnected', `Cannot ${action}. Reconnect your node or start Demo Mode.`, 'error', {
        duration:4200
      });
    }, ensureNodeAction(action='do this') {
      if(this.canDoNodeActions)return true;
      this.showToast('Connection required', `Connect a Meshtastic node or start Demo Mode to ${action}.`, 'warn', {
        duration:3600
      });
      this.page='node';
      return false;
    }, ensureLiveAction(action='do this') {
      if(!this.ensureNodeAction(action))return false;
      if(this.hasUsableConnection)return true;
      this.connected=false;
      this.connectionStage='Disconnected';
      this.showDisconnectedError(action);
      this.page='node';
      return false;
    }, goToPage(nextPage) {
      if((nextPage==='nodes'||nextPage==='battles')&&!this.canDoNodeActions) {
        this.ensureNodeAction(`open the ${nextPage} tab`);
        return;
      }
      this.page=nextPage;
    }, inviteSelectedNode() {
      const n=this.selectedNode;
      if(!n)return;
      this.selectedNode=null;
      this.inviteNode(n)
    }, formatBattery(n) {
      const b=Number(n?.battery);
      return Number.isFinite(b)?`${b}%`:'Unknown'
    }, safeJson(v) {
      try {
        return JSON.stringify(v, null, 2)
      }catch {
        return String(v)
      }
    }, nodeId(n) {
      return n==null?'—':'!'+u32(n).toString(16).padStart(8, '0')
    }, initials(s) {
      return String(s||'?').split(/\s+/).slice(0, 2).map(x=>x[0]).join('').toUpperCase()
    }, relative(t) {
      if(!t)return'unknown';
      const d=Math.max(0, now()-t), m=Math.floor(d/60000);
      return m<1?'now':m<60?`${m}m ago`:m<1440?`${Math.floor(m/60)}h ago`:`${Math.floor(m/1440)}d ago`
    }, clearResyncCooldownTick() {
      if(!this.resyncCooldownTimer)return;
      clearInterval(this.resyncCooldownTimer);
      this.resyncCooldownTimer=null;
    }, startResyncCooldown(seconds=30) {
      this.resyncCooldownSeconds=Math.max(0, Number(seconds)||30);
      this.clearResyncCooldownTick();
      this.resyncCooldownTimer=setInterval(()=> {
        if(this.resyncCooldownSeconds<=1) {
          this.resyncCooldownSeconds=0;
          this.clearResyncCooldownTick();
          return;
        }
        this.resyncCooldownSeconds-=1
      }, 1000)
    }, closeWelcome() {
      this.showWelcomeModal=false;
      if(this.dismissWelcomeLongTerm)saveWelcomeDismissal(90);
    }, startDemoFromWelcome() {
      this.closeWelcome();
      this.
    // Populate simulated nodes. No Bluetooth calls are made in demo mode.
    startDemo()
    }, log(text, data) {
      this.logs.unshift( {
        id:uid(8), at:now(), text, data
      });
      if(this.logs.length>300)this.logs.length=300;
      console.log('[MeshStrike]', text, data||'')
    }, activityAdd(text, kind='MS') {
      this.activity.unshift( {
        id:uid(8), at:now(), text, kind
      });
      if(this.activity.length>50)this.activity.length=50
    }, save() {
      localStorage.setItem('meshstrike-v1', JSON.stringify( {
        battles:this.battles, profile:this.profile, favorites:this.favorites, myNodeNum:this.myNodeNum, myNodeName:this.myNodeName
      }))
    }, load() {
      try {
        const d=JSON.parse(localStorage.getItem('meshstrike-v1')||'{}');
        this.battles=(d.battles||[]).map(b=>Object.assign(blankBattle(), b, {
          pendingTargets:b.pendingTargets||[], localShape:b.localShape||[], events:b.events||[]
        }));
        this.profile=d.profile||this.profile;
        this.favorites=(d.favorites||[]).map(u32)
      }catch(e) {
        this.log('State load failed', e.message)
      }
    }, 
    // Connect to a real Meshtastic radio and begin loading its NodeDB.
    async connect() {
      this.connecting=true;
      this.realNodesReceived=0;
      this.nodeDbAttempts=0;
      this.messagesSentSinceConnect=0;
      this.messagesReceivedSinceConnect=0;
      this.connectionToken++;
      const token=this.connectionToken;
      this.connectionStage='Loading Bluetooth';
      try {
        if(!window.isSecureContext||!navigator.bluetooth)throw new Error('Web Bluetooth requires HTTPS/localhost and a compatible browser.');
        this.log('Loading Meshtastic Bluetooth modules');
        await loadMeshtasticModules();
        this.connectionStage='Choose your node';
        const transport=await TransportWebBluetooth.create();
        this.connectionStage='Starting radio';
        const d=new MeshDevice(transport);
        this.
    // Subscribe to SDK events for node records, text messages, and diagnostics.
    installHandlers(d);
        this.meshDevice=d;
        this.connected=true;
        this.demo=false;
        this.connectionStage='Requesting NodeDB';
        this.page='nodes';
        this.activityAdd('Meshtastic radio connected', 'BT');
        this.showToast('Connected', 'Loading NodeDB…', 'success');
        await this.requestNodeDb('initial connect', token);
        this.log('Radio attached; NodeDB recovery enabled')
      }catch(e) {
        this.connectionStage='Connection failed';
        this.log('Connection failed', {
          error:e.message
        });
        this.connected=false;
        this.meshDevice=null;
        this.showToast('Connection failed', e.message, 'error', {
          duration:7000
        })
      }finally {
        this.connecting=false
      }
    }, 
    // Retry NodeDB configuration when a radio connects before records arrive.
    async requestNodeDb(reason='retry', token=this.connectionToken) {
      if(!this.meshDevice||this.demo||token!==this.connectionToken||this.nodeDbLoading)return;
      clearTimeout(this.nodeDbTimer);
      this.nodeDbLoading=true;
      this.nodeDbAttempts++;
      const attempt=this.nodeDbAttempts;
      this.connectionStage=attempt===1?'Requesting NodeDB':`Retrying NodeDB · ${attempt}`;
      this.log('NodeDB configure requested', {
        reason, attempt
      });
      try {
        await this.meshDevice.configure();
        this.log('NodeDB configure completed', {
          attempt, nodes:this.realNodesReceived
        })
      }catch(error) {
        this.log('NodeDB configure failed', {
          attempt, error:error?.message||String(error)
        })
      }finally {
        this.nodeDbLoading=false
      }if(!this.meshDevice||token!==this.connectionToken)return;
      if(this.realNodesReceived>0) {
        this.connectionStage=`Connected · ${this.realNodesReceived} nodes`;
        clearTimeout(this.nodeDbTimer);
        return
      }if(attempt<6) {
        const retryDelays=[1000, 1700, 2800, 4200, 6200];
        const delay=retryDelays[Math.min(attempt-1, retryDelays.length-1)];
        this.connectionStage=`Connected · waiting for NodeDB`;
        this.nodeDbTimer=setTimeout(()=>this.requestNodeDb('no nodes received', token), delay)
      }else {
        this.connectionStage='Connected · NodeDB unavailable';
        this.showToast('Node list still loading', 'The radio is connected, but no NodeDB records arrived. Reconnect the node to retry.', 'warn', {
          duration:7000
        })
      }
    }, installHandlers(d) {
      const sub=(name, ev, fn)=> {
        if(ev?.subscribe) {
          this.subscriptions.push(ev.subscribe(fn));
          this.log(`Subscribed ${name}`);
          return true
        }this.log(`SDK event unavailable: ${name}`);
        return false
      };
      this.log('Available SDK events', Object.keys(d.events|| {
      }));
      sub('onDeviceStatus', d.events?.onDeviceStatus, s=> {
        this.connectionStage='Radio connected';
        this.log('Device status', s)
      });
      sub('onMyNodeInfo', d.events?.onMyNodeInfo, i=> {
        const raw=i?.myNodeNum??i?.my_node_num??i?.num??i?.user?.id;
        const parsed=parseNodeNum(raw);
        if(parsed!=null)this.myNodeNum=parsed;
        const user=i?.user||i?.nodeInfo?.user|| {
        };
        if(user?.longName||user?.long_name)this.myNodeName=user.longName||user.long_name;
        this.upsertNode(i);
        this.save();
        this.log('My node info', i)
      });
      const nodeHandler=i=> {
        this.realNodesReceived++;
        clearTimeout(this.nodeDbTimer);
        this.connectionStage=`Connected · ${this.realNodesReceived} nodes`;
        this.log('Node info packet', {
          count:this.realNodesReceived, num:i?.num??i?.nodeNum??i?.node_num, id:i?.user?.id
        });
        this.upsertNode(i)
      };
      sub('onNodeInfoPacket', d.events?.onNodeInfoPacket, nodeHandler);
      sub('onNodeInfo', d.events?.onNodeInfo, nodeHandler);
      const inbound=(name, p)=> {
        this.log(`RAW inbound ${name}`, p);
        this.receivePacket(p, name)
      };
      ['onMessagePacket', 'onTextMessage', 'onTextMessagePacket', 'onDataPacket', 'onDecodedPacket'].forEach(name=>sub(name, d.events?.[name], p=>inbound(name, p)));
      sub('onMeshPacket', d.events?.onMeshPacket, p=>inbound('onMeshPacket', p));
      sub('onPacketError', d.events?.onPacketError, e=>this.log('Packet error', e));
      sub('onLogRecord', d.events?.onLogRecord, e=>this.log('SDK', e))
    }, async disconnect() {
      this.connectionToken++;
      clearTimeout(this.nodeDbTimer);
      this.nodeDbLoading=false;
      try {
        await this.meshDevice?.disconnect?.()
      }catch {
      }this.subscriptions.forEach(s=>s?.unsubscribe?.());
      this.subscriptions=[];
      this.meshDevice=null;
      this.connected=false;
      this.demo=false;
      this.nodes=[];
      this.messagesSentSinceConnect=0;
      this.messagesReceivedSinceConnect=0;
      this.activityAdd('Node disconnected', 'BT')
    }, startDemo() {
      this.demo=true;
      this.connected=true;
      this.messagesSentSinceConnect=0;
      this.messagesReceivedSinceConnect=0;
      this.myNodeNum=0xA11CE001;
      this.myNodeName='Neon Warden';
      this.nodes=[['Ghost Relay', 0xA11CE002], ['Chrome Fox', 0xA11CE003], ['Null Signal', 0xA11CE004], ['Circuit Saint', 0xA11CE005], ['Afterimage', 0xA11CE006]].map((x, i)=>( {
        name:x[0], num:u32(x[1]), id:this.nodeId(x[1]), lastSeen:now()-i*330000, shortName:x[0].split(' ').map(v=>v[0]).join('').slice(0, 4).toUpperCase(), longName:x[0], snr:8-i, rssi:-70-i*3, battery:92-i*7, voltage:4.1-i*.05, hardware:'HELTEC_V3', role:'CLIENT', hops:i%3, channel:0, messageStatus:''
      }));
      this.page='nodes';
      this.activityAdd('Interactive demo started', 'SIM');
      this.log('Demo transport active')
    }, upsertNode(raw) {
      const i=raw?.nodeInfo??raw?.node_info??raw?.data??raw;
      const rawNum=i?.num??i?.nodeNum??i?.node_num;
      const user=i?.user|| {
      };
      const userId=user?.id;
      const parsedId=typeof userId==='string'&&userId.startsWith('!')?parseInt(userId.slice(1), 16):Number(userId);
      const parsedNum=Number(rawNum);
      const num=Number.isFinite(parsedNum)?u32(parsedNum):(Number.isFinite(parsedId)?u32(parsedId):null);
      if(num==null) {
        this.log('Node packet ignored — no usable node number', raw);
        return
      }const old=this.nodes.find(n=>u32(n.num)===num);
      const name=user?.longName??user?.long_name??user?.shortName??user?.short_name??old?.name??`Node ${this.nodeId(num).slice(-4)}`;
      const heard=Number(i?.lastHeard??i?.last_heard);
      const n= {
        name, longName:user?.longName??user?.long_name??name, num, id:typeof userId==='string'&&userId?userId:this.nodeId(num), shortName:user?.shortName??user?.short_name??old?.shortName??this.nodeId(num).slice(-2).toUpperCase(), lastSeen:Number.isFinite(heard)&&heard>0?heard*1000:(old?.lastSeen||now()), snr:i?.snr??i?.snrDb??old?.snr??null, rssi:i?.rssi??old?.rssi??null, battery:i?.deviceMetrics?.batteryLevel??i?.device_metrics?.battery_level??i?.batteryLevel??old?.battery??null, voltage:i?.deviceMetrics?.voltage??i?.device_metrics?.voltage??old?.voltage??null, hardware:user?.hwModel??user?.hw_model??i?.hardwareModel??old?.hardware??null, role:user?.role??i?.role??old?.role??null, hops:i?.hopsAway??i?.hops_away??old?.hops??null, channel:i?.channel??old?.channel??null, latitude:i?.position?.latitude??i?.position?.latitudeI??old?.latitude??null, longitude:i?.position?.longitude??i?.position?.longitudeI??old?.longitude??null, altitude:i?.position?.altitude??old?.altitude??null, messageStatus:old?.messageStatus||''
      };
      if(old)Object.assign(old, n);
      else this.nodes.push(n)
    }, decodePacketValue(v) {
      if(typeof v==='string')return v;
      if(v instanceof Uint8Array)try {
        return new TextDecoder().decode(v)
      }catch {
        return''
      }if(v instanceof ArrayBuffer)try {
        return new TextDecoder().decode(new Uint8Array(v))
      }catch {
        return''
      }if(Array.isArray(v)&&v.every(n=>Number.isInteger(n)))try {
        return new TextDecoder().decode(new Uint8Array(v))
      }catch {
        return''
      }if(v&&typeof v==='object') {
        for(const key of ['text', 'message', 'data', 'payload']) {
          const decoded=this.decodePacketValue(v[key]);
          if(decoded)return decoded
        }
      }return''
    }, extractText(p) {
      const candidates=[p?.data, p?.text, p?.message, p?.payload, p?.decoded?.text, p?.decoded?.message, p?.decoded?.payload, p?.decoded?.data, p?.decoded?.payload?.text, p?.decoded?.payload?.data, p?.packet?.data, p?.packet?.text, p?.packet?.message, p?.packet?.payload, p?.packet?.decoded?.text, p?.packet?.decoded?.message, p?.packet?.decoded?.payload, p?.packet?.decoded?.data, p?.meshPacket?.decoded?.payload, p?.meshPacket?.decoded?.text];
      const decoded=[];
      for(const v of candidates) {
        const value=this.decodePacketValue(v);
        if(value&&value.trim()&&!decoded.includes(value.trim()))decoded.push(value.trim())
      }const protocolText=decoded.find(value=>value.includes(APP+'|'));
      return protocolText||decoded[0]||''
    }, packetField(p, names) {
      const seen=new Set(), q=[p];
      while(q.length) {
        const v=q.shift();
        if(!v||typeof v!=='object'||seen.has(v))continue;
        seen.add(v);
        for(const name of names)if(v[name]!==undefined&&v[name]!==null)return v[name];
        for(const key of ['packet', 'meshPacket', 'decoded', 'data', 'payload', 'message'])if(v[key]&&typeof v[key]==='object')q.push(v[key])
      }return undefined
    }, 
    // Normalize incoming SDK packet shapes and apply valid MeshStrike events.
    receivePacket(p, source='unknown') {
      const text=this.extractText(p);
      const rawFrom=this.packetField(p, ['from', 'fromId', 'fromID', 'fromNode', 'from_node', 'fromNum', 'from_node_num', 'sender', 'senderNum', 'senderId']);
      const rawTo=this.packetField(p, ['to', 'toId', 'toID', 'toNode', 'to_node', 'toNum', 'to_node_num', 'destination', 'destinationNum', 'destinationId']);
      const from=parseNodeNum(rawFrom)??0;
      const to=parseNodeNum(rawTo)??0;
      const packetId=p?.id??p?.packet?.id??p?.meshPacket?.id??'';
      if(!text) {
        this.log('IN packet had no decodable text', {
          source, from, to, packetId, portnum:p?.decoded?.portnum??p?.packet?.decoded?.portnum
        });
        return
      }if(this.myNodeNum!=null&&from===u32(this.myNodeNum)) {
        this.log('IN self echo ignored', {
          source, from, to, packetId, text
        });
        return
      }const broadcast=to===0||to===0xffffffff;
      if(this.myNodeNum!=null&&!broadcast&&to!==u32(this.myNodeNum)) {
        this.log('IN packet for another node ignored', {
          source, from, to, myNodeNum:u32(this.myNodeNum), packetId, text
        });
        return
      }const key=`${from}:${packetId||'no-id'}:${text}`;
      if(this.seenPackets.has(key)) {
        this.log('IN duplicate ignored', {
          source, from, to, packetId, text
        });
        return
      }this.seenPackets.add(key);
      setTimeout(()=>this.seenPackets.delete(key), 5000);
      this.messagesReceivedSinceConnect++;
      this.log('IN text received', {
        source, from, to, length:text.length, text
      });
      const e=Protocol.decode(text);
      if(!e) {
        this.activityAdd(`Message received from ${this.nodeId(from)}`, 'RX');
        this.log('IN text ignored: not valid MeshStrike', {
          text
        });
        return
      }this.log('IN MeshStrike parsed', e);
      this.applyRemoteEvent(e, from)
    }, isFavorite(n) {
      return this.favorites.includes(u32(n?.num??n))
    }, toggleFavorite(n) {
      const num=u32(n.num);
      if(this.isFavorite(n)) {
        this.favorites=this.favorites.filter(x=>u32(x)!==num);
        this.activityAdd(`${n.name} removed from favorites`, '☆')
      }else {
        this.favorites.push(num);
        this.activityAdd(`${n.name} added to favorites`, '★')
      }
    }, endDeleteBattle(b) {
      if(!this.ensureLiveAction('end this battle'))return;
      if(!b)return;
      this.confirmDialog= {
        title:'End & delete battle?', message:`This will notify ${b.opponentName} and permanently remove battle ${b.id} from this device.`, confirmText:'End & Delete', action:()=> {
          const active=['invited', 'attack', 'outcome', 'waiting'].includes(stateOf(b).phase);
          if(active)this.sendControl(b, 'D', 'X');
          const id=b.id;
          this.battles=this.battles.filter(x=>!(x.id===id&&x.ownerKey===b.ownerKey));
          this.activityAdd(`Battle ${id} ended and deleted`, 'DEL');
          this.showToast('Battle deleted', `${b.opponentName} was removed from your battle list.`, 'warn');
          if(this.selectedBattleId===id) {
            this.selectedBattleId=null;
            this.page='battles'
          }
        }
      }
    }, inviteNode(n) {
      if(!this.ensureLiveAction('start a battle'))return;
      const ownerKey=this.currentBattleOwnerKey;
      if(!ownerKey)return;
      const b=blankBattle( {
        ownerKey, opponentNum:n.num, opponentName:n.name, role:'P1'
      });
      this.battles.push(b);
      this.openBattle(b.id)
    }, openBattle(id) {
      if(!this.ensureLiveAction('open battles'))return;
      const battle=this.scopedBattles.find(x=>x.id===id);
      if(!battle) {
        this.showToast('Battle unavailable', 'This battle belongs to a different node session.', 'warn', {
          duration:3600
        });
        return;
      }
      this.selectedBattleId=id;
      if(battle)battle.status=battle.status==='viewed'?'viewed':battle.status;
      this.page='arena'
    }, leaveArena() {
      this.selectedBattleId=null;
      this.page='battles'
    }, toggleShape(i) {
      if(!this.ensureLiveAction('edit your battle shape'))return;
      const b=this.activeBattle;
      if(!b||b.locked||!this.canLock)return;
      const set=new Set(b.localShape);
      const limit=b.role==='P2'?Math.max(2, Math.min(24, Number(this.battleState.size||b.shapeSize||2))):24;
      if(set.has(i)) {
        set.delete(i)
      }else if(set.size<limit) {
        set.add(i)
      }else {
        this.showToast('Shape limit reached', `This battle uses exactly ${limit} squares. Remove a square before placing another.`, 'info', {
          duration:2600
        })
      }b.localShape=[...set].sort((a, c)=>a-c)
    }, lockShape() {
      if(!this.ensureLiveAction('lock your shape'))return;
      const b=this.activeBattle;
      if(!b)return;
      const target=b.role==='P1'?b.localShape.length:this.battleState.size;
      if(b.localShape.length<2||b.localShape.length>24)return this.showToast('Invalid shape', 'Shape must contain 2–24 squares.', 'error');
      if(b.localShape.length!==target)return this.showToast('Shape size mismatch', `Your shape must contain exactly ${target} squares.`, 'error');
      if(!contiguous(b.localShape))return this.showToast('Shape is disconnected', 'Every square must touch another horizontally, vertically, or diagonally.', 'error');
      b.locked=true;
      if(b.role==='P1') {
        b.shapeSize=b.localShape.length;
        this.emit(b, 'I', String(b.shapeSize), 0);
        b.status='invited';
        this.showToast('Invite sent', `${b.opponentName} was challenged to a ${b.shapeSize}-square battle.`, 'success')
      }else {
        b.status='ready-to-attack';
        this.removeBattleInviteToast?.(b.id);
        this.showToast('Shape locked', 'Select three targets to accept and launch your opening attack.', 'success')
      }b.updatedAt=now()
    }, declineInvite() {
      if(!this.ensureLiveAction('decline invites'))return;
      const b=this.activeBattle;
      this.emit(b, 'D', '', 1);
      b.status='declined'
    }, openIncoming() {
      if(!this.ensureLiveAction('open incoming battles'))return;
      const b=this.incomingInvite;
      if(!b)return;
      b.status='setting-up';
      this.openBattle(b.id)
    }, dismissIncoming() {
      if(!this.ensureLiveAction('manage incoming battles'))return;
      if(this.incomingInvite)this.incomingInvite.status='toast-dismissed'
    }, toggleTarget(i) {
      if(!this.ensureLiveAction('select attack targets'))return;
      const b=this.activeBattle;
      if(!this.canAttack)return;
      const attacked=new Set(this.attackHistoryAgainstEnemy(b));
      if(attacked.has(i))return;
      const set=new Set(b.pendingTargets);
      if(set.has(i))set.delete(i);
      else if(set.size<3)set.add(i);
      b.pendingTargets=[...set]
    }, sendAttack() {
      if(!this.ensureLiveAction('send attacks'))return;
      const b=this.activeBattle;
      if(!this.canAttack||b.pendingTargets.length!==3)return;
      const payload=encodeCells(b.pendingTargets);
      const wasOpening=this.openingAttack;
      const attackSeq=stateOf(b).expected;
      if(wasOpening) {
        this.log('Implicit acceptance sent as opening attack', {
          battle:b.id, targets:[...b.pendingTargets]
        });
        b.status='active'
      }this.emit(b, 'T', payload, attackSeq);
      b.pendingTargets=[];
      this.scheduleBattleRecovery(b, attackSeq);
      this.showToast(wasOpening?'Battle accepted':'Attack sent', 'Waiting for the opponent’s outcome…', 'info', {
        battleId:b.id
      })
    }, scheduleBattleRecovery(b, attackSeq) {
      clearTimeout(b.recoveryTimer);
      b.recoveryTimer=setTimeout(()=> {
        const current=this.scopedBattles.find(x=>x.id===b.id&&x.ownerKey===b.ownerKey);
        if(!current)return;
        const s=stateOf(current);
        if(!s.outMap.has(attackSeq)&&s.phase==='outcome') {
          this.log('Recovery check: missing outcome', {
            battle:b.id, attackSeq, expected:nextSeq(current)
          });
          this.showToast('Manual resync available', 'The outcome is taking longer than expected. Use Resync if you want to request the missing update.', 'warn', {
            battleId:b.id
          })
        }
      }, 6500)
    }, refreshBattleView() {
      this.battles=[...this.battles]
    }, emit(b, type, payload, seq=null) {
      const e= {
        game:b.id, seq:seq??nextSeq(b), type, payload, at:now(), local:true
      };
      if(eventBySeq(b, e.seq)) {
        this.log('BLOCK duplicate local event', e);
        return
      }b.events.push(e);
      b.updatedAt=now();
      this.sendEvent(b, e);
      this.afterEvent(b, e)
    }, 
    // Queue protocol packets. Invites use a machine packet plus a readable notice.
    async sendEvent(b, e) {
      let machine;
      try {
        machine=Protocol.encode(e)
      }catch(err) {
        b.lastError=err.message;
        return
      }if(e.type==='I') {
        const readable=`MeshStrike battle invite from ${this.myNodeName}. Open https://meshstrike.com to play a ${e.payload}-square battle.`;
        this.log('OUT invite queued as protocol + readable', {
          to:b.opponentNum, readableLength:readable.length, machineLength:machine.length, machine
        });
        this.sendQueue.push( {
          b, e, text:machine, to:b.opponentNum, id:uid(7), protocol:true, delayAfter:1400
        });
        this.sendQueue.push( {
          b, e, text:readable, to:b.opponentNum, id:uid(7), protocol:false, delayAfter:450
        })
      }else {
        this.log('OUT queued', {
          to:b.opponentNum, length:machine.length, machine
        });
        this.sendQueue.push( {
          b, e, text:machine, to:b.opponentNum, id:uid(7), protocol:true
        })
      }this.
    // Send one queued message at a time and leave a radio-safe delay between sends.
    pump()
    }, pump() {
      if(this.sending||!this.sendQueue.length)return;
      const x=this.sendQueue.shift();
      this.sending=true;
      this.log('OUT send immediately', {
        id:x.id, to:x.to, text:x.text, remaining:this.sendQueue.length
      });
      let finished=false;
      const release=()=> {
        if(finished)return;
        finished=true;
        this.sending=false;
        this.pump()
      };
      const done=(status, data)=> {
        x.b.messageStatus=status;
        if(status==='sent') {
          this.messagesSentSinceConnect++;
          const target=x.b?.opponentName||this.nodeId(x.to);
          const label=x.protocol&&x.e?this.eventName(x.e.type):'message';
          this.activityAdd(`Sent ${label} to ${target} (${this.messagesSentSinceConnect} total)`, 'TX')
        }
        this.log(`OUT ${status}`, data);
        setTimeout(release, Number(x.delayAfter)||450)
      };
      if(this.demo) {
        setTimeout(()=> {
          done('sent', {
            demo:true, protocol:x.protocol
          });
          if(x.protocol)this.
    // Simulated opponent behavior. This is isolated from live radio transport.
    demoRespond(x)
        }, 80);
        return
      }if(!this.meshDevice) {
        done('failed', {
          reason:'No radio'
        });
        this.connected=false;
        this.connectionStage='Disconnected';
        this.showDisconnectedError('send mesh messages');
        return
      }try {
        const result=this.meshDevice.sendText(x.text, u32(x.to), false);
        this.log('RADIO sendText invoked', {
          id:x.id, to:x.to
        });
        Promise.resolve(result).then(r=>done('sent', r)).catch(e=>done('failed', {
          error:e?.message||String(e)
        }));
        setTimeout(()=> {
          if(!finished) {
            this.log('OUT fallback: released without SDK acknowledgement', {
              id:x.id
            });
            done('sent', {
              id:x.id, fallback:true
            })
          }
        }, 1800)
      }catch(e) {
        done('failed', {
          error:e?.message||String(e)
        })
      }
    }, demoRespond(x) {
      const b=x.b, e=x.e;
      if(e.type==='I')setTimeout(()=> {
        b._demoShape=this.demoShape(stateOf(b).size);
        const picks=this.demoAttackCells(b);
        this.applyRemoteEvent( {
          game:b.id, seq:1, type:'T', payload:encodeCells(picks), raw:'demo'
        }, b.opponentNum)
      }, 650);
      else if(e.type==='T') {
        const shape=b._demoShape||this.demoShape(stateOf(b).size);
        let mask=0;
        decodeCells(e.payload).forEach((c, i)=> {
          if(shape.includes(c))mask|=1<<i
        });
        setTimeout(()=>this.applyRemoteEvent( {
          game:b.id, seq:e.seq+1, type:'O', payload:`${e.seq.toString(36)}.${mask.toString(36)}`, raw:'demo'
        }, b.opponentNum), 500);
        setTimeout(()=>this.demoSendAttack(b), 1100)
      }
    }, demoShape(n) {
      n=Math.max(2, Math.min(24, Number(n)||8));
      const start=Math.floor(Math.random()*64), shape=[start], used=new Set(shape);
      while(shape.length<n) {
        const base=shape[Math.floor(Math.random()*shape.length)], r=Math.floor(base/8), c=base%8, candidates=[];
        for(let dr=-1;
        dr<=1;
        dr++)for(let dc=-1;
        dc<=1;
        dc++) {
          if(!dr&&!dc)continue;
          const nr=r+dr, nc=c+dc, cell=nr*8+nc;
          if(nr>=0&&nr<8&&nc>=0&&nc<8&&!used.has(cell))candidates.push(cell)
        }if(candidates.length) {
          const cell=candidates[Math.floor(Math.random()*candidates.length)];
          used.add(cell);
          shape.push(cell)
        }else if(shape.length<n) {
          for(let i=0;
          i<64;
          i++)if(!used.has(i)&&shape.some(x=>Math.abs(Math.floor(x/8)-Math.floor(i/8))<=1&&Math.abs(x%8-i%8)<=1)) {
            used.add(i);
            shape.push(i);
            break
          }
        }
      }return shape.sort((a, c)=>a-c)
    }, demoSendAttack(b) {
      const s=stateOf(b);
      if(s.phase!=='attack'||s.actor===b.role)return;
      const picks=this.demoAttackCells(b);
      this.applyRemoteEvent( {
        game:b.id, seq:s.expected, type:'T', payload:encodeCells(picks), raw:'demo'
      }, b.opponentNum)
    }, demoAttackCells(b) {
      const used=new Set(this.attacksAgainstRole(b, b.role)), knownHits=[];
      for(const e of attacks(b)) {
        const attacker=attackerFor(b, e);
        if(attacker===b.role)continue;
        const outcome=stateOf(b).outMap.get(e.seq);
        if(!outcome)continue;
        decodeCells(e.payload).forEach((cell, i)=> {
          if(outcome.mask&(1<<i))knownHits.push(cell)
        })
      }const pool=[], add=v=> {
        if(v>=0&&v<64&&!used.has(v)&&!pool.includes(v))pool.push(v)
      };
      for(const hit of knownHits.slice().reverse()) {
        const r=Math.floor(hit/8), c=hit%8;
        [[0, 1], [1, 0], [0, -1], [-1, 0], [1, 1], [1, -1], [-1, 1], [-1, -1]].forEach(([dr, dc])=> {
          const nr=r+dr, nc=c+dc;
          if(nr>=0&&nr<8&&nc>=0&&nc<8)add(nr*8+nc)
        })
      }const parity=Math.random()<.5?0:1;
      const hunt=[];
      for(let i=0;
      i<64;
      i++)if(!used.has(i)&&((Math.floor(i/8)+i%8)%2===parity))hunt.push(i);
      for(let i=hunt.length-1;
      i>0;
      i--) {
        const j=Math.floor(Math.random()*(i+1));
        [hunt[i], hunt[j]]=[hunt[j], hunt[i]]
      }hunt.forEach(add);
      for(let i=0;
      i<64;
      i++)add(i);
      return pool.slice(0, 3)
    }, latestLocalBattleEvent(b) {
      // Control packets are intentionally excluded. A resync should replay the
      // latest meaningful event created by this device, not another resync.
      return ordered(b)
        .filter(event=>event.local&& !['RI', 'RS'].includes(event.type))
        .at(-1)||null
    }, resendLatestLocalEvent(b, reason='manual resync') {
      const latest=this.latestLocalBattleEvent(b);
      if(!latest) {
        this.log('No local battle event available to resend', {battle:b.id, reason});
        return false
      }
      this.log('Resending latest local battle event', {
        battle:b.id, sequence:latest.seq, type:latest.type, reason
      });
      this.sendEvent(b, latest);
      return true
    }, applyRemoteEvent(e, from) {
      const ownerKey=this.currentBattleOwnerKey;
      if(!ownerKey) {
        this.log('Battle packet ignored: no active node session', {event:e, from});
        return
      }
      let b=this.battles.find(x=>x.id===e.game&&x.ownerKey===ownerKey);
      if(!b) {
        const legacy=this.battles.find(x=>x.id===e.game&&!x.ownerKey);
        if(legacy) {
          legacy.ownerKey=ownerKey;
          b=legacy
        }
      }
      if(!b) {
        const sameId=this.battles.filter(x=>x.id===e.game);
        const compatible=sameId.find(x=>from===0||u32(x.opponentNum)===u32(from))||(sameId.length===1?sameId[0]:null);
        if(compatible) {
          compatible.ownerKey=ownerKey;
          b=compatible;
          this.log('Battle ownership reconciled for incoming event', {
            battle:e.game, from, ownerKey
          })
        }
      }
      if(e.type==='I'&&b?.role==='P1') {
        this.log('Outgoing invite echo ignored', e);
        return
      }if(e.type==='RS') {
        // A resync request is deliberately one-way: replay our latest event,
        // but do not send another RS packet back and create a loop.
        if(!b)return this.log('Resync request for unknown battle', e);
        b.events.push({
          ...e, at:now(), local:false
        });
        b.updatedAt=now();
        b.remoteLastSeen=now();
        this.log('Remote resync requested', {battle:b.id, from});
        this.resendLatestLocalEvent(b, 'remote resync request');
        this.activityAdd(`${b.opponentName}: ${this.eventName(e.type)}`, 'RX');
        this.showToast('Sync requested', `Nodes in this battle are waiting and syncing. Latest update resent to ${b.opponentName}.`, 'warn', {
          battleId:b.id, duration:3200
        });
        this.refreshBattleView();
        return
      }if(e.type==='RI') {
        if(!b)return this.log('Resend request for unknown battle', e);
        b.events.push({
          ...e, at:now(), local:false
        });
        b.updatedAt=now();
        b.remoteLastSeen=now();
        this.activityAdd(`${b.opponentName}: ${this.eventName(e.type)}`, 'RX');
        const requested=parseInt(e.payload, 36);
        const prior=eventBySeq(b, requested);
        if(prior) {
          this.log('Resending requested event', {
            requested
          });
          this.sendEvent(b, prior)
        }else this.log('Requested event unavailable', {
          requested
        });
        this.refreshBattleView();
        return
      }if(e.type==='D') {
        if(!b)return this.log('Delete request for unknown battle', e);
        if(u32(b.opponentNum)!==from)return this.log('Sender mismatch for delete request', {
          expected:b.opponentNum, from, event:e
        });
        const seenDelete=ordered(b).some(ev=>ev.type==='D'&&ev.local===false);
        if(!seenDelete) {
          b.events.push( {
            ...e, seq:nextSeq(b), at:now(), local:false
          })
        }
        b.status='declined';
        b.updatedAt=now();
        b.remoteLastSeen=now();
        this.activityAdd(`${b.opponentName} ended the battle`, 'DEL');
        this.showToast('Battle ended', `${b.opponentName} ended this battle.`, 'warn', {
          battleId:b.id, duration:5000
        });
        this.refreshBattleView();
        return
      }if(!b) {
        if(e.type!=='I')return this.log('Unknown battle event ignored', e);
        const node=this.nodes.find(n=>u32(n.num)===from);
        b=blankBattle( {
          id:e.game, ownerKey, opponentNum:from, opponentName:node?.name||this.nodeId(from), role:'P2', shapeSize:Number(e.payload), status:'invited'
        });
        this.battles.push(b)
      }if(u32(b.opponentNum)!==from)return this.log('Sender mismatch', e);
      const existing=eventBySeq(b, e.seq);
      if(existing) {
        // If both radios attacked on the same sequence, do not drop the remote
        // attack silently. Respond with a direct outcome for that remote attack
        // so both sides can recover from "processing attack" deadlock.
        if(e.type==='T'&&existing.type==='T'&&existing.local===true) {
          const cells=decodeCells(e.payload);
          let mask=0;
          cells.forEach((c, i)=> {
            if(b.localShape.includes(c))mask|=1<<i
          });
          const collisionOutcome= {
            game:b.id,
            seq:e.seq+1,
            type:'O',
            payload:`${e.seq.toString(36)}.${mask.toString(36)}`,
            at:now(),
            local:true
          };
          this.log('Attack sequence collision recovered', {
            battle:b.id, seq:e.seq, from, payload:e.payload
          });
          this.activityAdd(`${b.opponentName}: Attack collision recovered`, 'SYNC');
          this.sendEvent(b, collisionOutcome);
          this.showToast('Collision recovered', `Both nodes attacked at sequence ${e.seq.toString(36)}. Outcome was sent to ${b.opponentName}.`, 'warn', {
            battleId:b.id,
            duration:4200
          });
          return
        }
        this.log('Duplicate event ignored', e);
        return
      }const expected=nextSeq(b);
      if(e.seq>expected) {
        this.log('Missing event detected', {
          expected, received:e.seq
        });
        this.showToast('Manual resync available', `Missing battle traffic was detected. Use Resync if you want to request sequence ${expected.toString(36)}.`, 'warn', {
          battleId:b.id
        });
        return
      }if(e.seq<expected)return;
      b.events.push( {
        ...e, at:now(), local:false
      });
      b.updatedAt=now();
      b.remoteLastSeen=now();
      if(e.type==='O') {
        clearTimeout(b.recoveryTimer);
        b.recoveryTimer=null
      }if(e.type==='T'&&b.status!=='active')b.status='active';
      this.activityAdd(`${b.opponentName}: ${this.eventName(e.type)}`, 'RX');
      this.log('IN event applied', e);
      this.afterEvent(b, e);
      this.refreshBattleView()
    }, afterEvent(b, e) {
      const s=stateOf(b);
      if(e.type==='T'&&s.phase==='outcome'&&s.actor===b.role) {
        const cells=decodeCells(e.payload);
        let mask=0;
        cells.forEach((c, i)=> {
          if(b.localShape.includes(c))mask|=1<<i
        });
        this.emit(b, 'O', `${e.seq.toString(36)}.${mask.toString(36)}`, e.seq+1)
      }if(s.phase==='finished'&&!b.winner) {
        b.winner=s.winner;
        if(s.winner===b.role)this.profile.wins++;
        else this.profile.losses++;
        this.activityAdd(s.winner===b.role?`Victory over ${b.opponentName}`:`Defeat against ${b.opponentName}`, s.winner===b.role?'WIN':'LOSS');
        this.showToast(s.winner===b.role?'Victory':'Defeat', s.winner===b.role?`You defeated ${b.opponentName}.`:`${b.opponentName} destroyed your shape.`, s.winner===b.role?'success':'error', {
          battleId:b.id, duration:7000
        })
      }
    }, sendControl(b, type, payload) {
      const controlSeq=nextControlSeq(b);
      const e= {
        game:b.id, seq:controlSeq, type, payload, at:now(), local:true
      };
      b.events.push(e);
      b.updatedAt=now();
      this.sendEvent(b, e)
    }, resyncBattle() {
      if(!this.ensureLiveAction('resync battles'))return;
      const b=this.activeBattle;
      if(!b)return;
      if(this.resyncCooldownSeconds>0) {
        this.showToast('Please wait', `Resync can be used again in ${this.resyncCooldownSeconds}s.`, 'warn', {
          battleId:b.id, duration:2200
        });
        return;
      }

      // First replay this device's latest meaningful event. Then ask the other
      // player to do the same. The recipient handles RS without replying with
      // another RS packet, preventing an endless resync loop.
      const resent=this.resendLatestLocalEvent(b, 'manual resync');
      const expectedNow=stateOf(b).expected;
      this.sendControl(b, 'RS', 'LATEST');
      this.sendControl(b, 'RI', expectedNow.toString(36));
      this.startResyncCooldown(30);
      this.showToast(
        'Resync started',
        resent
          ? `Your latest update was resent. ${b.opponentName} was asked to resend theirs and sequence ${expectedNow.toString(36)}.`
          : `${b.opponentName} was asked to resend their latest update and sequence ${expectedNow.toString(36)}.`,
        'info',
        {battleId:b.id, duration:4500}
      )
    }, attackHistoryAgainstEnemy(b) {
      return this.attacksAgainstRole(b, b.role==='P1'?'P2':'P1')
    }, attacksAgainstRole(b, defender) {
      const out=[];
      for(const e of attacks(b)) {
        const attacker=attackerFor(b, e);
        const def=attacker==='P1'?'P2':'P1';
        if(def===defender)out.push(...decodeCells(e.payload))
      }return out
    }, enemyCellClass(i) {
      const b=this.activeBattle;
      if(!b)return {
      };
      const cls= {
        target:b.pendingTargets.includes(i)
      };
      for(const e of attacks(b)) {
        const attacker=attackerFor(b, e);
        if(attacker!==b.role)continue;
        const cells=decodeCells(e.payload), o=stateOf(b).outMap.get(e.seq);
        cells.forEach((c, j)=> {
          if(c===i&&o) {
            if(o.mask&(1<<j))cls.hit=true;
            else cls.miss=true
          }
        })
      }return cls
    }, myCellClass(i) {
      const b=this.activeBattle;
      if(!b)return {
      };
      const cls= {
        shape:b.localShape.includes(i)
      };
      for(const e of attacks(b)) {
        const attacker=attackerFor(b, e);
        if(attacker===b.role)continue;
        const cells=decodeCells(e.payload), o=stateOf(b).outMap.get(e.seq);
        cells.forEach((c, j)=> {
          if(c===i) {
            cls.incoming=true;
            if(o) {
              if(o.mask&(1<<j))cls.hit=true;
              else cls.miss=true
            }
          }
        })
      }return cls
    }, battleStatus(b) {
      const s=stateOf(b);
      if(s.phase==='draft')return'Drafting';
      if(s.phase==='invited')return b.role==='P1'?'Invite sent':'Incoming invite';
      if(s.phase==='attack')return s.actor===b.role?'Your turn':'Opponent turn';
      if(s.phase==='outcome')return'Processing attack';
      if(s.phase==='finished')return s.winner===b.role?'Victory':'Defeat';
      if(s.phase==='declined')return'Declined';
      return'Syncing'
    }, battleClass(b) {
      const s=stateOf(b);
      if(s.phase==='finished')return s.winner===b.role?'active':'invite';
      if(s.phase==='invited')return'invite';
      if(s.phase==='attack'&&s.actor===b.role)return'turn';
      return'active'
    }, battleSummary(b) {
      const s=stateOf(b);
      return`${s.p1Hits}/${s.size||0} vs ${s.p2Hits}/${s.size||0} · ${fmtTime(b.updatedAt)}`
    }, battleBadge(n) {
      const bs=this.scopedBattles.filter(b=>u32(b.opponentNum)===u32(n.num));
      const b=bs.sort((a, c)=>c.updatedAt-a.updatedAt)[0];
      return b? {
        text:this.battleStatus(b), class:this.battleClass(b)
      }:null
    }, eventName(t) {
      return( {
        I:'Invite', A:'Legacy accept', D:'Decline / Delete', T:'Attack', O:'Outcome', RI:'Missing event request', RS:'Battle resync', GO:'Game over'
      })[t]||t
    }, showToast(title, message='', kind='info', opts= {
    }) {
      const id=uid(8), icons= {
        info:'⌁', success:'✓', warn:'!', error:'×'
      };
      const toast= {
        id, title, message, kind, icon:opts.icon||icons[kind]||'⌁', battleId:opts.battleId||null, nodeNum:opts.nodeNum||null
      };
      this.toasts.unshift(toast);
      this.toasts=this.toasts.slice(0, 3);
      if(opts.duration!==0)setTimeout(()=>this.removeToast(id), opts.duration||4200)
    }, removeToast(id) {
      this.toasts=this.toasts.filter(t=>t.id!==id)
    }, handleToast(t) {
      if(t.battleId) {
        this.removeToast(t.id);
        this.openBattle(t.battleId)
      }else if(t.nodeNum) {
        const n=this.nodes.find(x=>u32(x.num)===u32(t.nodeNum));
        if(n) {
          this.removeToast(t.id);
          this.viewNode(n)
        }
      }
    }, closeConfirm() {
      this.confirmDialog=null
    }, runConfirm() {
      const d=this.confirmDialog;
      this.confirmDialog=null;
      try {
        d?.action?.()
      }catch(e) {
        this.showToast('Action failed', e?.message||String(e), 'error')
      }
    }, async copyLogs() {
      await navigator.clipboard?.writeText(this.logs.map(l=>`[${new Date(l.at).toISOString()}] ${l.text} ${l.data?this.safeJson(l.data):''}`).join('\n'))
    }, downloadState() {
      const blob=new Blob([JSON.stringify( {
        app:'MeshStrike', exportedAt:new Date().toISOString(), profile:this.profile, battles:this.battles
      }, null, 2)], {
        type:'application/json'
      });
      const a=document.createElement('a');
      a.href=URL.createObjectURL(blob);
      a.download=`meshstrike-${new Date().toISOString().slice(0,10)}.json`;
      a.click();
      URL.revokeObjectURL(a.href)
    }
  }
}).mount('#app');
