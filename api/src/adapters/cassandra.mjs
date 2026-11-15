/**
 * Cassandra / ScyllaDB adapter: wide-column store. Owner: TBD.
 * Driver: `npm install cassandra-driver`. Config: CASSANDRA_CONTACT_POINTS,
 * CASSANDRA_DATACENTER, CASSANDRA_KEYSPACE.
 *
 * Suggested starting tables (one table per query):
 *   documents_by_id ((did), ...metadata)
 *   acl_by_document ((did), principal_type, principal_id)
 *   documents_by_principal ((principal_key, bucket), did, <summary columns>)
 *     -- clustering by did ASC; bucket = did / BUCKET_SIZE caps partition size
 *   groups_by_user ((user_id), group_id)
 *
 * User search: query each of the user's principals bucket by bucket and
 * merge-sort the streams by did, deduplicating, until the page is full.
 * Hot groups (org-wide) are the main risk; measure partition sizes.
 */
import cassandra from 'cassandra-driver';
import { readDataset, batches } from '../dataset.mjs';
import { notFound, conflict } from '../errors.mjs';

const BUCKET_SIZE = 1000000;  //Num of documents in one bucket
const NAME = 'CASSANDRA ADAPTER'

/**
 * Funciton for an ID extraction and getting a bucket
 */
function getBucket(did) {
    const numericDid = parseInt(did, 10) || 0; // DID is a number, if there is a prefix, we need to parse it
    return Math.floor(numericDid / BUCKET_SIZE);
}

/**
 * Cassandra adapter construction
 */
