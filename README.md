# TaskFlow Server

Source-only TaskFlow server and remote host client. This repository does not include production data, local device configurations, recorded user conversations, credentials or backups.

## Layout
- server/src — API, runtime and domain implementation
- server/test — synthetic verification
- server/scripts — maintenance and deployment tooling
- host/src, host/test — remote host client and tests
- roles — generic role skill examples
- scripts, tools — developer tooling
- .github — pull request regression and repository hygiene checks

Production DB, uploads and credentials must be configured outside this repository. Historical recordings and private operational documentation are retained separately in the owner's private archive.
