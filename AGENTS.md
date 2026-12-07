# Using @oserp/osmail-connect (notes for AI coding assistants)

OS Mail Connect lets a software company (the "partner") offer OS Mail business email to its own customers. OS Mail hosts the sign-up page, runs the mailboxes and bills the customer. The partner earns commission and receives webhooks.

## Rules
- **Server side only.** The secret key (`osp_…` or `osp_test_…`) must never reach a browser or mobile app. Read it from `process.env.OSMAIL_SECRET_KEY`.
- **Use a test key while developing** (`osp_test_…`). With a test key nothing real is created, nobody is emailed or billed, and events carry `"livemode": false`. Test and live data never mix.
- **Verify every webhook** with `webhooks.verify(rawBody, header, secret)`, using the raw request body (for example `express.raw({ type: 'application/json' })`), not parsed JSON. Answer 2xx quickly; process the event afterwards. Event ids (`evt_…`) repeat on retries: handle each id once.
- **Store the customer's `reference`.** Pass your own user or account id as `reference` when creating a session; it comes back on every webhook and in `customers.list({ reference })`.
- **Register return addresses.** `returnUrl` must be on an origin registered in the partner dashboard (Developers > Return addresses), or the call fails with `RETURN_URL_NOT_ALLOWED`.
- **Handle `OSMailError`.** Branch on `e.code`, never on the message text, and show `e.fix` to developers.

## The flow
1. `const s = await osmail.sessions.create({ returnUrl, reference, customer: { email, company } })`
2. Redirect the customer to `s.url`. They return to `returnUrl?osmail_session=<id>&status=created`, or `status=cancelled`.
3. Webhooks follow:
   - `customer.created`: the trial starts;
   - `customer.domain_active`;
   - `customer.paid`: includes your commission;
   - `customer.trial_ended`.

## Minimal server (Express)
```js
import express from 'express';
import { OSMail, webhooks } from '@oserp/osmail-connect';

const osmail = new OSMail(process.env.OSMAIL_SECRET_KEY);
const app = express();

app.post('/email/start', express.json(), async (req, res) => {
  const s = await osmail.sessions.create({ returnUrl: 'https://app.example.com/email/done', reference: req.user.id });
  res.redirect(303, s.url);
});

app.post('/webhooks/osmail', express.raw({ type: 'application/json' }), (req, res) => {
  let event;
  try { event = webhooks.verify(req.body, req.headers['osmail-signature'], process.env.OSMAIL_WEBHOOK_SECRET); }
  catch { return res.sendStatus(400); }
  res.sendStatus(200);
  // then: look up event.data.customer.reference and update your records (once per event.id)
});
```

## Testing locally
- `npx @oserp/osmail-connect listen --forward-to http://localhost:3000/webhooks/osmail` forwards events to localhost. It prints the signing secret to use.
- `npx @oserp/osmail-connect trigger customer.paid --reference u-1` sends a sample event (test keys only).
- Add `--json` for machine-readable output. Errors go to stderr as `{"error":{"code","message","fix"}}`. Exit codes: 0 done, 1 refused by OS Mail, 2 wrong usage.

## More
- Docs: https://mail.oserp.in/docs/index.html
- Plain-text docs: https://mail.oserp.in/docs/llms-full.txt
- OpenAPI: https://mail.oserp.in/docs/openapi.yaml
