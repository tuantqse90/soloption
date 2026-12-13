// Links out of the app, and who the prices are owed to.

/** A transaction's page on the explorer: the service's template with the id in place of `{tx}`. */
export function explorerUrl(template: string, tx: string): string {
  const id = encodeURIComponent(tx);
  // A template without the mark is a prefix, as explorers' addresses once were.
  return template.includes("{tx}") ? template.replace("{tx}", id) : `${template}${id}`;
}

/** Where CoinGecko asks its data to be credited to. */
export const COINGECKO_URL = "https://www.coingecko.com?utm_source=soloption&utm_medium=referral";

/** Whether the prices are CoinGecko's, by the service's own word for its source. */
export function fromCoinGecko(priceSource: string | undefined | null): boolean {
  return typeof priceSource === "string" && /coingecko/i.test(priceSource);
}
