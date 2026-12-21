import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export const API = 'https://openrouter.ai/api/v1';
const dollar = 1_000_000_000;
const caps = { review: 6 * dollar, analysis: 2 * dollar };
class DispatchFailure extends Error {
  constructor(message, { retryable = false, kind = 'provider' } = {}) {
    super(message);
    this.retryable = retryable;
    this.kind = kind;
  }
}

const generation = value => typeof value === 'string' && /^gen[-_][\w-]+$/u.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const deepseek = {
  model: 'deepseek/deepseek-v4.1-flash-1214', snapshot: 'deepseek/deepseek-v4.1-flash-20261214',
  input: 300, output: 1200, review: true,
};
export const routes = {
  review: {
    ...deepseek, provider: 'Fireworks', slug: 'fireworks',
  },
  inferact: {
    ...deepseek, provider: 'Inferact vLLM', slug: 'inferact-vllm/openrouter',
  },
  together: {
    ...deepseek, provider: 'Together', slug: 'together',
  },
  opus: {
    model: 'anthropic/claude-opus-5.5', snapshot: 'anthropic/claude-opus-5.5-20260921',
    provider: 'Amazon Bedrock', slug: 'amazon-bedrock', input: 5000, output: 20000,
    nativeMessages: true, review: true,
  },
  nano: {
    model: 'openai/gpt-5-nano', snapshot: 'openai/gpt-5-nano-2025-08-07',
    provider: 'Azure', slug: 'azure', input: 50, output: 400,
  },
  luna: {
    model: 'openai/gpt-6-luna', snapshot: 'openai/gpt-6-luna-20260922',
    provider: 'Azure', slug: 'azure', input: 125, output: 500,
  },
};

