# Changelog

All notable changes to `@oserp/osmail-connect`. This package follows [semantic versioning](https://semver.org).

## Unreleased

## 0.1.0 (2026-12-08)

First release.

- `OSMail` client:
  - Connect sessions, customers and events;
  - `OSMailError` with `code`, `status` and `fix`;
  - reads are retried, writes are never repeated.
- `webhooks.verify` and `webhooks.header`, for OS Mail's `OSMail-Signature`.
- The `osmail` command:
  - `login`, `whoami`, `sessions`, `customers`, `events`, `trigger`;
  - `listen --forward-to` (webhooks to localhost);
  - `--json` output, including errors;
  - exit codes 0, 1 and 2.
- `osmail mcp`: the same features as Model Context Protocol tools for AI assistants.
- Test keys (`osp_test_…`): practice customers; nobody is emailed or billed.
