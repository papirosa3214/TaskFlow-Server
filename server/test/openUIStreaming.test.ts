import {it,expect} from 'vitest';
import Database from 'better-sqlite3';
import {markdownSegmentsV1} from '../src/lib/chatV1/markdownSegmentsV1.js';
import {historyBlocksV1Cached} from '../src/lib/chatV1/historyBlocksV1.js';
import {overlayOpenUIState,OPENUI_STATE_SCHEMA} from '../src/lib/openUIState.js';
const body='// @library intelligent\n$n = 0\nroot = Col([Text($n)])';
const text='До\n\n```openui\n'+body+'\n```\n\nПосле';
it('does not execute any unfinished prefix of the native program',()=>{
 for(let i=0;i<body.length;i++)expect(markdownSegmentsV1('До\n```openui\n'+body.slice(0,i),false).filter(s=>s.kind==='widget')).toEqual([]);
});
it('projects the retired source as text and leaves a following Swift SDK block intact',()=>{
 const sdk='```openui-swift\nroot = Col([Text("SDK")])\n```';
 const live=markdownSegmentsV1(text+"\n"+sdk,true);
 const history=historyBlocksV1Cached(text+"\n"+sdk);
 expect(live.map(s=>s.kind)).toEqual(['text','text']);
 expect(history.map(b=>b.type)).toEqual(['text','text']);
 expect(history[0]).toMatchObject({content:expect.stringContaining('```text')});
 expect(history[1]).toMatchObject({content:sdk});
});
it('does not resurrect a retired save-point from the state overlay',()=>{
 const db=new Database(':memory:');db.exec('CREATE TABLE chat_messages(id TEXT PRIMARY KEY)');db.exec(OPENUI_STATE_SCHEMA);db.prepare('INSERT INTO chat_messages VALUES (?)').run('m');
 const original=historyBlocksV1Cached(text);
 db.prepare('INSERT INTO chat_openui_state(message_id,block_id,library,source_id,revision,state_json,widget_json) VALUES (?,?,?,?,?,?,?)').run('m','0','intelligent','legacy',7,'{}','{}');
 expect(overlayOpenUIState('m',original,db)).toEqual(original);
 expect(original.every(block=>block.type==='text')).toBe(true);
 db.close();
});
