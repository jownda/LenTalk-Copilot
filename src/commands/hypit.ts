import { invoke } from "@tauri-apps/api/core";

export interface HypitProject {
  project: string;
  source: string;
  style: string;
  run: string;
}
export interface HypitBuild {
  id: string;
  title?: string;
  createdAt?: string;
  outcome?: string;
  work?: { state: string; outcome?: string; requests?: { total: number; completed: number } };
  result?: { state: string };
  failure?: unknown;
  attention?: { message: string };
  outputs?: Array<{ name: string; type: string; kind: string; mediaType?: string }>;
}
export interface HypitResult {
  format: string;
  build?: HypitBuild | null;
  builds?: HypitBuild[];
  path?: string;
  [key: string]: unknown;
}
export type HypitAction =
  | "version"
  | "check"
  | "plan"
  | "pricing"
  | "build"
  | "status"
  | "inspect"
  | "builds"
  | "cancel"
  | "get"
  | "prepare"
  | "doctor";
export const hypitGateway = {
  importAsset: (project: string, source: string) => invoke<string>("hypit_import_asset", { project, source }),
  project: (project: string, create = false) => invoke<HypitProject>("hypit_project", { project, create }),
  execute: (
    project: string,
    action: HypitAction,
    args: { buildId?: string; requestId?: string; output?: string; includeVideoProvider?: boolean } = {},
  ) => invoke<HypitResult>("hypit_execute", { request: { project, action, ...args } }),
  save: (project: string, name: string, contents: string, previous: string) =>
    invoke<void>("hypit_save", { project, name, contents, previous }),
  studio: (project: string, stop = false) => invoke<string>("hypit_studio", { project, stop }),
};
