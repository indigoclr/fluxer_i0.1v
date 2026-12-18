// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	type CountedMap,
	type CountedSetFamily,
	emptyCountedMap,
	transitionCountedMap,
} from './CountedSetStateMachine';

const family: CountedSetFamily<string> = {
	keyOf: (item) => item,
	same: (left, right) => left === right,
};

function add(map: CountedMap<string>, userId: string): CountedMap<string> {
	return transitionCountedMap(map, family, {type: 'add', item: '🔥', userId, isCurrentUser: false});
}

describe('CountedSet trackMembers equation', () => {
	it('does not resurrect a removed member from a stale fetched user list', () => {
		let map = emptyCountedMap<string>();
		map = add(map, 'user-a');
		map = add(map, 'user-b');
		map = transitionCountedMap(map, family, {
			type: 'remove',
			item: '🔥',
			userId: 'user-b',
			isCurrentUser: false,
		});
		expect(map.get('🔥')?.count).toBe(1);

		// Fetch started before the removal lands after it and
		// still lists user-b: knownMembers ∩ removedMembers
		// must stay empty and count must not rise for them.
		map = transitionCountedMap(map, family, {type: 'trackMembers', item: '🔥', userIds: ['user-a', 'user-b']});
		const record = map.get('🔥');
		expect(record?.count).toBe(1);
		expect([...(record?.knownMembers ?? [])]).toEqual(['user-a']);
		expect([...(record?.removedMembers ?? [])]).toEqual(['user-b']);
	});

	it('still tracks genuinely new members and raises count to cover them', () => {
		let map = emptyCountedMap<string>();
		map = add(map, 'user-a');
		map = transitionCountedMap(map, family, {type: 'trackMembers', item: '🔥', userIds: ['user-a', 'user-c']});
		const record = map.get('🔥');
		expect(record?.count).toBe(2);
		expect([...(record?.knownMembers ?? [])].sort()).toEqual(['user-a', 'user-c']);
	});
});
