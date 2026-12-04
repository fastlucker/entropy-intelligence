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
 /** Scenario, NOT an executable price or statistically calibrated confidence.
     Missing price impact can only be represented by an explicit ZERO-IMPACT
     assumption, never by claiming that the observed impact is zero. */
 function scenario({fundingData,entropyEntry=null,otherEntry=null,entropyFeeRate,otherFeeRate,exitSlippageRate,entryBasisSensitivityBps=50}){
  const n=fundingData?.notional;
  if(!finite(n)||n<=0||![entropyFeeRate,otherFeeRate,exitSlippageRate].every(finite)||
     entropyFeeRate<0||otherFeeRate<0||exitSlippageRate<0||!finite(entryBasisSensitivityBps)||entryBasisSensitivityBps<0)
   return {status:'unavailable',reason:'Missing or invalid notional, fee or reserve assumptions'};
  const e=entropyEntry??{turnover:n,cost:0},o=otherEntry??{turnover:n,cost:0};
  if(![e.turnover,e.cost,o.turnover,o.cost].every(finite)||e.turnover<=0||o.turnover<=0)
   return {status:'unavailable',reason:'Invalid entry proxy'};
  const entryCost=e.cost+o.cost;
  const entryFees=e.turnover*entropyFeeRate+o.turnover*otherFeeRate;
  const exitFees=n*(entropyFeeRate+otherFeeRate); // unchanged exit notional assumption
  const exitReserve=2*n*exitSlippageRate;
  const costs=entryCost+entryFees+exitFees+exitReserve;
  const g12=funding({...fundingData,hours:12}),g24=funding({...fundingData,hours:24});
  if(!g12||!g24)return {status:'unavailable',reason:'Funding snapshot not usable'};
  const basisSensitivity=n*entryBasisSensitivityBps/10000;
  return {status:'scenario_only',entryCost,entryFees,exitFees,exitReserve,costs,
   net12:g12.gross-costs,net24:g24.gross-costs,gross12:g12.gross,gross24:g24.gross,
   basisSensitivity,entropyProxy:entropyEntry===null,otherProxy:otherEntry===null,
   reason:'Assumed zero future basis change, constant funding projection, and configurable exit reserve; no guaranteed executable prices'};
 }
 function freshness(t1,t2,now=Date.now(),maxAgeMs=120000,maxSkewMs=30000){
  if(![t1,t2,now].every(finite))return {valid:false,reason:'Missing observation timestamp'};
  if(now-t1>maxAgeMs||now-t2>maxAgeMs||t1>now+5000||t2>now+5000)return {valid:false,reason:'Stale or future-dated observation'};
  if(Math.abs(t1-t2)>maxSkewMs)return {valid:false,reason:'Unsynchronized entry snapshots'};
  return {valid:true,ageMs:Math.max(now-t1,now-t2),skewMs:Math.abs(t1-t2)};
 }
 /** Public Variational v2 quote tiers are non-firm and NOT matched to requested size. */
 function indicativeRFQ(quotes,entrySide,notional,mark,now=Date.now(),maxQuoteAgeMs=120000){
  if(!quotes||!['buy','sell'].includes(entrySide)||!finite(notional)||notional<=0||!finite(mark)||mark<=0)
   return {status:'incomplete',reason:'Missing or invalid RFQ inputs'};
  const timestamp=Date.parse(quotes.updated_at||'');
  if(!finite(timestamp))return {status:'incomplete',reason:'RFQ quote timestamp missing'};
  const ageMs=now-timestamp;
  if(ageMs< -5000||ageMs>maxQuoteAgeMs)return {status:'stale',reason:'RFQ quote expired',ageMs};
  const tiers=[['size_1k',1000],['size_100k',100000],['size_1m',1000000]]
   .map(([key,size])=>({key,size,bid:Number(quotes[key]?.bid),ask:Number(quotes[key]?.ask)}))
   .filter(t=>finite(t.bid)&&finite(t.ask)&&t.bid>0&&t.ask>0&&t.ask>=t.bid);
  if(!tiers.length)return {status:'incomplete',reason:'No valid two-sided public RFQ tier',ageMs};
  // Closest by multiplicative size, not executable size; no interpolation and no firm quote.
  const tier=tiers.sort((a,b)=>Math.abs(Math.log(notional/a.size))-Math.abs(Math.log(notional/b.size)))[0];
  const price=entrySide==='buy'?tier.ask:tier.bid;
  const baseQuantity=notional/mark;
  const proxyCost=entrySide==='buy'?(price-mark)*baseQuantity:(mark-price)*baseQuantity;
  return {status:'indicative',tier:tier.key,tierNotional:tier.size,requestedNotional:notional,
   quoteTime:timestamp,ageMs,bid:tier.bid,ask:tier.ask,side:entrySide,price,
   proxyCost,spreadBps:10000*(tier.ask-tier.bid)/mark,
   reason:'Public RFQ tier is size-mismatched, indicative and not firm; no executable net P&L'};
 }
 /** Extended public book is RFQ-indicative. Receipt age is NOT underlying maker-quote age. */
 function indicativeBookRFQ(book,entrySide,notional,mark,now=Date.now(),maxReceiptAgeMs=120000){
  if(!book||!['buy','sell'].includes(entrySide)||!finite(notional)||notional<=0||!finite(mark)||mark<=0)
   return {status:'incomplete',reason:'Missing or invalid RFQ book inputs'};
  const received=Number(book.collectedAt);
  if(!finite(received)||received<=0)return {status:'incomplete',reason:'Book collection timestamp missing'};
  const receiptAgeMs=now-received;
  if(receiptAgeMs < -5000||receiptAgeMs > maxReceiptAgeMs)
   return {status:'stale',reason:'RFQ public book response too old',receiptAgeMs};
  const first=(x)=>Array.isArray(x)&&x.length?Number(x[0]?.px):NaN;
  const bid=first(book.levels?.[0]),ask=first(book.levels?.[1]);
  if(!finite(bid)||!finite(ask)||bid<=0||ask<=0||ask<bid)
   return {status:'incomplete',reason:'Public RFQ book lacks valid bid and ask',receiptAgeMs};
  const price=entrySide==='buy'?ask:bid;
  const proxyCost=(entrySide==='buy'?price-mark:mark-price)*(notional/mark);
  return {status:'indicative',bid,ask,price,side:entrySide,proxyCost,
   spreadBps:10000*(ask-bid)/((bid+ask)/2),receiptAgeMs,receivedAt:received,
   reason:'Public RFQ book is non-firm; quote-level age, size availability and execution are unknown'};
 }
 function quoteKind(bookType,hasFirmSizeQuote=false){return bookType==='RFQ'&&!hasFirmSizeQuote?'indicative':bookType==='L2'?'l2_snapshot':'incomplete';}
 const EXTENDED_RWA=new Set('AAPL MSFT NVDA META GOOGL GOOG AMZN TSLA INTC MU SNDK NBIS CRCL IONQ COIN MSTR PLTR AMD ORCL AVGO NFLX HOOD HOODX TSLA SKHX EWY DRAM SPY QQQ GLD SLV OAI'.split(' '));
 const EXTENDED_CRYPTO=new Set('BTC ETH SOL HYPE XRP BNB DOGE ADA AVAX LINK LTC BCH UNI AAVE SUI TON DOT'.split(' '));
 function extendedMarketClass(ticker,override='auto'){
  if(override==='rwa'||override==='crypto')return {category:override,verified:false,classification:'user-forced'};
  const t=String(ticker||'').replace(/^.*:/,'').replace(/-(USD|USDC|PERP)$/i,'').toUpperCase();
  if(EXTENDED_RWA.has(t))return {category:'rwa',verified:false,classification:'ticker-heuristic'};
  if(EXTENDED_CRYPTO.has(t))return {category:'crypto',verified:false,classification:'ticker-heuristic'};
  return {category:'unknown',verified:false,classification:'unknown-fallback-crypto'};
 }
 function feeRateForPair({venue,ticker,extendedOverride='auto',rates={}}){
  const pct=(v)=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=5?v/100:null;
  if(venue==='Extended'){
   const market=extendedMarketClass(ticker,extendedOverride);
   const n=market.category==='rwa'?rates.extendedRwa:rates.extendedCrypto;
   return {rate:pct(n),category:market.category,classification:market.classification,accountVerified:false};
  }
  const field={HL:'hip3',Arcus:'arcus',Variational:'variational'}[venue]||'other';
  return {rate:pct(rates[field]),category:'all',classification:'configured',accountVerified:false};
 }
 const api={funding,walkBook,evaluate,scenario,freshness,quoteKind,indicativeRFQ,indicativeBookRFQ,extendedMarketClass,feeRateForPair};
 if(typeof module!=='undefined'&&module.exports)module.exports=api;
 root.DNEngine=api;
})(typeof globalThis!=='undefined'?globalThis:this);
