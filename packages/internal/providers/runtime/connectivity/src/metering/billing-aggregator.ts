import {
	createBillingAggregator as createAggregator,
	DEFAULT_PRICE_BOOK,
} from "@hobo/fleet-network";

const priceBook = {
	...DEFAULT_PRICE_BOOK,
	prices: {
		...DEFAULT_PRICE_BOOK.prices,
		"overlay.magicdns": DEFAULT_PRICE_BOOK.prices["overlay.split_dns"],
		"overlay.funnel": DEFAULT_PRICE_BOOK.prices["overlay.publish_gateway"],
	},
};

export function createBillingAggregator(
	options?: Parameters<typeof createAggregator>[0],
): ReturnType<typeof createAggregator> {
	return createAggregator({
		...options,
		priceBook: options?.priceBook ?? priceBook,
	});
}