export function createCassandraAdapter(config = process.env) {
    const contactPoints = (config.CASSANDRA_CONTACT_POINTS || 'localhost').split(',');
    const localDataCenter = config.CASSANDRA_DATACENTER || 'dc1';
    const keyspace = config.CASSANDRA_KEYSPACE || 'sare_bench';
    console.log(`CASSANDRA_KEYSPACE - ${keyspace}`);


    const client = new cassandra.Client({
        contactPoints,
        localDataCenter,
        keyspace,
        protocolOptions: { port: 9042 },
        queryOptions: { consistency: cassandra.types.consistencies.localQuorum },
        socketOptions: { 
            readTimeout: 60000 // Extends the timeout to 60 seconds (default is 12s)
        },
        pooling: {
            coreConnectionsPerHost: {
                [cassandra.types.distance.local]: 8
            }
        }
    });

    return {

        /**
         * Connection to the database and schema creation
         */
        async init() {
            await client.connect();

            const schemaQueries = [
                `CREATE TABLE IF NOT EXISTS documents_by_id (
                    did text PRIMARY KEY,
                    metadata text
                )`,
                `CREATE TABLE IF NOT EXISTS acl_by_document (
                    did text,
                    principal_type text,
                    principal_id text,
                    permission text,
                    PRIMARY KEY (did, principal_type, principal_id)
                )`,
                `CREATE TABLE IF NOT EXISTS documents_by_principal (
                    principal_key text,
                    bucket int,
                    did text,
                    metadata text,
                    PRIMARY KEY ((principal_key, bucket), did)
                ) WITH CLUSTERING ORDER BY (did ASC)`,
                `CREATE TABLE IF NOT EXISTS groups_by_user (
                    user_id text,
                    group_id text,
                    PRIMARY KEY (user_id, group_id)
                )`
            ];

            for (const query of schemaQueries) {
                await client.execute(query);
            }

            if (process.env.CASSANDRA_RESET === '1') {
                try {
                    await client.execute('TRUNCATE documents_by_id');
                    await client.execute('TRUNCATE acl_by_document');
                    await client.execute('TRUNCATE documents_by_principal');
                    await client.execute('TRUNCATE groups_by_user');
                    console.log('Cassandra tables truncated successfully.');
                } catch (err) {
                    // If tables are not ready yet, ignoring...
                }
            }
        },

        async close() {
            await client.shutdown();
        },

        /**
         * Importing data
         */
        async importDataset(directory) {
            console.log(`Dataset import begins from: ${directory}`);
            
            const executeConcurrent = async (queries) => {
                const CHUNK_SIZE = 50; 
                for (let i = 0; i < queries.length; i += CHUNK_SIZE) {
                    const chunk = queries.slice(i, i + CHUNK_SIZE);
                    await Promise.all(chunk.map(q => client.execute(q.query, q.params, { prepare: true })));
                }
            };

            for await (const batch of batches(readDataset(directory, 'memberships'), 500)) {
                const queries = batch.map(m => ({
                    query: 'INSERT INTO groups_by_user (user_id, group_id) VALUES (?, ?)',
                    params: [m.user_id, m.group_id]
                }));
                await executeConcurrent(queries);
            }

            for await (const batch of batches(readDataset(directory, 'documents'), 500)) {
                 const queries = batch.map(d => ({
                    query: 'INSERT INTO documents_by_id (did, metadata) VALUES (?, ?)',
                    params: [d.DID, JSON.stringify(d)]
                 }));
                 await executeConcurrent(queries);
            }

            for await (const batch of batches(readDataset(directory, 'acl'), 500)) {
                let queries = [];
                for (const acl of batch) {
                    const did = acl.document_id || acl.DID; 
                    const pType = acl.principal_type;
                    const pId = acl.principal_id;
                    const principalKey = `${pType}:${pId}`;
                    const bucket = getBucket(did);

                    queries.push({
                        query: 'INSERT INTO acl_by_document (did, principal_type, principal_id, permission) VALUES (?, ?, ?, ?)',
                        params: [did, pType, pId, 'read']
                    });

                    queries.push({
                        query: 'INSERT INTO documents_by_principal (principal_key, bucket, did, metadata) VALUES (?, ?, ?, ?)',
                        params: [principalKey, bucket, did, '{}']
                    });
                }
                await executeConcurrent(queries);
            }
        },

        /**
         * Get document by DID
         */
        async getDocument(did) {
            const query = 'SELECT metadata FROM documents_by_id WHERE did = ?';
            const result = await client.execute(query, [did], { prepare: true });
            if (result.rowLength === 0) return null;
            return JSON.parse(result.rows[0].metadata);
        },

        /**
         * Create a new document
         */
        async createDocument(document, grants) {
            const did = document.DID;
            const existing = await this.getDocument(did);
            if (existing) throw conflict('Document already exists');

            const metaStr = JSON.stringify(document);
            const bucket = getBucket(did);

            let queries = [
                {
                    query: 'INSERT INTO documents_by_id (did, metadata) VALUES (?, ?)',
                    params: [did, metaStr]
                }
            ];

            // Undefinned state - if there is no ACL provided
            for (const grant of grants || []) {
                queries.push({
                    query: 'INSERT INTO acl_by_document (did, principal_type, principal_id, permission) VALUES (?, ?, ?, ?)',
                    params: [did, grant.principal_type, grant.principal_id, 'read']
                });
                
                const pKey = `${grant.principal_type}:${grant.principal_id}`;
                queries.push({
                    query: 'INSERT INTO documents_by_principal (principal_key, bucket, did, metadata) VALUES (?, ?, ?, ?)',
                    params: [pKey, bucket, did, metaStr]
                });
            }

            for (const q of queries) {
                await client.execute(q.query, q.params, { prepare: true });
            }
            
            return document;
        },

        /**
         * Update document
         */
        async updateDocument(did, changes) {
            const existing = await this.getDocument(did);
            if (!existing) return null;

            const updated = { ...existing, ...changes };
            const updatedStr = JSON.stringify(updated);
            const grants = await this.getAcl(did);
            const bucket = getBucket(did);

            let queries = [
                {
                    query: 'UPDATE documents_by_id SET metadata = ? WHERE did = ?',
                    params: [updatedStr, did]
                }
            ];

            if (grants) {
                for (const grant of grants) {
                    const pKey = `${grant.principal_type}:${grant.principal_id}`;
                    queries.push({
                        query: 'UPDATE documents_by_principal SET metadata = ? WHERE principal_key = ? AND bucket = ? AND did = ?',
                        params: [updatedStr, pKey, bucket, did]
                    });
                }
            }

            for (const q of queries) {
                await client.execute(q.query, q.params, { prepare: true });
            }
            return updated;
        },

        /**
         * Return ACL from document (by DID).
         * return null if document is not found
         */
        async getAcl(did) {
            const doc = await this.getDocument(did);
            if (!doc) return null;

            const query = 'SELECT principal_type, principal_id, permission FROM acl_by_document WHERE did = ?';
            const result = await client.execute(query, [did], { prepare: true });
            return result.rows.map(r => ({
                principal_type: r.principal_type,
                principal_id: r.principal_id,
                permission: r.permission
            }));
        },

        /**
         * Add grants to the document
         */
        async addGrant(did, grant) {
            const doc = await this.getDocument(did);
            if (!doc) return false;

            const metaStr = JSON.stringify(doc);
            const bucket = getBucket(did);
            const pKey = `${grant.principal_type}:${grant.principal_id}`;

            const queries = [
                {
                    query: 'INSERT INTO acl_by_document (did, principal_type, principal_id, permission) VALUES (?, ?, ?, ?)',
                    params: [did, grant.principal_type, grant.principal_id, 'read']
                },
                {
                    query: 'INSERT INTO documents_by_principal (principal_key, bucket, did, metadata) VALUES (?, ?, ?, ?)',
                    params: [pKey, bucket, did, metaStr]
                }
            ];

            for (const q of queries) {
                await client.execute(q.query, q.params, { prepare: true });
            }
            return true;
        },

        /**
         * Removes grant from the document
         */
        async removeGrant(did, type, principalId) {
             const doc = await this.getDocument(did);
             if (!doc) return false;

             const checkQuery = 'SELECT * FROM acl_by_document WHERE did = ? AND principal_type = ? AND principal_id = ?';
             const checkRes = await client.execute(checkQuery, [did, type, principalId], { prepare: true });
             if (checkRes.rowLength === 0) return false;

             const bucket = getBucket(did);
             const pKey = `${type}:${principalId}`;

             const queries = [
                {
                    query: 'DELETE FROM acl_by_document WHERE did = ? AND principal_type = ? AND principal_id = ?',
                    params: [did, type, principalId]
                },
                {
                    query: 'DELETE FROM documents_by_principal WHERE principal_key = ? AND bucket = ? AND did = ?',
                    params: [pKey, bucket, did]
                }
             ];

             for (const q of queries) {
                await client.execute(q.query, q.params, { prepare: true });
             }
             return true;
        },

        /**
         * Get memberships by userID
         */
        async getMemberships(userId) {
            const query = 'SELECT group_id FROM groups_by_user WHERE user_id = ?';
            const result = await client.execute(query, [userId], { prepare: true });
            return result.rows.map(r => r.group_id);
        },

        /**
         * Set memberships
         */
        async setMemberships(userId, groupIds) {
            const existing = await this.getMemberships(userId);
            let queries = [];

            // deletion of existing memberships
            for (const oldGrp of existing) {
                 queries.push({
                     query: 'DELETE FROM groups_by_user WHERE user_id = ? AND group_id = ?',
                     params: [userId, oldGrp]
                 });
            }

            for (const newGrp of groupIds) {
                 queries.push({
                     query: 'INSERT INTO groups_by_user (user_id, group_id) VALUES (?, ?)',
                     params: [userId, newGrp]
                 });
            }

            for (const q of queries) {
                 await client.execute(q.query, q.params, { prepare: true });
            }
        },

        /**
         * Find documents for user by userID
         */
        async findDocumentsForUser(userId, page) {
            const groups = await this.getMemberships(userId);
            const principals = [`user:${userId}`, ...groups.map(g => `group:${g}`)];
            return await this._mergeSortPrincipals(principals, page);
        },

        /**
         * Find documents for groups by groupID
         */
        async findDocumentsForGroup(groupId, page) {
            const principals = [`group:${groupId}`];
            return await this._mergeSortPrincipals(principals, page);
        },

        /**
         * Internal method for asynchronous merge-sorting of streams from different principals.
         * Takes into account paging, deduplication, and projection (fields).
         */
        async _mergeSortPrincipals(principals, page) {
            const limit = page.limit || 100;
            const after = page.after || null;
            
            let fields = page.fields;
            if (!fields) {
                fields = ['DID', 'XNAZEVDOKUMENTU', 'XTYPDOKUMENTU', 'XDATUMVYTVORENI'];
            } else if (fields === '*') {
                fields = null; 
            }

            let resultsMap = new Map();
            // start from an actual bucket
            const startBucket = after ? getBucket(after) : 0;
            const afterNum = after ? parseInt(after, 10) : 0;
            let currentBucket = startBucket;

            const maxBucketsToScan = 100; 
            let bucketsScanned = 0;

            // listing buckets
            while (resultsMap.size < limit && bucketsScanned < maxBucketsToScan) {
                const promises = principals.map(pKey => {
                    // Removed database filtering 'AND did > ?', we will download all records from the bucket
                    const query = 'SELECT did, metadata FROM documents_by_principal WHERE principal_key = ? AND bucket = ?';
                    return client.execute(query, [pKey, currentBucket], { prepare: true });
                });

                const bucketResults = await Promise.all(promises);
                let tempDocs = [];
                
                for (const res of bucketResults) {
                    for (const row of res.rows) {
                         const rowDidNum = parseInt(row.did, 10);
                         
                         if (after && currentBucket === startBucket && rowDidNum <= afterNum) {
                             continue; 
                         }
                         
                         if (!row.metadata || row.metadata === '{}') {
                             tempDocs.push({ did: row.did, didNum: rowDidNum, data: null });
                         } else {
                             tempDocs.push({ did: row.did, didNum: rowDidNum, data: row.metadata });
                         }
                    }
                }

                if (tempDocs.length > 0) {
                    // Numerické řazení na straně aplikace
                    tempDocs.sort((a, b) => a.didNum - b.didNum);

                    for (const item of tempDocs) {
                        if (!resultsMap.has(item.did)) {
                            let doc;
                            if (item.data) {
                                doc = JSON.parse(item.data);
                            } else {
                                doc = await this.getDocument(item.did); 
                            }

                            if (fields && doc) {
                                const projected = {};
                                for (const f of fields) {
                                    if (doc[f] !== undefined) projected[f] = doc[f];
                                }
                                projected.DID = item.did; 
                                doc = projected;
                            }

                            if (doc) {
                                resultsMap.set(item.did, doc);
                            }
                            
                            if (resultsMap.size >= limit) {
                                break;
                            }
                        }
                    }
                }

                currentBucket++;
                bucketsScanned++;
            }

            return Array.from(resultsMap.values());
        }
    };
}