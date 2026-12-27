import type { AgentRunPorts } from "@chia/agent-runtime/tools";
import type { FeedType, Locale } from "@chia/db/types";
import type { ProfileEntryContent } from "@chia/db/validator/profile";

/**
 * `FeedType` includes `"all"`, which is a filter value rather than a storable one; a real post
 * never carries it.
 */
export type PostFeedType = Exclude<FeedType, "all">;

export interface PostSearchHit {
  slug: string;
  locale: Locale;
  /** The page on the public site; the only link an agent should give for the hit. */
  url: string;
  title: string;
  /** The places in the post that matched, best first; never empty. */
  matches: SearchMatch[];
}

export interface PostSearchResult {
  /** best first, at most `limit` */
  hits: PostSearchHit[];
  /**
   * The reranker's P(true) that some hit answers the query; null when none ran.
   * Below `RERANK_ANSWERABLE_FLOOR` the posts probably do not cover it.
   */
  answerable: number | null;
}

/** One matched place in a resource. */
export interface SearchMatch {
  /** Heading trails of the sections the matched chunk covers, as stored, e.g. `"Setup > Install"`; empty on a card. */
  headingPaths: string[];
  snippet: string;
}

export interface PostListItem {
  feedId: number;
  slug: string;
  /** The page on the public site, in the default locale. */
  url: string;
  type: PostFeedType;
  published: boolean;
  defaultLocale: Locale;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface PostList {
  /** Newest first, at most `limit`. */
  posts: PostListItem[];
  /** How many posts match in all, so a truncated list still answers "how many". */
  total: number;
}

export interface PostSnapshot {
  feedId: number;
  slug: string;
  /** The page on the public site, in the default locale. */
  url: string;
  type: PostFeedType;
  published: boolean;
  defaultLocale: Locale;
  mainImage?: string | null;
  translations: {
    locale: Locale;
    /** The page in this locale; `url#anchor` cites a section. */
    url: string;
    title: string;
    excerpt?: string | null;
    description?: string | null;
    summary?: string | null;
    content?: string | null;
  }[];
  tagSlugs: string[];
}

export interface TagItem {
  slug: string;
  names: Partial<Record<Locale, string>>;
}

export interface SearchPostsInput {
  keyword: string;
  locale?: Locale;
  /** `keyword` is lexical (BM25); `semantic` fuses dense retrieval with it. */
  mode: "keyword" | "semantic";
  limit: number;
}

interface GetPostInputBase {
  locale?: Locale;
}

export type GetPostInput =
  | (GetPostInputBase & { slug: string; feedId?: never })
  | (GetPostInputBase & { slug?: never; feedId: number });

export interface ListPostsInput {
  limit: number;
  /** `true` for published only, `false` for drafts only. Omit for everything the port can see. */
  published?: boolean;
  /** Omit for posts and notes alike. */
  type?: PostFeedType;
  tagSlug?: string;
  /** ISO instant, inclusive. */
  createdFrom?: string;
  /** ISO instant, exclusive. */
  createdBefore?: string;
}

/**
 * Read access to the content domain. Visibility is a property of the implementation, not of a
 * call: tools cannot widen what their port shows them.
 */
export interface ContentReadPort {
  searchPosts(input: SearchPostsInput): Promise<PostSearchResult>;
  getPost(input: GetPostInput): Promise<PostSnapshot | null>;
  listPosts(input: ListPostsInput): Promise<PostList>;
  listTags(): Promise<TagItem[]>;
}

/** One published résumé item, parsed for its kind, in the site's order. */
export type ProfileEntrySnapshot = ProfileEntryContent;

/**
 * Read access to the author's profile. Like `ContentReadPort`, visibility is fixed by the
 * implementation: a public port lists published rows and nothing else.
 */
export interface ProfileReadPort {
  listPublished(): Promise<ProfileEntrySnapshot[]>;
}

export interface FetchedPage {
  url: string;
  title?: string;
  /** Truncated for the model. */
  text: string;
}

/** Search-engine recency window; the host maps it to the provider's filter syntax. */
export const WebSearchRecency = {
  Day: "day",
  Week: "week",
  Month: "month",
  Year: "year",
} as const;

export type WebSearchRecency =
  (typeof WebSearchRecency)[keyof typeof WebSearchRecency];

export interface WebSearchInput {
  query: string;
  limit: number;
  recency?: WebSearchRecency;
  /** Bare hostnames, without protocol or path. */
  includeDomains?: string[];
}

/** Discovery only; a fetch reads the page. */
export interface WebSearchResult {
  url: string;
  title?: string;
  description?: string;
}

/** Outbound web, shared by the kinds a host grants it to. Every call is a vendor request. */
export interface WebPort {
  search(
    input: WebSearchInput,
    signal?: AbortSignal
  ): Promise<WebSearchResult[]>;
  fetchPage(url: string, signal?: AbortSignal): Promise<FetchedPage>;
}

export interface ContentToolContext extends AgentRunPorts {
  content: ContentReadPort;
}
