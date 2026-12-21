import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMeter, routes } from './http1-meter.mjs';

test('an unpriced generation stays reserved and can be settled after reopening', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-meter-test-'));
  try {
    const file = join(root, 'billing-ledger.jsonl');
    const secret = 'unlogged-test-key';
    let priced = false;
    const fetcher = async (url, request) => {
      if (request.method === 'POST') {
        const body = JSON.parse(request.body);
        assert.deepEqual(body.provider, { only: ['azure'], allow_fallbacks: false });
        return Response.json({ id: 'gen-pending-1', provider: 'Azure' }, {
          headers: { 'x-generation-id': 'gen-pending-1' },
        });
      }
      assert.match(url, /[?]id=gen-pending-1$/u);
      return priced ? Response.json({ data: {
        id: 'gen-pending-1', model: routes.nano.snapshot, provider_name: 'Azure', total_cost: 0.00001, is_byok: false,
      } }) : new Response('{}', { status: 404 });
    };
    const meter = createMeter(file, secret, fetcher);
    await meter.send('nano', 'case-01:codegenie', { model: routes.nano.model, max_completion_tokens: 100 });
    await meter.reconcile();
    const journal = await readFile(file, 'utf8');
    assert(!journal.includes(secret));
    const events = journal.trimEnd().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events.map(e => e.event), ['dispatch', 'generation', 'http', 'closed']);
    assert.equal(events[1].id, 'gen-pending-1');
    assert.equal(meter.summary().unknown, 1);
    assert(meter.summary().exposure.analysis > 0);
    priced = true;
    const resumed = createMeter(file, secret, fetcher);
    await resumed.reconcile();
    assert.equal(resumed.summary().unknown, 0);
    assert.equal(resumed.summary().billed.analysis, 10000);
    assert.equal(resumed.summary().exposure.analysis, 10000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a judge dispatch retries once per logical request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-meter-retry-'));
  try {
    let requests = 0;
    const meter = createMeter(join(root, 'ledger.jsonl'), 'test-key', async () => {
      requests++;
      return new Response('{}', {status: 503});
    });
    const payload = {model: routes.nano.model};
    await assert.rejects(meter.send('nano', 'case-01:original', payload), /503/u);
    assert.equal(requests, 2);
    assert.equal(meter.summary().unknown, 0);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('Codegenie owns identical review retries and receives the original rate limit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-meter-review-retry-'));
  try {
    const file = join(root, 'ledger.jsonl');
    let requests = 0;
    const meter = createMeter(file, 'test-key', async (url, request) => {
      if (request.method !== 'POST') {
        const id = new URL(url).searchParams.get('id');
        return Response.json({ data: { id, model: routes.review.snapshot, provider_name: 'Fireworks',
          total_cost: 0.001, is_byok: false } });
      }
      const n = ++requests;
      assert.deepEqual(JSON.parse(request.body).provider, { only: ['fireworks'], allow_fallbacks: false });
      if (n === 3) return new Response('{}', { status: 429, headers: { 'retry-after': '9' } });
      const headers = { 'x-generation-id': `gen-review-${n}` };
      if (n < 3) return new Response(new ReadableStream({
        pull(controller) { controller.error(new Error('Unexpected stream event or serving route')); }
      }), { headers });
      return new Response('data: [DONE]\n\n', { headers });
    }, 15);
    const payload = {model: routes.review.model, stream: true, max_completion_tokens: 100};
    for (let n = 1; n <= 2; n++) {
      const { response } = await meter.send('review', 'case-01', payload);
      await assert.rejects(response.text(), /Unexpected stream event/u);
      assert.equal(requests, n);
    }
    const limited = await meter.send('review', 'case-01', payload);
    assert.equal(limited.response.status, 429);
    assert.equal(limited.response.headers.get('retry-after'), '9');
    assert.equal(requests, 3);
    const success = await meter.send('review', 'case-01', payload);
    assert.match(await success.response.text(), /\[DONE\]/u);
    assert.equal(requests, 4);
    assert.equal(meter.summary().unknown, 3);
    await meter.reconcile();
    assert.equal(meter.summary().unknown, 0);
    assert.equal(meter.summary().billed.review, 3_000_000);
    const events = (await readFile(file, 'utf8')).trimEnd().split('\n').map(JSON.parse);
    assert.deepEqual(events.filter(e => e.event === 'request_failure').map(e => e.call), [1, 2]);
    assert.equal(events.filter(e => e.event === 'generation').length, 3);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('a mismatched Nano receipt blocks Nano with both lane caps intact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-meter-route-'));
  try {
    const meter = createMeter(join(root, 'ledger.jsonl'), 'test-key', async (url, request) => {
      if (request.method === 'POST') return Response.json({id: 'gen-wrong-snapshot'});
      return Response.json({data: {id: 'gen-wrong-snapshot', model: routes.nano.model,
        provider_name: 'Azure', total_cost: 0.00001, is_byok: false}});
    });
    await meter.send('nano', 'case-01:original', {model: routes.nano.model});
    await meter.drain();
    assert(meter.routeBlocked('nano'));
    assert(!meter.routeBlocked('luna'));
    await assert.rejects(meter.send('nano', 'case-02:original', {model: routes.nano.model}), /differed/u);
    assert.equal(meter.summary().billed.analysis, 10000);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('the cumulative cap includes both pilot lanes and a retained hold', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-meter-cumulative-'));
  try {
    const file = join(root, 'ledger.jsonl');
    const pilot = [
      {event:'dispatch',call:1,lane:'review',route:'review',hold:30_000_000},
      {event:'dispatch',call:2,lane:'analysis',route:'nano',hold:25_000_000},
      {event:'generation',call:2,id:'gen-pilot-judge'},
      {event:'settled',call:2,id:'gen-pilot-judge',nanos:20_000_000},
    ];
    await writeFile(file, pilot.map(row => JSON.stringify(row)).join('\n') + '\n');
    const meter = createMeter(file, 'test-key', async () => {
      assert.fail('No new POST may cross the cumulative cap');
    }, .052);
    await assert.rejects(meter.send('luna', 'case-09:codegenie', {
      model: routes.luna.model, max_completion_tokens: 512,
    }), /Cumulative campaign cap/u);
    assert.equal(meter.summary().exposure.review, 30_000_000);
    assert.equal(meter.summary().exposure.analysis, 20_000_000);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('Opus uses native messages on pinned Bedrock and keeps review retry ownership', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-bedrock-'));
  try {
    const file = join(root, 'ledger.jsonl');
    let posts = 0;
    const meter = createMeter(file, 'test-key', async (url, request) => {
      if (request.method === 'GET' || request.method === undefined) {
        return Response.json({data: {id: 'gen-bedrock-1', model: routes.opus.snapshot, provider_name: 'Amazon Bedrock',
          is_byok: false, total_cost: 0.005, native_tokens_reasoning: 123}});
      }
      assert.equal(new URL(url).pathname, '/api/v1/messages');
      assert.equal(new URL(url).search, '?beta=true');
      assert.deepEqual(JSON.parse(request.body).provider, {only: ['amazon-bedrock'], allow_fallbacks: false});
      assert.equal(new Headers(request.headers).get('anthropic-version'), '2023-06-01');
      if (++posts === 1) return new Response('{}', {status: 429, headers: {'retry-after': '3'}});
      return new Response([
        'data: {"type":"message_start","message":{"id":"msg-native","usage":{"input_tokens":111}}}',
        'data: {"type":"message_delta","usage":{"output_tokens":420}}',
        'data: {"type":"message_stop"}',
      ].join('\n')+'\n', {headers: {'x-generation-id':'gen-bedrock-1'}});
    }, 15);
    const body = {model: routes.opus.model, stream: true, max_tokens: 1000};
    const headers = new Headers({'anthropic-version':'2023-06-01'});
    const first = await meter.send('opus', 'fixture', body, undefined, headers);
    assert.equal(first.response.headers.get('retry-after'), '3');
    const reply = await meter.send('opus', 'fixture', body, undefined, headers);
    assert.match(await reply.response.text(), /message_stop/u);
    await meter.reconcile();
    assert.equal(meter.summary().billed.review, 5_000_000);
    assert.equal(meter.summary().unknown, 0);
    assert.equal(meter.receipts.get(reply.call).reasoning, 123);
    assert.equal(posts, 2);
  } finally {
    await rm(root, {recursive:true, force:true});
  }
});

test('corrected Opus snapshot attestation preserves historical spend and rejects other routes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-opus-snapshot-'));
  try {
    const fixture = [
      {event:'dispatch', call:1, lane:'review', route:'opus', case:'fixture', hold:2_800_000_000},
      {event:'generation', call:1, id:'gen-opus-attest'},
      {event:'settled', call:1, id:'gen-opus-attest', nanos:70_000_000, model:routes.opus.snapshot,
        provider:'Amazon Bedrock', isByok:false},
      {event:'stop', reason:'The billed serving route or model differed'},
    ];
    const fetcher = async () => assert.fail('Attestation is offline');
    const file = join(root, 'ledger.jsonl');
    const save = rows => writeFile(file, rows.map(row => JSON.stringify(row)).join('\n')+'\n');
    await save(fixture);
    const corrected = createMeter(file, 'test-key', fetcher, 15);
    corrected.attestCorrectedOpusSnapshot();
    const restored = createMeter(file, 'test-key', fetcher, 15).summary();
    assert.equal(restored.fatal, undefined);
    assert.equal(restored.billed.review, 70_000_000);
    assert.equal(restored.peak, 2_800_000_000);
    const incompatible = fixture.map(row => row.event === 'settled' ? {...row,provider:'Azure'} : row);
    await save(incompatible);
    assert.throws(() => createMeter(file, 'test-key', fetcher, 15).attestCorrectedOpusSnapshot(), /cannot be reconciled/u);
  } finally {
    await rm(root, {recursive:true, force:true});
  }
});

test('the alternate DeepSeek endpoint retains the 1214 receipt and exact route pin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-inferact-'));
  try {
    const meter = createMeter(join(root,'ledger.jsonl'), 'test-key', async (url, request) => {
      if (request.method === 'POST') {
        assert.equal(new URL(url).pathname, '/api/v1/chat/completions');
        const body = JSON.parse(request.body);
        assert.equal(body.model, routes.review.model);
        assert.deepEqual(body.provider, {only:['inferact-vllm/openrouter'], allow_fallbacks:false});
        return new Response('data: [DONE]\n\n', {headers:{'x-generation-id':'gen-inferact-1'}});
      }
      return Response.json({data:{id:'gen-inferact-1',model:routes.review.snapshot,
        provider_name:'Inferact vLLM',is_byok:false,total_cost:0.001}});
    }, 15);
    const {response} = await meter.send('inferact', 'fixture', {model:routes.review.model,stream:true,max_tokens:100});
    await response.text();
    await meter.reconcile();
    assert.equal(meter.summary().fatal, undefined);
    assert.equal(meter.summary().billed.review, 1_000_000);
  } finally {
    await rm(root, {recursive:true,force:true});
  }
});

