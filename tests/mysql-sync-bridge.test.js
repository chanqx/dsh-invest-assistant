import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Worker, MessageChannel } from 'node:worker_threads'
import { parseJdbcUrl } from '../lib/infra/db/mysql.js'

// The sync bridge needs a real server, so these tests cover the parts that can be
// verified offline: URL parsing (the schema must survive a bare
// `jdbc:mysql://host:3306/`) and the Atomics handshake protocol the store relies on.

test('mysql: a JDBC URL without a database path still parses', () => {
  assert.deepEqual(parseJdbcUrl('jdbc:mysql://localhost:3306/'), { host: 'localhost', port: 3306, database: null })
  assert.deepEqual(parseJdbcUrl('jdbc:mysql://localhost:3306/invest'), { host: 'localhost', port: 3306, database: 'invest' })
  assert.deepEqual(parseJdbcUrl('jdbc:mysql://db.internal/invest'), { host: 'db.internal', port: 3306, database: 'invest' })
  assert.throws(() => parseJdbcUrl('mysql://localhost/invest'), /invalid MySQL JDBC URL/)
})

test('mysql: the worker bridge answers each request through the shared flag', async () => {
  const { port1, port2 } = new MessageChannel()
  const sab = new SharedArrayBuffer(4)
  const flags = new Int32Array(sab)
  // Echo worker: proves the reply-plus-notify handshake used by MysqlStore._call.
  const source = `
    import { workerData } from 'node:worker_threads'
    const { port, sab } = workerData
    const flags = new Int32Array(sab)
    port.on('message', (req) => {
      port.postMessage({ id: req.id, ok: true, rows: [{ echo: req.sql }] })
      Atomics.store(flags, 0, 1)
      Atomics.notify(flags, 0)
    })`
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`), {
    workerData: { port: port2, sab },
    transferList: [port2]
  })
  try {
    const { receiveMessageOnPort } = await import('node:worker_threads')
    for (const id of [1, 2]) {
      Atomics.store(flags, 0, 0)
      port1.postMessage({ id, sql: `SELECT ${id}` })
      assert.equal(Atomics.wait(flags, 0, 0, 5000), 'ok')
      const reply = receiveMessageOnPort(port1)
      assert.equal(reply.message.id, id)
      assert.deepEqual(reply.message.rows, [{ echo: `SELECT ${id}` }])
    }
  } finally {
    await worker.terminate()
  }
})
