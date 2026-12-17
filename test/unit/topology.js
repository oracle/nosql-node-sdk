/*-
 * Copyright (c) 2026 Oracle and/or its affiliates. All rights reserved.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 *  https://oss.oracle.com/licenses/upl/
 */

'use strict';

const expect = require('chai').expect;
const { NoSQLClient, NoSQLProtocolError, NoSQLQueryError } =
    require('../../index');
const Protocol = require('../../lib/nson_protocol/protocol');
const NsonReader = require('../../lib/nson_protocol/reader');
const NsonWriter = require('../../lib/nson_protocol/writer');
const DataWriter = require('../../lib/binary_protocol/writer');
const { PrepareSerializer, QuerySerializer } =
    require('../../lib/nson_protocol/query');
const BinaryQuerySerializer = require('../../lib/binary_protocol/serializers')
    .QuerySerializer;
const BinaryProtocolManager =
    require('../../lib/binary_protocol/protocol_manager');
const { QueryPlanExecutor, DistributionKind } =
    require('../../lib/query/common');
const ReceiveIterator = require('../../lib/query/receive');

const SQL = 'SELECT * FROM items ORDER BY id';
const PLAN = Buffer.from('prepared query');

function encode(value) {
    const nw = new NsonWriter();
    Protocol.writeFieldValue(nw, value, {});
    return nw.buffer.slice();
}

function decode(buf) {
    const nr = new NsonReader(buf);
    nr.next();
    return Protocol.readFieldValue(nr, {});
}

function topo(sid = 'store1', pn = 10, sa = [1, 2]) {
    return { sid, pn, sa };
}

function readResponse(value) {
    return Protocol.deserializeResponse(new NsonReader(encode(value)),
        { opt: {} }, () => false);
}

function prepared(storeName = 'store1') {
    return {
        _prepStmt: PLAN,
        _sql: SQL,
        _branchStoreNames: storeName == null ? undefined : [storeName],
        _queryPlan: {
            itCls: ReceiveIterator,
            resPos: 0,
            distKind: DistributionKind.ALL_SHARDS,
            sortSpecs: [{ fieldName: 'id', isDesc: false, nullRank: 1 }]
        }
    };
}

// A real V4 driver plan containing a sorted all-shard receive iterator.
function driverPlan() {
    const dw = new DataWriter();
    dw.writeByte(17); // RECV
    for (let i = 0; i < 6; ++i) {
        dw.writeInt32BE(0); // result/state positions and expression location
    }
    dw.writeInt16BE(2); // ALL_SHARDS
    dw.writeInt(1);
    dw.writeString('id');
    dw.writeInt(1);
    dw.writeBoolean(false); // ascending
    dw.writeBoolean(false); // nulls last
    dw.writeInt(-1); // no duplicate elimination
    dw.writeInt32BE(1); // iterator count
    dw.writeInt32BE(1); // register count
    dw.writeInt32BE(0); // external variable count
    return dw.buffer.slice();
}

