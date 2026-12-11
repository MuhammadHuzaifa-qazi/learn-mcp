# Stockroom distribution checklist

This document records the materials to prepare before submitting the Step 20
remote MCP App. It does not claim that a directory submission has been made.

## Claude Connectors Directory

- [ ] Production `/mcp` URL is reachable and uses OAuth.
- [ ] Every tool has a title and accurate read/write/idempotency annotations.
- [ ] Tool names are short and use snake case.
- [ ] Billing checkout opens on Stripe, outside the chat; no card field appears in a widget or elicitation form.
- [ ] Stripe webhook signature is verified against the raw request body.
- [ ] Privacy policy URL and terms URL are hosted and reviewed.
- [ ] Reviewer test account and test company are documented without sharing production credentials.
- [ ] Three to five PNG screenshots are at least 1000px wide and cropped to the app response.
- [ ] Screenshots show a limit response and `get_my_plan` after a Stripe test-mode upgrade.
- [ ] Allowed link URI includes the Stripe Checkout origin used by the test account.

## ChatGPT custom connector / plugin

- [ ] The same standard `/mcp` endpoint works with OAuth.
- [ ] ChatGPT mode never advertises plans, promotes upgrades or links to Checkout in a directory listing.
- [ ] Server-side limits remain active even when the upgrade link is hidden.
- [ ] `get_my_plan` still reports plan and usage without exposing private billing identifiers.
- [ ] A custom connector test has been completed in ChatGPT.

## Privacy policy draft

Stockroom processes the signed-in user's identity, company membership, sales data
and billing status to provide the connected sales tools. Stripe receives payment
details directly during Checkout; Stockroom does not collect or store card
numbers. Company data is tenant-scoped, access is re-checked on each request,
and background work re-checks membership and plan status before consequential
actions. Users can request deletion through their company administrator. Logs
retain security and billing event identifiers only as long as needed for audit,
support and legal obligations.

## Terms draft

The customer is responsible for the accuracy of imported sales data and for
keeping its users' access appropriate. Plans and monthly limits are enforced by
the server. Payment is handled by Stripe test/live mode according to the
customer's agreement; a plan changes only after a verified Stripe webhook.
Stockroom may pause work when a plan expires, a limit is reached, or access is
removed. The service is provided without a guarantee of uninterrupted
availability, and customers must not use it to process data they are not
authorized to share.

## Reviewer test account plan

Use a bootcamp-only company and a Stripe test-mode account. Give the reviewer
the test connector URL, OAuth sign-in instructions, a company with a known
small limit, and Stripe's test card instructions. Never give a live Stripe key,
production database credential, connector password or personal account token.

## Still required before submission

- [ ] Fill the live `/mcp` URL in `NOTES.md`.
- [ ] Complete a test-mode Checkout and wait for the webhook.
- [ ] Capture the required Claude and ChatGPT screenshots.
- [ ] Add hosted privacy and terms URLs if the directory form requires URLs
      rather than drafts.
