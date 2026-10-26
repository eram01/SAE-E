import { notImplemented } from '../errors.mjs';

// Placeholder until a teammate implements the adapter: every data method
// answers 501 so the server still starts and the routes can be explored.
export function createStubAdapter(name, implemented = {}) {
  const stub = method => async () => {
    throw notImplemented(`${method} is not implemented by the ${name} adapter yet`);
  };
  return {
    name,
    init: async () => {},
    close: async () => {},
    importDataset: stub('importDataset'),
    getDocument: stub('getDocument'),
    createDocument: stub('createDocument'),
    updateDocument: stub('updateDocument'),
    getAcl: stub('getAcl'),
    addGrant: stub('addGrant'),
    removeGrant: stub('removeGrant'),
    getMemberships: stub('getMemberships'),
    setMemberships: stub('setMemberships'),
    findDocumentsForUser: stub('findDocumentsForUser'),
    findDocumentsForGroup: stub('findDocumentsForGroup'),
    ...implemented,
  };
}
