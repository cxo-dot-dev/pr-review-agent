// The inherited suite exercises a fully configured deployment. Production defaults
// are empty, so set an explicit sample policy here; config tests override it.
Object.assign(process.env, {
  ENG_AGENT_REPOSITORIES: "your-org/your-repository",
  ENG_AGENT_BASE_BRANCHES: "base",
  ENG_AGENT_REQUIRED_CHECKS: "lint,Vercel",
  ENG_AGENT_REQUIRED_PRESENT_CHECKS: "Cursor Bugbot",
  ENG_AGENT_ALLOWED_NEUTRAL_CHECKS: "Cursor Bugbot",
  ENG_AGENT_ALLOWED_SKIPPED_CHECKS: "Process Merged PR Documentation",
  ENG_AGENT_IGNORED_CHECKS: "Merge gate",
  ENG_AGENT_DOCS_ONLY_OPTIONAL_CHECKS: "Vercel",
  ENG_AGENT_BUGBOT_LOGINS: "cursor",
});
