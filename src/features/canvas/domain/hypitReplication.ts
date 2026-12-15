export type ReplicationElementKind = "person" | "background" | "product";
export interface ReplicationElement {
  id: string;
  kind: ReplicationElementKind;
  name: string;
  description: string;
  time: number;
  box: [number, number, number, number];
  thumbnail: string;
  replacementText?: string;
  replacementImage?: string;
}
export interface ReplicationAnalysis {
  source: string;
  duration: number;
  width: number;
  height: number;
  sampleTimes: number[];
  summary: string;
  elements: ReplicationElement[];
  scenes: Array<{ start: number; end: number; description: string }>;
  transcript?: string;
  audioHasSpeech?: boolean;
  analysisStatus?: 'ready' | 'revised';
}
export interface ReplicationSegment {
  start: number;
  end: number;
  duration?: number;
  dialogueMode?: "keep" | "replace" | "silent";
  dialogue?: string;
  originalDialogue?: string;
  direction?: string;
  source?: string;
  requestId?: string;
  jobId?: string;
  output?: string;
  audioPrepared?: boolean;
  state?: "submitting" | "running" | "complete" | "failed";
}
export interface ReplicationRun {
  project: string;
  model: string;
  duration: number;
  aspectRatio: string;
  resolution?: string;
  prompt: string;
  images: string[];
  source: string;
  segments: ReplicationSegment[];
  stage: "generating" | "composing" | "complete";
}
