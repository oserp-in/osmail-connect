# Security

## Reporting a problem

Please email **developers@oserp.in** with the subject "Security". Do not open a public issue.

Tell us what you found and how to reproduce it. We will reply within 3 working days and keep you updated until it is fixed.

## Supported versions

Security fixes go into the latest release of `@oserp/osmail-connect`.

## Keeping your integration safe

- Keep your secret key (`osp_…`) on your server. Never put it in a browser or mobile app.
- Verify every webhook with `webhooks.verify` on the raw request body.
- Use test keys (`osp_test_…`) while developing. Revoke any key you think has leaked under **Developers** in the OS Mail dashboard.
