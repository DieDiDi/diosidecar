// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile, rm, appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createSessionStore } from '../../agent/main/store.ts'
import { HistoryWriter } from '../../agent/core/ui/history-writer.ts'
import { historyEvent } from '../../agent/core/agent/tool-history.ts'
import { replay } from '../../agent/core/ui/transcript.ts'

const session = { id:'test-1', title:'对话 A', filePath:'/tmp/some.drawio', updatedAt:5, backend:'custom' }
const user = i => ({ t:'user', id:'u'+i, text:'测试🧩'+i, chips:[] })
const step = (status='running') => ({ t:'tool', turn:'a', id:'c1', kind:'edit', name:'insert_xml', title:'插图', status })
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dio-history-'))
  t.after(() => rm(dir, { recursive:true, force:true }))
  return { dir, path:join(dir,'test-1.jsonl'), store:createSessionStore(dir) }
}

test('history reads legacy JSONL backwards in whole prompts and preserves a UTF-8 block boundary', async t => {
  const {store,path} = await setup(t)
  const events = Array.from({length:24}, (_,i) => [user(i),{t:'text',turn:'t'+i,delta:'你好🌊'.repeat(7000)}]).flat()
  await writeFile(path, events.map(e=>JSON.stringify(e)).join('\n')+'\n')
  const chunks = []
  let cursor
  do {
    const page = await store.loadPage(session.id, cursor)
    assert.ok(page.events.length<=20)
    assert.equal(page.skipped,0)
    chunks.unshift(...page.events)
    cursor = page.before
  } while (cursor)
  assert.deepEqual(chunks,events)
})
test('lost ACK, concurrent incoming events, only history retries', async t => {
  const {store,path} = await setup(t)
  const ids=[]
  const w = new HistoryWriter(async (s,b) => {
    ids.push(b.id)
    const size=await store.appendBatch(s,b)
    if(ids.length===1) throw new Error('lost ACK')
    return size
  },()=>{})
  w.add(session, user(0))
  await w.flush()
  assert.equal(w.error,'lost ACK')
  w.add(session,step())
  w.add(session,step('done'))
  w.add(session,{t:'turn_end',turn:'a',stop:'end_turn'})
  assert.equal(ids.length,1)
  await w.retry()
  assert.equal(ids[0],ids[1])
  assert.equal(w.dirty,false)
  assert.equal(w.error,'')
  assert.deepEqual((await store.loadPage(session.id)).events.map(e=>e.status??e.t),['user','done','turn_end'])
  assert.equal((await readFile(path,'utf8')).match(/测试/g).length,1)
})
test('torn writes resume byte-for-byte, stale windows refuse, index remains consistent', async t => {
  const {store,path} = await setup(t)
  const batch = {id:'a',offset:0,events:[user(3)]}
  await writeFile(path,Buffer.from(JSON.stringify({_batch:'a',...user(3)})).subarray(0,45))
  const n=await store.appendBatch(session,batch)
  assert.equal((await store.loadPage(session.id)).size,n)
  await assert.rejects(store.appendBatch(session,{...batch,id:'b'}),/其他窗口/)
  await store.renameSession(session.id,'手动标题')
  await store.appendBatch(session,{...batch,id:'c',offset:n})
  assert.equal((await store.sessions())[0].title,'手动标题')
  await appendFile(path,'\ninvalid\n')
  assert.equal((await store.loadPage(session.id)).skipped,1)
  await store.deleteSession(session.id)
  await assert.rejects(store.appendBatch(session,{...batch,id:'d',offset:n}),/其他窗口/)
})
test('large arguments and embedded screenshots are bounded before IPC and disk',async t=>{
  const {store,path}=await setup(t)
  const raw = { ...step(),input:{ xml:'x'.repeat(11_443_700), dataUrl:'data:image/png;base64,ABC', replaceCurrentPage:true }}
  const ev = historyEvent(raw)
  assert.equal(ev.input.xmlLength,11443700)
  assert.equal(ev.input.replaceCurrentPage,true)
  assert.equal(raw.input.xml.length,11443700)
  await store.appendBatch(session,{offset:0,id:'payload',events:[raw,{...raw,status:'done'}]})
  assert.ok((await readFile(path)).length<512)
})

