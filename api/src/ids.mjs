// DIDs are decimal strings without leading zeros, so shorter means smaller.
export const compareIds = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

export const isDocumentId = value => typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value);

export const principalKey = (type, id) => `${type}:${id}`;

// Fields returned by search endpoints unless ?fields= asks for others.
export const summaryFields = ['DID', 'XNAZEVDOKUMENTU', 'XTYPDOKUMENTU', 'XDATUMVYTVORENI'];

export function project(document, fields) {
  if (fields === '*') return document;
  return Object.fromEntries(fields.filter(field => field in document).map(field => [field, document[field]]));
}
