/** Content tool names, kept apart from the tools so clients can key a renderer on one. */

export const ContentToolName = {
  SearchPosts: "search_posts",
  GetPost: "get_post",
  ListPosts: "list_posts",
  ListTags: "list_tags",
} as const;

export type ContentToolName =
  (typeof ContentToolName)[keyof typeof ContentToolName];
