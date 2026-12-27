# When turns fail

cloud://22222222-2222-4222-8222-222222222222/44444444-4444-4444-8444-44444444444a · 2026-09-21T14:25Z · full transcript

---

## User

First

## Assistant

I started.

### Provider notice

API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}

### Error

Internal server error

Provider detail:
```
API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}
```

## User

Second

## Assistant

Half of the answer

### Error

The turn was stopped.

## User

Third

### Error

The provider's usage or rate limit was reached. Try again later.

Provider detail:
```
Claude Code error: The limit is reached.
```

## User

Fourth

## Assistant

It went on by itself.

## User

Fifth

### Error

The provider rejected your API key
Update your API key in provider settings, then retry.

Provider detail:
```
Incorrect API key provided.
```

## User

Sixth

### Error

Claude subscription access is turned off for your organization
Use an Anthropic API key, or ask your admin to turn it on.

Provider detail:
```
Your organization has disabled Claude subscription access for Claude Code
```

## User

Seventh

### Error

Codex blocked this request under its biological safety policy. Revise the request.

Provider detail:
```
request blocked
```

## User

Eighth

### Error

Claude couldn't load your organization's required settings. Check your connection, then retry.

Provider detail:
```
no settings
```

## User

Ninth

### Error

The MCP server connection is unavailable. Retry when it is reachable.

Provider detail:
```
tool server gone
```

## User

Tenth

### Error

This model is unavailable for the provider account. Choose another model.

Provider detail:
```
You do not have access to the model.
```

## User

Eleventh

### Error

An old error that names no turn
and a second line

Provider detail:
```
An old error that names no turn
    at run (/app/provider.js:10:4)
and a second line
```

## User

Twelfth

### Warning

Reconnecting…

### Error

Trying again

### Warning

It works again.

## User

Thirteenth
