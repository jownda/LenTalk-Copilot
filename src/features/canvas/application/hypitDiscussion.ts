import { chatCompletion } from '@/commands/ai';
import { useSettingsStore } from '@/stores/settingsStore';
import type { ReplicationAnalysis } from '../domain/hypitReplication';
export interface HypitDiscussionTurn {role:'user'|'assistant';text:string;}
export async function discussHypitTreatment(input:{analysis:ReplicationAnalysis;transcript?:string;history:HypitDiscussionTurn[];message:string;providerId:string;model:string}):Promise<{reply:string;brief:string;treatment:string}> {
 const provider=useSettingsStore.getState().customApis.find(p=>p.id===input.providerId);
 if(!provider?.apiKey||!provider.chatModels?.includes(input.model))throw Error('所选 API 模型或密钥不可用。');
 const messages=[{role:'system' as const,content:'你是 Hypit 导演和制片 Agent。你不直接写程序代码。你与用户通过对话共同理解参考片并决定 Brief 与 Treatment。分析证据可能来自抽样画面和有时间戳的音频转写；分清可见/可听事实、模型推断和未知项。优先讨论故事钩子、信息结构、镜头/动作/台词关系、哪些内容保留、哪些改变。不得悄悄改用户决定，不得编造观察。每次回复都要自然简洁回应用户，并附上机器可读尾段：\n<HYProJSON>{"brief":"当前用户目标与修改要求","treatment":"当前制作方案"}</HYProJSON>。初次分析先归纳发现和不确定项，提出下一步创作讨论。'},
 ...input.history.map(turn=>({role:turn.role,content:turn.text})),
 {role:'user' as const,content:'当前参考片分析证据：\n'+JSON.stringify({duration:input.analysis.duration,summary:input.analysis.summary,scenes:input.analysis.scenes,elements:input.analysis.elements.map(({thumbnail,...e})=>e),transcript:input.transcript||input.analysis.transcript||''})+'\n\n用户意见：'+input.message}];
 const raw=await chatCompletion(provider.baseUrl,provider.apiKey,input.model,messages);
 const match=/<HYProJSON>([\s\S]*?)<\/HYProJSON>/.exec(raw);if(!match)throw Error('分析 Agent 未返回 Brief / Treatment。');
 const state=JSON.parse(match[1]) as {brief?:unknown;treatment?:unknown};if(typeof state.brief!=='string'||typeof state.treatment!=='string')throw Error('分析 Agent 返回的 Brief / Treatment 无效。');
 return {reply:raw.replace(match[0],'').trim(),brief:state.brief,treatment:state.treatment};
}
