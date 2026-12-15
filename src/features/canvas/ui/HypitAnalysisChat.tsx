import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { UiButton, UiTextArea } from '@/components/ui/primitives';
import { useCanvasStore } from '@/stores/canvasStore';
import type { HypitStudioNodeData } from '../domain/canvasNodes';
import { discussHypitTreatment } from '../application/hypitDiscussion';
export function HypitAnalysisChat({id,data,analysis,transcript,disabled,provider,model,onGeneratingModel}:{
 id:string;data:HypitStudioNodeData;analysis:NonNullable<HypitStudioNodeData['replicationAnalysis']>;transcript:string;disabled:boolean;
 provider?:string;model?:string;onGeneratingModel:(provider:string,model:string)=>void;
}){
 const {t}=useTranslation();const turns=data.replicationChat??[];const [draft,setDraft]=useState('');const [busy,setBusy]=useState(false);const [error,setError]=useState('');
 const send=async()=>{if(!draft.trim()||!provider||!model||busy)return;const message=draft.trim();setDraft('');setBusy(true);setError('');const pending=[...turns,{role:'user' as const,text:message}];useCanvasStore.getState().updateNodeData(id,{replicationChat:pending});
  try{const result=await discussHypitTreatment({analysis,transcript,history:turns,message,providerId:provider,model});const next=[...pending,{role:'assistant' as const,text:result.reply}];useCanvasStore.getState().updateNodeData(id,{replicationChat:next,replicationBrief:result.brief,replicationTreatment:result.treatment,brief:result.brief});onGeneratingModel(provider,model);}
  catch(e){setError(String(e));}
  finally{setBusy(false);}
 };
 return <section className="space-y-3" data-testid="hypit-analysis-chat">
  <div className="max-h-72 overflow-y-auto space-y-3">{turns.map((turn,index)=><article className={'rounded-lg p-3 '+(turn.role==='user'?'bg-accent/10 ml-6':'bg-black/5 dark:bg-white/5 mr-6')} key={index}><span className="text-[10px] text-text-muted">{t(turn.role==='user'?'hypit.replication.you':'hypit.replication.director')}</span><p className="whitespace-pre-wrap mt-1">{turn.text}</p></article>)}</div>
  <UiTextArea rows={3} value={draft} disabled={disabled||busy||!provider||!model} placeholder={t('hypit.replication.chatPlaceholder')} onChange={e=>setDraft(e.target.value)}/>
  <div className="flex items-center justify-between gap-2"><p className="text-text-muted">{t('hypit.replication.briefLabel')}: {data.replicationBrief||t('hypit.replication.briefEmpty')}</p><UiButton size="sm" variant="primary" disabled={disabled||busy||!draft.trim()||!provider||!model} onClick={()=>void send()}>{busy?t('hypit.replication.thinking'):t('hypit.replication.send')}</UiButton></div>
  {data.replicationTreatment&&<details><summary className="cursor-pointer">{t('hypit.replication.treatment')}</summary><p className="whitespace-pre-wrap mt-2">{data.replicationTreatment}</p></details>}
  {error&&<p role="alert" className="text-red-500 break-words">{error}</p>}
 </section>;
}
