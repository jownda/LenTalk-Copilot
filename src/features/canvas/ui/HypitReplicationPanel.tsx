import { sourceAspectRatio, sourceAspectSupported } from "../application/hypitSourceAspect";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { UiButton, UiSelect, UiTextArea } from "@/components/ui/primitives";
import { useCanvasStore } from "@/stores/canvasStore";
import { useChatProviders } from '@/features/canvas/application/chatProviders';
import { buildCustomProviderId } from "@/stores/settingsStore";
import { useProjectStore } from "@/stores/projectStore";
import type { HypitStudioNodeData } from "../domain/canvasNodes";
import type { ReplicationElement } from "../domain/hypitReplication";
import { DefaultGraphImageResolver } from "../application/graphImageResolver";
import { analyzeHypitVideo } from "../application/hypitAnalysis";
import { runHypitReplication } from "../application/hypitReplication";
import { replicationModelError, hasUnresolvedReplication } from "../application/hypitReplicationPlan";
import {
  getModelProvider,
  listVideoModels,
  JIMENG_CLI_PROVIDER_ID,
  JIMENG_CANVAS_CLI_PROVIDER_ID,
} from "../models/registry";
import { useJimengCatalogRevision } from "../models/jimengCatalog";
import { prepareNodeImageFromFile, resolveImageDisplayUrl } from "../application/imageData";
import { HypitReplacementAssetPicker } from "./HypitReplacementAssetPicker";
import { HypitAnalysisChat } from "./HypitAnalysisChat";
import { transcribeVideoDialogue, attachTranscriptToSegments, type TranscriptChoice } from "../application/hypitTranscript";
import { isPajubenAudioInputModel } from "@/features/pajuben/pajubenModels";

import { HypitModelPicker } from "./HypitModelPicker";
import { HypitSegmentEditor } from "./HypitSegmentEditor";
import { suggestReplicationSegments, segmentPlanError } from "../application/hypitSegmentPlan";

