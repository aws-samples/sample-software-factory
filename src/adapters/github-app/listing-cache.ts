// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The last answer to each activity-listing page, so a poll can ask GitHub "has this changed?" (#35). GitHub answers
// an unchanged page with 304 Not Modified, which doesn't count against the primary rate limit. A 304 has no body, so
// the page's items are kept too, cut down to the fields listActivity reads: a 304 then yields exactly what the 200 did,
// and the window and the poll cursor (ADR-0007) still decide what is new.
//
// Like InstallationTokens (ADR-0013), one cache lives at module scope in the core Lambda, so warm invocations share it.
// It is keyed on the page's full URL, never the token: a rotated token sends the same ETag. It holds no token and no
// body beyond those fields, and losing it costs one full read per page, never an event.

/** One listing page as GitHub last answered it with a 200. */
export interface CachedListingPage {
  readonly etag: string;
  /** The page's items, cut down to what listActivity reads. */
  readonly items: readonly unknown[];
  /** The page's `rel="next"` link, as GitHub sent it. A 304 needn't repeat it. */
  readonly next?: string;
}

/** About 3 listings, 1–2 pages each, for several hundred Target repos. */
const DEFAULT_MAX_PAGES = 2_000;

/** The last answer per listing-page URL, least recently used dropped first. */
export class ListingCache {
  readonly #pages = new Map<string, CachedListingPage>();
  readonly #max: number;

  constructor(maxPages = DEFAULT_MAX_PAGES) {
    this.#max = maxPages;
  }

  get(url: string): CachedListingPage | undefined {
    const page = this.#pages.get(url);
    if (page !== undefined) {
      this.#pages.delete(url);
      this.#pages.set(url, page); // most recently used last
    }
    return page;
  }

  set(url: string, page: CachedListingPage): void {
    this.#pages.delete(url);
    this.#pages.set(url, page);
    while (this.#pages.size > this.#max) this.#pages.delete(this.#pages.keys().next().value!);
  }

  delete(url: string): void {
    this.#pages.delete(url);
  }
}
