// SPDX-License-Identifier: AGPL-3.0-or-later

import styles from '@app/features/channel/components/GiftEmbed.module.css';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import {GiftIcon} from '@phosphor-icons/react';
import {clsx} from 'clsx';

const GIFT_DESCRIPTOR = msg({
	message: 'Gift',
	comment: 'Title on the plain fallback card shown for a gift link in a past message.',
});
const GIFT_LINKS_NO_LONGER_AVAILABLE_DESCRIPTOR = msg({
	message: 'Gift links are no longer available.',
	comment: 'Body on the plain fallback card shown for a gift link in a past message.',
});

interface GiftEmbedProps {
	code: string;
}

// Plain read-only fallback for gift links in past messages. Gifts can no
// longer be sent or redeemed, so this renders no actions and makes no
// API calls; the code itself is not resolved.
export function GiftEmbed(_props: GiftEmbedProps) {
	const {i18n} = useLingui();
	return (
		<div className={styles.card} data-flx="channel.gift-embed.card">
			<div className={clsx(styles.tile, styles.tileMuted)} data-flx="channel.gift-embed.tile">
				<GiftIcon weight="bold" className={styles.icon} data-flx="channel.gift-embed.gift-icon" />
			</div>
			<div className={styles.text} data-flx="channel.gift-embed.text">
				<p className={clsx(styles.title, styles.titleMuted)} data-flx="channel.gift-embed.title">
					{i18n._(GIFT_DESCRIPTOR)}
				</p>
				<p className={styles.meta} data-flx="channel.gift-embed.meta">
					{i18n._(GIFT_LINKS_NO_LONGER_AVAILABLE_DESCRIPTOR)}
				</p>
			</div>
		</div>
	);
}
