import { invoke } from "@tauri-apps/api/core";
import { splitAudioVideo } from "@/commands/videoEdit";
import { audioDataUrlToInputPart, loadAudioSourceAsDataUrl } from "./audioPromptReverse";
import { isPajubenAudioInputModel } from "@/features/pajuben/pajubenModels";
import type { ChatCompletionMessage } from "@/commands/ai";
import type { ReplicationAnalysis, ReplicationSegment } from "../domain/hypitReplication";
export interface TranscriptChoice {providerId:string;providerName:string;baseUrl:string;apiKey:string;model:string;}
export interface TranscriptLine {start:number;end:number;speaker:string;text:string;}
export function pickAnalysisScenes(analysis:ReplicationAnalysis){return analysis.scenes.slice(0,180);}
export async function transcribeVideoDialogue(source:string,duration:number,selected?:TranscriptChoice):Promise<{transcript:string;lines:TranscriptLine[];model:string}>{
 if(!selected)throw Error("请在设置 → API 中选择 Gemini 或音频理解模型。");
 if(!isPajubenAudioInputModel(selected.model))throw Error("所选模型未声明支持音频输入，请选择 Gemini 或其他音频理解模型。");
 const split=await splitAudioVideo(source);const url=await loadAudioSourceAsDataUrl(split.audioPath);const audio=audioDataUrlToInputPart(url);
 const messages:ChatCompletionMessage[]=[{role:"system",content:"你是视频对白转写器。只根据随附音频识别说话内容，不根据画面猜台词。严格输出 JSON：{\"lines\":[{\"start\":0.0,\"end\":2.5,\"speaker\":\"说话人1\",\"text\":\"逐字内容\"}]}。start/end 是相对于原视频的秒数。保留口头语；听不清标记[听不清]。按说话轮次划分，不总结或改写。"},{role:"user",content:[{type:"text",text:"转写视频音轨，原视频时长 "+duration.toFixed(3)+" 秒。"},audio.part]}];
 const raw=await invoke<string>("chat_completion",{baseUrl:selected.baseUrl,apiKey:selected.apiKey,model:selected.model,messages});const cleaned=raw.trim().replace(/^```(?:json)?\s*/,"").replace(/\s*```$/,"");const json=JSON.parse(cleaned);
 if(!Array.isArray(json.lines)||json.lines.length>500)throw Error("语音模型未返回有效时间戳台词。");
 const lines:TranscriptLine[]=(json.lines as Array<Record<string,unknown>>).map((line)=>{if(typeof line.start!=="number"||typeof line.end!=="number"||typeof line.text!=="string"||typeof line.speaker!=="string"||line.start<0||line.end<=line.start||line.end>duration+.15)throw Error("语音转写的时间码无效。");return{start:line.start,end:Math.min(line.end,duration),speaker:line.speaker.slice(0,80),text:line.text.slice(0,1600)};}).sort((a,b)=>a.start-b.start);
 return{lines,transcript:lines.map(line=>"["+line.start.toFixed(2)+"–"+line.end.toFixed(2)+"] "+line.speaker+": "+line.text).join("\n"),model:selected.model};
}
// Map timestamped transcript lines onto the current segments so each excerpt carries its
// own original speech. A line is assigned to the segment that contains its midpoint; this
// keeps a line entirely inside one excerpt instead of duplicating it across a boundary.
export function attachTranscriptToSegments(segments: ReplicationSegment[], lines: TranscriptLine[]): ReplicationSegment[] {
 if(!lines.length)return segments;
 const assigned=segments.map((segment)=>({...segment,originalDialogue:""}));
 for(const line of lines){
  const mid=(line.start+line.end)/2;
  const index=assigned.findIndex((s)=>mid>=s.start&&mid<s.end);
  if(index<0)continue;
  const text=line.speaker+": "+line.text;
  assigned[index].originalDialogue=assigned[index].originalDialogue?assigned[index].originalDialogue+"\n"+text:text;
 }
 return assigned;
}