describe('Per-store topology', function() {
    let client;
    let transport;
    let requests;

    beforeEach(function() {
        client = new NoSQLClient({
            endpoint: 'http://localhost:8080',
            serviceType: 'KVSTORE'
        });
        transport = client._client;
        requests = [];
    });

    afterEach(function() {
        client.close();
    });

    function cache(value) {
        transport._updateTopology(readResponse(value));
    }

    // Exercise normal request stamping, serialization, deserialization and
    // result processing while replacing only the HTTP exchange.
    function respond(handler) {
        transport._executeOnce = async (op, req) => {
            const buf = transport._pm.getBuffer();
            let request;
            try {
                op.serialize(transport._pm, buf, req);
                request = decode(buf.slice().subarray(2)); // serial version
            } finally {
                transport._pm.releaseBuffer(buf);
            }
            requests.push(request);
            return op.deserialize(transport._pm,
                encode(handler(request, req)), req);
        };
    }

    it('advertises support with an empty per-store sequence array', async () => {
        respond(() => ({}));
        await client.get('items', { id: 1 });
        expect(requests[0].h).to.include({ ts: -1 });
        expect(requests[0].h.sts).to.deep.equal([]);
    });

    it('sends both legacy and per-store versions on ordinary requests',
        async () => {
            cache({ tp: { pn: 7, sa: [9] } });
            cache({ stp: [topo(), topo('store2', 3, [4])] });
            respond(() => ({}));
            await client.get('items', { id: 1 });
            expect(requests[0].h.ts).to.equal(7);
            expect(requests[0].h.sts).to.deep.equal([
                { sid: 'store1', ts: 10 }, { sid: 'store2', ts: 3 }
            ]);
        });

    it('includes topology versions in writeMany headers', async () => {
        cache({ stp: [topo()] });
        respond(() => ({ ws: [{ ss: true }] }));
        await client.writeMany([{ tableName: 'items', put: { id: 1 } }]);
        expect(requests[0].h.sts).to.deep.equal([{ sid: 'store1', ts: 10 }]);
    });

    it('caches DML responses independently and retains newer store versions',
        async () => {
            const responses = [
                { stp: [topo(), topo('store2', 20, [4])] },
                { stp: [topo('store1', 9, [8]), topo('store2', 21, [5])] },
                { stp: [topo('store1', 10, [9])] }
            ];
            respond(() => responses.shift());
            for (let i = 0; i < 3; ++i) {
                await client.get('items', { id: i });
            }
            expect(transport._storeTopologies.get('store1')).to.deep.equal({
                storeName: 'store1', seqNum: 10, shardIds: [1, 2]
            });
            expect(transport._storeTopologies.get('store2')).to.deep.equal({
                storeName: 'store2', seqNum: 21, shardIds: [5]
            });
            expect(requests[1].h.sts).to.deep.equal([
                { sid: 'store1', ts: 10 }, { sid: 'store2', ts: 20 }
            ]);
        });

    it('keeps the legacy cache separate from per-store responses', () => {
        cache({ tp: { pn: 7, sa: [9] } });
        cache({ tp: { pn: 99, sa: [8] }, stp: [topo()] });
        cache({ tp: { pn: 100, sa: [7] }, stp: [] });
        cache({ tp: { pn: 6, sa: [6] } });
        expect(client._config._topoInfo).to.deep.equal({
            seqNum: 7, shardIds: [9]
        });
        expect(transport._storeTopologies.size).to.equal(1);
    });

    it('keeps cached store topology entries immutable', () => {
        cache({ stp: [topo()] });
        const entry = transport._storeTopologies.get('store1');
        expect(() => { entry.seqNum = 11; }).to.throw(TypeError);
        expect(() => entry.shardIds.push(3)).to.throw(TypeError);
    });

    it('clears both topology caches when the client closes', () => {
        cache({ tp: { pn: 7, sa: [9] } });
        cache({ stp: [topo()] });
        client.close();
        expect(client._config._topoInfo).to.equal(undefined);
        expect(transport._storeTopologies.size).to.equal(0);
    });

    for (const entry of [
        { pn: 1, sa: [1] }, topo(''), topo('  '), topo(null),
        { sid: 'store1', sa: [1] }, topo('store1', -1),
        { sid: 'store1', pn: 1 }, topo('store1', 1, []),
        topo('store1', 1, ['invalid']), topo('store1', 'invalid')
    ]) {
        it(`rejects invalid store topology ${JSON.stringify(entry)}`, () => {
            expect(() => readResponse({ stp: [entry] }))
                .to.throw(NoSQLProtocolError);
        });
    }

    it('limits the number of store topology entries', () => {
        expect(() => readResponse({ stp: new Array(10001).fill(topo()) }))
            .to.throw(NoSQLProtocolError, 'Invalid number of topology entries');
    });

    it('reads branch store metadata and preserves it in copied statements',
        async () => {
            respond(() => ({ pq: PLAN, qbs: ['store1'], stp: [topo()] }));
            const ps = await client.prepare(SQL);
            expect(ps._branchStoreNames).to.deep.equal(['store1']);
            expect(ps.copyStatement()._branchStoreNames)
                .to.deep.equal(['store1']);
            expect(transport._storeTopologies.get('store1').seqNum)
                .to.equal(10);
        });

    it('accepts a single wrapped proxy query branch', async () => {
        respond(() => ({
            qbs: ['store1'],
            qb: [{ pq: PLAN, ns: 'namespace', n: 'items' }]
        }));
        const ps = await client.prepare(SQL);
        expect(ps._prepStmt).to.deep.equal(PLAN);
        expect(ps._tableName).to.equal('items');
        expect(ps._namespace).to.equal('namespace');
    });

    for (const stores of [[], [''], [' '], [null], [1], ['store1', 'store2']]) {
        it(`rejects invalid query branch stores ${JSON.stringify(stores)}`,
            () => {
                expect(() => PrepareSerializer.deserialize(new NsonReader(
                    encode({ pq: PLAN, qbs: stores })), { opt: {} }))
                    .to.throw(NoSQLProtocolError);
            });
    }

    it('freezes store selection and request versions across query batches',
        async () => {
            cache({ tp: { pn: 7, sa: [9] } });
            cache({ stp: [topo(), topo('store2', 20, [4, 5])] });
            respond(request => ({
                qr: [{ id: request.p.si }],
                stp: [topo('store1', 99, [8]), topo('store2', 21, [6])],
                tp: { pn: 100, sa: [10] }
            }));
            const ps = prepared();
            const rows = [];
            let ck;
            do {
                const result = await client.query(ps, { continuationKey: ck });
                rows.push(...result.rows);
                ck = result.continuationKey;
            } while (ck);
            expect(rows).to.deep.equal([{ id: 1 }, { id: 2 }]);
            expect(requests.map(req => req.p.si)).to.deep.equal([1, 2]);
            for (const req of requests) {
                expect(req.p.sid).to.equal('store1');
                expect(req.h.ts).to.equal(7);
                expect(req.h.sts).to.deep.equal([
                    { sid: 'store1', ts: 10 }, { sid: 'store2', ts: 20 }
                ]);
            }
            requests.length = 0;
            await client.query(ps);
            expect(requests[0].p.si).to.equal(8);
            expect(requests[0].h.sts[0]).to.deep.equal({
                sid: 'store1', ts: 99
            });
        });

    it('refreshes an implicit prepare snapshot before starting scanners',
        async () => {
            cache({ stp: [topo('store1', 5, [9])] });
            respond(request => request.p.is ? { qr: [] } : {
                pq: PLAN, qbs: ['store1'], dq: driverPlan(), stp: [topo()]
            });
            let result = await client.query(SQL);
            while (result.continuationKey) {
                result = await client.query(SQL, {
                    continuationKey: result.continuationKey
                });
            }
            expect(requests[0].h.sts).to.deep.equal([
                { sid: 'store1', ts: 5 }
            ]);
            expect(requests.slice(1).map(req => req.p.si))
                .to.deep.equal([1, 2]);
            for (const req of requests.slice(1)) {
                expect(req.h.sts).to.deep.equal([{ sid: 'store1', ts: 10 }]);
                expect(req.h.ts).to.equal(-1);
                expect(req.p.sid).to.equal('store1');
            }
        });

    it('uses the legacy topology for plans without store metadata', async () => {
        cache({ tp: { pn: 7, sa: [9] } });
        cache({ stp: [topo()] });
        respond(() => ({ qr: [] }));
        await client.query(prepared(null));
        expect(requests[0].p.si).to.equal(9);
        expect(requests[0].p).not.to.have.property('sid');
        expect(requests[0].h.ts).to.equal(7);
    });

    it('requires reprepare when the legacy topology is missing', async () => {
        cache({ stp: [topo()] });
        let err;
        try {
            await client.query(prepared(null));
        } catch (e) {
            err = e;
        }
        expect(err).to.be.instanceOf(NoSQLQueryError);
        expect(err.message).to.include('Missing legacy topology');
        expect(err.message).to.include('Prepare the query again');
    });

    it('requires reprepare when the prepared store topology is missing',
        async () => {
            cache({ tp: { pn: 7, sa: [9] } });
            cache({ stp: [topo('store2')] });
            let err;
            try {
                await client.query(prepared());
            } catch (e) {
                err = e;
            }
            expect(err).to.be.instanceOf(NoSQLQueryError);
            expect(err.message).to.include('prepared query store store1');
            expect(err.message).to.include('Prepare the query again');
        });

    it('uses prepared-statement topology with the binary protocol', async () => {
        const ps = prepared(null);
        ps._topoInfo = { seqNum: 3, shardIds: [7] };
        transport._pm = BinaryProtocolManager;
        transport._executeOnce = async (_op, req) => {
            expect(req._topoInfo).to.equal(ps._topoInfo);
            expect(req._shardId).to.equal(7);
            return { rows: [] };
        };
        await client.query(ps);
    });

    it('rejects a store-aware prepared query on the legacy binary protocol',
        async () => {
            cache({ stp: [topo()] });
            transport._pm = BinaryProtocolManager;
            let serialized = false;
            transport._executeOnce = async (op, req) => {
                const buf = transport._pm.getBuffer();
                try {
                    op.serialize(transport._pm, buf, req);
                    serialized = true;
                } finally {
                    transport._pm.releaseBuffer(buf);
                }
            };

            let err;
            try {
                await client.query(prepared());
            } catch (e) {
                err = e;
            }

            expect(err).to.be.instanceOf(NoSQLQueryError);
            expect(err.message).to.include('legacy binary protocol');
            expect(err.message).to.include('Prepare the query again');
            expect(serialized).to.equal(false);
        });

    it('leaves binary query serialization unchanged by per-store metadata',
        () => {
            const req = {
                prepStmt: prepared(null),
                _queryVersion: 3,
                opt: { requestTimeout: 1000, consistency: client._config
                    .consistency }
            };
            // Apply defaults to get the normal math context and consistency.
            const QueryOp = require('../../lib/ops').QueryOp;
            QueryOp.applyDefaults(req, client._config);
            const before = new DataWriter();
            BinaryQuerySerializer.serialize(before, req, 3);
            req._storeTopoSeqNums = new Map([['store1', 10]]);
            const after = new DataWriter();
            BinaryQuerySerializer.serialize(after, req, 3);
            expect(after.buffer.slice()).to.deep.equal(before.buffer.slice());
        });

    it('includes the bound store id in V3 NSON query payloads', () => {
        const req = {
            prepStmt: prepared(),
            _queryVersion: 3,
            opt: {},
            _topoInfo: { seqNum: 7, shardIds: [9] }
        };
        req.prepStmt._topoInfo = { seqNum: 3, shardIds: [1] };
        const QueryOp = require('../../lib/ops').QueryOp;
        QueryOp.applyDefaults(req, client._config);
        QueryOp.validate(req);
        const nw = new NsonWriter();
        QuerySerializer.serialize(nw, req, 4);
        const request = decode(nw.buffer);
        expect(request.h.ts).to.equal(7);
        expect(request.p.ts).to.equal(3);
        expect(request.p.sid).to.equal('store1');
    });

    it('sends store ids for advanced query fetches negotiated at V3',
        async () => {
            cache({ stp: [topo()] });
            transport._queryVersion = 3;
            respond(() => ({ qr: [] }));

            await client.query(prepared());

            expect(requests).to.have.length(1);
            expect(requests[0].p.qv).to.equal(3);
            expect(requests[0].p.sid).to.equal('store1');
            expect(requests[0].p.si).to.equal(1);
        });

    it('keeps each query executor on its own store', async () => {
        cache({ stp: [topo(), topo('store2', 20, [4, 5])] });
        respond(() => ({ qr: [] }));
        const executions = [
            new QueryPlanExecutor(client, prepared()),
            new QueryPlanExecutor(client, prepared('store2'))
        ];
        await Promise.all(executions.map(exec => exec.execute({
            prepStmt: exec._prepStmt, opt: {}
        })));
        expect(requests.map(req => req.p.sid))
            .to.have.members(['store1', 'store2']);
        expect(requests.map(req => req.p.si)).to.have.members([1, 4]);
    });
});
