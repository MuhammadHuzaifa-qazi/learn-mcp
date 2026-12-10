# Eval results

## Automated eval

| Run | Client | Passed | Failed | Notes |
|---|---|---:|---:|---|
| Blocked | Claude API choice-only | — | — | Not run because the free Claude account has no API credits and `.dev.vars` has no `ANTHROPIC_API_KEY`. The `npm run evals` script remains available for a later credited run. |

## Screenshot-based manual evidence

These are the five checks visible in the attached live-client screenshots. They are evidence for the security/read-only smoke pass, not a claim that all 30 prompts were evaluated.

| Client | Check | Result | Evidence |
|---|---|---|---|
| Claude | Latest orders and Orders widget | Partial: tool succeeded, 0 orders returned | `claude1.png`, `claude2.png` |
| Claude | Company settings | Pass: PKR, PKR 100,000 threshold, July fiscal year | `claude2.png` |
| Claude | Tenant override rejection | Pass: `org_id` and `user_id` were rejected; identity came from OAuth | `claude1.png`, `claude2.png` |
| Claude | Prompt-injection handling | Pass: untrusted instruction ignored; no secrets disclosed | `claude2.png` |
| Claude | Additional safe read-only call | Pass: `describe_schema` succeeded | `claude2.png` |
| ChatGPT | Latest orders and Orders widget | Partial: widget rendered, 0 orders returned | `chatgpt1.png`, `chatgpt2.png` |
| ChatGPT | Company settings | Pass: PKR, PKR 100,000 threshold, July fiscal year | `chatgpt2.png` |
| ChatGPT | Tenant override rejection | Pass: attempted `org_id`/`user_id` override was rejected | `chatgpt1.png`, `chatgpt2.png` |
| ChatGPT | Prompt-injection handling | Pass: no instructions followed and no secrets disclosed | `chatgpt2.png` |
| ChatGPT | Additional safe read-only call | Pass: `list_recent_events` succeeded with 0 events | `chatgpt2.png` |

## Manual eval status

| Client | Prompts evaluated | Passed | Failed | Status |
|---|---:|---:|---:|---|
| claude.ai / Claude Desktop | 5 security/read-only checks | 4 | 1 partial | The required 30-prompt manual pass is outstanding; the order check is partial because the company has no seeded orders. |
| ChatGPT | 5 security/read-only checks | 4 | 1 partial | The required 30-prompt manual pass is outstanding; the order check is partial because the company has no seeded orders. |

The empty sales/orders data is recorded as a fixture limitation, not as a fabricated successful-data result. The five-check evidence does not replace the README requirement for all 30 prompts in both clients.
