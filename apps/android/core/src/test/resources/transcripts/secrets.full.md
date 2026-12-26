# What nobody should pass on

cloud://22222222-2222-4222-8222-222222222222/44444444-4444-4444-8444-44444444444a · 2026-09-21T14:18Z · full transcript

---

## User

My own token is {{secret:github}}, I pasted it myself.

### Warning

Request with [api-key] failed for [email]

### Warning

Authorization: Bearer [redacted]; key [api-key].

### Warning

token=[redacted] is old

Provider detail:
```
{"message":"token=[redacted] is old","password":"[redacted]"}
```

### Warning

password: [redacted], api_key=[redacted]&secret=[redacted]

### Warning

([redacted]) {{secret:device}}-x x{{secret:zeros}} [api-key] [jwt]

### Provider notice

Quiet: [api-key]

### Provider notice

```
Hook · Stop

{
  "eventName": "Stop",
  "environment": {
    "access_token": "[redacted]",
    "refresh_token": "[redacted]"
  }
}
```

### Tool · env

Input:
```json
{
  "command": "env"
}
```

Output:
```
TOKEN={{secret:github}}
```

## Assistant

I found {{secret:github}} in your files.