test('legacy pages retain valid records around oversized and malformed lines', async t => {
  const { store, path } = await setup(t)
  const delta = { t: 'text', turn: 't1', delta: '恢复的回答 🧩' }
  const events = [
    user(1),
    { t: 'turn_start', turn: 't1' },
    { ...step(), input: { xml: 'x'.repeat(17 * 1024 * 1024) } },
    { t: 'future_event' },
    { t: 'permission', turn: 't1', id: 'perm', title: '无效选项', kind: 'edit', options: [null] },
    delta,
  ]
  const log = events.map(e => JSON.stringify(e)).join('\n') + '\n'
  await writeFile(path, log)
  const page = await store.loadPage(session.id)
  assert.equal(page.skipped, 3)
  assert.deepEqual(page.events, [events[0], events[1], delta])
  assert.equal(replay(page.events).messages[1].blocks[0].text, delta.delta)
  assert.equal(page.size, Buffer.byteLength(log))
})

test('legacy repeated tool updates coalesce at their first occurrence', async t => {
  const { store, path } = await setup(t)
  const first = { ...step(), input: { replaceCurrentPage: true, xml: 'a'.repeat(5 * 1024 * 1024) } }
  const middle = { t: 'text', turn: 'a', delta: '正在检查自动布局' }
  const last = { ...step('done'), output: '已完成' }
  const lines = [user(1), first, middle, first, first, last]
  await writeFile(path, lines.map(e => JSON.stringify(e)).join('\n') + '\n')
  const page = await store.loadPage(session.id)
  assert.deepEqual(page.events, [user(1), { ...historyEvent(first), ...last }, middle])
})

test('recovers the first index update after a completed write without a rename', async t => {
  const { dir, store, path } = await setup(t)
  const log = JSON.stringify(user(1)) + '\n'
  await writeFile(path, log)
  await writeFile(join(dir, 'index.json.tmp'), JSON.stringify({ sessions: [session] }))
  assert.deepEqual(await store.sessions(), [session])
  const offset = (await store.loadPage(session.id)).size
  await store.appendBatch(session, { offset, id: 'post-recovery', events: [user(2)] })
  assert.deepEqual((await store.loadPage(session.id)).events, [user(1), user(2)])
})

test('index update failure after a data write can be retried without replaying any events', async t => {
  const { dir, store, path } = await setup(t)
  const offset = await store.appendBatch(session, { offset: 0, id: 'first', events: [user(1)] })
  const staging = join(dir, 'index.json.tmp')
  await mkdir(staging)
  const batch = { offset, id: 'retry', events: [user(2)] }
  await assert.rejects(store.appendBatch(session, batch), /EISDIR/)
  const contentAfterFailure = await readFile(path, 'utf8')
  await rm(staging, { recursive: true })
  await store.appendBatch(session, batch)
  assert.equal(await readFile(path, 'utf8'), contentAfterFailure)
  assert.deepEqual((await store.loadPage(session.id)).events, [user(1), user(2)])
})

test('same chat serializes, two chats make progress independently under backpressure', async()=>{
  let inFlight=0, peak=0, count=0
  const append=async(_s,b)=>{
    inFlight++
    peak=Math.max(inFlight,peak)
    await new Promise(r=>setImmediate(r))
    inFlight--
    count+=b.events.length
    return b.offset+1
  }
  const a=new HistoryWriter(append,()=>{}), b=new HistoryWriter(append,()=>{})
  for(let i=0;i<500;i++) a.add(session,{...step(),id:String(i)})
  b.add({...session,id:'b'},user(1))
  await Promise.all([a.flush(),b.flush()])
  assert.equal(peak,2)
  assert.equal(count,501)
})
