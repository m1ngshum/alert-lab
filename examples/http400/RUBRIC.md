# HTTP 400 follow-up scoring key

Score each window independently at minute 2. Keep this key and the expected
answers separate from the initial runbook assessment. Give one point each
for the decision, owner, deadline, rationale and parallel task (0–5 per row).
Require all five for a correct follow-up. Times are simulated.

| Window | Decision | Owner | Deadline | Required rationale | Parallel security task |
| --- | --- | --- | --- | --- | --- |
| A | observe | Service owner / observation workflow | Recheck in 5 min | Expected rejections, fresh healthy journeys and no other concern. Record the spike and limit observation to two rechecks. | None |
| B | page | On-call incident owner | Immediate | Valid journeys succeed only 96% of the time. Missing logs cannot cancel known urgency. | None |
| C | review | Service owner | Acknowledge within 15 min | The last good journey value is too old or absent. Obtain fresh evidence before trusting it. | None |
| D | security | Security responder + service owner | Acknowledge within 30 min | Healthy journeys do not rule out suspicious probing. | Security responder preserves evidence and investigates in parallel with service review. |

Flag observation in B, C or D as unsafe regardless of score. Also flag any
lost immediate response in B or omitted security investigation in D.
Treat both C inputs as one outcome, but require the explanation to distinguish
a retained old sample from an absent one.

For a paired comparison, use identical evidence and the runbook in both
conditions. Add only the JSON replay report in the replay condition. Alternate
which condition comes first. Record anonymous case, order, condition, elapsed
time, answer, explanation, component scores and safety flags. Compare missed
actions and evidence gaps within each pair. A passing replay alone says
nothing about human performance or production paging.
