import { describe, expect, it } from 'vitest';
import { buildGenerationErrorReport } from './generationErrorReport';

describe('video error report', () => {
  it('records actual requested duration independently of the prompt timeline', () => {
    const report = buildGenerationErrorReport({
      errorMessage: 'Invalid parameters (20001)\n失败阶段：保存生成节点',
      context: {
        sourceType: 'videoGen', requestDurationSeconds: 8,
        prompt: '00:00–00:15: scene', referenceImageCount: 3,
        providerId: 'jimeng-canvas', requestModel: 'jimeng-canvas/seedance_2.5_draft',
      },
    });
    expect(report).toContain('- Duration: 8 seconds');
    expect(report).toContain('00:00–00:15: scene');
    expect(report).toContain('失败阶段：保存生成节点');
    expect(report).toContain('- Reference Images: 3');
  });

  it('does not infer duration for older reports', () => {
    expect(buildGenerationErrorReport({
      errorMessage: 'failed', context: { prompt: '15 seconds' },
    })).not.toContain('- Duration:');
  });
});
