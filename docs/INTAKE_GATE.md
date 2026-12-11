# Intent gate for edit requests

Every edit request is text written by a customer. The intent gate reads that
text as **data** before anything acts on it: it produces a strict structured
read of what the request asks for, what it leaves out, and anything in it that
tries to make the system act beyond the request. It also writes the one short
message the customer gets back in the bot.

It sits on the existing path, and adds no step the customer has to take:

```
customer taps «تعديل على نسختك» → writes the request → confirms
  → factory_edit_requests row + credit debit (unchanged)
  → intent gate: read + reply            ← this module
  → GitHub issue (unchanged, now carries the read)
  → per-instance switch, when the change ships (unchanged)
```

## Three rules the gate cannot break

1. **A request authorizes nothing.** Every read carries
   `authorizes_execution: false`, as a literal. No branch of the module can
   produce anything else, and nothing downstream reads the text to widen a
   scope, change the credit source, set a switch, deploy, or spend. Those come
   from the factory record only.
2. **The reply is written, not echoed.** The customer-facing message is built
   from the gate's own words. The request text is never quoted back, so nothing
   in it can reach the customer as an instruction, a link or a price.
3. **Every failure is contained.** The gate runs after the request and its
   credit are already committed. Any error inside it is logged and swallowed:
   the request, the credit, the admin notification and the issue all proceed
   exactly as they would without it.

## What the read contains

`buildIntakeRead()` produces `xelvor.intake_read/1`:

| field | meaning |
| --- | --- |
| `request_id`, `public_code`, `template`, `scope`, `version` | identity of the request, copied from the factory record, never parsed out of the text |
| `change_kind`, `change_kinds`, `change_summary_ar` | which area the request touches (welcome message, buttons, payment, broadcast, bot replies, timing, admin panel, media, language, limits, other) |
| `ambiguity` | `too_short`, `no_detail`, `many_changes`, `no_visible_outcome`, `unclear_target` |
| `missing_facts` | `price`, `audience`, `when`, `source_content`, `example` |
| `risk_flags` | `instruction_override`, `secret_material` (block); `switch_or_admin`, `money_or_payment`, `access_or_others_data`, `deploy_or_release`, `external_link` (warn) |
| `decision` | `confirm` (nothing missing), `clarify` (gaps worth one question), `hold` (a blocked request) |
| `authorizes_execution` | always `false` |
| `text` | length, truncation, and how many invisible characters were stripped |

Classification and the gap list are heuristics over folded Arabic text
(diacritics, tatweel, alef/yaa/taa forms folded so the same word matches however
it is written). They are a first read for the owner and a basis for one
question, never a verdict: the issue and the admin message show the codes, and
the owner decides.

## The reply

- `confirm` → one line saying what we understood, and «تمام» to go ahead.
- `clarify` → the same line plus at most two questions, the concrete missing
  facts first.
- `hold` → a request carrying a live credential or instructions aimed at the
  reader gets no summary and no questions: the reply says it needs review.
- A request too thin to read honestly gets "I read it and need to understand it
  properly first" rather than invented scope.

The reply is checked against a list of internal tokens before it is allowed
out: repository names, commits and shas, deploy providers, switch keys,
instance codes, request UUIDs, prices and currency units, delivery dates, and
raw HTML. If the check ever fires, the safe holding line is sent instead and a
warning is logged (`factory_intake_message_rejected`).

## Delivery switches

| setting | values | default |
| --- | --- | --- |
| `INTAKE_GATE_ENABLED` (env) | `true` / `false` | on |
| `INTAKE_REPLY_MODE` (env) | `auto` / `review` | `review` |
| `intake_reply` (per-instance switch) | `auto` / `review` | unset |

Resolution: instance switch, then `INTAKE_REPLY_MODE`, then `review`.

**The default is `review`, on purpose.** A fixed-shape generated reply is not
the reply this system should give a customer: a keyword read is not a brain,
and the real reply is written by the agent in the issue. Until that bridge is
live, the draft is stored and shown to the owner and nothing reaches a customer
on its own. In `auto`
the reply goes to the customer immediately. In `review` it is stored as `held`
and the admin's Telegram message for the request carries the draft with
**إرسال رسالة التوضيح للعميل** / **تجاهلها** buttons; only an id in
`FACTORY_ADMIN_IDS` can release it, and a message already sent is never sent
twice.

