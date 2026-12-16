# Mac checks: MCP tool "Ask" (B16; PRs #2374, #2376, #2380, #2386)

Build: `origin/main` (all four PRs are merged): This computer parts in `pnpm electron:local`, Zeros (cloud) parts in `pnpm electron:alpha`. Only dev/alpha have Zeros' MCP store, so Ask works for This computer servers there and nowhere else.
Test server: a remote HTTP MCP server that the gateway fronts (API key header or sign-in) and that has at least one `readOnlyHint` tool and one changing tool. For example, Linear or GitHub signed in.

## Setup (once)
1. Customize > MCP > This computer > Add server. Paste the URL, sign in or enter the key, and Add.
2. Open the server. The Tools card shows "Tool groups" with Read-only = Allow and Can make changes = **Ask** (D4). Each tool shows Off / Ask / Allow.
3. Set one read tool to Ask by itself. Leave the rest as they are.
4. Add an auth-free HTTP server and a command (stdio) server. Their tools show **Off / Allow only** (no Ask, no groups): they run directly until task 9.

## Per agent: run every step once with Claude Code and once with Codex
1. Start a new Local chat. Ask the agent to call a changing tool (e.g. "create a test issue titled ask-check").
   - A permission card appears in the composer, naming the server and the tool, with Allow once / Always allow / Deny.
   - There is **no second prompt** from the agent itself: no Claude "Allow tool?" prompt, and no Codex approval (D52).
2. **Allow once**. The tool runs. Ask again: the card shows again.
3. **Deny**. The agent reports the person declined and does not retry on its own.
4. **Always allow**. The tool runs. In Customize, that tool now shows Allow. The next call shows no card.
5. Set the chat to bypass / full access (Claude "Bypass permissions"; Codex "Full access"). Call an Ask tool: the card **still appears** (D51).
6. Call an Ask tool and wait **more than 60 seconds** before answering Allow once. The call still runs; the agent does not time out.
7. Call an Ask tool and press **Stop** while the card shows. The card goes away and the tool does not run.
8. Set a tool to **Off**: the agent no longer lists it, and asking for it fails without a card.
9. Claude only: in Plan mode, a gateway tool still goes through Claude's plan rules (no auto-allow).

## Groups
1. Set Read-only to Ask. A read tool without its own rule now asks. A read tool set to Allow by itself does not ask.
2. Set Can make changes to Off. Changing tools disappear from the agent. A tool set to Ask by itself still asks.
3. Set both groups back to Allow. Only per-tool rules apply.

## Zeros (cloud) servers. Run as Myself and as an organization admin
1. Customize > MCP > Zeros > Add a remote server. The drawer shows Can make changes = Ask (D4).
2. Start a cloud chat (Claude Code, then Codex) and call a changing tool. The card shows Allow once / Deny. Answer each; Deny is reported the same as Local.
3. Wait more than 60 seconds before answering. The call still runs. Leaving it unanswered for 15 minutes gives "waited for approval and got no answer".
4. Bypass / full access still asks.
5. Use the same server from a Local chat on this Mac (organization runtime). The card appears there too.
6. As a member, open the organization server. The group and tool controls are read-only.
7. Zeros command (stdio) server: there are no tool controls (task 9).

## Switching
- Switch between This computer, Myself and organization, and between Local and cloud chats, with the drawer open. The controls follow the selected server, and nothing from the other placement carries over.
- Move a This computer server that has Ask rules to Zeros. Its Ask and group defaults stay.