test('only a clean Inferact EOF after finish_reason and final usage can replace [DONE]', async t => {
  const finish = {choices: [{index: 0, delta: {}, finish_reason: 'tool_calls'}]};
  const usage = {choices: [], usage: {prompt_tokens: 100, completion_tokens: 20}};
  const emptyUsage = {choices: [], usage: {prompt_tokens: 100}};
  for (const [name, route, events, reset, error] of [
    ['finished Inferact', 'inferact', [finish, usage], false, undefined],
    ['missing finish', 'inferact', [usage], false, /before the terminal marker/u],
    ['usage before finish', 'inferact', [usage, finish], false, /before the terminal marker/u],
    ['incomplete usage', 'inferact', [finish, emptyUsage], false, /before the terminal marker/u],
    ['transport reset', 'inferact', [finish, usage], true, /connection reset/u],
    ['provider error', 'inferact', [finish, usage, {error: {message: 'provider failure'}}], false, /Unexpected stream event/u],
    ['other route', 'review', [finish, usage], false, /before the terminal marker/u],
  ]) {
    await t.test(name, async () => {
      const root = await mkdtemp(join(tmpdir(), 'bench-meter-eof-'));
      try {
        const file = join(root, 'ledger.jsonl');
        const id = 'gen-eof-fixture';
        const body = events.map(event => `data: ${JSON.stringify({id, ...event})}\n\n`).join('');
        let sent = false;
        const meter = createMeter(file, 'test-key', async (url, request) => {
          if (request.method === 'POST') {
            return new Response(new ReadableStream({
              pull(controller) {
                if (!sent) {
                  sent = true;
                  controller.enqueue(new TextEncoder().encode(body));
                } else if (reset) controller.error(new Error('connection reset'));
                else controller.close();
              },
            }), {headers: {'x-generation-id': id}});
          }
          assert.equal(new URL(url).searchParams.get('id'), id);
          return Response.json({data: {id, model: routes[route].snapshot, provider_name: routes[route].provider,
            is_byok: false, total_cost: 0.001}});
        }, 15);
        const {response} = await meter.send(route, 'fixture', {model: routes[route].model, stream: true, max_tokens: 100});
        if (error) await assert.rejects(response.text(), error);
        else assert.equal(await response.text(), body);
        await meter.reconcile();
        const eventsByType = (await readFile(file, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
        assert.equal(eventsByType.filter(event => event.event === 'request_failure').length, Number(Boolean(error)));
        const closed = eventsByType.find(event => event.event === 'closed');
        assert.equal(closed.hold, error ? undefined : 20_000_000);
        assert.equal(meter.summary().physicalCalls, 1);
        assert.equal(meter.summary().unknown, 0);
        assert.equal(meter.summary().billed.review, 1_000_000);
      } finally {
        await rm(root, {recursive: true, force: true});
      }
    });
  }
});

test('an approved higher cap keeps the spend and clears only the old admission stop', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-raised-cap-'));
  try {
    const file = join(root, 'ledger.jsonl');
    const events = [
      {event:'dispatch',call:1,lane:'review',route:'review',case:'a',hold:9_500_000_000},
      {event:'generation',call:1,id:'gen-earlier-1'},
      {event:'settled',call:1,id:'gen-earlier-1',nanos:8_500_000_000},
      {event:'dispatch',call:2,lane:'review',route:'review',case:'b',hold:5_000_000_000},
      {event:'closed',call:2},
      {event:'stop',reason:'Cumulative campaign cap would be exceeded'},
    ];
    await writeFile(file, events.map(row => JSON.stringify(row)).join('\n')+'\n');
    const fetcher = async () => assert.fail('Cap attestation is offline');
    const old = createMeter(file,'test-key',fetcher,15);
    assert.throws(() => old.applyApprovedHigherCap(15,'operator 3925'), /cannot be reopened/u);
    const raised = createMeter(file,'test-key',fetcher,25);
    raised.applyApprovedHigherCap(15,'operator 3925');
    const restored = createMeter(file,'test-key',fetcher,25).summary();
    assert.equal(restored.fatal, undefined);
    assert.equal(restored.billed.review, 8_500_000_000);
    assert.equal(restored.exposure.review, 13_500_000_000);
    assert.equal(restored.unknown, 1);
  } finally {
    await rm(root, {recursive:true,force:true});
  }
});

test('stage replay waits for a reservation receipt and resumes under the same cap', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-wait-hold-'));
  try {
    const file = join(root,'ledger.jsonl');
    const earlier = [
      {event:'dispatch',call:1,lane:'review',route:'review',case:'prior',hold:14_800_000_000},
      {event:'generation',call:1,id:'gen-late'},
      {event:'closed',call:1},
      {event:'stop',reason:'Cumulative campaign cap would be exceeded'},
    ];
    await writeFile(file,earlier.map(row=>JSON.stringify(row)).join('\n')+'\n');
    let polls=0, posts=0;
    const meter = createMeter(file,'test-key',async (_url,request)=>{
      if (request.method==='POST') {
        assert(polls>=2);
        posts++;
        return new Response('data: [DONE]\n\n',{headers:{'x-generation-id':'gen-after-wait'}});
      }
      if (++polls===1) return new Response('{}',{status:404});
      return Response.json({data:{id:'gen-late',model:routes.review.snapshot,provider_name:'Fireworks',
        is_byok:false,total_cost:0.002}});
    },15,{waitForHolds:true});
    meter.resumeAfterReservations('operator 3927');
    const {response}=await meter.send('review','next',{model:routes.review.model,stream:true,max_tokens:100});
    await response.text();
    assert.equal(posts,1);
    assert.equal(meter.summary().fatal,undefined);
    assert(meter.summary().peak<=15_000_000_000);
    const rows=(await readFile(file,'utf8')).trimEnd().split('\n').map(JSON.parse);
    assert(rows.some(row=>row.event==='admission_paused'));
    assert.equal(rows.filter(row=>row.event==='stop').length,1);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});
