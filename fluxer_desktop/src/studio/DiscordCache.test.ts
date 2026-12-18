// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe,expect,it} from 'vitest';
import {discordRateLimitInfo,exponentialBackoffMs,SerializedLoadGate,SERIALIZED_LOAD_GATE_FAILURE_ROW_CAP,SwrCache} from '@electron/studio/DiscordCache';
describe('SwrCache',()=>{
 it('dedupes and serves stale instantly',async()=>{
  let now=0;const cache=new SwrCache<number>(()=>now);let loads=0;
  const loader=async()=>{loads++;return loads;};
  expect(await Promise.all([cache.get('g',100,loader),cache.get('g',100,loader)])).toEqual([1,1]);
  expect(loads).toBe(1); now=50; expect(await cache.get('g',100,loader)).toBe(1); expect(loads).toBe(1);
  now=200; expect(await cache.get('g',100,loader)).toBe(1);
  await new Promise((r)=>setTimeout(r,0)); expect(cache.peek('g')).toBe(2);
 });
});
describe('SwrCache generation + failure TTL',()=>{
 it('invalidate during in-flight load does not repopulate stale data',async()=>{
  const cache=new SwrCache<string>(()=>0);
  let resolveLoad:(v:string)=>void=()=>undefined;
  const pending=cache.get('messages:1:50',10000,()=>new Promise<string>((r)=>{resolveLoad=r;}));
  cache.invalidate('messages:1:');
  resolveLoad('pre-send');
  expect(await pending).toBe('pre-send');
  expect(cache.peek('messages:1:50')).toBeUndefined();
  expect(await cache.get('messages:1:50',10000,async()=>'post-send')).toBe('post-send');
 });
 it('slow detached load landing after a newer entry does not overwrite it',async()=>{
  const cache=new SwrCache<string>(()=>0);
  let resolveOld:(v:string)=>void=()=>undefined;
  const old=cache.get('messages:1:20',10000,()=>new Promise<string>((r)=>{resolveOld=r;}));
  // Force/explicit refresh invalidates and lands first.
  cache.invalidate('messages:1:');
  expect(await cache.get('messages:1:20',10000,async()=>'newer')).toBe('newer');
  expect(cache.peek('messages:1:20')).toBe('newer');
  // The older detached load is still running; its generation row
  // must survive until it settles or it would pass as generation 0
  // and store pre-refresh data over the newer entry.
  resolveOld('pre-refresh');
  expect(await old).toBe('pre-refresh');
  expect(cache.peek('messages:1:20')).toBe('newer');
  expect(cache.generationCount).toBe(0);
 });
 it('slow detached load after expire does not overwrite the refreshed entry',async()=>{
  const cache=new SwrCache<string>(()=>0);
  let resolveOld:(v:string)=>void=()=>undefined;
  const old=cache.get('messages:2:20',10000,()=>new Promise<string>((r)=>{resolveOld=r;}));
  cache.expire('messages:2:');
  expect(await cache.get('messages:2:20',10000,async()=>'refreshed')).toBe('refreshed');
  resolveOld('stale');
  expect(await old).toBe('stale');
  expect(cache.peek('messages:2:20')).toBe('refreshed');
  expect(cache.generationCount).toBe(0);
 });
 it('a synchronously throwing loader rejects, serves stale, and leaks no bookkeeping',async()=>{
  let now=0;const cache=new SwrCache<string>(()=>now);
  await expect(cache.get('g',100,()=>{throw new Error('sync');})).rejects.toThrow('sync');
  expect(await cache.get('g',100,async()=>'good')).toBe('good');
  now=200; // stale hit must answer, not throw the refresh error
  expect(await cache.get('g',100,()=>{throw new Error('sync2');})).toBe('good');
  await new Promise((r)=>setTimeout(r,0));
  cache.invalidate('g');expect(cache.generationCount).toBe(0);
  expect(await cache.get('g',100,async()=>'again')).toBe('again');
 });
 it('failure results expire after the short failure TTL',async()=>{
  let now=0;const cache=new SwrCache<{ok:boolean}>(()=>now);let loads=0;
  const loader=async()=>{loads++;return {ok:loads>1};};
  const opts={isFailure:(d:{ok:boolean})=>!d.ok,failureTtlMs:3000};
  expect((await cache.get('guilds',30000,loader,opts)).ok).toBe(false);
  now=1000;expect((await cache.get('guilds',30000,loader,opts)).ok).toBe(false);expect(loads).toBe(1);
  now=4000;const stale=await cache.get('guilds',30000,loader,opts);
  await new Promise((r)=>setTimeout(r,0));
  expect(loads).toBe(2);expect(cache.peek('guilds')?.ok).toBe(true);
  expect(stale.ok).toBe(false);
 });
});
describe('SwrCache expire (soft invalidation)',()=>{
 it('serves stale instantly and refreshes in background',async()=>{
  let now=0;const cache=new SwrCache<number>(()=>now);let loads=0;
  const loader=async()=>{loads++;return loads;};
  expect(await cache.get('overview:1:full',60000,loader)).toBe(1);
  now=1000;cache.expire('overview:1:');
  // Stale copy answers immediately; refresh lands behind it.
  expect(await cache.get('overview:1:full',60000,loader)).toBe(1);
  await new Promise((r)=>setTimeout(r,0));
  expect(loads).toBe(2);expect(cache.peek('overview:1:full')).toBe(2);
 });
 it('expire during in-flight load does not store pre-change data',async()=>{
  const cache=new SwrCache<string>(()=>0);
  let resolveLoad:(v:string)=>void=()=>undefined;
  const pending=cache.get('overview:1:core',60000,()=>new Promise<string>((r)=>{resolveLoad=r;}));
  cache.expire('overview:1:');
  resolveLoad('pre-change');
  expect(await pending).toBe('pre-change');
  expect(cache.peek('overview:1:core')).toBeUndefined();
 });
});
describe('SwrCache LRU cap + generation cleanup + limit normalization',()=>{
 it('evicts least-recently-used entries beyond the cap',async()=>{
  const cache=new SwrCache<number>(()=>0,3);
  for(const k of ['a','b','c']) await cache.get(k,10000,async()=>k.length);
  await cache.get('a',10000,async()=>99); // touch a -> b is LRU
  await cache.get('d',10000,async()=>4);
  expect(cache.size).toBe(3);
  expect(cache.peek('b')).toBeUndefined();
  expect(cache.peek('a')).toBe(1);
  expect(cache.peek('d')).toBe(4);
 });
 it('invalidate of idle keys leaves no generation bookkeeping',async()=>{
  const cache=new SwrCache<number>(()=>0);
  for(let i=0;i<50;i++) cache.invalidate(`messages:${i}:`);
  expect(cache.generationCount).toBe(0);
  await cache.get('x',10000,async()=>1);
  cache.invalidate('x');
  expect(cache.generationCount).toBe(0);
  expect(cache.peek('x')).toBeUndefined();
 });
 it('normalizes non-finite/negative TTLs instead of poisoning freshness',async()=>{
  let now=0;const cache=new SwrCache<number>(()=>now);let loads=0;
  const loader=async()=>++loads;
  expect(await cache.get('k',Number.NaN,loader)).toBe(1);
  now=10; // ttl normalized to 0: stale served, background refresh
  expect(await cache.get('k',-5,loader)).toBe(1);
  await new Promise((r)=>setTimeout(r,0));
  expect(loads).toBe(2);
 });
});

