/**
 * In-memory reference adapter. It is deliberately simple and only suitable
 * for small datasets: its purpose is to define correct results, so the
 * contract tests can compare every database adapter against the same answers.
 */
import { readDataset } from '../dataset.mjs';
import { conflict } from '../errors.mjs';
import { compareIds, principalKey, project } from '../ids.mjs';

export function createMemoryAdapter() {
  const documents = new Map(); // DID -> Document
  const grants = new Map(); // DID -> Map(principalKey -> Grant)
  const byPrincipal = new Map(); // principalKey -> Set(DID)
  const groupsByUser = new Map(); // userId -> Set(groupId)

  function storeGrant(did, grant) {
    const key = principalKey(grant.principal_type, grant.principal_id);
    grants.get(did).set(key, { principal_type: grant.principal_type, principal_id: grant.principal_id, permission: 'read' });
    if (!byPrincipal.has(key)) byPrincipal.set(key, new Set());
    byPrincipal.get(key).add(did);
  }

  function find(keys, { limit, after, fields }) {
    const matches = new Set();
    for (const key of keys) {
      for (const did of byPrincipal.get(key) ?? []) {
        if (after === null || compareIds(did, after) > 0) matches.add(did);
      }
    }
    return [...matches].sort(compareIds).slice(0, limit).map(did => project(documents.get(did), fields));
  }

  return {
    name: 'memory',
    async init() {},
    async close() {},

    async importDataset(directory) {
      for await (const { user_id, group_id } of readDataset(directory, 'memberships')) {
        if (!groupsByUser.has(user_id)) groupsByUser.set(user_id, new Set());
        groupsByUser.get(user_id).add(group_id);
      }
      for await (const document of readDataset(directory, 'documents')) {
        documents.set(document.DID, document);
        grants.set(document.DID, new Map());
      }
      for await (const grant of readDataset(directory, 'acl')) storeGrant(grant.document_id, grant);
    },

    async getDocument(did) {
      return documents.get(did) ?? null;
    },

    async createDocument(document, documentGrants) {
      if (documents.has(document.DID)) throw conflict(`Document ${document.DID} already exists`);
      documents.set(document.DID, document);
      grants.set(document.DID, new Map());
      for (const grant of documentGrants) storeGrant(document.DID, grant);
      return document;
    },

    async updateDocument(did, changes) {
      const document = documents.get(did);
      if (!document) return null;
      Object.assign(document, changes, { DID: did });
      return document;
    },

    async getAcl(did) {
      return grants.has(did) ? [...grants.get(did).values()] : null;
    },

    async addGrant(did, grant) {
      if (!documents.has(did)) return false;
      storeGrant(did, grant);
      return true;
    },

    async removeGrant(did, type, principalId) {
      const key = principalKey(type, principalId);
      if (!grants.get(did)?.delete(key)) return false;
      byPrincipal.get(key).delete(did);
      return true;
    },

    async getMemberships(userId) {
      return [...groupsByUser.get(userId) ?? []].sort();
    },

    async setMemberships(userId, groupIds) {
      groupsByUser.set(userId, new Set(groupIds));
    },

    async findDocumentsForUser(userId, page) {
      const groups = [...groupsByUser.get(userId) ?? []].map(group => principalKey('group', group));
      return find([principalKey('user', userId), ...groups], page);
    },

    async findDocumentsForGroup(groupId, page) {
      return find([principalKey('group', groupId)], page);
    },
  };
}
