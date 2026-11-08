# Cassandra Adapter: Implementation, Testing, and Benchmark Summary

This document summarizes the findings from implementing the Cassandra storage adapter for the document access service, running contract tests, and executing performance benchmarks. It includes detailed metrics from the 1 million document dataset and an analysis of scalability limits.

## 1. Implementation Insights & Data Model

Cassandra is a distributed NoSQL database that requires modeling data around specific queries. To satisfy the assignment's main query (*"Which documents can this person read, ordered by ID?"*), we implemented a **Fan-out on Read** strategy.

**Schema Design:**
Instead of a single document table, we denormalized access into a `documents_by_principal` table. This table is partitioned by a combination of the principal (user or group) and a bucket integer, and clustered by document ID (`did`).

```cql
CREATE TABLE documents_by_principal (
    principal_key text,
    bucket int,
    did text,
    metadata text,
    PRIMARY KEY ((principal_key, bucket), did)
) WITH CLUSTERING ORDER BY (did ASC);
```

**Implementation Challenges:**
* **Application-Side Joins & Sorting:** Cassandra does not support cross-partition `JOIN` or `ORDER BY` operations across multiple keys. The Node.js adapter had to fetch documents from multiple buckets concurrently across all of a user's groups, merge them, and sort them numerically in application memory.

## 2. Testing and State Management

Integration with the shared `api.test.mjs` contract tests revealed a critical operational issue regarding state management.

* **The Truncation Issue:** Initially, the adapter's `init()` function aggressively truncated tables upon every instantiation. During the benchmark workflow, the API server would start up and instantly wipe the freshly imported dataset.
* **Resolution:** We introduced strict state management via the `CASSANDRA_RESET=1` environment variable. The database is now only truncated when explicitly requested.

## 3. Benchmark Results (1M Documents)

The benchmark execution on the 1 million document dataset perfectly highlighted Cassandra's architectural trade-offs. The import phase completed successfully in **~348 seconds**.

| Scenario | Metric (p50) | Analysis |
| :--- | :--- | :--- |
| **S1 (Typical User)** | Cold: 268 ms<br>Warm: 103 ms | Noticeable overhead due to bucket scanning and application-side sorting. Warm cache provides ~2.5x speedup. |
| **S2 (Heavy User)** | Cold: 291 ms<br>Warm: 254 ms | Querying 30+ groups causes severe cross-partition fan-out. Caching has less impact due to the sheer volume of queries per HTTP request. |
| **S7, S8 (Mutations)** | **3 ms – 5 ms** | **Exceptional.** Adding/removing ACLs or group memberships is blazing fast. Cassandra's append-optimized storage handles these effortlessly. |
| **S9 (Sustained Ingest)** | **~275 RPS** | Single-node ingest performed reliably, inserting nearly 1,400 documents in 5 seconds with an average server latency of just **2.8 ms**. |
| **S10 (Concurrency)** | **1687 ms** (at 50 clients) | **Severe degradation.** Under heavy concurrent read load (50 clients), server response times spiked to nearly 1.7 seconds, and throughput dropped to **30 RPS**. The application-side sorting CPU overhead became the bottleneck. |
| **S11 (Metadata Update)**| **6.2 ms** | In-place metadata updates (PATCH) are highly efficient. |

## 4. Scalability Limits: The 10M and 100M Datasets

While the system handled 1 million documents successfully, our attempts to extrapolate and run benchmarks on larger datasets hit a severe architectural wall.

* **The 10 Million Failure:** When attempting to import the 10 million document dataset, the process took an exceptionally long time and ultimately failed to complete. The Node.js concurrency model flooded the single local Cassandra Docker container with tens of millions of asynchronous `INSERT` statements, exceeding local I/O and memory capacities and causing driver timeouts.
* **The 100 Million Verdict:** Because the 10M dataset completely saturated and crashed the local single-node setup during the import phase, **attempting the 100 million document benchmark was deemed futile and skipped.** 

Cassandra is designed to ingest massive datasets across a distributed multi-node cluster (often utilizing offline tools like DSBulk for massive imports). A single local Docker container cannot realistically handle this volume of asynchronous operations without severe throttling.

## 5. Conclusion and Recommendation

**Strengths:** Cassandra offers exceptional write performance (sub-5ms p50), fast ACL revocations, and seamless horizontal scalability for append-only workloads. 

**Weaknesses:** The strict requirement for globally ordered pagination (`ORDER BY did`) combined with dynamic group resolution (Fan-out on Read) forces the Node.js application layer to perform heavy merging and sorting. This causes read latencies to be unacceptably high (250+ ms for heavy users) and completely bottlenecks under concurrent load.

**Final Verdict:**
Given the project's core requirement—where read speed matters more than strict consistency—**Cassandra is not recommended as a standalone solution for this specific architecture.** 
To achieve sub-second read latencies at a scale of 1.4 billion documents, Cassandra would need to be paired with a dedicated secondary search index (e.g., Elasticsearch). Otherwise, a relational engine like PostgreSQL holds a massive advantage for this specific query shape.