export function createMeter(file, key, fetcher = fetch, totalLimit, {waitForHolds = false} = {}) {
  const pending = new Map(), receipts = new Map(), identities = new Set();
  const blockedRoutes = new Set();
  const billed = { review: 0, analysis: 0 };
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  let sequence = 0, peak = 0, settlement, fatal, otherStop = false;
  const exposure = lane => billed[lane] + [...pending.values()].reduce((sum, p) => sum + (p.lane === lane ? p.hold : 0), 0);
  const totalExposure = () => exposure('review') + exposure('analysis');
  const fits = (lane, hold) => totalLimit === undefined ? exposure(lane) + hold <= caps[lane]
    : totalExposure() + hold <= totalLimit * dollar;
  const routeStop = 'The billed serving route or model differed';
  const cumulativeStop = 'Cumulative campaign cap would be exceeded';
  const verifiesRoute = (routeName, receipt) => {
    const route = routes[routeName];
    const modelMatches = receipt.model === route.snapshot || (routeName === 'review' && receipt.model === route.model);
    return receipt.provider === route.provider && modelMatches && receipt.isByok === false;
  };
  const correctedOpusSnapshot = () => fatal === routeStop && !otherStop && !pending.size && receipts.size > 0 &&
    [...receipts.values()].every(receipt => receipt.route === 'opus' && verifiesRoute('opus', receipt));

  function apply(row) {
    const p = pending.get(row.call);
    switch (row.event) {
      case 'dispatch':
        if (row.call !== sequence + 1 || !(row.lane in caps) || !count(row.hold)) throw Error('Invalid dispatch receipt');
        sequence = row.call;
        pending.set(row.call, { ...row });
        break;
      case 'generation':
        if (!p || p.id || !generation(row.id) || identities.has(row.id)) throw Error('Invalid generation receipt');
        p.id = row.id;
        identities.add(row.id);
        break;
      case 'closed':
        if (!p) throw Error('Missing open receipt');
        p.ready = true;
        if (count(row.hold) && row.hold > 0 && row.hold < p.hold) p.hold = row.hold;
        break;
      case 'settled':
        if (!p || p.id !== row.id || !count(row.nanos)) throw Error('Invalid settlement');
        billed[p.lane] += row.nanos;
        receipts.set(row.call, { ...row, lane: p.lane, case: p.case, route: p.route });
        pending.delete(row.call);
        break;
      case 'refusal':
        if (!p || p.id) throw Error('Refusal cannot remove an identified generation');
        pending.delete(row.call);
        break;
      case 'route_failure':
        blockedRoutes.add(row.route);
        break;
      case 'stop':
        fatal = row.reason;
        otherStop ||= row.reason !== routeStop;
        break;
      case 'attest_opus_snapshot':
        if (!correctedOpusSnapshot() || row.snapshot !== routes.opus.snapshot || row.receipts !== receipts.size)
          throw Error('Invalid Opus route attestation');
        fatal = undefined;
        break;
      case 'approve_higher_cap':
        if (fatal !== cumulativeStop || !row.approval || row.limit !== totalLimit ||
            !(row.previousLimit < row.limit) || peak > row.previousLimit * dollar || !fits('review', 0))
          throw Error('Invalid replacement campaign cap');
        fatal = undefined;
        break;
      case 'resume_after_reservations':
        if (fatal !== cumulativeStop || row.limit !== totalLimit || !row.approval || !fits('review', 0))
          throw Error('Invalid reservation-stop resumption');
        fatal = undefined;
        break;
    }
    peak = Math.max(peak, exposure('review') + exposure('analysis'));
  }

  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) apply(JSON.parse(line));
    for (const p of pending.values()) p.ready = true;
  }
  const record = row => {
    appendFileSync(file, JSON.stringify({ ...row, at: new Date().toISOString() }) + '\n', { mode: 0o600 });
    apply(row);
  };

  function bind(call, id) {
    if (!generation(id)) return;
    const p = pending.get(call);
    if (p.id === id) return;
    if (p.id || identities.has(id)) throw Error('The generation ID changed or was repeated');
    record({ event: 'generation', call, id });
  }

  function close(call, usage) {
    const p = pending.get(call);
    if (!p || p.ready) return;
    const route = routes[p.route];
    let hold;
    if (p.id && count(usage?.prompt_tokens) && count(usage?.completion_tokens)) {
      const cost = count(Math.ceil(usage.cost * dollar)) ? Math.ceil(usage.cost * dollar) : 0;
      hold = Math.max(20_000_000, 2 * cost, 2 * (usage.prompt_tokens * route.input + usage.completion_tokens * route.output));
    }
    record({ event: 'closed', call, hold });
  }

  async function reconcile() {
    if (settlement) return settlement;
    settlement = (async () => {
      const ready = [...pending.values()].filter(p => p.ready && p.id);
      for (let i = 0; i < ready.length; i += 6) {
        await Promise.all(ready.slice(i, i + 6).map(async p => {
          let data;
          try {
            const res = await fetcher(API + '/generation?' + new URLSearchParams({ id: p.id }), {
              headers, redirect: 'error', signal: AbortSignal.timeout(8000),
            });
            if (!res.ok) { await res.body?.cancel(); return; }
            ({ data } = await res.json());
          } catch { return; }
          if (data?.id !== p.id || typeof data.total_cost !== 'number') return;
          const nanos = Math.ceil(data.total_cost * dollar);
          if (!count(nanos)) return;
          record({ event: 'settled', call: p.call, id: p.id, nanos, model: data.model,
            provider: data.provider_name, isByok: data.is_byok, nativeInput: data.native_tokens_prompt,
            nativeOutput: data.native_tokens_completion, reasoning: data.native_tokens_reasoning });
          if (nanos > p.hold || !fits(p.lane, 0)) {
            record({ event: 'stop', reason: 'The receipt exceeded reserved exposure' });
          } else if (p.case !== 'schema-canary' && !verifiesRoute(p.route, receipts.get(p.call))) {
            if (p.route === 'nano') record({ event: 'route_failure', route: p.route, call: p.call });
            else record({ event: 'stop', reason: routeStop });
          }
        }));
      }
    })();
    try { await settlement; } finally { settlement = undefined; }
  }

  async function drain(requireComplete = true) {
    for (const pause of [0, 1000, 2000, 4000, 8000, 12000]) {
      if (pause) await delay(pause);
      await reconcile();
      if (![...pending.values()].some(p => p.id)) break;
    }
    if (fatal) throw Error(fatal);
    if (requireComplete && pending.size) throw Error('Unsettled generations remain in the pilot ledger');
  }

  async function dispatch(routeName, label, payload, signal, adapterHeaders) {
    const route = routes[routeName];
    const lane = route?.review ? 'review' : 'analysis';
    if (fatal) throw Error(fatal);
    if (blockedRoutes.has(routeName)) throw new DispatchFailure('The billed serving route or model differed', {kind: 'route'});
    if (!route || payload.model !== route.model || payload.models || payload.plugins || payload.fallbacks ||
        (route.nativeMessages && (!payload.stream || payload.speed)))
      throw Error('Unexpected benchmark model or routing input');
    const body = { ...payload, provider: { only: [route.slug], allow_fallbacks: false } };
    const encoded = JSON.stringify(body);
    const maxOutput = body.max_completion_tokens ?? body.max_tokens ?? 393216;
    if (!count(maxOutput) || maxOutput < 1 || maxOutput > 393216) throw Error('Invalid request output bound');
    const hold = Math.max(lane === 'review' ? 400_000_000 : 3_000_000,
      route.input * (Buffer.byteLength(encoded) + 4096) + route.output * maxOutput);
    let idleWaits = 0, waiting = false;
    while (!fits(lane, hold)) {
      if (fatal || signal?.aborted) throw Error(fatal || 'Request was canceled waiting to reserve');
      await reconcile();
      if (fits(lane, hold)) break;
      if (waitForHolds && billed.review + billed.analysis + hold <= totalLimit * dollar) {
        if (!waiting) {
          record({event:'admission_paused', case:label, hold, exposure:totalExposure(), billed:billed.review+billed.analysis});
          waiting = true;
        }
        await delay(3000, undefined, {signal});
        continue;
      }
      const releasable=[...pending.values()].filter(p => totalLimit !== undefined || p.lane === lane);
      if (releasable.some(p => !p.ready)) await delay(125);
      else if (releasable.some(p => p.id) && idleWaits++ < 4) await delay(1500);
      else {
        record({ event: 'stop', reason: totalLimit === undefined
          ? `${lane} pilot cap would be exceeded` : cumulativeStop });
        throw Error(fatal);
      }
    }
    if (fatal || signal?.aborted) throw Error(fatal || 'Request was canceled before dispatch');
    if (blockedRoutes.has(routeName)) throw new DispatchFailure('The billed serving route or model differed', {kind: 'route'});
    const call = sequence + 1;
    record({ event: 'dispatch', call, lane, case: label, route: routeName, hold,
      only: [route.slug], allowFallbacks: false });
    let res;
    try {
      const requestHeaders = new Headers(headers);
      for (const name of ['anthropic-version', 'anthropic-beta', 'x-session-id']) {
        const value = adapterHeaders?.get(name);
        if (value !== null && value !== undefined) requestHeaders.set(name, value);
      }
      const endpoint = route.nativeMessages ? '/messages?beta=true' : '/chat/completions';
      res = await fetcher(API + endpoint, { method: 'POST', headers: requestHeaders, body: encoded,
        redirect: 'error', signal: signal ?? AbortSignal.timeout(120000) });
    } catch (error) {
      close(call);
      if (lane === 'review') {
        record({ event: 'request_failure', route: routeName, case: label, call, kind: 'transport',
          reason: 'Provider dispatch failed', retryOwner: 'codegenie' });
        throw error;
      }
      throw new DispatchFailure('OpenRouter dispatch failed with no terminal receipt', { retryable: !signal?.aborted });
    }
    if (res.status === 200) bind(call, res.headers.get('x-generation-id'));
    record({ event: 'http', call, status: res.status });
    if (!res.ok) {
      if (!pending.get(call).id && [400, 401, 402, 403, 404, 422, 429, 503].includes(res.status))
        record({ event: 'refusal', call, status: res.status });
      else close(call);
      // The review runner needs the actual HTTP status and Retry-After header
      // to apply its own retry and backoff policy.
      if (lane === 'review') return { call, response: res };
      let kind = lane === 'analysis' && res.status === 404 ? 'route' : 'provider';
      if (lane === 'analysis' && res.status === 400) {
        const data = await res.json().catch(() => ({}));
        const message = data.error?.message ?? '';
        if (typeof message === 'string' && /json.schema|structured.output|response.format/iu.test(message)) kind = 'schema';
      } else await res.body?.cancel();
      throw new DispatchFailure(`OpenRouter HTTP ${res.status}`, {
        retryable: res.status === 429 || res.status >= 500 || (totalLimit !== undefined && lane === 'analysis' && kind !== 'provider'),
        kind,
      });
    }
    if (!body.stream) {
      try {
        const result = await res.json();
        bind(call, result.id);
        close(call, result.usage);
        if (result.provider && result.provider !== route.provider)
          throw new DispatchFailure('Unexpected judge serving route', { kind: 'route' });
        if (result.error) throw new DispatchFailure('Unexpected judge response');
        return { call, response: Response.json(result) };
      } catch (error) {
        close(call);
        throw error;
      }
    }

    const reader = res.body?.getReader();
    if (!reader) { close(call); throw Error('Missing OpenRouter response stream'); }
    const decoder = new TextDecoder();
    let tail = '', usage, done = false;
    let inferactFinished = false, inferactFinalUsage = false;
    function inspect(line) {
      if (!line.startsWith('data:')) return;
      if (line.slice(5).trim() === '[DONE]') { done = true; return; }
      let chunk;
      try { chunk = JSON.parse(line.slice(5)); } catch { return; }
      bind(call, chunk.id ?? chunk.message?.id);
      if (route.nativeMessages) {
        if (chunk.type === 'message_stop') done = true;
        const native = chunk.message?.usage ?? chunk.usage;
        if (native) {
          const previous = usage ?? {};
          usage = {
            prompt_tokens: count(native.input_tokens)
              ? native.input_tokens + (native.cache_read_input_tokens ?? 0) + (native.cache_creation_input_tokens ?? 0)
              : previous.prompt_tokens,
            completion_tokens: native.output_tokens ?? previous.completion_tokens,
            cost: native.cost ?? previous.cost,
          };
        }
      } else {
        if (routeName === 'inferact' && Array.isArray(chunk.choices) &&
            chunk.choices.some(choice => typeof choice?.finish_reason === 'string' && choice.finish_reason.length > 0)) {
          inferactFinished = true;
        }
        if (chunk.usage) {
          usage = chunk.usage;
          inferactFinalUsage = inferactFinished && count(usage.prompt_tokens) && count(usage.completion_tokens);
        }
      }
      if (chunk.error || chunk.type === 'error' || (chunk.provider && chunk.provider !== route.provider))
        throw Error('Unexpected stream event or serving route');
    }
    const stream = new ReadableStream({
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            inspect(tail + decoder.decode());
            // Inferact can close after the final usage chunk without sending [DONE].
            const complete = done || inferactFinalUsage;
            close(call, complete ? usage : undefined);
            if (!complete) throw Error('OpenRouter stream ended before the terminal marker');
            controller.close();
          } else {
            const lines = (tail + decoder.decode(next.value, { stream: true })).split('\n');
            tail = lines.pop();
            for (const line of lines) inspect(line);
            controller.enqueue(next.value);
          }
        } catch (err) {
          close(call);
          if (!signal?.aborted) record({ event: 'request_failure', route: routeName, case: label, call,
            kind: 'stream', reason: 'Provider stream failed', retryOwner: 'codegenie' });
          await reader.cancel().catch(() => {});
          controller.error(err);
        }
      },
      async cancel() {
        close(call);
        await reader.cancel().catch(() => {});
      },
    });
    return { call, response: new Response(stream, { status: res.status, headers: res.headers }) };
  }

  async function send(routeName, label, payload, signal, adapterHeaders) {
    if (routes[routeName]?.review)
      return dispatch(routeName, label, payload, signal, adapterHeaders);
    try {
      return await dispatch(routeName, label, payload, signal);
    } catch (error) {
      if (!(error instanceof DispatchFailure)) throw error;
      const retry = error.retryable && !signal?.aborted;
      record({ event: 'request_failure', route: routeName, case: label, kind: error.kind,
        reason: error.message, retry });
      if (!retry) throw error;
      await delay(1000);
      return dispatch(routeName, label, payload, signal);
    }
  }

  return {
    send, reconcile, drain, receipts, routeBlocked: name => blockedRoutes.has(name),
    attestCorrectedOpusSnapshot() {
      if (!correctedOpusSnapshot()) throw Error('The Opus stop cannot be reconciled with the corrected snapshot');
      record({event:'attest_opus_snapshot', snapshot:routes.opus.snapshot, receipts:receipts.size});
    },
    applyApprovedHigherCap(previousLimit, approval) {
      if (fatal !== cumulativeStop || !approval || !(previousLimit < totalLimit) ||
          peak > previousLimit*dollar || !fits('review', 0)) throw Error('The campaign cap stop cannot be reopened');
      record({event:'approve_higher_cap', previousLimit, limit:totalLimit, approval});
    },
    resumeAfterReservations(approval) {
      if (fatal !== cumulativeStop || !approval || !fits('review', 0))
        throw Error('The reservation stop cannot be reopened');
      record({event:'resume_after_reservations', limit:totalLimit, approval});
    },
    requireSessionHeadroom(projected, label) {
      const settled = billed.review + billed.analysis;
      if (settled + projected <= totalLimit*dollar) return true;
      record({event:'stop', reason:`Settled plus projected session exceeds cap: ${label}, ${settled} + ${projected} nanos`});
      return false;
    },
    summary: () => ({ billed: { ...billed }, peak, exposure: Object.fromEntries(Object.keys(caps).map(k => [k, exposure(k)])),
      unknown: pending.size, physicalCalls: sequence, fatal }),
  };
}
