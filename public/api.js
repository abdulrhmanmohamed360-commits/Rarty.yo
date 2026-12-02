// Leaderboard client. Rankings use server-measured elapsed time from the API.
// This is not deterministic puzzle verification: automated clients can still wait out the minimum time.
// Do not use leaderboard entries as proof for monetary rewards.
// A player appears on the board after choosing a name (Leaderboard screen) and clearing at least one room.
const API={base:'/api',_topPending:null,
configured(){return !!this.base},
async top(){
if(this._topPending)return this._topPending;
this._topPending=(async()=>{const c=new AbortController(),timer=setTimeout(()=>c.abort(),12000);try{const r=await fetch(this.base+'/leaderboard?limit=100',{headers:{Accept:'application/json'},credentials:'same-origin',signal:c.signal});if(!r.ok)throw new Error('http '+r.status);return r.json()}finally{clearTimeout(timer)}})();
try{return await this._topPending}finally{this._topPending=null}
},
async submit(){return false}};

// Privacy-minimized page-view event; the API stores a salted network hash, never the raw IP.
try { const page = location.pathname.slice(0, 80); fetch('/api/track', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', keepalive: true, body: JSON.stringify({ page }) }).catch(() => {}); } catch (_) {}
