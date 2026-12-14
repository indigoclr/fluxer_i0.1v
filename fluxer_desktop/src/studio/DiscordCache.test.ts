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
