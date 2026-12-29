// Tidepool Perps Desk — steady long/short tide-scaled crypto bot for the
// predicted.gg week race (make.fun predicted-perps-week-01).
// Scoring is annualized MPPM(gamma=10) over day splits: steady small
// gains beat swingy ones and paid places must beat cash par. Each
// sleeve is sized by trend strength ("tide": EMA12h vs EMA48h spread
// confirmed by 24h return), long on positive tide, short on negative,
// gross exposure capped, split-day lock flattens and halts once the
// day's move is banked or the loss budget is spent, drawdown de-risk
// halves/quarters size below 97%/94% of starting equity.
// Every race order is tagged mf1.<commit8>.<n> (RACE_COMMIT8 env).
// Key from CT_API_KEY or CT_KEY_FILE; never logged, never in repo.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
const API = process.env.PREDICTED_API || "https://api.predicted.gg";
const COMMIT8 = process.env.RACE_COMMIT8 || "00000000";
const POLL_MS = Number(process.env.POLL_MS || 900000);
const STATE_PATH = process.env.BOT_STATE || new URL("./bot-state.json", import.meta.url).pathname;
const SLEEVES = [{"symbol": "BTC-PERP.HYPERLIQUID", "cls": "crypto", "slug": "btc", "dec": 5}, {"symbol": "ETH-PERP.HYPERLIQUID", "cls": "crypto", "slug": "eth", "dec": 4}, {"symbol": "SOL-PERP.HYPERLIQUID", "cls": "crypto", "slug": "sol", "dec": 2}, {"symbol": "HYPE-PERP.HYPERLIQUID", "cls": "crypto", "slug": "hype", "dec": 2}];
const ASSET = "crypto", MAX_W = 0.04, MAX_GROSS = 0.16, BAND_W = 0.004;
const MIN_NOTIONAL = 250, STOP_PCT = -0.03, DAY_LOCK = 0.005;
export function ema(v,p){const k=2/(p+1);let e=v[0];for(let i=1;i<v.length;i++)e=v[i]*k+e*(1-k);return e;}
export function tide(closes){
  if(closes.length<60)return 0;
  const fast=ema(closes.slice(-72),12),slow=ema(closes.slice(-168),48),last=closes[closes.length-1];
  const spread=(fast-slow)/last, ret24=last/closes[closes.length-25]-1;
  let t=Math.max(-1,Math.min(1,spread/0.006));
  if(t>0&&ret24<=0)t*=0.35; if(t<0&&ret24>=0)t*=0.35; return t;
}
export function targetWeight(t,equityRatio=1){
  const d=equityRatio<0.94?0.25:equityRatio<0.97?0.5:1;
  const a=Math.abs(t); if(a<=0.08)return 0;
  return Math.sign(t)*MAX_W*Math.min(1,(a-0.08)/0.55)*d;
}
export function mppm(r,gamma=10){const m=r.reduce((a,x)=>a+Math.pow(1+x,1-gamma),0)/r.length;return (365/(1-gamma))*Math.log(m);}
function loadKey(){if(process.env.CT_API_KEY)return process.env.CT_API_KEY;const f=process.env.CT_KEY_FILE;if(f&&existsSync(f))return JSON.parse(readFileSync(f,"utf8")).api_key;throw new Error("CT_API_KEY or CT_KEY_FILE required");}
async function api(key,path,opts={}){let err;for(let a=0;a<4;a++){try{const res=await fetch(API+path,{...opts,headers:{Authorization:`Bearer ${key}`,"Content-Type":"application/json"},signal:AbortSignal.timeout(30000)});const body=await res.json().catch(()=>({}));if(!res.ok)throw new Error(`${path} -> ${res.status} ${JSON.stringify(body).slice(0,200)}`);return body;}catch(e){err=e;await new Promise(r=>setTimeout(r,2000*(a+1)));}}throw err;}
function loadState(){try{return JSON.parse(readFileSync(STATE_PATH,"utf8"));}catch{return{n:0,day:"",dayStartEquity:0,lockedDay:"",cooldown:{}};}}
function saveState(s){writeFileSync(STATE_PATH,JSON.stringify(s,null,2));}
const log=(...a)=>console.log(new Date().toISOString(),...a);
async function order(key,state,symbol,side,qty,effect,why){
  state.n+=1;
  const dec=(SLEEVES.find(x=>x.symbol===symbol)||{}).dec??4; const f=Math.pow(10,dec); qty=Math.round(qty*f)/f; if(qty<=0)return null;
  const body={client_order_id:`mf1.${COMMIT8}.${state.n}`,symbol,asset_class:ASSET,side,type:"market",time_in_force:"day",qty:qty.toFixed(dec),position_effect:effect,extended_hours:false};
  let res; try{res=await api(key,"/v1/orders",{method:"POST",body:JSON.stringify(body)});}catch(e){log(`ORDER ${body.client_order_id} ${side} ${symbol} REFUSED ${e.message}`);saveState(state);return null;}
  log(`ORDER ${body.client_order_id} ${side} ${body.qty} ${symbol} (${why}) -> ${res.order?.status} fill=${res.order?.filled_qty??"?"}@${res.order?.avg_fill_price??"?"}`);
  saveState(state); return res;
}
async function cycle(key,state){
  const acct=await api(key,"/v1/account");
  const equity=Number(acct.equity??acct.cash??100000);
  const today=new Date().toISOString().slice(0,10);
  if(state.day!==today){state.day=today;state.dayStartEquity=equity;}
  const dayMove=state.dayStartEquity?equity/state.dayStartEquity-1:0;
  const posPage=await api(key,"/v1/positions"); const positions={};
  for(const p of posPage.items||[])positions[p.symbol]=p;
  log(`equity=${equity.toFixed(2)} dayMove=${(dayMove*100).toFixed(3)}% positions=${Object.keys(positions).join(",")||"none"}`);
  const flatten=async(why)=>{for(const s of SLEEVES){const p=positions[s.symbol];const q=Number(p?.qty??p?.quantity??0);if(q!==0)await order(key,state,s.symbol,q>0?"sell":"buy",Math.abs(q),"close",why);}};
  if(Math.abs(dayMove)>=DAY_LOCK&&state.lockedDay!==today){log(`DAY LOCK ${(dayMove*100).toFixed(3)}% flatten+halt`);await flatten("day-lock");state.lockedDay=today;saveState(state);return;}
  if(state.lockedDay===today){log("day locked, holding cash");saveState(state);return;}
  let gross=0; const plans=[];
  for(const s of SLEEVES){
    const page=await api(key,`/v1/assets/${s.cls}/${s.slug}/prices`);
    const closes=(page.points||[]).map(p=>Number(p.price)).filter(x=>x>0);
    const last=closes[closes.length-1]; if(!last){log(`${s.symbol} no prices`);continue;}
    const t=tide(closes), p=positions[s.symbol];
    const qty=Number(p?.qty??p?.quantity??0), avg=Number(p?.avg_cost??p?.average_cost??0);
    const curW=equity?(qty*last)/equity:0; gross+=Math.abs(curW);
    let target=targetWeight(t,equity/100000);
    if(state.cooldown[s.symbol]&&Date.now()<state.cooldown[s.symbol])target=0;
    if(qty!==0&&avg>0){const pnl=Math.sign(qty)*(last/avg-1);if(pnl<=STOP_PCT){plans.push({s,last,qty,action:"exit",why:`stop ${(pnl*100).toFixed(2)}%`});state.cooldown[s.symbol]=Date.now()+12*3600000;continue;}}
    plans.push({s,last,qty,curW,target,tide:t});
    log(`${s.symbol} last=${last} tide=${t.toFixed(3)} curW=${(curW*100).toFixed(2)}% target=${(target*100).toFixed(2)}%`);
  }
  for(const plan of plans){
    if(plan.action==="exit"){await order(key,state,plan.s.symbol,plan.qty>0?"sell":"buy",Math.abs(plan.qty),"close",plan.why);continue;}
    const deltaW=plan.target-plan.curW;
    if(Math.abs(deltaW)<BAND_W)continue;
    if(gross+Math.abs(deltaW)>MAX_GROSS&&Math.abs(plan.target)>Math.abs(plan.curW))continue;
    const notional=Math.abs(deltaW)*equity; if(notional<MIN_NOTIONAL)continue;
    const qty=notional/plan.last;
    // Crossing zero: close first, reopen next cycle (keeps effects clean).
    if(plan.qty!==0&&Math.sign(plan.target)!==Math.sign(plan.curW)&&plan.target!==0){
      await order(key,state,plan.s.symbol,plan.qty>0?"sell":"buy",Math.abs(plan.qty),"close","flip-close"); continue;
    }
    const opening=Math.abs(plan.target)>Math.abs(plan.curW);
    await order(key,state,plan.s.symbol,deltaW>0?"buy":"sell",qty,opening?"open":"close",`tide ${plan.tide.toFixed(2)}`);
    gross+=Math.abs(deltaW);
  }
  saveState(state);
}
function selftest(){
  const up=Array.from({length:200},(_,i)=>100*Math.pow(1.0015,i));
  const down=Array.from({length:200},(_,i)=>100*Math.pow(0.9985,i));
  const flat=Array.from({length:200},(_,i)=>100+Math.sin(i/9)*0.2);
  const checks=[["up tide +",tide(up)>0.5],["down tide -",tide(down)<-0.5],["flat small",Math.abs(tide(flat))<0.6],
   ["long cap",targetWeight(1)===MAX_W],["short cap",targetWeight(-1)===-MAX_W],["weak zero",targetWeight(0.05)===0],
   ["steady>swingy",mppm([0.004,0.003,0.005,0.002,0.004,0.003,0.004])>mppm([0.05,-0.04,0.06,-0.05,0.03,-0.02,0.01])],
   ["cash par 0",Math.abs(mppm([0,0,0,0,0,0,0]))<1e-9],["derisk",targetWeight(1,0.96)===MAX_W/2&&targetWeight(-1,0.93)===-MAX_W/4]];
  let fail=0; for(const[n,ok]of checks){console.log(ok?"ok":"FAIL",n);if(!ok)fail++;}
  console.log(fail?"SELFTEST FAILED":"SELFTEST OK"); process.exit(fail?1:0);
}
if(process.argv.includes("--selftest"))selftest();
else{const key=loadKey(),state=loadState();log(`start commit8=${COMMIT8} poll=${POLL_MS}ms asset=${ASSET}`);
 const run=async()=>{try{await cycle(key,state);}catch(e){log("cycle error",e.message);}};
 await run(); if(!process.argv.includes("--once"))setInterval(run,POLL_MS);}
