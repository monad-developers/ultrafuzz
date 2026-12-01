# Dashboard

This page gives the rules of the dashboard server that no name in the code states. [Dashboard](../dashboard.md) is the page for users.

## A request

`serve` in `src/dashboard.ts` starts `Bun.serve` on the loopback address. Each request is an Effect that returns a `Response`. It runs with the services that `serve` had when it started. It does not get the signal of the client, so a browser tab that closes cannot interrupt a launch, a cancel or a collection.

The API has no login, and it can launch and cancel runs. So the server listens on the loopback address only, and it answers a request only when its host name is `127.0.0.1:<port>` or `localhost:<port>`. No other machine can reach it, and no page of another site can reach it through a host name that resolves to this machine.

The order of the checks is the contract: the host name, then the method and the origin, then the path. A failure of a route becomes an answer in one place. `RunNotFound` under `/api/runs/` is 404. Each other failure and each defect is 400. The body is `{ "error": <sentence> }`. There is no 500.

The report route (`GET /api/runs/<id>/report`) answers with `text/plain; charset=utf-8` and, like every answer, with the header `X-Content-Type-Options: nosniff`. A report can hold markup, and the browser must show it as text.

The body of a launch request goes to `launchFromJson` of the engine. That entry first checks the JSON types of the body against the schema `LaunchRequest` (`src/types.ts`): the body is an object; `repository`, `label`, `audit_profile`, `revision`, `model`, `effort`, `properties` and `key_env` are strings; `inputs` is a list of objects with a string `name` and the strings `path`, `repository` and `revision`. A field that is absent or `null` passes, and so does a key that the schema does not name. Another body is refused with `Invalid launch request`, and no record is written. The schema leaves `harness`, `executor`, `publish` and `timeout_seconds` open, because the launch checks of the engine type them and give their own sentences, for example `publish must be true or false.` Those checks also give the sentence for a missing `repository` or `label`. The page sends strings and one boolean, so it never gets the refusal of the schema.

A launch builds a fresh engine, because an engine reads the configuration when it is built and the page shows the configuration as it is now. The executors are those of the server.

## The run list

One pass refreshes every run that is not settled, four runs at a time. A request for the list starts a pass or joins the pass in work. If the pass does not end in the list patience, the answer is the stored records, and the pass goes on. A timer asks for a pass every five seconds, with or without a page.

A run that could not be checked keeps its stored record in the list, with the sentence of the failure in `refresh_error`. That field is in the answer only, never in the record. A busy lock of the run is not a failure: another command works on the run. A defect in the step of one run is a failure of that run, so the other runs of the pass are still checked.

The line on stderr for a failed status check is written at the first failure of a row of failures. A busy lock does not end the row. Another cause in the same row changes the text of `refresh_error` and writes no line. A check that works ends the row.

A pass that fails as a whole, with a failure or with a defect, is the error of each list request that waits for it. A pass that the timer started writes one line to stderr instead: `Ultrafuzz dashboard could not refresh the run registry.`

A failed collection or publication is not tried again in each pass. The pauses before the next attempts double from the first retry delay, and after five failures in a row the list leaves the run alone. The counts live in the server. A record that another command changed starts a new count.

A request for one run (`GET /api/runs/<id>`) calls `status` at once, also while the retry plan of the list waits for that run. It does not change the retry count of the list.

## Limits

The list patience, the refresh period and the idle time limit of a static request are the `DashboardLimits` reference, and the first retry delay is a reference of the engine. Each has a default, so a test can shorten them.

`Bun.serve` closes a connection that is idle for the idle time limit. A request to the API can wait for an image build or a collection, so the limit is switched off for each such request. Bun checks the limit in steps of four seconds: with a limit of one second, a request without an answer was closed after 4.0 seconds (measured with Bun 1.4.4).

## Stop

Each request and each pass is a fiber in one set, the work in progress of the server.

When the scope of `serve` closes, three things happen in this order. The timer stops. The server stops listening and closes its connections, so a request that was open gets no answer. Then the scope waits until the set is empty. Nothing in the set is interrupted: a launch, a cancel, a status check with its collection and the pass in work run to their end, as they do without a stop. An interruption here could end a launch while its source is staged, and it could end a cancel after the executor was asked to stop and before the record says `cancelled`.

The wait has no time limit, because a launch can wait for an image build. The entry runner ends the process when a second signal comes more than two seconds after the first.

`viewer` closes the scope of the server inside the scope of its engine. So the work in progress keeps the engine that it started with.
