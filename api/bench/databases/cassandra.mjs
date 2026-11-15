import { execSync } from 'node:child_process';

// Adapter names (ADAPTER values) these hooks cover.
export const adapters = ['cassandra'];

// Docker Compose service restarted for cold-cache runs; null skips them.
export const service = 'cassandra';

// true: the API loads the dataset itself and its startup time counts as import.
export const importInApi = false;

// Namespace (schema, keyspace, index prefix) the benchmark data goes to.
export function namespace() {
  return 'sare_bench';
}

// Extra environment for `npm run import` and the API process.
export function env(adapter, { dataset }) {
  return { 
      CASSANDRA_KEYSPACE: 'sare_bench' 
  };
}

// Size of the imported data; total_bytes null when it cannot be measured.
export async function storage(adapter, namespace) {
    const serviceName = 'cassandra';
    const keyspace = namespace || 'sare_bench';
    
    const tableNames = [
        'acl_by_document', 
        'documents_by_id', 
        'documents_by_principal', 
        'groups_by_user'
    ];

    try {
        const command = `docker compose exec -T ${serviceName} nodetool tablestats ${keyspace}`;
        const output = execSync(command, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'] });
        
        let total_bytes = 0;
        const tables = [];

        for (const tableName of tableNames) {
            const regex = new RegExp(`Table: ${tableName}[\\s\\S]*?Space used \\(total\\): (\\d+)`);
            const match = output.match(regex);
            
            const bytes = match ? parseInt(match[1], 10) : 0;
            total_bytes += bytes;
            
            tables.push({ table: tableName, bytes });
        }

        return {
            method: `nodetool tablestats ${keyspace}`,
            total_bytes,
            tables
        };
    } catch (error) {
        console.error("Failed to retrieve statistics from nodetool:", error.message);
        
        return { 
            method: 'not measured', 
            total_bytes: null, 
            tables: tableNames.map(t => ({ table: t, bytes: null })) 
        };
    }
}

// Database version and settings worth recording with the results.
export async function info() {
  return { 
      engine: 'Cassandra', 
      version: '5.0.4', 
      consistency: 'LOCAL_QUORUM' 
  };
}