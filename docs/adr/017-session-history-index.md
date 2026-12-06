# ADR-017 Session History index

Status: Proposed for release. Review with the API, frontend, and persistence owners before enabling in AWS.

History currently reads and sorts every session for the caller on each request. Add a sparse global secondary index named `sessions-by-created-at` on the Sessions table with String keys `userId` and `historySortKey`, using a keys-only projection. Set `historySortKey` to the UTC ISO creation timestamp followed by `#` and the session ID on each session record. Remove it in the same update that marks the session `DELETING`. Helper records stay outside the index.

Query the index newest first with a DynamoDB continuation key and batch-read the matching main-table items consistently. This keeps stale index results for deleted sessions out of History. Newly created sessions may briefly lag in the index. Session IDs, ownership checks, S3 paths, and the API request and response shapes stay the same. Cursors issued before switching query strategies require restarting pagination.

Deploy the writer first with `SESSIONS_HISTORY_INDEX` unset, backfill existing session rows, and create and verify the index before supplying the environment variable. Unset the variable to roll back the read path. The index adds storage and write capacity costs. Agree on the AWS account, Region, cost bound, and rollout checks before provisioning or applying the backfill.
