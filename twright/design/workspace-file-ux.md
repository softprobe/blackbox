# Uwright workspace file UX

New workspaces use one visible `uwright/` directory. Commit it to share the configuration, Markdown tests, skills, context, non-sensitive fixtures, and reviewed execution locks. Its own `.gitignore` excludes local data and the lock writer's internal files.

```text
uwright/
├── config.yaml
├── .gitignore
├── flows/
│   ├── flight-search.flow.md
│   ├── CONTEXT.md                 # Optional, inherited by nested flows
│   ├── skills/                    # Optional reusable skills
│   └── assets/                    # Optional non-sensitive fixtures
├── locks/e2e/                     # Generated, review and commit
└── local/artifacts/               # Local reports, traces, and staging
```

`uwright init` creates the config, example flow, and ignore rules without overwriting existing files. Run commands from the parent directory. The config uses workspace-relative defaults; explicit directory overrides remain relative to that parent. Existing `uwright.config.yaml` workspaces retain their current paths. Initialization refuses to create a second workspace over a legacy one, and commands reject ambiguous dual configurations.

Locks are generated replay inputs, not disposable cache. Review them for sensitive data before committing. Traces can contain credentials and application data and must remain local. A clean clone still needs dependencies, a browser, environment variables, and a reachable application. An unchanged lock does not guarantee a passing test or eliminate model-assisted checks.

The current lock publication protocol keeps its mutex, recovery journal, and atomic replacement files alongside locks. The workspace ignore file excludes these internal paths. They must not be deleted while a publication is active or recovery is needed. Moving them into `local/` is future work that must preserve mutual exclusion, atomic replacement, conflict detection, and crash recovery, including across filesystems.

Moving an existing workspace also requires care: lock plans include source paths and fingerprints. A migration must validate any rewritten references or mark locks for re-recording, never silently treat moved locks as fresh. Uwright does not currently provide a workspace migration command.
