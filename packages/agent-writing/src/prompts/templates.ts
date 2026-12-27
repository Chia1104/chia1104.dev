import type { PromptTemplate } from "@chia/agent-runtime/prompts";

/**
 * Dashboard slash commands. `$1`, `$2` and `$ARGUMENTS` stand for what was typed after the
 * name; argument order is the UI contract.
 */

const template = (
  name: string,
  description: string,
  content: string,
  argumentHint?: string
): PromptTemplate => ({
  name,
  description,
  content: content.trim(),
  argumentHint,
});

export const newPostTemplate = template(
  "new-post",
  "Draft a new post from a topic.",
  `
Write a new post about: $ARGUMENTS

Work in this order:

1. \`search_posts\` for the topic. If something close already exists, stop and tell me — we
   should update that post instead of adding a near-duplicate.
2. Decide the default locale (zh-TW unless the topic is clearly English-first).
3. \`read_skill\` \`mdx-authoring\`, \`seo-metadata\` and the tone skill for that locale. Set the
   feed metadata: \`type\`, \`slug\`, \`defaultLocale\`.
4. Write the body for the default locale, then set its title, excerpt and description.
5. Stop and show me a summary. Do NOT commit — I will tell you when.
`,
  "<topic>"
);

export const translateTemplate = template(
  "translate",
  "Add or refresh another locale for the current draft.",
  `
Produce the $1 version of the current draft.

\`read_skill\` \`bilingual-parity\` first, then the tone skill for $1. This is a rewrite, not a
translation: same structure, same code, prose that reads as though written in $1 originally.

Write real per-locale metadata — do not copy the other locale's.
`,
  "<locale>"
);

export const seoPassTemplate = template(
  "seo-pass",
  "Review and improve metadata for every locale of the current draft.",
  `
Do a metadata pass over every locale of the current draft.

\`read_skill\` \`seo-metadata\`. For each locale: read the draft, then judge whether the title,
excerpt and description each do their distinct job. Rewrite the ones that do not.
Check the description length. Make sure the slug is short, stable and descriptive.

Report what you changed and why, per locale. Do not touch the body.
`
);

export const rewriteSectionTemplate = template(
  "rewrite-section",
  "Rewrite one section of the draft.",
  `
Rewrite the section under the heading "$1" in the current draft.

Additional instruction: $2

Read that section with \`read_draft\` (\`heading\`), then rewrite it with \`replace_section\`,
or send the changes as one \`edit_draft_content\` batch when only a few lines move. Change
only that section — leave every other line byte-identical.
`,
  "<heading> [instruction]"
);

export const factCheckTemplate = template(
  "fact-check",
  "Verify the factual and technical claims in the current draft.",
  `
Fact-check the current draft.

List every checkable claim: version numbers, API names and signatures, benchmark figures,
historical statements, quoted behaviour. For each, find the primary source with
\`web_search\` if you do not already know its URL, then read it with \`fetch_url\` — official
docs, release notes, the actual repository, not blog posts.

Report a table of claim / verdict / source URL. For anything wrong or unverifiable, propose the
exact correction but do NOT edit the draft until I confirm.
`
);

export const writingPromptTemplates: PromptTemplate[] = [
  newPostTemplate,
  translateTemplate,
  seoPassTemplate,
  rewriteSectionTemplate,
  factCheckTemplate,
];

/** The prompt a slash command stands for; `undefined` for a name that is none of them. */
export const expandCommand = (
  name: string,
  args: readonly string[]
): string | undefined =>
  writingPromptTemplates
    .find((candidate) => candidate.name === name)
    ?.content.replace(/\$(ARGUMENTS|\d+)/g, (_match, key: string) =>
      key === "ARGUMENTS" ? args.join(" ") : (args[Number(key) - 1] ?? "")
    );
