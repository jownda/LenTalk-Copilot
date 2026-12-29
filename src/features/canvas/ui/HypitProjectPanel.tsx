import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { UiButton, UiInput, UiSelect, UiTextArea } from "@/components/ui/primitives";
import { useChatProviders } from '@/features/canvas/application/chatProviders';
import { useCanvasStore } from "@/stores/canvasStore";
import type { HypitStudioNodeData } from "../domain/canvasNodes";
import {
  hypitGateway,
  chooseHypitProject,
  openHypitStudio,
  revealHypitProject,
  executeHypitNode,
  hypitState,
  type HypitBuild,
  type HypitProject,
} from "../application/hypitStudio";
import { editHypitSource, importHypitReferences } from "../application/hypitAuthoring";

type SourceFile = "main.svml" | "style.svs" | "main.svrun";

export function HypitProjectPanel({ id, data }: { id: string; data: HypitStudioNodeData }) {
  const { t } = useTranslation();
  const apis = useChatProviders();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [project, setProject] = useState<HypitProject | null>(null);
  const [file, setFile] = useState<SourceFile>("main.svml");
  const [drafts, setDrafts] = useState<Record<SourceFile, string>>({ "main.svml": "", "style.svs": "", "main.svrun": "" });
  const [originals, setOriginals] = useState<Record<SourceFile, string>>({ "main.svml": "", "style.svs": "", "main.svrun": "" });
  const [brief, setBrief] = useState("");
  const [report, setReport] = useState("");
  const [builds, setBuilds] = useState<HypitBuild[]>([]);

  const textModels = useMemo(
    () => apis.flatMap((api) => (api.chatModels ?? []).map((name) => ({ providerId: api.id, name, label: `${api.name} · ${name}` }))),
    [apis],
  );
  const [providerId, setProviderId] = useState("");
  const [model, setModel] = useState("");
  const currentModel = textModels.find((m) => m.providerId === providerId && m.name === model) ?? textModels[0];

  const update = (patch: Partial<HypitStudioNodeData>) => useCanvasStore.getState().updateNodeData(id, patch);
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const loadProject = async (next: HypitProject) => {
    setProject(next);
    setDrafts({ "main.svml": next.source, "style.svs": next.style, "main.svrun": next.run });
    setOriginals({ "main.svml": next.source, "style.svs": next.style, "main.svrun": next.run });
    update({ projectPath: next.project, error: "" });
    setStatus(next.project);
  };
  const createProject = () =>
    run(async () => {
      const created = await chooseHypitProject(true);
      if (!created) return;
      await loadProject(created);
    });
  const openProject = () =>
    run(async () => {
      const opened = await chooseHypitProject(false);
      if (!opened) return;
      await loadProject(opened);
    });
  const refreshProject = () =>
    run(async () => {
      if (!data.projectPath) return;
      const refreshed = await hypitGateway.project(data.projectPath);
      await loadProject(refreshed);
    });
  const saveFile = () =>
    run(async () => {
      if (!project) return;
      await hypitGateway.save(project.project, file, drafts[file], originals[file]);
      const refreshed = await hypitGateway.project(project.project);
      await loadProject(refreshed);
      setStatus(t("hypit.save"));
    });
  const aiEdit = () =>
    run(async () => {
      if (!project || !currentModel) return;
      const result = await editHypitSource({
        providerId: currentModel.providerId,
        model: currentModel.name,
        source: drafts[file],
        brief,
        references: "",
        file,
      });
      setDrafts((d) => ({ ...d, [file]: result }));
      setStatus(t("hypit.aiHint"));
    });
  const importRefs = () =>
    run(async () => {
      if (!project) return;
      const result = await importHypitReferences(id, project.project);
      setBrief((b) => (b ? `${b}\n\n${result.text}` : result.text));
      setStatus(t("hypit.refsResult", { count: result.paths.length }));
    });
  const action = (name: "check" | "plan" | "pricing" | "prepare" | "doctor" | "build" | "status" | "builds" | "cancel" | "get") =>
    run(async () => {
      if (!data.projectPath) return;
      setStatus(t("hypit.busy", { action: name }));
      // Route through executeHypitNode so submission receipts, duplicate guards, project
      // switch guards and single-import protection stay identical to the replication path.
      const result = await executeHypitNode(id, name);
      if (name === "builds" && Array.isArray(result.builds)) setBuilds(result.builds);
      setReport(JSON.stringify(result, null, 2).slice(0, 20000));
      setStatus(`${name} · ${data.projectPath}`);
    });

  return (
    <section className="space-y-3 rounded-lg border border-border p-3" data-testid="hypit-project">
      <p className="font-medium text-sm">{t("hypit.project")}</p>
      <div className="flex flex-wrap gap-2">
        <UiButton size="sm" disabled={busy} onClick={() => void createProject()}>
          {t("hypit.create")}
        </UiButton>
        <UiButton size="sm" disabled={busy} onClick={() => void openProject()}>
          {t("hypit.open")}
        </UiButton>
        {project && (
          <>
            <UiButton size="sm" disabled={busy} onClick={() => void revealHypitProject(project.project)}>
              {t("hypit.folder")}
            </UiButton>
            <UiButton size="sm" disabled={busy} onClick={() => void openHypitStudio(project.project)}>
              {t("hypit.studio")}
            </UiButton>
            <UiButton size="sm" disabled={busy} onClick={() => void refreshProject()}>
              {t("hypit.refresh")}
            </UiButton>
          </>
        )}
      </div>
      <p className="text-text-muted break-all">{data.projectPath || t("hypit.noProject")}</p>

      {project && (
        <>
          <div className="flex flex-wrap gap-2 items-center">
            <UiSelect
              aria-label="source file"
              value={file}
              onChange={(e) => setFile(e.target.value as SourceFile)}
            >
              <option value="main.svml">main.svml</option>
              <option value="style.svs">style.svs</option>
              <option value="main.svrun">main.svrun</option>
            </UiSelect>
            <UiButton size="sm" disabled={busy} onClick={() => void saveFile()}>
              {t("hypit.save")}
            </UiButton>
          </div>
          <UiTextArea
            className="w-full font-mono text-[11px]"
            rows={8}
            value={drafts[file]}
            onChange={(e) => setDrafts((d) => ({ ...d, [file]: e.target.value }))}
          />
          <p className="text-text-muted">{t("hypit.editHint")}</p>
          <div className="space-y-2 rounded-lg border border-border p-2">
            <p className="font-medium">{t("hypit.ai")}</p>
            <UiTextArea
              className="w-full"
              rows={2}
              placeholder={t("hypit.brief")}
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
            />
            <div className="flex flex-wrap gap-2">
              <UiSelect
                aria-label="text model"
                disabled={busy}
                value={currentModel ? JSON.stringify([currentModel.providerId, currentModel.name]) : ""}
                onChange={(e) => {
                  const [p, m] = JSON.parse(e.target.value);
                  setProviderId(p);
                  setModel(m);
                }}
              >
                {textModels.map((m) => (
                  <option key={m.providerId + m.name} value={JSON.stringify([m.providerId, m.name])}>
                    {m.label}
                  </option>
                ))}
              </UiSelect>
              <UiButton size="sm" disabled={busy || !brief.trim() || !currentModel} onClick={() => void aiEdit()}>
                {t("hypit.ai")}
              </UiButton>
            </div>
            <p className="text-text-muted">{t("hypit.aiHint")}</p>
          </div>
          <UiButton size="sm" disabled={busy} onClick={() => void importRefs()}>
            {t("hypit.importRefs")}
          </UiButton>
          <p className="text-text-muted">{t("hypit.refsHint")}</p>
          <label className="block">
            {t("hypit.output")}
            <UiInput
              value={data.outputName || "final.video"}
              onChange={(e) => update({ outputName: e.target.value })}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            {(["check", "plan", "pricing", "prepare", "doctor", "build", "status", "builds", "cancel", "get"] as const).map(
              (name) => (
                <UiButton key={name} size="sm" disabled={busy} onClick={() => void action(name)}>
                  {t(`hypit.${name}`)}
                </UiButton>
              ),
            )}
          </div>
          <p className="text-text-muted">
            {t("hypit.status")}: {data.buildState || t(`hypit.states.idle`)}
          </p>
          {builds.length > 0 && (
            <div className="space-y-1">
              {builds.map((b) => (
                <p key={b.id} className="text-text-muted break-all">
                  {b.id} · {b.title || ""} · {hypitState(b)}
                </p>
              ))}
            </div>
          )}
          {report && (
            <details>
              <summary className="cursor-pointer">{t("hypit.report")}</summary>
              <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all text-[11px]">{report}</pre>
            </details>
          )}
        </>
      )}
      {status && <p role="status" className="text-text-muted break-all">{status}</p>}
      {error && <p role="alert" className="break-words text-red-500">{error}</p>}
    </section>
  );
}
