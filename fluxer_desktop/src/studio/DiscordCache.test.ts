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
  expect(cache.stats.deduped).toBe(1);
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
