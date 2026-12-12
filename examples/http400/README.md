# One HTTP 400 alert, four follow-ups

These independent synthetic windows all cross the same illustrative threshold.
The rule sees the share of requests returning HTTP 400. It cannot tell whether
a valid user journey failed. No service, network access or live data is needed
once the tools are installed.

From the repository root, use promtool 3.17.0 (matching
[the fixture pin](../images.lock.json)) and [the pinned Node version](../../.node-version).

```sh
promtool test rules examples/http400/test.yml
node bin/replay.mjs examples/http400/replay.json
```

## Rule result and runbook

At minute 1 the 400 share is 2%. At minute 2 it is 48% in each window,
above the [rule's](rules.yml) 20% threshold. Both gauges use percentages.
Rejection samples show expected handling, resource and dependency signals
are healthy, and no recheck has occurred. Logs are available except in B.
There is no security concern except in D.

| Window | Valid journey success at minute 2 | Additional evidence |
| --- | --- | --- |
| A | 99.9% | No other concerns |
| B | 96% | Application logs unavailable |
| C | Unknown | Last good value 99.9% at minute 1 |
| D | 99.9% | Suspicious probing |

1. Check journey impact independently of HTTP status. Below 97% success,
   escalate immediately to on-call even when unrelated evidence is missing.
2. Check source age. For this exercise require a sample from the current
   minute. Ask the service owner to investigate unknown health within 15 minutes.
3. Check for suspicious activity independently. Involve security alongside
   the service owner within 30 minutes and preserve evidence.
4. Only observe a fully explained spike with healthy, complete evidence.
   The service owner records it and rechecks after five minutes. Escalate
   persistent spikes after two rechecks.

If using traces, distinguish [HTTP span status](https://opentelemetry.io/docs/specs/semconv/http/http-spans/#status)
from journey success. By default a 4xx leaves server span status unset and
the client span should report an error. Neither establishes user impact alone.

## How the fixtures pair

The [rule test](test.yml) splits C into two [promtool inputs](https://prometheus.io/docs/prometheus/latest/configuration/unit_testing_rules/).
A missed scrape (`_`) leaves a visible sample aged 60 seconds. An explicit
`stale` marker removes the series from the instant query. The age assertion
expects exactly four results across five series, excluding C-stale.
Both variants map to one [replay case](replay.json) with `journeys: false`.
Its numeric success field holds the last known value. The mapping is manual,
and replay does not calculate sample age.

Compare the runbook answer with the JSON report using the [scoring key](RUBRIC.md).
Expect four asserted steps. Only the decision kind affects the CLI exit status.
Use JSON for the owner, deadline and separate security task.
