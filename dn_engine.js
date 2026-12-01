/* Entropy Intelligence V6 — pure, side-effect-free calculations, no venue I/O. */
(function(root){
 'use strict';
 const finite=x=>typeof x==='number'&&Number.isFinite(x);
 function funding({entropyRate,otherRate,notional,hours,persistence=1}){
  if(![entropyRate,otherRate,notional,hours,persistence].every(finite)||notional<=0||hours<=0||persistence<0||persistence>1)return null;
  const delta=entropyRate-otherRate;
  const direction=delta>=0?'SHORT':'LONG';
  return {direction,delta,hourly:Math.abs(delta)*notional*persistence,gross:Math.abs(delta)*notional*hours*persistence};
 }
 function walkBook(levels,side,notional,reference){
  if(!Array.isArray(levels)||!finite(notional)||notional<=0||!finite(reference)||reference<=0)return null;
  const norm=levels.map(l=>({price:Number(l.px),qty:Number(l.sz)})).filter(x=>finite(x.price)&&x.price>0&&finite(x.qty)&&x.qty>0);
  if(!norm.length)return null;
  // Match equal base quantities at reference price, rather than equal order-book top-price quantities.
  const target=notional/reference; let remain=target,turnover=0;
  for(const l of norm){const q=Math.min(remain,l.qty);turnover+=q*l.price;remain-=q;if(remain<target*1e-10)break;}
  if(remain>target*1e-7)return null;
  const vwap=turnover/target;
  const cost=side==='buy'?(turnover-notional):(notional-turnover);
  return {side,reference,targetQuantity:target,vwap,turnover,cost,top:norm[0].price};
 }
 function evaluate({fundingData,entryEntropy,entryOther,entropyFeeRate,otherFeeRate,exitSlippageRate,exitBasisChange=0}){
  if(!fundingData||!entryEntropy||!entryOther)return {status:'incomplete',reason:'Missing executable-depth estimates for both entries',net12:null,net24:null};
  if(![entropyFeeRate,otherFeeRate,exitSlippageRate,exitBasisChange].every(finite)||entropyFeeRate<0||otherFeeRate<0||exitSlippageRate<0)return {status:'incomplete',reason:'Invalid fee or exit assumptions',net12:null,net24:null};
  const n=fundingData.notional;
  const entryFees=entryEntropy.turnover*entropyFeeRate+entryOther.turnover*otherFeeRate;
  const exitFees=n*(entropyFeeRate+otherFeeRate); // scenario with unchanged exit notional
  const entryPriceCost=entryEntropy.cost+entryOther.cost; // vs own marks, not a basis convergence claim
  const exitReserve=2*n*exitSlippageRate;
  const costs=entryPriceCost+entryFees+exitFees+exitReserve;
  const calc=h=>funding({...fundingData,hours:h})?.gross-costs+exitBasisChange;
  const net12=calc(12),net24=calc(24);
  return {status:net24>=0?'entry_validated':'not_profitable',entryPriceCost,entryFees,exitFees,exitReserve,costs,net12,net24,
   reason:'Entry L2 snapshot; exit liquidity and basis change are unverified scenarios, not executable or guaranteed returns'};
 }
 function freshness(t1,t2,now=Date.now(),maxAgeMs=120000,maxSkewMs=30000){
  if(![t1,t2,now].every(finite))return {valid:false,reason:'Missing observation timestamp'};
  if(now-t1>maxAgeMs||now-t2>maxAgeMs||t1>now+5000||t2>now+5000)return {valid:false,reason:'Stale or future-dated observation'};
  if(Math.abs(t1-t2)>maxSkewMs)return {valid:false,reason:'Unsynchronized entry snapshots'};
  return {valid:true,ageMs:Math.max(now-t1,now-t2),skewMs:Math.abs(t1-t2)};
 }
 function quoteKind(bookType,hasFirmSizeQuote=false){return bookType==='RFQ'&&!hasFirmSizeQuote?'indicative':bookType==='L2'?'l2_snapshot':'incomplete';}
 const api={funding,walkBook,evaluate,freshness,quoteKind};
 if(typeof module!=='undefined'&&module.exports)module.exports=api;
 root.DNEngine=api;
})(typeof globalThis!=='undefined'?globalThis:this);