describe('SwrCache pinned keys (selected/voice/unread)',()=>{
 it('never evicts pinned entries under LRU pressure',async()=>{
  const pinned=new Set(['guilds','channels:voice-guild','messages:unread-ch:20']);
  const cache=new SwrCache<number>(()=>0,3,(key)=>pinned.has(key));
  for(const k of ['guilds','channels:voice-guild','messages:unread-ch:20']) await cache.get(k,10000,async()=>1);
  for(const k of ['channels:a','channels:b','overview:c:core']) await cache.get(k,10000,async()=>2);
  expect(cache.peek('guilds')).toBe(1);
  expect(cache.peek('channels:voice-guild')).toBe(1);
  expect(cache.peek('messages:unread-ch:20')).toBe(1);
  // Cap exceeded only by pins + newest entry.
  expect(cache.size).toBeLessThanOrEqual(4);
 });
});

describe('SerializedLoadGate (history zombie / poll-storm guard)',()=>{
 type R={ok:boolean;error?:string;transientFailure?:boolean};
 const gate=(over:Partial<ConstructorParameters<typeof SerializedLoadGate<R>>[0]>={})=>new SerializedLoadGate<R>({
  waiterTimeoutMs:20,totalDeadlineMs:5000,abandonMs:60,maxZombies:2,backoffBaseMs:30,backoffMaxMs:90,
  isTransientFailure:(d)=>d.transientFailure===true,
  onTimeout:()=>({ok:false,error:'timeout',transientFailure:true}),
  onBusy:()=>({ok:false,error:'busy',transientFailure:true}),
  onAbandoned:()=>({ok:false,error:'abandoned'}),
  ...over,
 });
 const deferred=()=>{let resolve:(v:R)=>void=()=>undefined;const promise=new Promise<R>((r)=>{resolve=r;});return{promise,resolve};};
 const sleep=(ms:number)=>new Promise((r)=>setTimeout(r,ms));
 it('backoff delay doubles to the cap and is zero without failures',()=>{
  expect(exponentialBackoffMs(0,5000,30000)).toBe(0);
  expect(exponentialBackoffMs(1,5000,30000)).toBe(5000);
  expect(exponentialBackoffMs(2,5000,30000)).toBe(10000);
  expect(exponentialBackoffMs(3,5000,30000)).toBe(20000);
  expect(exponentialBackoffMs(9,5000,30000)).toBe(30000);
 });
 it('force behind a running load queues one coalesced trailing load, never parallel REST',async()=>{
  const g=gate({waiterTimeoutMs:1000,abandonMs:5000});
  const gates=[deferred(),deferred()];let calls=0;
  const loader=()=>gates[calls++]!.promise;
  const first=g.run('c1',true,loader);
  const poll=g.run('c1',true,loader);
  const activity=g.run('c1',true,loader);
  const plain=g.run('c1',false,loader);
  expect(calls).toBe(1);
  gates[0]!.resolve({ok:true});
  expect((await first).ok).toBe(true);
  expect((await plain).ok).toBe(true);
  expect(calls).toBe(2);
  gates[1]!.resolve({ok:true});
  expect((await poll).ok).toBe(true);
  expect((await activity).ok).toBe(true);
  expect(calls).toBe(2);
  expect(g.isPending('c1')).toBe(false);
 });
 it('waiter timeout answers explicitly but holds the slot; abandon frees it as a counted zombie',async()=>{
  const g=gate({waiterTimeoutMs:200,abandonMs:600});
  const hung=deferred();const gates=[hung,deferred()];let calls=0;
  const loader=()=>gates[calls++]!.promise;
  const first=g.run('c1',true,loader);
  const poll=g.run('c1',true,loader);
  // Waiter timeout: explicit failure, but no parallel REST yet.
  expect(await first).toMatchObject({ok:false,error:'timeout'});
  expect(calls).toBe(1);
  // Abandon deadline: trailing load starts, hung load is a zombie.
  await sleep(450);
  expect(calls).toBe(2);
  expect(g.zombieCount).toBe(1);
  gates[1]!.resolve({ok:true});
  expect((await poll).ok).toBe(true);
  // Late zombie result is discarded and uncounted on settle.
  hung.resolve({ok:true});
  await sleep(0);
  expect(g.zombieCount).toBe(0);
 });
 it('zombie cap fails fast instead of issuing REST on top of hangs',async()=>{
  const g=gate({maxZombies:1});
  const hung=deferred();
  const first=g.run('c1',true,()=>hung.promise);
  expect((await first).error).toBe('timeout');
  await sleep(80); // abandoned -> 1 zombie, slot freed
  expect(g.zombieCount).toBe(1);
  let calls=0;
  const busy=await g.run('c2',true,async()=>{calls++;return{ok:true};});
  expect(busy).toMatchObject({ok:false,error:'busy'});
  expect(calls).toBe(0);
  hung.resolve({ok:true});
  await sleep(0);
  expect(g.zombieCount).toBe(0);
  expect((await g.run('c2',true,async()=>({ok:true}))).ok).toBe(true);
 });
 it('abandonAll drops queued loads, answers waiters explicitly, discards late results',async()=>{
  const g=gate({waiterTimeoutMs:1000,abandonMs:5000});
  const hung=deferred();let calls=0;
  const loader=()=>{calls++;return hung.promise;};
  const first=g.run('c1',true,loader);
  const queued=g.run('c1',true,loader);
  g.abandonAll();
  expect(await first).toMatchObject({ok:false,error:'abandoned'});
  expect(await queued).toMatchObject({ok:false,error:'abandoned'});
  expect(calls).toBe(1); // queued load never issued
  expect(g.zombieCount).toBe(1);
  hung.resolve({ok:true});
  await sleep(0);
  expect(g.zombieCount).toBe(0);
  expect(g.isPending('c1')).toBe(false);
 });
 it('transient failures back off the next actual start; local failures and success do not',async()=>{
  const g=gate({waiterTimeoutMs:1000,abandonMs:5000});
  let calls=0;
  const failLoader=async():Promise<R>=>{calls++;return{ok:false,error:'429',transientFailure:true};};
  expect((await g.run('c1',true,failLoader)).ok).toBe(false);
  const second=g.run('c1',true,failLoader);
  // Timer-ordering proof, not wall-clock elapsed: the 30 ms
  // backoff timer was armed before this 20 ms sleep, so the
  // sleep callback runs first even under load (timers fire
  // in expiry order; a sleep cannot return early) and the
  // load must still be unissued then. It issues after.
  await sleep(20);
  expect(calls).toBe(1); // still backing off, no REST issued
  expect((await second).ok).toBe(false);
  expect(calls).toBe(2);
  // Deterministic local failure: next start is not delayed.
  // Synchronous-issue proof: the loader runs before run()
  // returns, so no backoff timer was armed at all.
  let localCalls=0;
  const local=async():Promise<R>=>{localCalls++;return{ok:false,error:'permission'};};
  expect((await g.run('c2',true,local)).ok).toBe(false);
  const localSecond=g.run('c2',true,local);
  expect(localCalls).toBe(2);
  expect((await localSecond).ok).toBe(false);
 });
 it('total deadline answers a waiter queued behind a hung load and drops its unissued trailing load',async()=>{
  // Individual bounds are generous (waiter 1000, abandon 5000):
  // only the total deadline can answer the queued waiter.
  const g=gate({waiterTimeoutMs:1000,totalDeadlineMs:50,abandonMs:5000});
  const hung=deferred();let calls=0;
  const loader=()=>{calls++;return hung.promise;};
  const first=g.run('c1',true,loader);
  const queued=g.run('c1',true,loader);
  expect(await queued).toMatchObject({ok:false,error:'timeout'});
  expect(await first).toMatchObject({ok:false,error:'timeout'});
  expect(calls).toBe(1); // trailing load dropped, never issued
  // The hung load still holds its slot until it settles; its late
  // success is discarded (waiters already answered), then the key
  // is free and a fresh retry reaches Discord.
  hung.resolve({ok:true});
  await sleep(0);
  expect(calls).toBe(1);
  expect(g.isPending('c1')).toBe(false);
  expect(g.zombieCount).toBe(0);
  expect((await g.run('c1',true,async()=>({ok:true}))).ok).toBe(true);
 });
 it('total deadline answers a waiter queued in failure backoff; retry after the window succeeds',async()=>{
  const g=gate({waiterTimeoutMs:1000,totalDeadlineMs:50,abandonMs:5000,backoffBaseMs:300,backoffMaxMs:300});
  let calls=0;
  const failLoader=async():Promise<R>=>{calls++;return{ok:false,error:'429',transientFailure:true};};
  expect((await g.run('c1',true,failLoader)).ok).toBe(false);
  // Queued behind a 200 ms backoff: the 50 ms total deadline
  // answers explicitly instead of loading through the whole wait.
  const queued=g.run('c1',true,async()=>{calls++;return{ok:true};});
  expect(await queued).toMatchObject({ok:false,error:'timeout'});
  expect(calls).toBe(1); // dropped before issuing REST
  expect(g.isPending('c1')).toBe(false);
  await sleep(340); // backoff window over
  expect((await g.run('c1',true,async()=>({ok:true}))).ok).toBe(true);
 });
 it('one waiter expiring does not kill a later waiter; its slow success is still delivered',async()=>{
  const g=gate({waiterTimeoutMs:1000,totalDeadlineMs:120,abandonMs:5000,backoffBaseMs:0,backoffMaxMs:0});
  const gates=[deferred(),deferred()];let calls=0;
  const loader=()=>gates[calls++]!.promise;
  const first=g.run('c1',true,loader);
  await sleep(60);
  const queued=g.run('c1',true,loader); // total deadline at ~180 ms
  expect(await first).toMatchObject({ok:false,error:'timeout'}); // expires at ~120 ms
  gates[0]!.resolve({ok:true}); // slow success, discarded for first
  await sleep(0);
  expect(calls).toBe(2); // trailing load still runs for its waiter
  gates[1]!.resolve({ok:true});
  expect((await queued).ok).toBe(true);
  expect(g.isPending('c1')).toBe(false);
 });
 it('explicit fetch bypasses failure backoff and wakes a pending quiet start',async()=>{
  const g=gate({waiterTimeoutMs:1000,totalDeadlineMs:50,abandonMs:5000,backoffBaseMs:300,backoffMaxMs:300});
  let calls=0;
  const failLoader=async():Promise<R>=>{calls++;return{ok:false,error:'429',transientFailure:true};};
  expect((await g.run('c1',true,failLoader)).ok).toBe(false);
  // Quiet force queues in the 300 ms backoff (its 50 ms total
  // deadline would drop it unissued, as before)...
  const quiet=g.run('c1',true,async()=>{calls++;return{ok:true};});
  await new Promise((r)=>setTimeout(r,10));
  expect(calls).toBe(1);
  // ...but the explicit click coalesces into that trailing load,
  // wakes it at once instead of waiting out the backoff, and the
  // load actually issues and answers both waiters.
  const explicit=g.run('c1',true,async()=>{calls++;return{ok:true};},true);
  // Synchronous-issue proof (not elapsed <150 ms): the woken
  // trailing load issued before run() returned, so it did
  // not wait out the 300 ms backoff timer.
  expect(calls).toBe(2);
  expect((await explicit).ok).toBe(true);
  expect((await quiet).ok).toBe(true);
  expect(g.isPending('c1')).toBe(false);
 });
 it('explicit fetch queued behind a hung load survives the total deadline and issues after abandonment',async()=>{
  // Quiet total deadline 50 ms would drop the queued load
  // unissued (see above); the explicit deadline covers abandon
  // (120 ms) + waiter window, and backoff from the hung load's
  // timeout does not delay its start either.
  const g=gate({waiterTimeoutMs:1000,totalDeadlineMs:50,abandonMs:120,backoffBaseMs:300,backoffMaxMs:300});
  const hung=deferred();let calls=0;
  const first=g.run('c1',true,()=>{calls++;return hung.promise;});
  const explicit=g.run('c1',true,async()=>{calls++;return{ok:true};},true);
  expect(await first).toMatchObject({ok:false,error:'timeout'});
  expect(calls).toBe(1); // still serialized behind the hung load
  expect((await explicit).ok).toBe(true);
  expect(calls).toBe(2); // issued after abandonment, not dropped
  expect(g.zombieCount).toBe(1);
  hung.resolve({ok:true});
  await sleep(0);
  expect(g.zombieCount).toBe(0);
  expect(g.isPending('c1')).toBe(false);
 });
 it('explicit fetch after a transient failure starts at once, quiet still backs off',async()=>{
  const g=gate({waiterTimeoutMs:1000,abandonMs:5000,backoffBaseMs:300,backoffMaxMs:300});
  let calls=0;
  const failLoader=async():Promise<R>=>{calls++;return{ok:false,error:'429',transientFailure:true};};
  expect((await g.run('c1',true,failLoader)).ok).toBe(false);
  const explicit=g.run('c1',true,async()=>{calls++;return{ok:true};},true);
  // Synchronous-issue proof: issued before run() returned,
  // so the 300 ms backoff was bypassed, not waited out.
  expect(calls).toBe(2);
  expect((await explicit).ok).toBe(true);
 });
});
describe('SwrCache freshness proof (stale is never a new fetch)',()=>{
 it('reports original landing time for fresh/stale cache and landing time for a load',async()=>{
  let now=1000;const cache=new SwrCache<number>(()=>now);let loads=0;
  const loader=async()=>{loads++;return loads;};
  const landed=await cache.getWithFreshness('messages:c1:20',10000,loader);
  expect(landed).toEqual({data:1,fetchedAt:1000,fromCache:false,stale:false});
  now=5000;
  const freshHit=await cache.getWithFreshness('messages:c1:20',10000,loader);
  expect(freshHit).toEqual({data:1,fetchedAt:1000,fromCache:true,stale:false});
  expect(loads).toBe(1);
  now=20000;
  const staleHit=await cache.getWithFreshness('messages:c1:20',10000,loader);
  // Stale answer keeps the original fetch time, not now.
  expect(staleHit).toEqual({data:1,fetchedAt:1000,fromCache:true,stale:true});
  await new Promise((r)=>setTimeout(r,0));
  expect(loads).toBe(2);
  const refreshed=await cache.getWithFreshness('messages:c1:20',10000,loader);
  expect(refreshed).toEqual({data:2,fetchedAt:20000,fromCache:true,stale:false});
 });
 it('wall-clock steps do not move freshness age (monotonic decision, wall stamp)',async()=>{
  let wall=100000;let mono=5000;
  const cache=new SwrCache<number>(()=>wall,256,()=>false,()=>mono);let loads=0;
  const loader=async()=>{loads++;return loads;};
  const landed=await cache.getWithFreshness('messages:wall:20',10000,loader);
  expect(landed).toEqual({data:1,fetchedAt:100000,fromCache:false,stale:false});
  // Wall jumps forward an hour, mono age is 1 s: still fresh.
  wall+=3600000;mono+=1000;
  const fresh=await cache.getWithFreshness('messages:wall:20',10000,loader);
  expect(fresh).toEqual({data:1,fetchedAt:100000,fromCache:true,stale:false});
  expect(loads).toBe(1);
  // Wall steps back past landing, mono age past TTL: stale,
  // never fresh-forever; stamp stays the original wall time.
  wall=0;mono+=20000;
  const stale=await cache.getWithFreshness('messages:wall:20',10000,loader);
  expect(stale).toEqual({data:1,fetchedAt:100000,fromCache:true,stale:true});
 });
 it('expire() makes the fetch time unknown instead of inventing one',async()=>{
  let now=1000;const cache=new SwrCache<number>(()=>now);
  await cache.get('messages:c2:20',60000,async()=>1);
  cache.expire('messages:c2:');
  now=2000;
  const stale=await cache.getWithFreshness('messages:c2:20',60000,async()=>2);
  expect(stale).toEqual({data:1,fetchedAt:null,fromCache:true,stale:true});
 });
});
describe('discordRateLimitInfo (429 retry_after shapes)',()=>{
 it('parses discord.js, API body and header shapes',()=>{
  expect(discordRateLimitInfo({name:'RateLimitError',timeToReset:2500,global:true}))
   .toEqual({retryAfterMs:2500,global:true});
  expect(discordRateLimitInfo({status:429,rawError:{retry_after:1.5}}))
   .toEqual({retryAfterMs:1500,global:false});
  expect(discordRateLimitInfo({status:429,headers:{'retry-after':'3'}}))
   .toEqual({retryAfterMs:3000,global:false});
  expect(discordRateLimitInfo({headers:new Headers({'x-ratelimit-reset-after':'0.25'})}))
   .toEqual({retryAfterMs:250,global:false});
  // Bare 429 still floors the wait; unrelated errors do not invent one.
  expect(discordRateLimitInfo(new Error('429 Too Many Requests'))?.retryAfterMs).toBe(1000);
  expect(discordRateLimitInfo(new Error('Missing Permissions'))).toBeNull();
  expect(discordRateLimitInfo(null)).toBeNull();
 });
});
describe('SerializedLoadGate 429 retry_after (explicit guarantee)',()=>{
 type R={ok:boolean;error?:string;transientFailure?:boolean;retryAfterMs?:number};
 const gate=(over:Partial<ConstructorParameters<typeof SerializedLoadGate<R>>[0]>={})=>new SerializedLoadGate<R>({
  waiterTimeoutMs:1000,totalDeadlineMs:5000,abandonMs:5000,maxZombies:2,backoffBaseMs:30,backoffMaxMs:90,
  isTransientFailure:(d)=>d.transientFailure===true,
  retryAfterMs:(d)=>d.retryAfterMs,
  maxRateLimitWaitMs:500,
  onTimeout:()=>({ok:false,error:'timeout',transientFailure:true}),
  onBusy:()=>({ok:false,error:'busy',transientFailure:true}),
  onAbandoned:()=>({ok:false,error:'abandoned'}),
  onRateLimited:(ms)=>({ok:false,error:`rate-limited:${ms}`,transientFailure:true,retryAfterMs:ms}),
  ...over,
 });
 const sleep=(ms:number)=>new Promise((r)=>setTimeout(r,ms));
 it('explicit fetch queues through retry_after instead of bypassing it like backoff',async()=>{
  const g=gate();
  let calls=0;
  const limited=async():Promise<R>=>{calls++;return{ok:false,error:'429',transientFailure:true,retryAfterMs:120};};
  expect((await g.run('c1',true,limited)).error).toBe('429');
  const explicit=g.run('c1',true,async()=>{calls++;return{ok:true};},true);
  // Timer-ordering proof: retry_after is 120 ms; this 90 ms
  // sleep expires first even under load, and the load must
  // still be unissued then. It issues after the wait.
  await sleep(90);
  expect(calls).toBe(1); // not issued inside retry_after
  expect((await explicit).ok).toBe(true);
  expect(calls).toBe(2);
 });
 it('retry_after beyond the bounded wait answers explicit rate-limit at once, never early or silent',async()=>{
  const g=gate({maxRateLimitWaitMs:100});
  let calls=0;
  const limited=async():Promise<R>=>{calls++;return{ok:false,error:'429',transientFailure:true,retryAfterMs:60000};};
  expect((await g.run('c1',true,limited)).error).toBe('429');
  const explicitPromise=g.run('c1',true,async()=>{calls++;return{ok:true};},true);
  // Microtask-settle proof (not elapsed <500 ms): the named
  // rate-limit answer is already settled after one microtask
  // turn, so it was answered at once, not queued through
  // the 60 s retry_after.
  let explicitSettled=false;
  void explicitPromise.then(()=>{explicitSettled=true;});
  await Promise.resolve();
  expect(explicitSettled).toBe(true);
  const explicit=await explicitPromise;
  expect(explicit.ok).toBe(false);
  expect(explicit.error).toMatch(/^rate-limited:/);
  expect(explicit.retryAfterMs).toBeGreaterThan(59000);
  expect(calls).toBe(1); // never issued inside retry_after
  expect(g.isPending('c1')).toBe(false); // no zombie/queued residue
  // Quiet poll is bounded by its total deadline the same way.
  const quiet=await g.run('c1',true,async()=>{calls++;return{ok:true};});
  expect(quiet.error).toMatch(/^rate-limited:/);
  expect(calls).toBe(1);
 });
 it('a zombie settling with a 429 still records the not-before in the same session',async()=>{
  const g=gate({waiterTimeoutMs:20,abandonMs:40});
  let resolveHung:(v:R)=>void=()=>undefined;
  const hung=new Promise<R>((r)=>{resolveHung=r;});
  const first=g.run('c1',true,()=>hung);
  expect((await first).error).toBe('timeout');
  await sleep(60); // abandoned as zombie, slot freed
  expect(g.zombieCount).toBe(1);
  resolveHung({ok:false,error:'429',transientFailure:true,retryAfterMs:120});
  await sleep(0);
  expect(g.zombieCount).toBe(0);
  let calls=0;
  const explicit=g.run('c1',true,async()=>{calls++;return{ok:true};},true);
  // Timer-ordering proof: zombie retry_after is 120 ms; this
  // 90 ms sleep expires first even under load, unissued then.
  await sleep(90);
  expect(calls).toBe(0); // zombie's retry_after honoured
  expect((await explicit).ok).toBe(true);
  expect(calls).toBe(1);
 });
 it('abandonAll clears the 429 wait and a late zombie cannot re-record it in the new session',async()=>{
  const g=gate({waiterTimeoutMs:20,abandonMs:40});
  let resolveHung:(v:R)=>void=()=>undefined;
  const hung=new Promise<R>((r)=>{resolveHung=r;});
  const first=g.run('c1',true,()=>hung);
  expect((await first).error).toBe('timeout');
  g.abandonAll();
  resolveHung({ok:false,error:'429',transientFailure:true,retryAfterMs:60000});
  await sleep(0);
  let calls=0;
  const explicit=g.run('c1',true,async()=>{calls++;return{ok:true};},true);
  // Synchronous-issue proof: issued before run() returned,
  // so no 429 wait survived abandonAll.
  expect(calls).toBe(1);
  expect((await explicit).ok).toBe(true);
 });
});

