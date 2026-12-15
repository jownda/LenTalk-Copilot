export type JimengPostEditOperation = 'upscale-image' | 'upscale-video' | 'cutout-image' | 'interpolate-video' | 'video-edit' | 'depth-capture-video';

export interface JimengPostEditPlan {
  operation: JimengPostEditOperation;
  resolution?: string;
  fps?: number;
  prompt?: string;
  model?: string;
}

export interface JimengPostEditHandle {
  executable: string;
  projectId: string;
  sourceNodeId: string;
  submitId: string;
  plan: JimengPostEditPlan;
}

export interface JimengPostEditResult {
  state: 'approval' | 'pending' | 'succeeded';
  minimumCredits?: number | null;
  resourceId?: string | null;
  path?: string | null;
  message?: string | null;
}

export interface JimengPostEditTask {
  handle?: JimengPostEditHandle;
  stage: 'preparing' | 'submitting' | 'approval' | 'pending' | 'paused' | 'succeeded' | 'error';
  minimumCredits?: number | null;
}

export interface JimengPostEditGateway {
  prepare(request: { executable: string; projectId?: string; source: string; plan: JimengPostEditPlan }): Promise<JimengPostEditHandle>;
  execute(handle: JimengPostEditHandle, creditCeiling?: number): Promise<JimengPostEditResult>;
  status(handle: JimengPostEditHandle): Promise<JimengPostEditResult>;
}
