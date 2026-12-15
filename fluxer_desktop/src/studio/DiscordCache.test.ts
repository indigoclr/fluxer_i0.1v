// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe,expect,it} from 'vitest';
import {SwrCache} from '@electron/studio/DiscordCache';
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
