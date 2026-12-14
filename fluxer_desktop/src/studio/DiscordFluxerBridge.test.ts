// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {formatRelay, parseBridgeTemplate, relayTargets, suggestMappings, BridgeMessageMap} from '@electron/studio/DiscordFluxerBridge';
const m={id:'1',discordGuildId:'g',discordChannelId:'d1',fluxerChannelId:'f1',kind:'text' as const,enabled:true,direction:'both' as const};
describe('bridge',()=>{
 it('relays both ways, loop prevented',()=>{
  expect(relayTargets([m],{source:'discord',channelId:'d1',messageId:'1',authorId:'u',authorName:'A',content:'hi'})).toHaveLength(1);
  expect(relayTargets([m],{source:'fluxer',channelId:'f1',messageId:'2',authorId:'u',authorName:'A',content:'hi'})).toHaveLength(1);
  expect(relayTargets([m],{source:'discord',channelId:'d1',messageId:'3',authorId:'bot',authorName:'B',content:formatRelay({source:'fluxer',channelId:'f1',messageId:'2',authorId:'u',authorName:'A',content:'hi'})},['bot'])).toHaveLength(0);
 });
 it('suggest disabled, import disabled',()=>{
  expect(suggestMappings([{guildId:'g',channelId:'d',name:'general',kind:'text'}],[{channelId:'f',name:'general',kind:'text'}])[0].enabled).toBe(false);
  expect(parseBridgeTemplate('[{"discordChannelId":"d","fluxerChannelId":"f"}]')[0].enabled).toBe(false);
 });
 it('message map edit/delete',()=>{const x=new BridgeMessageMap();x.link('a','b');expect(x.lookup('a')).toBe('b');expect(x.remove('a')).toBe('b');});
});
