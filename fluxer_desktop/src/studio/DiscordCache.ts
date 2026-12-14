// SPDX-License-Identifier: AGPL-3.0-or-later
/** Stale-while-revalidate cache with in-flight dedupe + metrics. */
export interface DiscordCacheStats {hits:number;staleHits:number;misses:number;deduped:number;loads:number;loadMs:number}
export class SwrCache<T> {
  private entries=new Map<string,{at:number;data:T}>();
  private inflight=new Map<string,Promise<T>>();
  readonly stats:DiscordCacheStats={hits:0,staleHits:0,misses:0,deduped:0,loads:0,loadMs:0};
  constructor(private now:()=>number=Date.now){}
  async get(key:string,ttlMs:number,loader:()=>Promise<T>):Promise<T>{
    const hit=this.entries.get(key);
    if(hit && this.now()-hit.at<ttlMs){this.stats.hits++;return hit.data;}
    if(hit){this.stats.staleHits++;void this.load(key,loader).catch(()=>undefined);return hit.data;}
    this.stats.misses++;return this.load(key,loader);
  }
  private load(key:string,loader:()=>Promise<T>):Promise<T>{
    const existing=this.inflight.get(key);
    if(existing){this.stats.deduped++;return existing;}
    const started=this.now();this.stats.loads++;
    const promise=loader().then((data)=>{this.entries.set(key,{at:this.now(),data});return data;})
      .finally(()=>{this.stats.loadMs+=this.now()-started;this.inflight.delete(key);});
    this.inflight.set(key,promise);return promise;
  }
  invalidate(prefix=''):void{for(const k of [...this.entries.keys()])if(k.startsWith(prefix))this.entries.delete(k);}
  peek(key:string):T|undefined{return this.entries.get(key)?.data;}
}
