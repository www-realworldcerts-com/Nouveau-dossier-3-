import fs from 'fs';
import path from 'path';
import { getPostgresClient } from '../../data/postgres-store.mjs';
import {
    createPostgresFulfillmentQueue,
    fulfillmentQueueFile,
    usesPostgresFulfillmentQueue
} from './PostgresFulfillmentQueue.mjs';

export class FulfillmentManager {
    static async fulfillOrder(order) {
        console.log(`📦 FULFILLMENT: Processing order for ${order.id}...`);

        const product = order.product || 'Unknown Product';
        const customerEmail = order.customer_email || 'UNKNOWN';
        const status = order.status || 'PENDING_DELIVERY';

        const entry = {
            timestamp: new Date().toISOString(),
            order_id: order.id,
            product: product,
            // The capture id is the only key that ties a queued order back to
            // the revenue ledger, so a refund or chargeback can be matched to
            // the delivery it was paid for by the resilience audit.
            capture_id: order.capture_id || null,
            product_id: order.product_id || null,
            customer_email: customerEmail,
            amount: order.revenue,
            currency: order.currency || 'USD',
            status,
            action_required: order.action_required !== undefined
                ? order.action_required
                : `Send '${product}' to ${customerEmail}`,
            access_url: order.access_url || null,
            access_pass: order.access_pass || null,
            funding: order.funding || null,
            email: order.email || null
        };

        if (usesPostgresFulfillmentQueue()) {
            const client = await getPostgresClient();
            if (!client) {
                throw new Error('Fulfillment queue requires Postgres on a serverless host: set DATABASE_URL.');
            }
            const queue = createPostgresFulfillmentQueue({ client });
            await queue.append(entry);
            console.log('✅ FULFILLMENT QUEUED: Saved to postgres fulfillment_queue');
            return { status: 'QUEUED', timestamp: entry.timestamp, storage: 'postgres' };
        }

        const logFile = fulfillmentQueueFile();
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        fs.appendFileSync(logFile, JSON.stringify(entry) + '\n');

        console.log(`✅ FULFILLMENT QUEUED: Saved to ${logFile}`);
        return { status: 'QUEUED', timestamp: entry.timestamp, file: logFile };
    }
}
