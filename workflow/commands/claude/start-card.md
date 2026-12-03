---
description: Start or resume one explicit card through readiness, implementation, review, and shipping.
argument-hint: <CARD-ID>
---

Require exactly one explicit card ID. From the entry repository run:

```bash
node .agent-workflow/bin/run-card.mjs <CARD-ID> --engine claude
```

Use the card ID from $ARGUMENTS after validating it as a single issue
identifier. Wait for the process and report its result. The runner opens a fresh
Claude orchestration context and reads the canonical start-card skill directly.
Keep the existing project tool permissions and approval gates.
