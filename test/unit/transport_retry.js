/*-
 * Copyright (c) 2018, 2026 Oracle and/or its affiliates. All rights reserved.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 *  https://oss.oracle.com/licenses/upl/
 */

'use strict';

const expect = require('chai').expect;
const { EventEmitter } = require('events');

const { NoSQLClient, NoSQLError, NoSQLNetworkError } = require('../../index');
const Config = require('../../lib/config');
const ErrorCode = require('../../lib/error_code');
const { PutOp, WriteMultipleOp } = require('../../lib/ops/dml');
const { QueryOp } = require('../../lib/ops/query');

const SELECT = 5;
const UPDATE = 6;

describe('transport retry safety', function() {
    let client;
    let attempts;

    function createClient(serviceType, retry = { baseDelay: 1 }) {
        client = new NoSQLClient({
            serviceType,
            endpoint: 'http://localhost:8080',
            retry
        });
    }

    function failFirst(error, result) {
        attempts = 0;
        client._client._executeOnce = async () => {
            if (++attempts === 1) {
                throw error;
            }
            return result;
        };
    }

    afterEach(function() {
        client?.close();
    });

    it('preserves service throttling retries and their retry budget', function() {
        for (const op of [PutOp, WriteMultipleOp, QueryOp]) {
            for (const errorCode of [ErrorCode.READ_LIMIT_EXCEEDED,
                ErrorCode.WRITE_LIMIT_EXCEEDED]) {
                const req = { _op: op, opt: { retry: { maxRetries: 2 } } };
                const err = { errorCode };
                expect(Config._shouldRetry(req, 1, err)).to.equal(true);
                expect(Config._shouldRetry(req, 2, err)).to.equal(false);
            }
        }
    });

    it('retries a throttled write through the public client', async function() {
        createClient('CLOUDSIM');
        const result = { success: true };
        failFirst(new NoSQLError(ErrorCode.WRITE_LIMIT_EXCEEDED), result);

        expect(await client.put('items', { id: 1 })).to.equal(result);
        expect(attempts).to.equal(2);
    });

    const row = { id: 1 };
    const version = Buffer.alloc(1);
    const preparedUpdate = { _prepStmt: Buffer.alloc(1), _opCode: UPDATE };
    const writes = [
        ['put', c => c.put('items', row)],
        ['putIfAbsent', c => c.putIfAbsent('items', row)],
        ['putIfPresent', c => c.putIfPresent('items', row)],
        ['putIfVersion', c => c.putIfVersion('items', row, version)],
        ['delete', c => c.delete('items', row)],
        ['deleteRange', c => c.deleteRange('items', {})],
        ['writeMany', c => c.writeMany('items', [{ delete: row }])],
        ['putMany', c => c.putMany('items', [row])],
        ['tableDDL', c => c.tableDDL('DROP TABLE items')],
        ['prepared write', c => c.query(preparedUpdate)],
        ['unprepared query', c => c.query('UPDATE items SET x = 1')]
    ];

    for (const [name, run] of writes) {
        it(`reports the transport error for ${name} after one attempt`,
            async function() {
                createClient('CLOUDSIM');
                const err = new NoSQLNetworkError('Connection lost');
                failFirst(err, { success: false });

                expect(await run(client).catch(error => error)).to.equal(err);
                expect(attempts).to.equal(1);
            });
    }

    it('reports an admin DDL error even with a custom retry handler',
        async function() {
            createClient('KVSTORE', {
                handler: { doRetry: true, delay: 1 }
            });
            const err = new NoSQLNetworkError('Connection lost');
            failFirst(err, {});

            const result = await client.adminDDL('CREATE NAMESPACE ns')
                .catch(error => error);
            expect(result).to.equal(err);
            expect(attempts).to.equal(1);
        });

    it('reports a truncated write response without replaying the request',
        async function() {
            createClient('CLOUDSIM', {
                handler: { doRetry: true, delay: 1 }
            });
            const reset = new Error('Response aborted');
            reset.code = 'ECONNRESET';
            attempts = 0;
            client._client._httpMod = {
                request(opt, onResponse) {
                    if (++attempts > 1) {
                        throw new Error('Unexpected write replay');
                    }
                    const request = new EventEmitter();
                    request.write = () => {};
                    request.end = onSent => {
                        onSent();
                        queueMicrotask(() => {
                            const response = new EventEmitter();
                            onResponse(response);
                            response.emit('data', Buffer.from([0]));
                            response.emit('error', reset);
                        });
                    };
                    return request;
                }
            };

            const result = await client.put('items', row).catch(err => err);
            expect(result).to.be.instanceOf(NoSQLNetworkError);
            expect(result.cause).to.equal(reset);
            expect(attempts).to.equal(1);
        });

    it('aborts a stalled write and reports the timeout without replaying it',
        async function() {
            createClient('CLOUDSIM', {
                handler: { doRetry: true, delay: 1 }
            });
            attempts = 0;
            client._client._httpMod = {
                request(opt) {
                    if (++attempts > 1) {
                        throw new Error('Unexpected write replay');
                    }
                    expect(opt.timeout).to.equal(50);
                    const request = new EventEmitter();
                    request.write = () => {};
                    request.end = onSent => {
                        onSent();
                        queueMicrotask(() => request.emit('timeout'));
                    };
                    request.destroy = err => request.emit('error', err);
                    return request;
                }
            };

            const result = await client.put('items', row, { timeout: 50 })
                .catch(err => err);
            expect(result).to.be.instanceOf(NoSQLNetworkError);
            expect(result.cause.code).to.equal('ETIMEDOUT');
            expect(attempts).to.equal(1);
        });

    it('still retries get and prepared read queries after transport errors',
        async function() {
            createClient('CLOUDSIM');
            const err = new NoSQLNetworkError('Connection lost');
            const getResult = { row };
            failFirst(err, getResult);
            expect(await client.get('items', row)).to.equal(getResult);
            expect(attempts).to.equal(2);

            const select = { _prepStmt: Buffer.alloc(1), _opCode: SELECT };
            const queryResult = { rows: [row] };
            failFirst(err, queryResult);
            expect(await client.query(select)).to.equal(queryResult);
            expect(attempts).to.equal(2);
        });
});