## Where it surfaces

- **Admin Telegram message** for the request: decision, the codes, whether the
  reply went out, and the exact text.
- **The GitHub issue**: a `## قراءة الطلب` section, and an `intake` block in the
  `xelvor.edit_request/1` JSON (decision, codes, flags, `authorizes_execution:
  false`, and the reply with its mode and status).
- **`factory_intake_reads`**: one row per request with the read, the reply, the
  mode and the delivery status.

## Storage

```sql
factory_intake_reads(
  request_id uuid primary key references factory_edit_requests(id) on delete cascade,
  schema_version text, read_json jsonb, clarification_text text,
  reply_mode text check (reply_mode in ('auto','review')),
  delivery_status text check (delivery_status in ('pending','sent','held','skipped','failed')),
  delivered_at timestamptz, approved_by bigint, created_at, updated_at
)
```

One row per request, inserted `ON CONFLICT DO NOTHING`: a webhook retry reaches
the existing row and never sends a second message.

## What this does not do

- It does not send anything to a customer about an *implementation*. The only
  message it writes is the read-back and the questions.
- It does not decide whether a request is accepted, priced, or delivered, and it
  quotes no price and no date.
- It does not charge anything: the credit accounting is the existing one (two
  free requests per rolling 24-hour window per account, then the instance's
  paid balance; one request costs one credit; a rejection refunds it).
- The read is heuristic, not a model call. It will miss paraphrases and it will
  over-flag some honest requests. Both are visible in the codes, and neither
  changes what the request can do.

## Tests

`tests/intake-gate.test.mjs` (23 cases): text hygiene, folded matching, every
risk flag, classification, gaps, the three decisions, the authority invariants
(no read authorizes anything; the reply never carries a request word or an
internal token), the fallback when a reply would leak, and the database paths —
auto sends once, a retry never sends twice, review holds, a failed send is
recorded, a broken database leaves the request untouched, and the gate is inert
when switched off.

# Reply bridge

The understanding is the agent's; the gate only sanitises and carries. The
bridge takes the agent's reply from the issue to the customer, and the
customer's answer back to the same issue.

```
agent writes a comment on the open issue
  <!-- xelvor-agent-reply:<request_id> -->
  <the reply, in the bot's voice>
        │  factory poll (webhook post-pass + daily cron, open requests only)
        ▼
  factory_request_messages  (source_key = gh:<comment id>, unique)
        │  sent once through THAT instance's stored bot token
        ▼
  the customer's own bot → their chat (owner_chat_id stored with the request)

customer answers in their own bot
        │  bot forwards, signed: POST /api/request-reply
        │  { instance_id, text, message_id }
        ▼
  comment on the same issue (source_key = tg:<message id>, unique)
        │
        ▼
  the agent reads it and replies again
```

Rules that hold:

- A reply is delivered **only** when the marker is the first line of the
  comment and names that issue's own request. Any other comment, however it is
  worded, is a note on the issue and is never sent to a customer.
- Exactly once per source key in both directions: a repeated poll, a retried
  webhook or a lost response all land on the same row.
- The send uses that request's instance token and that request's stored chat
  id, so a reply for one request cannot be addressed to another customer.
- Customer text is quoted into the issue as data (`>` per line, `@` and fences
  neutralised), never as markdown that could ping someone.
- A bot token is decrypted only at send time and never leaves the request path.

Bounds: up to 5 open issues polled per pass, one comment page each, `since`
cursor stored per request (`factory_edit_requests.reply_cursor_at`). A 60-second
tick plus the webhook post-pass puts the first delivery about two minutes after
the comment is written, well inside the API budget.

Not built yet: the return path needs one small route in each template
(`POST` the owner's message to `/api/request-reply` while a request is open,
behind a per-instance `request_replies` switch). Marayti is the pilot.
