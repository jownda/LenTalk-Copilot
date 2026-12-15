import { describe,it,expect } from 'vitest';
import { suggestReplicationSegments, suggestSceneAlignedSegments, segmentPlanError, segmentPrompt } from './hypitSegmentPlan';
import type { ReplicationAnalysis } from '../domain/hypitReplication';
import type { VideoModelDefinition } from '../models/types';
const model=(max:number)=>({durationOptions:Array.from({length:max-3},(_,i)=>i+4),defaultDuration:5} as VideoModelDefinition);
const analysis=(duration:number,ends:number[]=[])=>({duration,scenes:ends.map((end,i)=>({start:i?ends[i-1]:0,end,description:''}))} as ReplicationAnalysis);
describe('per-segment script and timing',()=>{
 it('retains unequal scene durations and uses full 30-second capability',()=>{
  expect(suggestReplicationSegments(analysis(30,[8,20]),model(30)).map(s=>s.duration)).toEqual([30]);
  expect(suggestReplicationSegments(analysis(30),model(30))).toHaveLength(1);
 });
 it('does not impose a 30-second ceiling on 45-second models',()=>{
  expect(suggestReplicationSegments(analysis(42),model(45))[0].duration).toBe(42);
  expect(suggestReplicationSegments(analysis(62),model(45)).map(s=>s.duration)).toEqual([31,31]);
 });
 it('scene-aligned planning follows shot boundaries and yields a valid continuous plan',()=>{
  const shots=analysis(30,[8,20]);
  const aligned=suggestSceneAlignedSegments(shots,model(30));
  expect(aligned.length).toBe(3);
  expect(aligned.map(s=>[s.start,s.end])).toEqual([[0,8],[8,20],[20,30]]);
  expect(segmentPlanError(aligned,30,model(30))).toBe('');
 });
 it('scene-aligned planning merges sub-floor shots and subdivides over-ceiling shots',()=>{
  const shots=analysis(20,[1,18]);
  const aligned=suggestSceneAlignedSegments(shots,model(10));
  // Long shots are subdivided to the model ceiling and the plan still covers the source continuously.
  expect(segmentPlanError(aligned,20,model(10))).toBe('');
  expect(aligned.length).toBeGreaterThanOrEqual(2);
 });
 it('rejects gaps, unsupported duration and empty replacement dialogue',()=>{
  expect(segmentPlanError([{start:1,end:10,duration:10}],10,model(30))).not.toBe('');
  expect(segmentPlanError([{start:0,end:10,duration:45}],10,model(30))).not.toBe('');
  expect(segmentPlanError([{start:0,end:10,duration:10,dialogueMode:'replace',dialogue:''}],10,model(30))).not.toBe('');
 });
 it('permits distinct target timing and keeps dialogue local to each request',()=>{
  const segments=[{start:0,end:8,duration:12,dialogueMode:'replace' as const,dialogue:'HOST: First line'}, {start:8,end:20,duration:8,dialogueMode:'replace' as const,dialogue:'HOST: Second line'}];
  expect(segmentPlanError(segments,20,model(30))).toBe('');
  expect(segmentPrompt('base',segments[0])).toContain('First line');
  expect(segmentPrompt('base',segments[0])).not.toContain('Second line');
  expect(segmentPrompt('base',segments[1])).toContain('Target output: 8');
 });
});

