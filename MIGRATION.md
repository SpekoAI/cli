# Migrating to @spekoai/cli 1.0

1.0 works against the new Speko platform. Until the platform swap it is
published under the npm dist-tag `next`:

```bash
export SPEKO_API_URL='https://api.example.com'   # your Speko API host
npx @spekoai/cli@next login
```

## Hosts

There is no default host. Set the API host before `login`; the credential
stores it, so later commands use the same host, and a sign-in started with
`--no-wait` finishes against the host that started it. Hosts must be `https`
URLs without user info (`http` only for localhost).

`login` needs an API host that has the `speko-cli` sign-in client; commands
that use an API key (`voice`, `SPEKO_API_KEY`) work without it.

A credential from 0.x was minted by the old platform. Run `speko-cli logout`,
then `speko-cli login` again.

## `voice transcribe`, `voice synthesize`, `voice complete`

These were generated operations on the API host. They now call the router,
with either a signed-in device or an explicit API key. Device sign-in uses a
short-lived credential from the cell and needs no router host setting.

| 0.x | 1.0 |
| --- | --- |
| `speko-cli voice transcribe --data …` | `speko-cli voice transcribe clip.wav [--language en]` (PCM16 WAV only) |
| `speko-cli voice synthesize --data … --output f` | `speko-cli voice synthesize --text "…" --output f.pcm [--voice v] [--sample-rate 24000]` (16-bit mono PCM, no WAV header) |
| `speko-cli voice complete --data …` | `speko-cli voice complete --prompt "…" [--system "…"] [--max-output-tokens 512]` |

For direct API-key mode, set both variables:

```bash
export SPEKO_ROUTER_URL='https://router.example.com'   # your Speko router host
export SPEKO_API_KEY=sk_speko_...
```

For device mode, run `speko-cli login` and unset `SPEKO_API_KEY`. The target Cell must have a signed relay origin for CLI inference.

`--model provider/model`, or `--model m --provider p`, pins the route; a bare
`--model` without a provider is refused before the request. `--provider` alone
keeps auto routing among that provider's models. Without either the router
picks. `voice transcribe` takes no transcription options (keywords,
diarization, ...): the router refuses them on batch transcription today. A
value flag given without a value (`--prompt` at the end) exits 2.

## `call` and `logs`

- `call` prints `Session` and `Call`. The transcript comes from
  `GET /v1/sessions/{sessionId}/transcript`, the report from
  `GET /v1/calls/{callId}/report`. `--json` returns `{ sessionId, callId, …,
  call, transcript, report }`.
- The call status is `active` or `ended`; how it went is on the caller's leg
  (`legs[].status`, `endReason`, `answeredAt`). `call` exits 1 when nobody
  answered (it used to exit 1 on status `failed`).
- To stop a live call, pass the session id: `speko-cli telephony end-call <sessionId>`.
  The call id answers 404 there and the call keeps running. `call --no-wait`
  prints the command.
- `call` reads the report once: a report that is not ready yet (or not
  readable) shows as `report: null`; read it later with
  `speko-cli telephony get-call-report <sessionId or callId>`.
- `logs <id>` takes the session id or the call id. Each event is
  `{ legId, source, type, occurredAt, applied }`; the old `event_type`,
  `failure_cause` and `sip_status` fields are gone.

## `doctor`

`doctor` reads the workspace and credit balance from the cell, and uses
`GET /v1/diagnostics` for provider availability, constraints and the latest
failed session. It compares explicit cascade provider pins with the route
inventory as an informational check. The Cell can compile aliases, replacement
models, primary pins and voices into a different eligible route. When configured,
the CLI probes the router with `SPEKO_API_KEY`. `--json` returns workspace
findings and derived checks.

## `whoami`

Shows the organization name and id from `GET /v1/organization` and the scope
the credential was granted. The email, role and per-session scopes came from
`/v1/diagnostics` and are no longer shown.

## `bench`

`bench` reads public scores from `GET /v1/benchmarks/scores`.
`bench session <id>` compares model usage reported for a signed-in workspace
session with published scores for its baseline language. Relay debits outside
the funded-minute breakdown, zero-charge execution and BYOK work may lack
attribution even after the call has settled. The baseline uses the overall
session language because the metered legs carry no individual language.

## Generated commands

The table is generated from `spec/openapi.json`, a pinned copy of the API
description, because the new platform does not publish one yet. The three
voice operations above are left out: they moved to the router.
