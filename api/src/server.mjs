import { createServer } from 'node:http';
import { HttpError, badRequest, notFound } from './errors.mjs';
import { isDocumentId, summaryFields } from './ids.mjs';

const maxBodyBytes = 1024 * 1024;
const maxLimit = 1000;

async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new HttpError(413, 'Request body is too large');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw badRequest('Request body must be valid JSON');
  }
}

function parsePage(query) {
  const limit = query.has('limit') ? Number(query.get('limit')) : 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    throw badRequest(`limit must be an integer between 1 and ${maxLimit}`);
  }
  const after = query.get('after');
  if (after !== null && !isDocumentId(after)) throw badRequest('after must be a document ID');
  const fields = query.get('fields');
  return {
    limit,
    after,
    fields: fields === '*' ? '*' : fields ? ['DID', ...fields.split(',').filter(f => f && f !== 'DID')] : summaryFields,
  };
}

function parseGrant(body) {
  if (!['user', 'group'].includes(body.principal_type)) throw badRequest('principal_type must be "user" or "group"');
  if (typeof body.principal_id !== 'string' || !body.principal_id) throw badRequest('principal_id must be a string');
  if (body.permission !== undefined && body.permission !== 'read') throw badRequest('Only "read" permission is supported');
  return { principal_type: body.principal_type, principal_id: body.principal_id, permission: 'read' };
}

function found(value, message) {
  if (value === null || value === undefined) throw notFound(message);
  return value;
}

function requireDocumentId(did) {
  if (!isDocumentId(did)) throw badRequest('Document ID must be a decimal string');
  return did;
}

async function searchPage(find, id, query) {
  const page = parsePage(query);
  const items = await find(id, page);
  // A full page may be followed by an empty one; that keeps adapters simple.
  return { items, next_after: items.length === page.limit ? items.at(-1).DID : null };
}

function routes(adapter) {
  return [
    ['GET', /^\/health$/, async () => ({ status: 'ok', adapter: adapter.name })],

    ['POST', /^\/documents$/, async ({ body }) => {
      const { document, acl = [] } = body;
      if (!document || typeof document !== 'object') throw badRequest('Body must contain a document object');
      requireDocumentId(document.DID);
      if (!Array.isArray(acl)) throw badRequest('acl must be an array');
      return [201, await adapter.createDocument(document, acl.map(parseGrant))];
    }],
    ['GET', /^\/documents\/([^/]+)$/, async ({ params: [did] }) => {
      return found(await adapter.getDocument(requireDocumentId(did)), `Document ${did} not found`);
    }],
    ['PATCH', /^\/documents\/([^/]+)$/, async ({ params: [did], body }) => {
      if (body.DID !== undefined && body.DID !== did) throw badRequest('DID cannot be changed');
      return found(await adapter.updateDocument(requireDocumentId(did), body), `Document ${did} not found`);
    }],

    ['GET', /^\/documents\/([^/]+)\/acl$/, async ({ params: [did] }) => {
      const acl = found(await adapter.getAcl(requireDocumentId(did)), `Document ${did} not found`);
      return { document_id: did, acl };
    }],
    ['POST', /^\/documents\/([^/]+)\/acl$/, async ({ params: [did], body }) => {
      const grant = parseGrant(body);
      if (!await adapter.addGrant(requireDocumentId(did), grant)) throw notFound(`Document ${did} not found`);
      return [201, grant];
    }],
    ['DELETE', /^\/documents\/([^/]+)\/acl\/(user|group)\/([^/]+)$/, async ({ params: [did, type, principal] }) => {
      if (!await adapter.removeGrant(requireDocumentId(did), type, principal)) throw notFound('Grant not found');
      return [204, null];
    }],

    ['GET', /^\/users\/([^/]+)\/groups$/, async ({ params: [user] }) => {
      return { user_id: user, group_ids: await adapter.getMemberships(user) };
    }],
    ['PUT', /^\/users\/([^/]+)\/groups$/, async ({ params: [user], body }) => {
      const groups = body.group_ids;
      if (!Array.isArray(groups) || groups.some(group => typeof group !== 'string')) {
        throw badRequest('group_ids must be an array of strings');
      }
      await adapter.setMemberships(user, [...new Set(groups)]);
      return { user_id: user, group_ids: await adapter.getMemberships(user) };
    }],

    ['GET', /^\/users\/([^/]+)\/documents$/, ({ params: [user], query }) => {
      return searchPage((id, page) => adapter.findDocumentsForUser(id, page), user, query);
    }],
    ['GET', /^\/groups\/([^/]+)\/documents$/, ({ params: [group], query }) => {
      return searchPage((id, page) => adapter.findDocumentsForGroup(id, page), group, query);
    }],
  ];
}

export function createApiServer(adapter) {
  const table = routes(adapter);
  return createServer(async (request, response) => {
    const started = process.hrtime.bigint();
    let status = 200;
    let payload;
    try {
      const url = new URL(request.url, 'http://localhost');
      const matches = table.filter(([, pattern]) => pattern.test(url.pathname));
      const route = matches.find(([method]) => method === request.method);
      if (!route) throw new HttpError(matches.length ? 405 : 404, 'Route not found');
      const params = route[1].exec(url.pathname).slice(1).map(decodeURIComponent);
      const body = ['POST', 'PUT', 'PATCH'].includes(request.method) ? await readJson(request) : {};
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Body must be a JSON object');
      const result = await route[2]({ params, query: url.searchParams, body });
      [status, payload] = Array.isArray(result) ? result : [200, result];
    } catch (error) {
      status = error instanceof HttpError ? error.status : 500;
      payload = { error: status === 500 ? 'Internal server error' : error.message };
      if (status === 500) console.error(error);
    }
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    // Benchmarks read server-side latency separately from network time.
    response.setHeader('Server-Timing', `app;dur=${elapsed.toFixed(2)}`);
    if (payload === null) response.writeHead(status).end();
    else response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
  });
}
