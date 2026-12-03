import assert from 'node:assert/strict';
import test from 'node:test';

import { changedCaptureReversals, replanChangedReversals } from '../src/financial/reversal-recheck.mjs';

const CAPTURE = '5O190127TN364715T';

function authorized(gross, net) {
    return new Map([[CAPTURE, { gross, net }]]);
}

function totals(total) {
    return new Map([[CAPTURE, { total, count: total > 0 ? 1 : 0, currencies: ['USD'] }]]);
}

test('a capture whose reversals did not change raises no re-check', () => {
    assert.equal(changedCaptureReversals(authorized(19, 19), totals(0)), null);
    assert.equal(changedCaptureReversals(authorized(19, 12), totals(7)), null);
    assert.equal(changedCaptureReversals(new Map(), null), null);
});

test('a full refund that lands after the batch scan refuses the gross payout', () => {
    const changed = changedCaptureReversals(authorized(19, 19), totals(19));

    assert.equal(changed.length, 1);
    assert.equal(changed[0].capture_id, CAPTURE);
    assert.equal(changed[0].authorized_net, 19);
    assert.equal(changed[0].fresh_total, 19);
    assert.equal(changed[0].fresh_net, 0);
});

test('a partial refund that lands after the batch scan is caught too', () => {
    const changed = changedCaptureReversals(authorized(19, 19), totals(7));

    assert.equal(changed.length, 1);
    assert.equal(changed[0].fresh_total, 7);
    assert.equal(changed[0].fresh_net, 12);
});

test('a failed re-read is refused instead of paying gross', () => {
    const changed = changedCaptureReversals(authorized(19, 19), null);

    assert.equal(changed.length, 1);
    assert.equal(changed[0].reason, 'reversals_unreadable');
    assert.equal(changed[0].fresh_total, null);
    assert.equal(changed[0].authorized_net, 19);
});

test('a capture the fresh read does not name is not treated as refunded', () => {
    assert.equal(changedCaptureReversals(authorized(19, 19), new Map()), null);
});

function changedEntry(freshNet, overrides = {}) {
    return [{
        capture_id: CAPTURE,
        authorized_net: 19,
        fresh_total: 19 - freshNet,
        fresh_net: freshNet,
        ...overrides
    }];
}

function rows(captureId = CAPTURE, eventId = 'evt-replan-1') {
    return new Map([[captureId, eventId]]);
}

test('nothing changed leaves nothing to re-plan', () => {
    assert.equal(replanChangedReversals(null), null);
    assert.equal(replanChangedReversals([]), null);
});

test('a partly returned capture is re-priced to the net its refund leaves', () => {
    const plan = replanChangedReversals(changedEntry(12), rows());

    assert.deepEqual(plan.drop, []);
    assert.equal(plan.reprice.length, 1);
    assert.equal(plan.reprice[0].event_id, 'evt-replan-1');
    assert.equal(plan.reprice[0].amount, 12);
    assert.equal(plan.reprice[0].authorized_net, 19);
});

test('a capture whose total could not be re-read is dropped, never priced', () => {
    const plan = replanChangedReversals(
        changedEntry(null, { reason: 'reversals_unreadable', fresh_total: null }),
        rows()
    );

    assert.deepEqual(plan.reprice, []);
    assert.equal(plan.drop.length, 1);
    assert.equal(plan.drop[0].event_id, 'evt-replan-1');
    assert.equal(plan.drop[0].reason, 'REVERSALS_UNREADABLE');
    assert.equal(plan.drop[0].authorized_net, 19);
});

test('a capture its refunds now cover is dropped instead of paid zero', () => {
    const plan = replanChangedReversals(changedEntry(0), rows());

    assert.deepEqual(plan.reprice, []);
    assert.equal(plan.drop.length, 1);
    assert.equal(plan.drop[0].reason, 'REVERSALS_COVER_CAPTURE');
    assert.equal(plan.drop[0].fresh_net, 0);
});

test('a changed capture no batch row names refuses the batch', () => {
    const plan = replanChangedReversals(changedEntry(12), new Map());

    assert.equal(plan.reprice, undefined);
    assert.match(plan.refused, /no row in this batch names it/);
});
