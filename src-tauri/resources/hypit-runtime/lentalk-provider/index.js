import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRuntimeEndpointAdapterFacet, runtimeConfigExact, runtimeConfigObject, runtimeConfigString } from '@hypit/runtime-local/extension';
import { canonicalize, defineEndpoint, wakeAfter } from '@hypit/hypit/endpoint';
import { generationTypes, sealGeneratedVideoSet } from '@hypit/generation';

const providerName = '@hypit/len-talk-provider';
const capabilities = [
  { module: { name: '@hypit/seedance', version: '1' }, name: 'seedance-2.5' },
  { module: { name: '@hypit/happywan', version: '1' }, name: 'happywan' },
  { module: { name: '@hypit/happywan', version: '1' }, name: 'happywan-prime' },
];
const terminal = new Set(['succeeded', 'failed', 'canceled', 'cancelled']);

function text(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is missing`);
  return value.trim();
}

function requestPorts(request) {
  const constraints = request?.constraints;
  const ports = constraints && typeof constraints === 'object' ? constraints.ports : undefined;
  if (!ports || typeof ports !== 'object' || Array.isArray(ports)) throw new Error('Invalid Hypit generation request');
  return ports;
}

function blobItem(item, role) {
  if (!item || item.role !== role || !item.artifact?.resource || !Number.isFinite(item.artifact.size)) {
    throw new Error(`Invalid ${role} reference`);
  }
  return item;
}

function createEndpoint({ instance, pool, bridgeUrl, bridgeToken, providerId, model, transport, executable, projectId }) {
  const root = new URL(bridgeUrl);
  if (root.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(root.hostname)) {
    throw new Error('LenTalk bridge must use loopback HTTP');
  }
  const base = root.href.replace(/\/$/u, '');
  const headers = { 'content-type': 'application/json', 'x-lentalk-build-auth': bridgeToken };

  const endpoint = {
    async start(context) {
      try {
        const ports = requestPorts(context.need);
        const videoRefs = ports.referenceVideo ?? [];
        if (!videoRefs.length) throw new Error('Hypit video requests require a source excerpt');
        const media = [];
        for (const [name, role] of [['referenceVideo', 'video'], ['referenceImage', 'image'], ['referenceAudio', 'audio']]) {
          for (const item of ports[name] ?? []) {
            const ref = blobItem(item, role);
            const bytes = await context.resources.get(ref.artifact.resource);
            if (!bytes || bytes.byteLength !== ref.artifact.size) throw new Error(`Hypit ${role} reference is unavailable`);
            media.push({
              role,
              mediaType: ref.artifact.mediaType,
              fileName: ref.artifact.fileName,
              personReference: ref.fields?.personReference,
              base64: Buffer.from(bytes).toString('base64'),
            });
          }
        }
        const values = Object.fromEntries(
          Object.entries(ports).filter(([key]) => ['prompt', 'duration', 'aspectRatio', 'resolution', 'generateAudio'].includes(key)),
        );
        const prompt = text(values.prompt?.[0], 'Prompt');
        const duration = Number(values.duration?.[0]);
        if (!Number.isInteger(duration) || duration < 4 || duration > 45) throw new Error('Video duration is outside supported bounds');
        const operationId = createHash('sha256').update(String(context.operation)).digest('hex');
        const response = await fetch(`${base}/hypit/submit`, {
          method: 'POST', headers,
          body: JSON.stringify({
            operationId,
            providerId,
            model,
            transport,
            executable,
            projectId,
            prompt,
            duration,
            aspectRatio: text(values.aspectRatio?.[0], 'Aspect ratio'),
            resolution: values.resolution?.[0],
            generateAudio: values.generateAudio?.[0] ?? false,
            media,
          }),
          signal: AbortSignal.timeout(120_000),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.jobId) throw new Error(result.error || `LenTalk rejected Build request (${response.status})`);
        const handle = { jobId: result.jobId };
        await context.checkpoint?.({ handle: canonicalize(handle), receipt: { id: result.jobId } });
        if (result.status === 'succeeded') {
          return { status: 'ready', handle: canonicalize({ ...handle, result: result.result, resultPath: result.resultPath }) };
        }
        return { ...wakeAfter(canonicalize(handle), 5_000, Date.now(), { phase: 'submitted' }), receipt: { id: result.jobId } };
      } catch (error) {
        return { status: 'failed', failure: { code: 'LENTALK_PROVIDER_SUBMIT', message: String(error) } };
      }
    },
    async poll(context) {
      try {
        const handle = context.handle;
        const response = await fetch(`${base}/hypit/status/${encodeURIComponent(text(handle.jobId, 'Build task'))}`, {
          headers: { 'x-lentalk-build-auth': bridgeToken }, signal: AbortSignal.timeout(30_000),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || `LenTalk task query failed (${response.status})`);
        if (['queued', 'running', 'working'].includes(result.status)) {
          return { ...wakeAfter(canonicalize(handle), 5_000, Date.now(), { phase: result.status }), receipt: { id: handle.jobId } };
        }
        if (!terminal.has(result.status)) throw new Error('LenTalk returned an unknown task state');
        if (result.status !== 'succeeded' || (!result.result && !result.resultPath)) {
          return { status: 'failed', failure: { code: 'LENTALK_PROVIDER_TASK', message: result.error || 'Video generation failed' }, receipt: { id: handle.jobId } };
        }
        return { status: 'ready', handle: canonicalize({ ...handle, result: result.result, resultPath: result.resultPath }), receipt: { id: handle.jobId } };
      } catch (error) {
        return { status: 'failed', failure: { code: 'LENTALK_PROVIDER_POLL', message: String(error) } };
      }
    },
    async collect(context) {
      try {
        const handle = context.handle;
        let bytes;
        let mediaType = 'video/mp4';
        if (handle.resultPath) {
          bytes = new Uint8Array(await readFile(handle.resultPath));
        } else {
          const response = await fetch(text(handle.result, 'Video result'), { signal: AbortSignal.timeout(600_000) });
          if (!response.ok) throw new Error(`Video result download failed (${response.status})`);
          mediaType = response.headers.get('content-type')?.split(';')[0]?.trim() || mediaType;
          bytes = new Uint8Array(await response.arrayBuffer());
        }
        if (!mediaType.startsWith('video/') || !bytes.byteLength) throw new Error('LenTalk returned an invalid video result');
        const resource = await context.resources.put(bytes, mediaType);
        return {
          status: 'completed',
          result: { value: { kind: 'inline', value: canonicalize(sealGeneratedVideoSet({ videos: [resource] })) } },
          receipt: { id: handle.jobId },
        };
      } catch (error) {
        return { status: 'failed', failure: { code: 'LENTALK_PROVIDER_COLLECT', message: String(error) } };
      }
    },
  };

  return defineEndpoint({
    instance,
    pool,
    pricing: { kind: 'local' },
    defaultConcurrency: 1,
    capabilities: capabilities.map((capability) => ({
      capability,
      returns: generationTypes.videoSet,
      lifecycle: 'asynchronous',
      endpoint,
      supports(request) {
        try {
          const ports = requestPorts(request);
          return (ports.referenceVideo?.length ?? 0) > 0
            ? { status: 'supported' }
            : { status: 'unsupported', reason: 'Hypit video requests need a source video excerpt.' };
        } catch (error) {
          return { status: 'unsupported', reason: String(error) };
        }
      },
    })),
  });
}

export const providerModule = { name: providerName, version: '1' };

export default {
  format: 'hypit.package@1',
  facets: [createRuntimeEndpointAdapterFacet({
    use: providerName,
    activate(context) {
      const config = runtimeConfigObject(context.config, 'LenTalk generation');
      runtimeConfigExact(config, ['bridgeUrl', 'bridgeToken', 'providerId', 'model', 'transport', 'executable', 'projectId'], 'LenTalk generation');
      if (!context.pool) throw new Error('LenTalk generation requires a model provider pool');
      return {
        endpoint: createEndpoint({
          instance: context.instance,
          pool: context.pool,
          bridgeUrl: runtimeConfigString(config.bridgeUrl, 'bridgeUrl'),
          bridgeToken: runtimeConfigString(config.bridgeToken, 'bridgeToken'),
          providerId: runtimeConfigString(config.providerId, 'providerId'),
          model: runtimeConfigString(config.model, 'model'),
          transport: runtimeConfigString(config.transport, 'transport'),
          executable: typeof config.executable === 'string' ? config.executable : '',
          projectId: typeof config.projectId === 'string' ? config.projectId : '',
        }),
      };
    },
  })],
};
