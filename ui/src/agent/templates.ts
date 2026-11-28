// Agent templates and action agents, as the site sends them (src/lib/agent-templates.ts and code-review.ts there).
// Shared by the desktop app's Agent home and the website's (src/components/agent/), like Avatar.tsx.

export type Strictness = 'strict' | 'balanced' | 'thorough';
export type ReviewEffort = 'low' | 'medium' | 'high';

/** What starts a Code Review agent by itself, and how it reviews. */
export type Trigger = {
  event: 'pull_request';
  /** Repository ids, or 'all' for every repository in the GitHub accounts the user linked. */
  repos: number[] | 'all';
  strictness: Strictness;
  effort: ReviewEffort;
  /** Also review again when commits are pushed to an open pull request. */
  onPush: boolean;
};

/** A ready-made agent in the New agent window. `action`: it starts by itself (`startsOn` says when). */
export type Template = {
  id: string;
  name: string;
  title: string;
  shape: string;
  color: string;
  about: string;
  instructions: string;
  action: boolean;
  startsOn: string | null;
};

export type ReviewChoices = { strictness: { id: Strictness; name: string }[]; efforts: { id: ReviewEffort; name: string }[] };

export const DEFAULT_TRIGGER: Trigger = { event: 'pull_request', repos: 'all', strictness: 'balanced', effort: 'medium', onPush: false };

/** A Code Review agent's settings page: linked GitHub accounts, the repositories it can watch, its latest reviews. */
export type GithubView = {
  configured: boolean;
  available: boolean;
  slug: string | null;
  accounts: { id: number; login: string; type: string }[];
  repos: { id: number; name: string; private: boolean; account: string; installation: number }[];
  runs: { id: string; repo: string; pr: number; title: string | null; trigger: string; status: 'queued' | 'running' | 'done' | 'failed'; error: string | null; comments: number; cost: number; url: string | null; createdAt: string }[];
  errors: string[];
};
