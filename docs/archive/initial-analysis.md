> **Archived.** This is the initial problem analysis from the start of the
> project (October 2026), kept for reference. The current design is in
> [`../architecture.md`](../architecture.md) and the results are in
> [`../analysis.md`](../analysis.md).

# Efficient Access Solutions for Big Data — Initial Analysis

## Current understanding

The core challenge is not simply storing 1.4 billion metadata rows. It is maintaining an efficient reverse lookup:

```text
person or group -> accessible document IDs -> required metadata
```

The intended system has these characteristics:

- Approximately 1.4 billion existing documents, with continued growth.
- Metadata is mostly primitive scalar data.
- Documents and metadata are append-only: little or no updating and no deletion.
- ACL-based retrieval is the critical operation.
- Results should begin returning within seconds.
- Read speed matters more than strict consistency or a perfectly normalized model.
- The current Oracle design effectively stores document metadata in one very wide table.
- The project should evaluate multiple platforms or multiple implementation strategies.

This understanding should be corrected if "search within seconds" means returning every matching record rather than returning the first paginated result.

## Most important observation

Replacing Oracle with another database will not, by itself, solve the problem. The decisive factor will be the access-oriented data model.

A query that starts with `DOCMETA` and checks permissions across 1.4 billion rows is structurally wrong for the primary use case. The system needs an inverted access index organized approximately like this:

```text
Principal ID -> Document ID
```

A principal can represent either:

- a user;
- an Active Directory group;
- an application role;
- possibly an organization or department.

The query would then become:

```text
1. Resolve the user's relevant principals:
   user U -> [U, group G1, group G2, role R1]

2. Read document IDs assigned to those principals.

3. Merge and deduplicate the document IDs.

4. Fetch metadata only for the requested result page.
```

This avoids scanning the entire metadata collection.

## Suggested logical separation

The current `DOCMETA` table mixes many unrelated metadata fields. For analysis, the system can be separated into three logical datasets.

### 1. Document metadata

```text
document_id -> metadata
```

The `DID` should remain the stable document identifier. Frequently displayed fields can be stored together, while rarely used large fields such as comments, annotations, and long filenames could potentially be separated.

### 2. ACL definitions

```text
document_id -> principals allowed to access it
```

This is the natural representation for displaying or changing the ACL of one document.

### 3. Effective access index

```text
principal_id -> document_id
```

This is the representation optimized for the main search operation.

Keeping both ACL directions is intentional denormalization. Storage is exchanged for fast reads, which matches the stated priority.

## Central architectural decision

Group permissions create the most important design choice.

### Fan-out on read

Store permissions against groups. When a user searches, resolve their current groups and query each corresponding access partition.

Advantages:

- Group membership changes are cheap.
- There is less duplication.
- Permissions reflect current group membership quickly.

Disadvantages:

- One user may require many parallel queries.
- Results must be merged and deduplicated.
- Large groups may create very large partitions.

### Fan-out on write

Expand group ACLs into explicit user-to-document entries.

Advantages:

- The user query becomes extremely simple and fast.
- Data can be partitioned directly by user ID.

Disadvantages:

- Potentially enormous storage multiplication.
- Changing group membership can require extensive recalculation.
- Removing access is more difficult under eventual consistency.

### Hybrid approach

Keep group-level mappings as the source of truth, but materialize or cache effective user access for frequently queried users or stable groups.

This is currently the most promising direction because it permits experiments with both read-time and precomputed authorization.

## Database families worth evaluating

Rather than evaluating many unrelated products, the project could compare three substantially different approaches.

### 1. Relational baseline

Oracle or PostgreSQL with an indexed, partitioned `principal_document` table. This demonstrates how far a conventional relational model can be pushed with the correct schema.

### 2. Distributed key/value or wide-column database

A Cassandra/ScyllaDB-style design, partitioned primarily by `principal_id` and bucket. This aligns closely with append-heavy data and direct principal-to-document access.

### 3. Search-oriented index

An OpenSearch/Elasticsearch-style index containing document metadata and principals. This is attractive if users need ACL filtering combined with full-text or multi-field metadata searching.

A graph database is less compelling as the primary candidate. The relationships look graph-like, but the dominant operation is a large indexed lookup rather than an unpredictable multi-hop graph traversal.

## Partitioning problem

A simple partition key of only `principal_id` could fail for principals with access to millions of documents. Large organizations often have groups such as "all employees," producing hot and oversized partitions.

A safer conceptual key is:

```text
(principal_id, bucket) -> sorted document entries
```

Possible bucket dimensions include:

- document ID range;
- creation year/month;
- organization;
- hash bucket;
- a combination of time and hash.

Example:

```text
principal_id | year_month | shard | document_id | selected_metadata
```

The best bucket strategy should be determined by actual result ordering and filter requirements.

## Important issues visible in `DOCMETA`

- The table has roughly 60 columns, but the main ACL query will probably display only a small subset.
- Several fields can be very large, including 2,000-character comments, annotations, and filenames. Returning or indexing them unnecessarily will hurt throughput.
- `DID` is the only visible key.
- No actual ACL structure appears in the supplied definition.
- `XUSER_AD_GUID` and `XUSER_AD_UPN` appear to describe a user associated with a document, but should not automatically be treated as authorization data.
- The many date and classification fields suggest that ACL lookup may eventually need secondary filtering and sorting.
- The supplied `NUMBER(,0)` declarations should be checked against the real Oracle DDL; this may be an export or formatting artifact.

## Defining "within seconds"

The benchmark needs a measurable service-level objective. For example:

```text
First page of 100 results:
- median below 1 second
- 95th percentile below 2 seconds
- 99th percentile below 5 seconds
```

This is very different from transferring every accessible document. If a group grants access to 100 million documents, no database can transmit all complete records interactively within a few seconds. Pagination or streaming must therefore be part of the contract.

The benchmark should include:

- a user with no accessible documents;
- an ordinary user with thousands of documents;
- a heavy user with millions of documents;
- an organization-wide group with hundreds of millions of documents;
- a user belonging to many groups;
- overlapping ACLs requiring deduplication;
- concurrent searches;
- ingestion while searches are running;
- ACL addition and removal;
- cold-cache and warm-cache measurements.

## Academic and organizational requirements to obtain

These are currently unknown and should be recorded explicitly for the mentor:

- Official project start and submission dates.
- Dates of interim reviews and presentations.
- Required report structure and minimum scope.
- Required number of evaluated technologies.
- Whether a working prototype is mandatory.
- Expected dataset size for the demonstration.
- Rules concerning synthetic versus company data.
- Expected individual responsibilities for three to four team members.
- Source-code and documentation submission format.
- Required citation or research methodology.
- Evaluation criteria.
- Available infrastructure and budget.
- Confidentiality restrictions.
- Whether the final solution is expected to be production-ready or only experimentally validated.

## Open questions

The first critical question is how ACLs are represented in the real system:

- Can a document grant access directly to users, to groups, or to both?
- Approximately how many ACL entries does an average document have?
- How many groups does a typical user belong to?
- How frequently do ACLs and group memberships change?
- Must access revocation take effect immediately, or is eventual consistency acceptable?
- Does "within seconds" refer to the first result page, a complete list of IDs, or full document metadata?
- Which fields must be searchable, filterable, and sortable after applying ACLs?
