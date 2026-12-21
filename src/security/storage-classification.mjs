import fsSync from 'node:fs';
import path from 'node:path';

/**
 * What a directory's filesystem can prove about where a store lives.
 *
 * Two money paths need the same answer — the checkout attempt store and the
 * payout claim store — because neither may report itself durable while every
 * instance keeps its own copy. So the `statfs` types, the serverless markers and
 * the "unknown" rule live here once, and each path keeps only its own policy on
 * top of the answer.
 *
 * A path is only ever *proved* shared (an NFS, CIFS or SMB mount) or *proved*
 * not shared (a serverless runtime, which mounts no shared filesystem, or a
 * memory-backed filesystem that cannot survive a restart). 9p proves neither:
 * the same type also covers a sandbox's local root and bind mounts. Everything
 * else is reported as `unknown` rather than guessed either way, because a plain
 * local volume on a single long-lived host still survives restarts.
 */

// Linux `statfs` type values (f_type). A network filesystem is the only positive
// evidence of shared storage readable from the path itself.
//
// 9p is deliberately not here. It is a transport as much as a filesystem: a
// gVisor or Docker sandbox mounts its own root, /tmp and bind mounts over 9p on
// a socketpair to the supervisor (`trans=fd`), which no other instance can
// reach, and the same f_type also covers a genuine export from another host. The
// type alone therefore proves neither sharing nor instance locality, so such a
// path stays `unknown` instead of being reported as shared storage it is not.
const NETWORK_FILESYSTEM_TYPES = new Set([
    0x6969, // nfs
    0xff534d42, // cifs
    0xfe534d42, // smb2
    0x517b // smb
]);
// Memory-backed filesystems cannot outlive a restart, let alone an instance.
const VOLATILE_FILESYSTEM_TYPES = new Set([
    0x01021994, // tmpfs
    0x858458f6, // ramfs
    0x1373 // devtmpfs
]);
const FILESYSTEM_TYPE_NAMES = new Map([
    [0x6969, 'nfs'],
    [0xff534d42, 'cifs'],
    [0xfe534d42, 'smb2'],
    [0x517b, 'smb'],
    [0x01021997, '9p'],
    [0x01021994, 'tmpfs'],
    [0x858458f6, 'ramfs'],
    [0x1373, 'devtmpfs'],
    [0x794c7630, 'overlay'],
    [0xef53, 'ext4'],
    [0x58465342, 'xfs'],
    [0x9123683e, 'btrfs'],
    [0x2fc12fc1, 'zfs']
]);

const SERVERLESS_RUNTIMES = [
    ['VERCEL', 'vercel'],
    ['AWS_LAMBDA_FUNCTION_NAME', 'lambda'],
    ['NETLIFY', 'netlify']
];

export const SERVERLESS_RUNTIME_LABELS = Object.freeze({
  vercel: 'Vercel functions',
  lambda: 'Lambda functions',
  netlify: 'Netlify functions'
});

export function detectServerlessRuntime(env = process.env) {
    const has = name => Boolean(String(env?.[name] ?? '').trim());
    for (const [name, runtime] of SERVERLESS_RUNTIMES) {
        if (has(name)) return runtime;
    }
    if (String(env?.AWS_EXECUTION_ENV ?? '').startsWith('AWS_Lambda')) return 'lambda';
    return null;
}

/**
 * Whether this process is a production money host, by any of the markers the
 * two stores already honour. Shared so the checkout gate and the payout gate
 * cannot disagree about what "production" means.
 */
export function isProductionEnvironment(env = process.env) {
    return String(env?.SWARM_LIVE ?? '').trim().toLowerCase() === 'true'
        || String(env?.VERCEL_ENV ?? '').trim().toLowerCase() === 'production'
        || String(env?.NODE_ENV ?? '').trim().toLowerCase() === 'production';
}

/**
 * Decide whether a store directory can actually be shared, so a deployment
 * cannot report `durable: true` while every instance keeps its own copy.
 *
 * See the module comment for what counts as proof; `filesystemType` is passed in
 * so a caller can test the decision without depending on the host's filesystem.
 */
export function classifyStoreStorage({ directory, env = process.env, filesystemType = null } = {}) {
    const configured = typeof directory === 'string' ? directory.trim() : '';
    if (!configured) {
        return { configured: false, storage: null, filesystem: null, volatile: false, runtime: null };
    }
    const knownType = Number.isFinite(filesystemType);
    const filesystem = !knownType
        ? null
        : FILESYSTEM_TYPE_NAMES.get(filesystemType) ?? `0x${filesystemType.toString(16)}`;
    const runtime = detectServerlessRuntime(env);
    const shared = knownType && NETWORK_FILESYSTEM_TYPES.has(filesystemType);
    const volatile = knownType && VOLATILE_FILESYSTEM_TYPES.has(filesystemType);
    return {
        configured: true,
        storage: shared ? 'shared' : (runtime || volatile ? 'instance_local' : 'unknown'),
        filesystem,
        volatile,
        runtime
    };
}

/**
 * `statfs` needs an existing path, and a caller may assess the store before the
 * writability probe has created it. Measure the nearest ancestor that exists
 * instead: a new directory lands on the same filesystem as its parent, so a
 * shared parent still proves a shared store and a missing store is not
 * downgraded to `unknown` only because it has not been created yet.
 */
export function filesystemTypeForPath(directory) {
    if (typeof fsSync.statfsSync !== 'function') return null;
    let current = path.resolve(directory);
    for (;;) {
        try {
            const stats = fsSync.statfsSync(current);
            return stats && Number.isFinite(stats.type) ? stats.type : null;
        } catch (error) {
            // Only walk up for a path that does not exist yet; a permission or
            // platform failure is not fixed by reading a parent's type.
            if (error?.code !== 'ENOENT') return null;
            const parent = path.dirname(current);
            if (parent === current) return null;
            current = parent;
        }
    }
}

export function assessStoreStorage(directory, env = process.env) {
    const configured = typeof directory === 'string' ? directory.trim() : '';
    const filesystemType = configured ? filesystemTypeForPath(configured) : null;
    return classifyStoreStorage({ directory: configured, env, filesystemType });
}