describe('SerializedLoadGate explicit deadline wall-clock + combined 429 queue',()=>{
 type R={ok:boolean;error?:string;transientFailure?:boolean;retryAfterMs?:number};
 const sleep=(ms:number)=>new Promise((r)=>setTimeout(r,ms));
 const makeGate=(over:Partial<ConstructorParameters<typeof SerializedLoadGate<R>>[0]>={})=>new SerializedLoadGate<R>({
  waiterTimeoutMs:20,totalDeadlineMs:100,abandonMs:100,maxZombies:4,backoffBaseMs:30,backoffMaxMs:90,
  isTransientFailure:(d)=>d.transientFailure===true,
  retryAfterMs:(d)=>d.retryAfterMs,
  maxRateLimitWaitMs:200,
  onTimeout:()=>({ok:false,error:'timeout',transientFailure:true}),
  onBusy:()=>({ok:false,error:'busy',transientFailure:true}),
  onAbandoned:()=>({ok:false,error:'abandoned'}),
  onRateLimited:(ms)=>({ok:false,error:`rate-limited:${ms}`,transientFailure:true,retryAfterMs:ms}),
  ...over,
 });
 it('run() sweeps waiters past their wall-clock deadline even if timers were delayed',async()=>{
  let now=0;
  const g=makeGate({now:()=>now,waiterTimeoutMs:1000,abandonMs:5000});
  let resolveHung:(v:R)=>void=()=>undefined;
  const hung=new Promise<R>((r)=>{resolveHung=r;});
  let calls=0;
  const first=g.run('c1',true,()=>{calls++;return hung;});
  const queued=g.run('c1',true,async()=>{calls++;return{ok:true};});
  // Event loop blocked past both total deadlines (100ms): the
  // next request must expire them synchronously instead of
  // coalescing into the dead trailing load.
  now=150;
  const explicit=g.run('c1',true,async()=>{calls++;return{ok:true};},true);
  expect((await first).error).toBe('timeout');
  expect((await queued).error).toBe('timeout');
  expect(calls).toBe(1); // dead trailing load dropped unissued
  g.abandonAll();
  expect((await explicit).error).toBe('abandoned');
  resolveHung({ok:true});
 });
 it('hung abandonment plus a zombie-recorded 429 wait ends explicit in a named rate-limit answer, never issued early',async()=>{
  const g=makeGate();
  let resolveFirst:(v:R)=>void=()=>undefined;
  let resolveSecond:(v:R)=>void=()=>undefined;
  const firstHung=new Promise<R>((r)=>{resolveFirst=r;});
  const secondHung=new Promise<R>((r)=>{resolveSecond=r;});
  let explicitCalls=0;
  const first=g.run('c1',true,()=>firstHung);
  expect((await first).error).toBe('timeout'); // waiter window
  await sleep(100); // abandonment: slot freed, zombie counted
  expect(g.zombieCount).toBe(1);
  const second=g.run('c1',true,()=>secondHung);
  const explicit=g.run('c1',true,async()=>{explicitCalls++;return{ok:true};},true);
  // The zombie settles with a 429 whose retry_after extends past
  // the second load's abandonment + the explicit deadline
  // (max(100,200)+20 from queueing): the explicit fetch must end
  // by its deadline naming the remaining wait, not issue inside
  // retry_after and not hang in loading.
  resolveFirst({ok:false,error:'429',transientFailure:true,retryAfterMs:250});
  // Poll-count proof (not elapsed <600 ms): the explicit
  // deadline ends the wait within a few 20 ms polls; load
  // stretches sleeps and deadline timers together, so it
  // can only lower the poll count at settle, never raise
  // it past the bound (a sleep cannot return early).
  let explicitSettled=false;
  void explicit.then(()=>{explicitSettled=true;});
  let settledAtPoll:number|null=null;
  for(let i=0;i<60;i++){
   if(explicitSettled){settledAtPoll=i;break;}
   await sleep(20);
  }
  expect(settledAtPoll).not.toBeNull();
  expect(settledAtPoll).toBeLessThanOrEqual(12);
  const answer=await explicit;
  expect(answer.ok).toBe(false);
  expect(answer.error).toMatch(/^rate-limited:/);
  expect(answer.retryAfterMs).toBeGreaterThan(0);
  expect(explicitCalls).toBe(0);
  expect((await second).error).toBe('timeout');
  resolveSecond({ok:true});
  await sleep(0);
 });
});

