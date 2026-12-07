# Contributing

Thank you for helping. Bug reports and small fixes are welcome.

## Report a bug

Open an issue with:
- the package version;
- your Node.js version;
- what you ran;
- what you expected and what happened.

Never paste a secret key; test keys can be revoked, but live keys give access to real customers. Questions about your OS Mail account go to developers@oserp.in.

## Change the code

```bash
npm ci
npm test        # tests run against a local stand-in, no OS Mail account needed
npm run typecheck
npm run build
```

Keep the package free of runtime dependencies, and add a test for each change. Note the change under "Unreleased" in `CHANGELOG.md`.