const resolver = new DefaultGraphImageResolver();
export function HypitReplicationPanel({ id, data }: { id: string; data: HypitStudioNodeData }) {
  const { t } = useTranslation();
  const nodes = useCanvasStore((s) => s.nodes);
  const edges = useCanvasStore((s) => s.edges);
  const apis = useChatProviders();
  const catalogRevision = useJimengCatalogRevision();
  const update = (patch: Partial<HypitStudioNodeData>) => useCanvasStore.getState().updateNodeData(id, patch);
  const videos = useMemo(() => resolver.collectInputVideos(id, nodes, edges), [id, nodes, edges]);
  const images = useMemo(() => resolver.collectInputImages(id, nodes, edges), [id, nodes, edges]);
  const source = videos.includes(data.replicationSource ?? "") ? data.replicationSource! : (videos[0] ?? "");
  const models = useMemo(
    () =>
      listVideoModels().filter(
        (m) =>
          m.providerId === JIMENG_CLI_PROVIDER_ID ||
          m.providerId === JIMENG_CANVAS_CLI_PROVIDER_ID ||
          apis.some((a) => buildCustomProviderId(a.id) === m.providerId),
      ),
    [apis, catalogRevision],
  );
  const model = models.find((m) => m.id === data.replicationVideoModel);
  const analysisModels = apis.flatMap((api) =>
    (api.chatModels ?? []).map((name) => ({ providerId: api.id, name, label: api.name + " · " + name })),
  );
  const analysisModel =
    analysisModels.find((m) => m.providerId === data.chatProviderId && m.name === data.chatModel) ?? analysisModels[0];
  const audioChoices: TranscriptChoice[] = apis.flatMap((api) =>
    api.apiKey
      ? (api.chatModels ?? [])
          .filter((name) => isPajubenAudioInputModel(name))
          .map((name) => ({
            providerId: api.id,
            providerName: api.name,
            baseUrl: api.baseUrl,
            apiKey: api.apiKey!,
            model: name,
          }))
      : [],
  );
  const audioChoice =
    audioChoices.find((c) => c.providerId === data.replicationApiProviderId && c.model === data.replicationApiModel) ??
    audioChoices[0];
  const analysis = data.replicationAnalysis;
  const stale = !!analysis && analysis.source !== source;
  const pending = hasUnresolvedReplication(data.replicationRun);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [kind, setKind] = useState<"all" | ReplicationElement["kind"]>("all");
  const lock = useRef(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [step, setStep] = useState(analysis ? 1 : 0);
  const segments = useMemo(
    () => data.replicationSegments ?? (analysis && model ? suggestReplicationSegments(analysis, model) : []),
    [data.replicationSegments, analysis, model],
  );
  const planError = analysis ? segmentPlanError(segments, analysis.duration, model) : "";
  const targetDuration = segments.reduce((total, item) => total + (item.duration ?? 0), 0);
  const replacements = analysis?.elements.filter((e) => e.replacementImage || e.replacementText?.trim()) ?? [];
  const modelError =
    replicationModelError(model, replacements.filter((e) => e.replacementImage).length) ||
    (analysis && model && !sourceAspectSupported(analysis, model)
      ? t("hypit.replication.unsupportedAspect", { ratio: sourceAspectRatio(analysis) })
      : "");
  const editElement = (element: ReplicationElement, patch: Partial<ReplicationElement>) => {
    if (analysis)
      update({
        replicationAnalysis: {
          ...analysis,
          elements: analysis.elements.map((e) => (e.id === element.id ? { ...e, ...patch } : e)),
        },
      });
  };
  const execute = async (work: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    update({ error: "" });
    const projectId = useProjectStore.getState().currentProjectId;
    try {
      await work();
    } catch (error) {
      if (useProjectStore.getState().currentProjectId === projectId) update({ error: String(error) });
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const analyze = () =>
    execute(async () => {
      if (!source || !analysisModel) return;
      const projectId = useProjectStore.getState().currentProjectId;
      const result = await analyzeHypitVideo(
        source,
        analysisModel.providerId,
        analysisModel.name,
        data.replicationSampleInterval ?? 2,
        setStatus,
      );
      if (useProjectStore.getState().currentProjectId !== projectId) return;
      update({
        replicationAnalysis: result,
        replicationSegments: undefined,
        replicationPlanSource: result.source,
        chatProviderId: analysisModel.providerId,
        chatModel: analysisModel.name,
      });
      setStep(1);
      setStatus(t("hypit.replication.analyzed", { count: result.elements.length }));
    });
  const transcribe = () =>
    execute(async () => {
      if (!source || !analysis || !audioChoice) return;
      const projectId = useProjectStore.getState().currentProjectId;
      setStatus(t("hypit.replication.transcribing"));
      const result = await transcribeVideoDialogue(source, analysis.duration, audioChoice);
      if (useProjectStore.getState().currentProjectId !== projectId) return;
      const updated = { ...analysis, transcript: result.transcript };
      update({
        replicationAnalysis: updated,
        replicationAudioTranscript: result.transcript,
        replicationApiProviderId: audioChoice.providerId,
        replicationApiModel: audioChoice.model,
        replicationSegments: attachTranscriptToSegments(segments, result.lines),
        replicationPlanSource: analysis.source,
      });
      setStatus(t("hypit.replication.transcribed", { count: result.lines.length }));
    });
  const upload = (element: ReplicationElement, file: File) =>
    execute(async () => {
      const projectId = useProjectStore.getState().currentProjectId;
      const image = await prepareNodeImageFromFile(file);
      if (useProjectStore.getState().currentProjectId !== projectId) return;
      editElement(element, { replacementImage: image.imageUrl });
    });
  return (
    <section className="space-y-3" data-testid="hypit-replication">
      <div className="flex items-center justify-between">
        <p className="font-medium text-sm">{t("hypit.replication.title")}</p>
        {analysis && <span className="text-text-muted">{analysis.duration.toFixed(1)}s</span>}
      </div>
      <nav className="grid grid-cols-3 gap-2" aria-label={t("hypit.replication.workflow")}>
        {["stepSource", "stepElements", "stepScript"].map((key, index) => (
          <button
            key={key}
            type="button"
            disabled={index > 0 && !analysis}
            aria-current={step === index ? "step" : undefined}
            onClick={() => setStep(index)}
            className={
              "rounded-lg border px-2 py-2 text-xs " +
              (step === index
                ? "border-accent bg-accent/10 text-accent"
                : "border-border text-text-muted disabled:opacity-40")
            }
          >
            {index + 1}. {t("hypit.replication." + key)}
          </button>
        ))}
      </nav>
      {source && (
        <video
          ref={videoRef}
          key={source}
          src={resolveImageDisplayUrl(source)}
          controls
          preload="metadata"
          className={step === 0 ? "max-h-52 w-full rounded-lg bg-black" : "hidden"}
        />
      )}
      {step === 0 && (
        <>
          <p className="text-text-muted">{t("hypit.replication.intro")}</p>
          {!source && (
            <div className="rounded-lg border border-dashed p-5 text-center">{t("hypit.replication.connect")}</div>
          )}
          {videos.length > 1 && (
            <UiSelect
              aria-label={t("hypit.replication.source")}
              disabled={busy || pending}
              value={source}
              onChange={(e) => update({ replicationSource: e.target.value })}
            >
              {videos.map((v, i) => (
                <option value={v} key={v}>
                  {t("hypit.replication.sourceIndex", { index: i + 1 })} · {v.split(/[\\/]/).pop()}
                </option>
              ))}
            </UiSelect>
          )}
          <HypitModelPicker
            label={t("hypit.replication.analysisModel")}
            disabled={busy || pending}
            value={analysisModel ? JSON.stringify([analysisModel.providerId, analysisModel.name]) : ""}
            options={analysisModels.map((m) => ({
              id: JSON.stringify([m.providerId, m.name]),
              label: m.name,
              providerId: m.providerId,
              providerLabel: apis.find((a) => a.id === m.providerId)?.name ?? m.providerId,
            }))}
            onChange={(value) => {
              const [provider, name] = JSON.parse(value);
              update({ chatProviderId: provider, chatModel: name });
            }}
          />
          <div className="flex items-center gap-2">
            <label className="flex-1">
              {t("hypit.replication.interval")}
              <UiSelect
                disabled={busy || pending}
                value={data.replicationSampleInterval ?? 2}
                onChange={(e) => update({ replicationSampleInterval: Number(e.target.value) })}
              >
                {[0.5, 1, 2, 5].map((v) => (
                  <option key={v} value={v}>
                    {v}s
                  </option>
                ))}
              </UiSelect>
            </label>
            <UiButton
              variant="primary"
              size="sm"
              disabled={busy || pending || !source || !analysisModel}
              onClick={() => void analyze()}
            >
              {t("hypit.replication.analyze")}
            </UiButton>
          </div>
          <p className="text-text-muted">{t("hypit.replication.evidenceHint")}</p>
          {analysis && !stale && (
            <div className="rounded-lg border border-border p-3 space-y-2">
              <p className="font-medium">{t("hypit.replication.transcribe")}</p>
              <p className="text-text-muted">{t("hypit.replication.transcribeHint")}</p>
              {audioChoices.length ? (
                <>
                  <UiSelect
                    aria-label={t("hypit.replication.audioModel")}
                    disabled={busy || pending}
                    value={audioChoice ? JSON.stringify([audioChoice.providerId, audioChoice.model]) : ""}
                    onChange={(e) => {
                      const [providerId, model] = JSON.parse(e.target.value);
                      update({ replicationApiProviderId: providerId, replicationApiModel: model });
                    }}
                  >
                    {audioChoices.map((c) => (
                      <option key={c.providerId + c.model} value={JSON.stringify([c.providerId, c.model])}>
                        {c.providerName} · {c.model}
                      </option>
                    ))}
                  </UiSelect>
                  <UiButton size="sm" disabled={busy || pending} onClick={() => void transcribe()}>
                    {t("hypit.replication.transcribe")}
                  </UiButton>
                </>
              ) : (
                <p className="text-amber-600">{t("hypit.replication.noAudioModel")}</p>
              )}
            </div>
          )}
        </>
      )}
      {stale && (
        <p role="alert" className="text-amber-600">
          {t("hypit.replication.stale")}
        </p>
      )}
      {analysis && step === 1 && (
        <>
          <details open>
            <summary className="cursor-pointer font-medium">{t("hypit.replication.directorChat")}</summary>
            <p className="text-text-muted mt-1">{t("hypit.replication.directorChatHint")}</p>
            <div className="mt-2">
              <HypitAnalysisChat
                id={id}
                data={data}
                analysis={analysis}
                transcript={analysis.transcript ?? data.replicationAudioTranscript ?? ""}
                disabled={busy || pending || stale}
                provider={analysisModel?.providerId}
                model={analysisModel?.name}
                onGeneratingModel={(provider, model) => update({ chatProviderId: provider, chatModel: model })}
              />
            </div>
          </details>
          <details>
            <summary className="cursor-pointer">{t("hypit.replication.analysisDetails")}</summary>
            <p className="whitespace-pre-wrap mt-2">{analysis.summary}</p>
            {analysis.scenes.map((s, i) => (
              <p className="mt-2" key={i}>
                {s.start.toFixed(1)}–{s.end.toFixed(1)}s · {s.description}
              </p>
            ))}
          </details>
          <div className="flex gap-1 flex-wrap">
            {(["all", "person", "background", "product"] as const).map((k) => (
              <UiButton size="sm" key={k} variant={kind === k ? "primary" : undefined} onClick={() => setKind(k)}>
                {t("hypit.replication." + k)}
              </UiButton>
            ))}
          </div>
          <div className="space-y-3">
            {analysis.elements
              .filter((e) => kind === "all" || e.kind === kind)
              .map((element) => (
                <article key={element.id} className="rounded-lg border border-border p-2 space-y-2">
                  <div className="flex gap-3 items-start">
                    <button
                      type="button"
                      className="w-24 shrink-0"
                      title={t("hypit.replication.locate")}
                      disabled={stale}
                      onClick={() => {
                        if (stale) return;
                        setStep(0);
                        window.setTimeout(() => {
                          if (videoRef.current) videoRef.current.currentTime = element.time;
                        }, 0);
                      }}
                    >
                      <img
                        src={resolveImageDisplayUrl(element.thumbnail)}
                        alt={element.name}
                        className="h-24 w-24 object-contain rounded bg-black/10"
                      />
                      <span>{element.time.toFixed(1)}s</span>
                    </button>
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">
                        {element.name} · {t("hypit.replication." + element.kind)}
                      </p>
                      <p className="text-text-muted break-words">{element.description}</p>
                    </div>
                    {element.replacementImage && (
                      <img
                        src={resolveImageDisplayUrl(element.replacementImage)}
                        alt={t("hypit.replication.replacement")}
                        className="h-24 w-24 object-contain rounded bg-black/10"
                      />
                    )}
                  </div>
                  <UiTextArea
                    rows={2}
                    className="w-full"
                    disabled={busy || pending || stale}
                    aria-label={t("hypit.replication.replaceDescription", { name: element.name })}
                    placeholder={t("hypit.replication.describe")}
                    value={element.replacementText ?? ""}
                    onChange={(e) => editElement(element, { replacementText: e.target.value })}
                  />
                  <div className="flex flex-wrap gap-2 items-center">
                    <HypitReplacementAssetPicker
                      kind={element.kind}
                      value={element.replacementImage}
                      disabled={busy || pending || stale}
                      onSelect={(source) => editElement(element, { replacementImage: source })}
                    />
                    <label className="cursor-pointer rounded border border-border px-2 py-1">
                      {t("hypit.replication.upload")}
                      <input
                        type="file"
                        accept="image/*"
                        className="hidden"
                        disabled={busy || pending || stale}
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) void upload(element, file);
                          e.target.value = "";
                        }}
                      />
                    </label>
                    {images.length > 0 && (
                      <UiSelect
                        className="min-w-0 flex-1"
                        disabled={busy || pending || stale}
                        value={images.includes(element.replacementImage ?? "") ? element.replacementImage : ""}
                        onChange={(e) => editElement(element, { replacementImage: e.target.value || undefined })}
                      >
                        <option value="">{t("hypit.replication.upstreamImage")}</option>
                        {images.map((image, i) => (
                          <option key={image} value={image}>
                            {t("hypit.replication.imageIndex", { index: i + 1 })}
                          </option>
                        ))}
                      </UiSelect>
                    )}
                    <UiButton
                      size="sm"
                      disabled={busy || pending || stale}
                      onClick={() => editElement(element, { replacementText: "", replacementImage: undefined })}
                    >
                      {t("hypit.replication.keep")}
                    </UiButton>
                  </div>
                </article>
              ))}
          </div>
          {!analysis.elements.length && <p>{t("hypit.replication.empty")}</p>}
        </>
      )}
      {step === 2 && (
        <>
          <HypitModelPicker
            label={t("hypit.replication.videoModel")}
            disabled={busy || pending}
            value={data.replicationVideoModel ?? ""}
            options={models.map((m) => {
              const provider = getModelProvider(m.providerId).label;
              return {
                id: m.id,
                label: m.displayName.startsWith(provider + " · ")
                  ? m.displayName.slice(provider.length + 3)
                  : m.displayName,
                providerId: m.providerId,
                providerLabel: provider,
              };
            })}
            onChange={(value) => {
              const selected = models.find((m) => m.id === value);
              update({
                replicationVideoModel: value,
                replicationAspectRatio: sourceAspectRatio(analysis),
                replicationResolution: selected?.defaultResolution,
              });
            }}
          />
          {(model?.providerId === JIMENG_CLI_PROVIDER_ID || model?.providerId === JIMENG_CANVAS_CLI_PROVIDER_ID) && (
            <p className="text-text-muted">{t("hypit.replication.cliHint")}</p>
          )}
          {model && (
            <div className="flex gap-2">
              <label className="flex-1">
                {t("hypit.replication.ratio")}
                <p className="rounded border border-border px-3 py-2" data-testid="source-aspect">
                  {sourceAspectRatio(analysis) || "—"} · {t("hypit.replication.followSource")}
                </p>
              </label>
              {!!model.resolutions?.length && (
                <label className="flex-1">
                  {t("hypit.replication.resolution")}
                  <UiSelect
                    disabled={busy || pending}
                    value={data.replicationResolution ?? model.defaultResolution}
                    onChange={(e) => update({ replicationResolution: e.target.value })}
                  >
                    {model.resolutions.map((v) => (
                      <option key={v.value} value={v.value}>
                        {v.label}
                      </option>
                    ))}
                  </UiSelect>
                </label>
              )}
            </div>
          )}
          {modelError && <p className="text-text-muted">{modelError}</p>}
          <>
            {analysis && model && (
              <HypitSegmentEditor
                analysis={analysis}
                model={model}
                segments={segments}
                disabled={busy || pending || stale}
                onChange={(value) => update({ replicationSegments: value, replicationPlanSource: analysis.source })}
                onSeek={(time) => {
                  setStep(0);
                  window.setTimeout(() => {
                    if (videoRef.current) videoRef.current.currentTime = time;
                  }, 0);
                }}
              />
            )}
            {planError && model && (
              <p role="alert" className="text-amber-600">
                {planError}
              </p>
            )}
          </>
          <p className="text-text-muted">{t("hypit.replication.generationHint")}</p>
        </>
      )}
      {step < 2 && (
        <UiButton size="sm" disabled={!analysis && step === 0} onClick={() => setStep(step + 1)}>
          {t("hypit.replication.next")}
        </UiButton>
      )}
      {step === 2 && (
        <footer className="sticky bottom-0 rounded-lg border border-border bg-bg-light dark:bg-bg-dark p-3 space-y-2">
          {analysis && (
            <p>
              {t("hypit.replication.summaryPlan", {
                elements: replacements.length,
                count: segments.length,
                total: Number(targetDuration.toFixed(3)),
                source: analysis.duration.toFixed(3),
              })}
            </p>
          )}
          <div className="flex gap-2">
            <UiButton
              size="sm"
              variant="primary"
              disabled={busy || pending || stale || !analysis || !!modelError || !!planError}
              onClick={() => void execute(() => runHypitReplication(id, false, setStatus))}
            >
              {t("hypit.replication.generate")}
            </UiButton>
            {pending && (
              <UiButton
                size="sm"
                disabled={busy}
                onClick={() => void execute(() => runHypitReplication(id, true, setStatus))}
              >
                {t("hypit.replication.resume")}
              </UiButton>
            )}
          </div>
          {data.replicationRun && (
            <p>
              {t("hypit.replication.completedSegments", {
                current: data.replicationRun.segments.filter((s) => s.output).length,
                total: data.replicationRun.segments.length,
              })}
            </p>
          )}
        </footer>
      )}
      {status && <p role="status">{status}</p>}
    </section>
  );
}