describe('global 429 (wait + global flag on different nodes, gate-wide not-before)',()=>{
 it('extraction keeps a nested global flag and x-ratelimit-global header',()=>{
  // Wait on the outer node, global in the API body underneath:
  // returning at the first wait used to drop global:true.
  expect(discordRateLimitInfo({name:'RateLimitError',retryAfter:2500,rawError:{global:true,retry_after:2.5}}))
   .toEqual({retryAfterMs:2500,global:true});
  expect(discordRateLimitInfo({status:429,headers:{'retry-after':'3','x-ratelimit-global':'true'}}))
   .toEqual({retryAfterMs:3000,global:true});
  expect(discordRateLimitInfo({status:429,rawError:{global:true}}))
   .toEqual({retryAfterMs:1000,global:true});
 });
 type R={ok:boolean;error?:string;transientFailure?:boolean;retryAfterMs?:number;retryAfterGlobal?:boolean};
 const sleep=(ms:number)=>new Promise((r)=>setTimeout(r,ms));
 const gate=(over:Partial<ConstructorParameters<typeof SerializedLoadGate<R>>[0]>={})=>new SerializedLoadGate<R>({
  waiterTimeoutMs:1000,totalDeadlineMs:5000,abandonMs:5000,maxZombies:2,backoffBaseMs:30,backoffMaxMs:90,
  isTransientFailure:(d)=>d.transientFailure===true,
  retryAfterMs:(d)=>d.retryAfterMs,
  retryAfterGlobal:(d)=>d.retryAfterGlobal===true,
  maxRateLimitWaitMs:500,
  onTimeout:()=>({ok:false,error:'timeout',transientFailure:true}),
  onBusy:()=>({ok:false,error:'busy',transientFailure:true}),
  onAbandoned:()=>({ok:false,error:'abandoned'}),
  onRateLimited:(ms)=>({ok:false,error:`rate-limited:${ms}`,transientFailure:true,retryAfterMs:ms}),
  ...over,
 });
 it('a global 429 on one key holds every other key, explicit included',async()=>{
  const g=gate();
  let calls=0;
  const limited=async():Promise<R>=>{calls++;return{ok:false,error:'429',transientFailure:true,retryAfterMs:150,retryAfterGlobal:true};};
  expect((await g.run('c1',true,limited)).error).toBe('429');
  expect(g.globalRateLimitCount).toBe(1);
  expect(g.globalRateLimitRemainingMs()).toBeGreaterThan(0);
  const other=g.run('c2',true,async()=>{calls++;return{ok:true};},true);
  // Timer-ordering proof: global wait is 150 ms; this 110 ms
  // sleep expires first even under load, unissued then.
  await sleep(110);
  expect(calls).toBe(1); // other channel not issued inside the global wait
  expect((await other).ok).toBe(true);
  expect(calls).toBe(2);
 });
 it('a non-global 429 does not hold other keys',async()=>{
  const g=gate();
  const limited=async():Promise<R>=>({ok:false,error:'429',transientFailure:true,retryAfterMs:5000});
  expect((await g.run('c1',true,limited)).error).toBe('429');
  expect(g.globalRateLimitCount).toBe(0);
  let calls=0;
  const other=g.run('c2',true,async()=>{calls++;return{ok:true};},true);
  // Synchronous-issue proof: the other key issued before
  // run() returned, so the non-global wait did not hold it.
  expect(calls).toBe(1);
  expect((await other).ok).toBe(true);
 });
 it('global wait beyond the bounded queue answers named rate-limit on other keys; abandonAll clears it',async()=>{
  const g=gate({maxRateLimitWaitMs:100});
  const limited=async():Promise<R>=>({ok:false,error:'429',transientFailure:true,retryAfterMs:60000,retryAfterGlobal:true});
  expect((await g.run('c1',true,limited)).error).toBe('429');
  let calls=0;
  const other=await g.run('c2',true,async()=>{calls++;return{ok:true};},true);
  expect(other.error).toMatch(/^rate-limited:/);
  expect(calls).toBe(0);
  g.abandonAll();
  expect(g.globalRateLimitRemainingMs()).toBe(0);
  expect((await g.run('c2',true,async()=>({ok:true}),true)).ok).toBe(true);
 });
});
describe('retained-row caps (concurrent SWR overflow + gate 429 rows)',()=>{
 it('a rejected stale-hit background refresh is counted, foreground rejection is not',async()=>{
  let now=0;const cache=new SwrCache<string>(()=>now);
  await expect(cache.get('g',100,async()=>{throw new Error('fg');})).rejects.toThrow('fg');
  expect(cache.backgroundRefreshFailureCount).toBe(0);
  expect(await cache.get('g',100,async()=>'good')).toBe('good');
  now=200; // stale hit answers while the refresh rejects behind it
  expect(await cache.get('g',100,async()=>{throw new Error('bg');})).toBe('good');
  await new Promise((r)=>setTimeout(r,0));
  expect(cache.backgroundRefreshFailureCount).toBe(1);
  expect(cache.peek('g')).toBe('good'); // stale copy retained for retry
 });
 it('concurrent distinct-key loads cannot retain entries past the cap after settling',async()=>{
  const cache=new SwrCache<number>(()=>0,3);
  const resolvers:Array<(v:number)=>void>=[];
  const pending=Array.from({length:10},(_,i)=>cache.get(`k${i}`,10000,()=>new Promise<number>((r)=>{resolvers.push(r);})));
  // Every load stores while the others are still inflight, so
  // insert-time eviction alone could evict nothing.
  resolvers.forEach((resolve,i)=>resolve(i));
  expect(await Promise.all(pending)).toEqual([0,1,2,3,4,5,6,7,8,9]);
  await new Promise((r)=>setTimeout(r,0));
  expect(cache.size).toBeLessThanOrEqual(3);
  expect(cache.peek('k9')).toBe(9); // newest retained
  expect(cache.peek('k0')).toBeUndefined();
 });
 type R={ok:boolean;error?:string;transientFailure?:boolean;retryAfterMs?:number};
 const gate=()=>new SerializedLoadGate<R>({
  waiterTimeoutMs:1000,totalDeadlineMs:5000,abandonMs:5000,maxZombies:2,backoffBaseMs:30,backoffMaxMs:90,
  isTransientFailure:(d)=>d.transientFailure===true,
  retryAfterMs:(d)=>d.retryAfterMs,
  maxRateLimitWaitMs:100,
  onTimeout:()=>({ok:false,error:'timeout',transientFailure:true}),
  onBusy:()=>({ok:false,error:'busy',transientFailure:true}),
  onAbandoned:()=>({ok:false,error:'abandoned'}),
  onRateLimited:(ms)=>({ok:false,error:`rate-limited:${ms}`,transientFailure:true,retryAfterMs:ms}),
 });
 const fail=(retryAfterMs?:number)=>async():Promise<R>=>({ok:false,error:'429',transientFailure:true,retryAfterMs});
 it('cap eviction prefers expired rows and keeps an active 429 row',async()=>{
  const g=gate();
  // c0 holds an active 429; the rest are plain transient rows.
  await g.run('c0',true,fail(60000));
  for(let i=1;i<SERIALIZED_LOAD_GATE_FAILURE_ROW_CAP;i++) await g.run(`c${i}`,true,fail());
  expect(g.failureRowCount).toBe(SERIALIZED_LOAD_GATE_FAILURE_ROW_CAP);
  await g.run('c-new',true,fail(60000)); // one over the cap
  expect(g.failureRowCount).toBe(SERIALIZED_LOAD_GATE_FAILURE_ROW_CAP);
  expect(g.failureRowEvictions).toBe(1);
  expect(g.rateLimitRowCollapses).toBe(0); // an expired row went, no collapse
  expect(g.globalRateLimitRemainingMs()).toBe(0);
  // c0's wait survived: explicit fetch answers named, never issues.
  let calls=0;
  const held=await g.run('c0',true,async()=>{calls++;return{ok:true};},true);
  expect(held.error).toMatch(/^rate-limited:/);
  expect(calls).toBe(0);
  // Unrelated keys are not held by c0's per-route wait.
  expect((await g.run('c-other',true,async()=>({ok:true}),true)).ok).toBe(true);
 });
 it('when every retained row is inside its 429 wait, eviction collapses the wait gate-wide instead of dropping it',async()=>{
  const g=gate();
  for(let i=0;i<SERIALIZED_LOAD_GATE_FAILURE_ROW_CAP;i++) await g.run(`c${i}`,true,fail(60000));
  await g.run('c-new',true,fail(60000)); // one over, all active
  expect(g.failureRowCount).toBe(SERIALIZED_LOAD_GATE_FAILURE_ROW_CAP);
  expect(g.failureRowEvictions).toBe(1);
  expect(g.rateLimitRowCollapses).toBe(1);
  // The collapsed wait is not a Discord GLOBAL 429 event...
  expect(g.globalRateLimitCount).toBe(0);
  // ...but no key (evicted c0 included) may issue inside it.
  expect(g.globalRateLimitRemainingMs()).toBeGreaterThan(59000);
  let calls=0;
  const held=await g.run('c0',true,async()=>{calls++;return{ok:true};},true);
  expect(held.error).toMatch(/^rate-limited:/);
  expect(calls).toBe(0);
  // abandonAll (new session) clears the collapsed wait too.
  g.abandonAll();
  expect(g.globalRateLimitRemainingMs()).toBe(0);
  expect(g.failureRowCount).toBe(0);
 });
 it('reject after waiter timeout records the failure once, not twice',async()=>{
  const g=new SerializedLoadGate<R>({waiterTimeoutMs:20,totalDeadlineMs:5000,abandonMs:5000,maxZombies:2,backoffBaseMs:100,backoffMaxMs:400,isTransientFailure:(d)=>d.transientFailure===true,onTimeout:()=>({ok:false,error:'timeout',transientFailure:true}),onBusy:()=>({ok:false,error:'busy',transientFailure:true}),onAbandoned:()=>({ok:false,error:'abandoned'})});
  let reject:(e:Error)=>void=()=>undefined;
  const hung=new Promise<R>((_r,j)=>{reject=j;});
  const first=await g.run('c1',true,()=>hung);
  expect(first.error).toBe('timeout');
  reject(new Error('late reject'));
  await new Promise((r)=>setTimeout(r,10));
  // One recorded failure => 100ms backoff from the timeout;
  // a double count would make it 200ms.
  const t0=Date.now();let startedAt=0;
  const second=g.run('c1',true,async()=>{startedAt=Date.now()-t0;return{ok:true};});
  expect((await second).ok).toBe(true);
  expect(startedAt).toBeLessThan(120);
 });
});
