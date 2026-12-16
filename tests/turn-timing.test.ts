import { describe, expect, it } from 'vitest';
import { TurnTiming } from '../src/core/turn-timing.js';
import { createAgyParseState, parseAgyNdjsonEvent } from '../src/adapters/agy.js';
import { createCodexParseState, parseCodexNdjsonEvent } from '../src/adapters/codex.js';
import { createClaudeParseState, parseClaudeNdjsonEvent } from '../src/adapters/claude.js';

describe('Harness timing', () => {
  it('only times explicitly paired AGY steps, including overlapping calls and duplicate updates', () => {
    const state = createAgyParseState(), t = new TurnTiming(0, 0);
    const step = (ms: number, step_index: number, tool_name?: string, status?: string) => {
      for (const event of parseAgyNdjsonEvent({event:'step_update', step_update:{step_index,tool_name,status}}, state))
        t.observe(event, ms);
    };
    step(10,1,'run_command'); step(12,1,'run_command');
    step(15,2,'run_command'); step(18,3,'read_file');
    step(20,2,undefined,'COMPLETED'); step(25,2,'run_command','completed');
    step(30,1,'run_command','failed'); step(40,4,'read_file','done');
    expect(t.snapshot(60)).toMatchObject({toolCount:4,timedTools:2,toolWallMs:20,
      tools:[{name:'run_command',calls:2,timed:2,sumMs:25},{name:'read_file',calls:2,timed:0}]});
    expect(t.snapshot(60).tools[1]).not.toHaveProperty('sumMs');
  });
  it('distinguishes tools, first output and final-only text, counting parallel intervals once', () => {
    const t = new TurnTiming(100, 120);
    t.beginAttempt(125);
    t.spawned(128);
    t.observe({type:'session_init',sessionId:'private'}, 130);
    t.observe({type:'tool_use',toolName:'a',callId:'one'}, 140);
    t.observe({type:'tool_use',toolName:'b',callId:'two'}, 150);
    t.observe({type:'tool_end',callId:'one'}, 160);
    t.observe({type:'tool_end',callId:'two'}, 180);
    t.observe({type:'thinking_delta',text:'private'}, 185);
    t.observe({type:'done',finalText:'private'}, 200);
    const out = t.snapshot(200);
    expect(out).toMatchObject({queueMs:20, totalMs:100, spawnMs:3, firstEventMs:10, firstActivityMs:20,
      firstToolMs:20, firstTextMs:80, toolCount:2, timedTools:2, toolWallMs:40, attempts:1});
    expect(JSON.stringify(out)).not.toContain('private');
  });
  it('does not count unknown tool duration or reset elapsed time on retry', () => {
    const t = new TurnTiming(100,100);
    t.beginAttempt(100);
    t.observe({type:'error',message:'expired'}, 115);
    t.beginAttempt(120);
    t.observe({type:'tool_use',toolName:'read_file'},130);
    t.observe({type:'text_delta',text:'ok'},180);
    expect(t.snapshot(200)).toMatchObject({firstActivityMs:30,firstTextMs:80,attempts:2,toolCount:1,timedTools:0});
    expect(t.snapshot(200).toolWallMs).toBeUndefined();
  });
  it('pairs CLI tool events by id without storing tool results', () => {
    const c=createCodexParseState(), a=createClaudeParseState();
    const item={id:'cmd1',type:'command_execution'};
    expect(parseCodexNdjsonEvent({type:'item.started',item},c)[0]).toMatchObject({callId:'cmd1'});
    expect(parseCodexNdjsonEvent({type:'item.completed',item},c)).toEqual([{type:'tool_end',callId:'cmd1'}]);
    expect(parseClaudeNdjsonEvent({type:'assistant',message:{content:[{type:'tool_use',id:'a',name:'Read'}]}},a)[0]).toMatchObject({callId:'a'});
    expect(parseClaudeNdjsonEvent({type:'user',message:{content:[{type:'tool_result',tool_use_id:'a',content:'private'}]}},a)).toEqual([{type:'tool_end',callId:'a'}]);
  });
});
