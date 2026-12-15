import { invoke } from '@tauri-apps/api/core';
import type { JimengPostEditGateway, JimengPostEditResult } from '@/features/canvas/domain/jimengPostEdit';

export const jimengPostEditCommands: JimengPostEditGateway = {
  prepare: (request) => invoke('jimeng_post_edit_prepare', { request }),
  execute: (handle, creditCeiling) => invoke<JimengPostEditResult>('jimeng_post_edit_execute', { handle, creditCeiling }),
  status: (handle) => invoke<JimengPostEditResult>('jimeng_post_edit_status', { handle }),
};
