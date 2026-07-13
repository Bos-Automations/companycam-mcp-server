# Daily CompanyCam → Slack Photo Digest

**What it does:** Every day at 6 PM, Claude checks CompanyCam for photos added in the last 24 hours and posts a short note with a gallery link into the Slack channel for each project. Projects without a channel roll up into a single DM digest. No new photos = no messages at all.

Example post:

> 📸 New photos were added to the 123 Main St - Smith Family project today.
> Full Gallery: https://app.companycam.com/projects/12345678

**How it works:** CompanyCam API → this small self-hosted MCP server on Vercel → a Claude scheduled task → Slack. Nobody has to remember to share photos; the crew just shoots in CompanyCam like normal.

---

## What you need

1. A **CompanyCam API token** (CompanyCam → Settings → API). Note: everything the automation does runs as this token's user — a dedicated "Claude" user account in CompanyCam is cleaner than a personal admin token.
2. A free **Vercel** account (hosts the tiny server; no maintenance).
3. **Claude** (Claude Code / Cowork desktop app) with the **Slack connector** connected.
4. Slack project channels named by street address: `#<number>-<street>-<town>` (e.g. `#123-main-st-boston`). This naming convention is what links a CompanyCam project to its channel — no manual mapping needed, ever.

## Part 1 — Deploy the MCP server (~10 minutes)

The server is a single zero-dependency Vercel function that exposes 26 CompanyCam tools (projects, photos, tags, comments) over the MCP protocol.

```bash
git clone https://github.com/Bos-Automations/companycam-mcp-server.git
cd companycam-mcp-server
npm install && npm test                # 22 local protocol checks, no network needed

vercel link                            # create/link a Vercel project
openssl rand -hex 24                   # generate your shared secret — save it
printf '%s' 'YOUR-SECRET'              | vercel env add MCP_SHARED_SECRET production
printf '%s' 'COMPANYCAM-API-TOKEN'     | vercel env add COMPANYCAM_API_TOKEN production
vercel deploy --prod
```

Verify it's alive (should return your real project list):

```bash
curl -s https://YOUR-DEPLOYMENT.vercel.app/mcp/YOUR-SECRET -X POST \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_projects","arguments":{"per_page":5}}}'
```

**Security notes:** the secret URL is the only key to the server — treat the full URL like a password. The CompanyCam token lives only in Vercel env vars, never in the connector or in chat. The server deliberately has **no delete tools**.

## Part 2 (optional but recommended) — Add it to claude.ai

Settings → Connectors → **Add custom connector**: name `CompanyCam`, URL `https://YOUR-DEPLOYMENT.vercel.app/mcp/YOUR-SECRET`, OAuth fields empty. Now you can ask Claude things like "show me the newest photos on the Main St project" in any chat.

Known limitation (July 2026): **Claude Tag in Slack does not attach custom connectors** — @Claude in Slack won't see these tools even when claude.ai chats do. That's exactly why the digest below is a scheduled task instead.

## Part 3 — Create the scheduled task

In the Claude desktop app, ask Claude to create a scheduled task (cron `0 18 * * *` local time) with the prompt below. Replace everything in `<angle brackets>` with your values, and swap the example channel mappings for two or three of your own.

```
Scan CompanyCam for photos captured in the last 24 hours and post a short update into
the matching Slack channel for each project. If there are no new photos anywhere, do
nothing and end silently — no posts, no DMs.

## Step 1 — Fetch new photos
POST https://<your-deployment>.vercel.app/mcp/<YOUR-SECRET> via Bash + curl,
Content-Type: application/json, body (START = unix timestamp for now minus 24h):
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_photos","arguments":{"start_date":"START","per_page":100}}}
Result content is JSON with a `data` array (id, project_id, creator_name, captured_at).
If exactly 100 return, fetch page 2 and merge. For each distinct project_id, call the
get_project tool the same way and skip projects whose status is not "active".

## Step 2 — Match project to channel
Channels are named from the street address, lowercase-hyphenated, e.g.
"123 Main St - Smith Family" → #123-main-st-boston.
<LIST ANY IRREGULAR CHANNELS HERE AS FIXED ALIASES, e.g. "Lot 7 - Jones" → #lot7-jones>
For each project take street number + street name, search Slack channels
(public_channel,private_channel) for the street name. Match only if the channel name
contains the same street number AND the street words; tolerate rd/dr/st and town
suffixes. Zero or ambiguous matches = unmatched — never guess.

## Step 3 — Post
One message per matched project, exactly:
📸 New photos were added to the <project name> project today.
Full Gallery: https://app.companycam.com/projects/<project_id>
Send with slack_send_message. If the channel is externally shared (Slack Connect),
fall back to slack_send_message_draft so the message waits in Drafts for review.
Send <YOUR NAME> (<your@email>) ONE DM digest only if needed: unmatched projects
(count + gallery link each) and any drafts awaiting review. Nothing unmatched and
everything posted = no DM.

## Constraints
- Zero new photos = zero output. One message per project per day. Keep it skimmable.
- If the CompanyCam server errors 3 times, DM <YOUR NAME> one failure line instead.
```

After creating it, click **Run now** once to pre-approve the Slack tools — otherwise the first unattended run stalls on a permission prompt.

## Gotchas we hit so you don't have to

- **Slack Connect channels** (shared with clients) can't be auto-posted to by design — the message lands in your Drafts for one-click review instead. Good behavior for client-facing channels.
- **Private channels** are only findable/postable if the person whose Slack connector Claude uses is a member.
- The scheduled task runs while the Claude desktop app is open; if it's closed at 6 PM, the run fires on next launch.
- CompanyCam photo uploads via API require the image at a public URL — irrelevant for this digest, relevant if you extend the tools.
- Run a one-time **mapping audit** before going live (ask Claude to compare every active project against your channel list) — ours found several irregular channel names worth pinning as aliases and a batch of projects with no channel at all.

---
*Built by Boston Automations, July 2026. Server: Vercel serverless, MCP Streamable HTTP, zero runtime dependencies. MIT licensed.*
