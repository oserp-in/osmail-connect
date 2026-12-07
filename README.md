# @oserp/osmail-connect

[![npm](https://img.shields.io/npm/v/@oserp/osmail-connect)](https://www.npmjs.com/package/@oserp/osmail-connect) [![CI](https://github.com/oserp-in/osmail-connect/actions/workflows/ci.yml/badge.svg)](https://github.com/oserp-in/osmail-connect/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Offer business email to your customers from your own app. OS Mail sets up the mailboxes, verifies the domain, runs the mail and bills the customer. You add a button, and you earn a commission on every payment.

This package has three parts:

- a Node.js client for the Connect API;
- webhook signature checking;
- the `osmail` command for local development, which is also an MCP server for AI assistants.

It has no dependencies and needs Node 18 or newer.

```sh
npm install @oserp/osmail-connect
```

## 1. Get a key

1. Join at https://mail.oserp.in/partners/join.
2. Open **Developers** in the partner dashboard.
3. Create a **test key** (`osp_test_…`) for development and a **live key** (`osp_…`) for production.

In test mode:
- the whole flow works;
- sessions create practice customers;
- nobody is emailed or billed;
- every event says `"livemode": false`.

Keep keys on your server, never in a browser or a mobile app.

## 2. Send a customer to OS Mail

```js
import { OSMail } from '@oserp/osmail-connect';

const osmail = new OSMail(process.env.OSMAIL_SECRET_KEY);

app.post('/email/start', async (req, res) => {
  const session = await osmail.sessions.create({
    returnUrl: 'https://app.example.com/email/done', // its origin must be under Developers > Return addresses
    reference: req.user.id,                           // your id, echoed in webhooks
    customer: { email: req.user.email, company: req.user.company },
  });
  res.redirect(303, session.url);
});
```

The customer picks a plan and starts a free trial on OS Mail's page. Then they are sent back to `returnUrl?osmail_session=cs_…&status=created` (or `status=cancelled`).

## 3. Receive webhooks

```js
import express from 'express';
import { webhooks } from '@oserp/osmail-connect';

app.post('/webhooks/osmail', express.raw({ type: 'application/json' }), (req, res) => {
  let event;
  try {
    event = webhooks.verify(req.body, req.headers['osmail-signature'], process.env.OSMAIL_WEBHOOK_SECRET);
  } catch {
    return res.sendStatus(400);
  }
  if (event.type === 'customer.paid') {
    // event.data.customer.reference is your id; event.data.commission is your share
  }
  res.sendStatus(200);
});
```

Pass the **raw** body. `webhooks.verify` throws `WebhookSignatureError` when:
- the signature is wrong or missing;
- the body was changed;
- the signature is more than 5 minutes old.

The events are:

| Event | When |
|---|---|
| `customer.created` | A customer finished on OS Mail's page |
| `customer.domain_active` | Their domain passed every check |
| `customer.paid` | They paid. Includes your commission |
| `customer.trial_ended` | Their trial ended unpaid |
| `test.ping` | A test from the dashboard |

## 4. Read your customers

```js
const [customer] = await osmail.customers.list({ reference: user.id });
// customer.billingStatus, customer.mailboxes, customer.domains, …
```

## Errors

Every refusal is an `OSMailError` with these fields:

| Field | What it is |
|---|---|
| `status` | the HTTP status |
| `code` | a stable code, such as `RETURN_URL_NOT_ALLOWED` |
| `message` | a sentence saying what went wrong |
| `fix` | what to do about it |

Reads are retried twice on network errors and 5xx. Creating a session is never retried, so a session is never made twice.

## The `osmail` command

```sh
npx osmail login                      # paste a test key; saved in your user config, readable only by you
npx osmail sessions create --return-url http://localhost:3000/email/done --reference u-1
npx osmail customers
npx osmail listen --forward-to http://localhost:3000/webhooks/osmail
npx osmail trigger customer.paid      # test keys: a sample event, to your webhook and to listen
```

OS Mail cannot deliver webhooks to `localhost`, so `osmail listen` does it for you:
- it watches your key's events and posts each new one to your local URL;
- each post is signed exactly as OS Mail signs real deliveries;
- the signing secret is printed when it starts. Use it as `OSMAIL_WEBHOOK_SECRET` while testing.

Other options:
- `--events customer.paid,customer.created` filters the events;
- `--replay` also sends the most recent ones.

Where the key and address come from, in order:

| Setting | 1st | 2nd | 3rd |
|---|---|---|---|
| Key | `--key` | `OSMAIL_SECRET_KEY` | the saved key |
| API address | `--base-url` | `OSMAIL_BASE_URL` | `https://mail.oserp.in/api/v1` |

For the local OS Mail sandbox, use `--base-url http://localhost:4101/api/v1`.

Full documentation: https://mail.oserp.in/docs/index.html

## Use it from an AI assistant (MCP)

`osmail mcp` serves OS Mail Connect as [Model Context Protocol](https://modelcontextprotocol.io) tools, so an assistant such as Claude or Cursor can create sessions, look up customers and send test events for you. It uses your key, so give it a **test key** while you build.

Claude Code:

```bash
claude mcp add osmail -e OSMAIL_SECRET_KEY=osp_test_… -- npx -y @oserp/osmail-connect mcp
```

Claude Desktop, Cursor and other clients (`mcpServers` in their JSON settings):

```json
{
  "mcpServers": {
    "osmail": {
      "command": "npx",
      "args": ["-y", "@oserp/osmail-connect", "mcp"],
      "env": { "OSMAIL_SECRET_KEY": "osp_test_…" }
    }
  }
}
```

The tools:
- `osmail_whoami`
- `osmail_create_session`
- `osmail_get_session`
- `osmail_list_customers`
- `osmail_get_customer`
- `osmail_list_events`
- `osmail_trigger_test_event`

For assistants writing code with this package, see `AGENTS.md` in the package. The full docs as plain text are at https://mail.oserp.in/docs/llms-full.txt.

## Versions

This package follows [semantic versioning](https://semver.org). Changes are listed in `CHANGELOG.md`.

## Security and support

- Security problems: email developers@oserp.in (see [SECURITY.md](SECURITY.md)). Please do not open a public issue.
- Bugs and ideas: [GitHub issues](https://github.com/oserp-in/osmail-connect/issues).
- Your OS Mail account: developers@oserp.in.

## License

MIT. See [LICENSE](LICENSE).
