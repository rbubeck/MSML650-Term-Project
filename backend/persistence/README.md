# Persistence

The active DynamoDB repository and S3 adapter live in the control API workspace.

- [DynamoDB repository](../api/src/aws/dynamo-control-repository.ts) writes sessions, epochs, final segments, and retry receipts, and implements completion and deletion.
- [S3 transcript store](../api/src/aws/s3-transcript-store.ts) writes and removes transcript text exports.

Use the [data model](../../docs/data-model.md) for storage invariants and History query work, the [storage runbook](../../docs/aws-storage.md) for AWS configuration, and the [Person 4 handoff](../../docs/team/person-4-infrastructure.md) for next steps.
