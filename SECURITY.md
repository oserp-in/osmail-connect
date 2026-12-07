# Security

## Reporting a problem

Report it privately, either way:
- on GitHub: [Report a vulnerability](https://github.com/oserp-in/osmail-connect/security/advisories/new);
- by email: **developers@oserp.in**, with the subject "Security".

Please do not open a public issue.

Tell us what you found and how to reproduce it. We will reply within 3 working days and keep you updated until it is fixed.

## Supported versions

Security fixes go into the latest release of `@oserp/osmail-connect`.

## How releases are protected

- Releases are built and published by GitHub Actions from a version tag, with an npm provenance statement: npm shows which commit each version was built from.
- No npm token is stored anywhere (npm trusted publishing), and a maintainer approves each release.
- The package has no runtime dependencies.

## Keeping your integration safe

- Keep your secret key (`osp_…`) on your server. Never put it in a browser or mobile app.
- Verify every webhook with `webhooks.verify` on the raw request body.
- The client only sends your key over https (plain http only to localhost) and never follows redirects.
- Use test keys (`osp_test_…`) while developing. Revoke any key you think has leaked under **Developers** in the OS Mail dashboard.
