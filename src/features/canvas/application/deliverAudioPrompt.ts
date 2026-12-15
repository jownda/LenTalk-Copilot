export interface AudioPromptDeliveryPorts {
  savePrompt: (prompt: string) => void;
  /**
   * 建下游节点并返回 id —— 现在是**AI 音频节点**（以前是只读的文本节点）。
   *
   * 音频提示词本来就是可直接交给 SeedAudio 的声音脚本，落到文本节点上还得再手动
   * 复制一次；直接建成音频节点，提示词已填好、连线已接上，点生成就能出声。
   */
  createAudioNode: (content: string) => string;
  connectResult: (nodeId: string) => void;
  selectResult: (nodeId: string) => void;
}

/** 音频提示词逐字落到下游 AI 音频节点，避免视频专用引用修复改动台词。 */
export function deliverAudioPrompt(prompt: string, ports: AudioPromptDeliveryPorts): void {
  if (!prompt.trim()) return;
  ports.savePrompt(prompt);
  const resultId = ports.createAudioNode(prompt);
  ports.connectResult(resultId);
  ports.selectResult(resultId);
}
